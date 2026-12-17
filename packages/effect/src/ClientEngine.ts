/**
 * ClientEngine
 *
 * The client-side engine: optimistic mutations into the journal, local
 * materialization (confirmed rows + optimistic overlay), subscriptions,
 * and the sync loop (push journal, pull patches, rebase).
 *
 * Rebase is recomputation (ADR-0008): the materialized view is always
 * "confirmed rows with pending mutations replayed on top", so applying a
 * patch and dropping acknowledged mutations IS the rebase — revealed
 * atomically through a single changes event.
 *
 * Metrics (see `Telemetry`): `legation_client_pushes_total`, `…_pulls_total`,
 * `legation_client_sync_retries_total` (by `operation`),
 * `legation_client_sync_failures_total`, `legation_client_pokes_received_total`,
 * `legation_client_poke_latency_ms`, `legation_journal_depth` (the outbox
 * backlog) and `legation_rebase_duration_ms`.
 */

import * as Exit from "effect/Exit";
import { constTrue } from "effect/Function";
import * as Defined from "./Defined.js";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Eq from "effect/Equal";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ActivityLog from "./ActivityLog.js";
import * as Aggregate from "./Aggregate.js";
import * as Background from "./internal/Background.js";
import * as Ids from "./internal/Ids.js";
import * as Json from "./internal/Json.js";
import * as ReadBatch from "./internal/ReadBatch.js";
import * as Coverage from "./Coverage.js";
import type { RowId, RowVersion } from "./Collection.js";
import { ClientStore, NO_COMPACTION, freezePending, type CompactionResult } from "./ClientStore.js";
import * as Hash from "./Hash.js";
import * as Identity from "./Identity.js";
import * as Index from "./CollectionIndex.js";
import {
  MutatorError,
  QueryError,
  StoreError,
  SyncRejectedError,
  TransportError,
  VersionNotSupportedError,
} from "./Errors.js";
import * as LiveView from "./LiveView.js";
import type { LocalWriter, MutatorRegistry } from "./Mutator.js";
import * as MutationState from "./MutationState.js";
import * as Problems from "./Problems.js";
import * as PredicateModule from "./Predicate.js";
import type {
  ClientGroupId,
  Mutation,
  MutationId,
  NamedSubscription,
  PatchOp,
  PullResponse,
  PushResponse,
  ReadResponse,
  StreamedPatch,
} from "./Protocol.js";
import * as Query from "./Query.js";
import * as RowChange from "./RowChange.js";
import * as Telemetry from "./Telemetry.js";
import { ClientTransport } from "./Transport.js";
import * as Subset from "./Subset.js";

/** The defect `make` dies with for an `unpulledLimit` that is not a positive integer. */
class InvalidUnpulledLimit extends Schema.TaggedError<
  InvalidUnpulledLimit,
  { readonly brand: unique symbol }
>()("InvalidUnpulledLimit", { message: Schema.String }) {}

export type { RowChange } from "./RowChange.js";

/** A locally-materialized row (no version: overlay rows have none yet). */
export interface LocalRow {
  readonly id: RowId;
  readonly value: unknown;
}

/**
 * A {@link LocalRow} whose `value` is refined to the collection's row type `A`.
 * Produced by the typed `query`/`observe` overloads when handed a
 * {@link Subset.TypedSubset}. The refinement is a trust-cast: server data
 * already passed the row schema on write, so the read path never decodes
 * (ADR-0014) — only the static type is narrowed.
 */
export interface TypedRow<A> {
  readonly id: RowId;
  readonly value: A;
}

/**
 * Options for a projected {@link ClientEngine.observe}: `select` maps each
 * emitted page to a derived value `B`; consecutive equal projections are
 * dropped by `equals` (reference equality by default), so a change to a field
 * the projection ignores never re-emits.
 */
export interface ObserveOptions<Row, B> {
  readonly select: (rows: ReadonlyArray<Row>) => B;
  readonly equals?: (a: B, b: B) => boolean;
}

/**
 * Options for {@link ClientEngine.observeChanges}. `includeInitial` emits the
 * current window as `enter`s in the first batch (TanStack's
 * `currentStateAsChanges`/`includeInitialState`); the default `false` waits
 * for the first live change.
 */
export interface ObserveChangesOptions {
  readonly includeInitial?: boolean;
}

/**
 * `limit`/`cursor` to widen or advance an open {@link ClientEngine.observeWindow}
 * observation (mirrors `LiveView.retarget`) — an omitted field leaves that
 * side of the window where it is.
 */
export interface WindowRetarget {
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * A reactively-retargetable live window: `rows` is the same live page
 * stream {@link ClientEngine.observe} would give this subset; `retarget`
 * widens/advances its `limit`/`cursor` in place — reusing `LiveView`'s
 * maintained order (`LiveView.retarget`: no re-subscribe, no rebuild from
 * scratch) — and widens this subset's entry in the engine's subscription
 * list so the next `pull` fetches the wider window from the server too.
 * `collection`/`where`/`orderBy` are fixed at `observeWindow` time; only
 * `limit`/`cursor` move.
 */
export interface WindowObservation {
  readonly rows: Stream.Stream<ReadonlyArray<LocalRow>, StoreError | MutatorError>;
  readonly retarget: (window: WindowRetarget) => Effect.Effect<void>;
}

/**
 * A mutation's authoritative (server) outcome: `applied` once the backend
 * acknowledged it with effects, or `rejected` with a reason when the backend
 * permanently refused it. Observed via {@link MutationHandle}.
 */
export type MutationOutcome =
  | { readonly _tag: "applied" }
  | { readonly _tag: "rejected"; readonly reason: string };

/**
 * A handle to a journaled mutation whose backend outcome can be awaited. The
 * `acknowledged` effect resolves once the backend settles the mutation (via a
 * push or pull acknowledgement); it is interrupted if the engine scope closes
 * first, so it never hangs.
 *
 * `mutationId` is the id the mutation was journaled under. While the entry is
 * still unpushed a paced compaction may renumber it to keep the
 * journal gap-free (the backend rejects gaps), so treat the id as a label for
 * *now*: `acknowledged` follows the entry through any renumbering, and
 * `MutationRenumbered` on {@link ClientEngine.engineEvents} reports each move.
 * Once a push has claimed the entry its id never changes again. If a
 * compaction supersedes the entry instead, `acknowledged` is interrupted.
 */
export interface MutationHandle {
  readonly mutationId: number;
  readonly acknowledged: Effect.Effect<MutationOutcome>;
}

/**
 * The form client a form-action Mutation runs under (ADR-0030 §2): a
 * fresh client id minted for one rendered form, with its mutation id (`1`).
 */
export interface FormClient {
  readonly clientId: string;
  readonly mutationId: MutationId;
}

/** A form mutation's args in both forms: `encoded` as persisted, `decoded` as its handler runs on. */
interface FormArgs {
  readonly encoded: unknown;
  readonly decoded: unknown;
}

/**
 * The part of a form action's receipt the engine settles on: the backend's
 * ruling. `Server.Receipt` (what `Server.mutate` answers) has this shape.
 */
export type FormRuling =
  | { readonly phase: "acknowledged" }
  | { readonly phase: "rejected"; readonly reason: string };

/**
 * An enhanced form submission's optimistic entry (ADR-0030 §4), from
 * {@link ClientEngine.beginFormMutation}. Exactly one of `settle` or `abandon`
 * ends it; later calls do nothing.
 */
export interface FormSubmission {
  /** The form client the entry is overlaid under. */
  readonly form: FormClient;
  /**
   * Settle on the action's receipt. `acknowledged` moves the entry to the
   * unpulled tail, where it stays overlaid until a pull whose
   * `lastMutationIds` covers the form client releases it, exactly as for a
   * pushed mutation; `rejected` drops it now. Either way a pull is signalled.
   */
  readonly settle: (ruling: FormRuling) => Effect.Effect<void, StoreError>;
  /**
   * The action did not answer (the network failed, or the server errored):
   * drop the entry and signal a pull, which shows whatever the server did.
   */
  readonly abandon: Effect.Effect<void>;
}

/**
 * A mutation lifecycle event on {@link ClientEngine.mutationEvents}: emitted
 * when a mutation is `journaled` locally, then when the backend `acknowledged`
 * (applied) or `rejected` it — or, for a still-unpushed entry, when a paced
 * strategy (debounce/throttle/coalesce) `dropped` it via
 * `dropIfPending` in favour of a newer entry for the same key. Every
 * journaled mutation emits `journaled`, whether it came from `mutate`,
 * `mutateEncoded`, or `mutateWithAck`.
 *
 * A paced compaction's `MutationRenumbered` is **not** projected onto
 * this stream: its `phase` union describes one mutation's lifecycle, and a
 * renumber is not a phase. Consumers that correlate by id read it from
 * {@link ClientEngine.engineEvents}, or just follow `mutationStates` (which
 * moves the state to the new id).
 */
export interface MutationEvent {
  readonly clientId: string;
  readonly mutationId: number;
  readonly phase: "journaled" | "acknowledged" | "rejected" | "dropped";
  readonly reason?: string;
}

/**
 * A unified sync-lifecycle event on {@link ClientEngine.engineEvents}:
 * the single source of truth from which {@link ClientEngine.mutationEvents}
 * is derived. Every variant is emitted from one internal hub, kept
 * unbounded because lifecycle events are low-volume, consumer-driven, and
 * must be lossless —
 * they are observability, not reconstructable via pull.
 *
 * - `MutationJournaled` — a mutation was journaled locally (from `mutate`,
 *   `mutateEncoded`, or `mutateWithAck`), or a journal entry a direct store write
 *   (`Hydration.hydrate`) appended was adopted into this engine, once per entry.
 * - `MutationAcknowledged` — the backend applied a journaled mutation.
 * - `MutationRejected` — the backend permanently refused it, with a `reason`.
 *   Each mutation settles once: a later response that repeats or contradicts
 *   its outcome is ignored, so no second event follows.
 * - `MutationDropped` — a paced strategy compacted a still-unpushed
 *   entry out of the journal in favour of a newer one for the same key; the
 *   entry never reached the backend.
 * - `MutationRenumbered` — the same compaction moved a surviving, still-
 *   unpushed entry from `previousMutationId` to `mutationId` so the client's
 *   ids stay contiguous. Emitted after the compaction's `MutationDropped`
 *   events; an id seen in either may now name a different entry.
 * - `PushStarted` / `PushCompleted` — a push began / finished (with the number
 *   of `mutations` delivered).
 * - `PullStarted` / `PullCompleted` — a pull began / finished (with the number
 *   of patch `ops` applied, the distinct `collections` those ops touched, and
 *   the individual `rows` — (collection, id) pairs — a `Put`/`Del` touched; a
 *   `Clear` stands for every collection the client currently holds, since it
 *   resets the whole view, and contributes no `rows` (there is no finite row
 *   list for "everything"). The touched collections and rows drive
 *   collection- and row-scoped reactions such as HTTP-cache tag invalidation
 *   (`@thomasfosterau/legation-browser`'s `HttpCacheInvalidation`), which is why they
 *   are reported even on a client with an empty journal (the common case,
 *   where a pull emits a `Patch` change and no `ViewRebuilt`).
 * - `PokeReceived` — the sync loop observed a poke (with its optional `reason`).
 * - `ViewRebuilt` — the local view was rebuilt (rebase/seed/subscribe), scoped
 *   to the `collections` the shift touched (absent means "any collection").
 * - `UpdateNeeded` — the server rejected this build's `schemaVersion`;
 *   emitted at most once per ongoing rejection (the latch resets on the next
 *   successful push/pull), alongside the `onUpdateNeeded` hook.
 */
export type EngineEvent =
  | { readonly _tag: "MutationJournaled"; readonly clientId: string; readonly mutationId: number }
  | {
      readonly _tag: "MutationAcknowledged";
      readonly clientId: string;
      readonly mutationId: number;
    }
  | {
      readonly _tag: "MutationRejected";
      readonly clientId: string;
      readonly mutationId: number;
      readonly reason: string;
    }
  | {
      readonly _tag: "MutationDropped";
      readonly clientId: string;
      readonly mutationId: number;
    }
  | {
      readonly _tag: "MutationRenumbered";
      readonly clientId: string;
      readonly previousMutationId: number;
      readonly mutationId: number;
    }
  | { readonly _tag: "PushStarted" }
  | { readonly _tag: "PushCompleted"; readonly mutations: number }
  | { readonly _tag: "PullStarted" }
  | {
      readonly _tag: "PullCompleted";
      readonly ops: number;
      readonly collections: ReadonlyArray<string>;
      readonly rows: ReadonlyArray<{ readonly collection: string; readonly id: RowId }>;
    }
  | { readonly _tag: "PokeReceived"; readonly reason?: string }
  | { readonly _tag: "ViewRebuilt"; readonly collections?: ReadonlyArray<string> }
  | {
      readonly _tag: "UpdateNeeded";
      readonly schemaVersion?: string;
      readonly message: string;
    };

/**
 * One change the engine revealed to its readers, on
 * {@link ClientEngine.revealedChanges}: a pull's patch, a rebase, or a
 * mutation's optimistic effects (or their reversal). `rows` names each row a
 * change put or deleted when the engine knows them; a rebuild knows only its
 * `collections`, in which any row may have moved. `collections` lists every
 * collection the change touched, including those of `rows`, and is absent
 * when the change may have touched any collection (a reset, or a mutation
 * whose effects could not be scoped).
 */
export interface RevealedChange {
  /** Every collection the change touched; absent when it may have touched any. */
  readonly collections?: ReadonlyArray<string>;
  /** The rows the change put or deleted, when it names them. */
  readonly rows: ReadonlyArray<{ readonly collection: string; readonly id: RowId }>;
}

/**
 * Tag helpers for {@link EngineEvent}: `EngineEvent.$is("PullCompleted")`
 * narrows an event, `EngineEvent.$match(event, { … })` matches every tag.
 */
export const EngineEvent: Pick<Data.TaggedEnum.Constructor<EngineEvent>, "$is" | "$match"> = {
  $is: Data.taggedEnum<EngineEvent>().$is,
  $match: Data.taggedEnum<EngineEvent>().$match,
};

/**
 * An engine event as an activity entry: a push or pull names its trigger, a
 * push the mutations it sends and their client, and a pull the pushed
 * mutations it confirmed.
 */
const activityOf = (
  event: EngineEvent,
  trigger: Telemetry.Trigger,
  mutationIds: ReadonlyArray<number>,
  clientId?: string
): ActivityLog.Input =>
  Match.value(event).pipe(
    Match.tag("PushStarted", (): ActivityLog.Input => ({
      _tag: "PushStarted",
      trigger,
      mutationIds,
      ...Defined.fields({ clientId }),
    })),
    Match.tag("PullStarted", (): ActivityLog.Input => ({ _tag: "PullStarted", trigger })),
    Match.tag("PullCompleted", (completed): ActivityLog.Input =>
      Arr.isReadonlyArrayNonEmpty(mutationIds)
        ? { ...completed, confirmed: mutationIds }
        : completed
    ),
    Match.orElse((other): ActivityLog.Input => other)
  );

// What a pull asked for, as a key: a streamed patch is the server's replay of
// the client's last pull, so it is applied only while the client still asks
// for the same subscriptions.
const pulledWith = (
  subsets: ReadonlyArray<Subset.Subset>,
  named: ReadonlyArray<NamedSubscription>
): string => Hash.canonicalJson({ subsets: subsets.map(Subset.hash), named });

/**
 * The subsets a pull asks for: the raw subscriptions, then the foreign rows
 * each `exists` filter of a subscription tests (its collection where its
 * `where` holds), so the replica can resolve the filter itself. A window
 * already asked for is not repeated.
 */
const withExistsWindows = (
  raw: ReadonlyArray<Subset.Subset>,
  named: ReadonlyArray<Subset.Subset>
): ReadonlyArray<Subset.Subset> => {
  const windows = [...raw, ...named].flatMap((subset) =>
    PredicateModule.existsNodes(subset.where).map((node) =>
      Subset.make({ collection: node.collection, where: node.where })
    )
  );
  const asked = new Set(raw.map(Subset.hash));
  const extra = Arr.dedupeWith(
    windows.filter((window) => !asked.has(Subset.hash(window))),
    (a, b) => Subset.hash(a) === Subset.hash(b)
  );
  return Arr.isReadonlyArrayEmpty(extra) ? raw : [...raw, ...extra];
};

/** The client every mutation belongs to, or `undefined` when there are none or several. */
const soleClientId = (mutations: ReadonlyArray<Mutation>): string | undefined => {
  const clientId = mutations[0]?.clientId;
  return Arr.every(mutations, (mutation) => mutation.clientId === clientId) ? clientId : undefined;
};

/**
 * A row-level delta produced by a mutator's local handler: unlike a
 * `PatchOp`, it carries no server version — the row is optimistic, not yet
 * confirmed. Structurally interchangeable with `PatchOp`'s `Put`/`Del` for
 * `LiveView` folding, which never reads `version`.
 */
type OverlayOp =
  | {
      readonly _tag: "Put";
      readonly collection: string;
      readonly id: RowId;
      readonly value: unknown;
    }
  | { readonly _tag: "Del"; readonly collection: string; readonly id: RowId };

/** Narrows an op to the patch's `Clear`, the one variant that names no row. */
/** A row of a collection. */
interface RowRef {
  readonly collection: string;
  readonly id: RowId;
}

// One key for a row of a collection, for maps over rows of several collections.
const rowKey = (collection: string, id: RowId): string => JSON.stringify([collection, id]);

const isClear = (op: PatchOp | OverlayOp): op is Extract<PatchOp, { readonly _tag: "Clear" }> =>
  P.isTagged(op, "Clear");

/**
 * A local-view change. `Patch` carries per-row deltas that drive incremental
 * `LiveView` maintenance: confirmed-row ops from a pull (when the journal was
 * empty, so they equal the materialized-view deltas), the effective values of
 * the rows a pull's rebase can have moved (when it was not), or the ops a
 * mutator's local handler just performed on the optimistic overlay. `Rebuild` is
 * the conservative fallback when the overlay could have shifted in a way we
 * did not track precisely, so observers re-materialize; its `collections`
 * names exactly which collections the shift touched, so an observer of a
 * collection outside the set skips the recompute. `collections` left
 * `undefined` means "any collection" — the global fallback for changes we
 * cannot scope precisely (a `Clear`, an unknown mutator, a handler that threw).
 */
type ViewChange =
  | { readonly _tag: "Patch"; readonly ops: ReadonlyArray<PatchOp | OverlayOp> }
  | { readonly _tag: "Rebuild"; readonly collections?: ReadonlySet<string> };

const ViewChange = Data.taggedEnum<ViewChange>();

/** The global rebuild: `collections` undefined, so every observer re-materializes. */
const REBUILD: ViewChange = { _tag: "Rebuild" };

// What a journaled mutation's local effects are applied onto: the warm
// overlay cache, or the overlay journal from before the append to replay into
// a cold one. Read under `overlayLock`, so the journal is only read when the
// cache is cold.
type OverlayBase =
  | { readonly _tag: "Warm"; readonly view: Map<string, Map<RowId, LocalRow>> }
  | { readonly _tag: "Cold"; readonly journalBefore: ReadonlyArray<Mutation> };

/** A rebuild scoped to `collections`, or the global {@link REBUILD} when none. */
const rebuildFor = (collections: Option.Option<ReadonlySet<string>>): ViewChange =>
  Option.match(collections, {
    onNone: () => REBUILD,
    onSome: (scoped): ViewChange => ({ _tag: "Rebuild", collections: scoped }),
  });

/**
 * One row a mutator's local handler wrote: the value it held before the
 * handler ran (none when it was absent) and the last value the handler put
 * (none when the handler's last write deleted it).
 */
interface TrackedWrite {
  readonly collection: string;
  readonly id: RowId;
  readonly prior: Option.Option<unknown>;
  readonly written: Option.Option<unknown>;
}

/**
 * Whether some subscription on the write's collection admits its row as it
 * was or as written. A window counts by its predicate alone: a row past its
 * `limit` is still covered.
 */
const isWriteCovered = (subsets: ReadonlyArray<Subset.Subset>, write: TrackedWrite): boolean =>
  subsets.some(
    (subset) =>
      subset.collection === write.collection &&
      (Option.exists(write.written, (row) => PredicateModule.test(subset.where, row)) ||
        Option.exists(write.prior, (row) => PredicateModule.test(subset.where, row)))
  );

/** A row's value in a view's collection map before a write, none when absent. */
const priorValue = (rows: ReadonlyMap<RowId, LocalRow>, id: RowId): Option.Option<unknown> =>
  Option.map(Option.fromUndefinedOr(rows.get(id)), (row) => row.value);

/**
 * Most acknowledged-but-unpulled mutations the engine keeps in the overlay.
 * A push acknowledges entries that the next pull reports. The tail
 * never grows past this bound: a push sends only as many mutations as the
 * room left, and a full tail waits for a pull. Nothing releases an
 * entry early.
 */
const UNPULLED_LIMIT = 1024;

/**
 * Whether a `lastMutationIds` watermark covers `mutation`: its client's
 * watermark is at or above the mutation's id.
 */
const isCoveredBy = (
  lastMutationIds: Readonly<Record<string, number>>,
  mutation: Mutation
): boolean => {
  return Option.exists(
    Option.fromUndefinedOr(lastMutationIds[mutation.clientId]),
    (upTo) => mutation.mutationId <= upTo
  );
};

// A windowed subset (limit/cursor) can't fold an aggregate incrementally
// without also tracking window-boundary shifts (a delta outside the window
// can still evict/admit a row at its edge, which a row-level delta alone
// doesn't reveal) — `observeAggregate`/`observeAggregateGrouped` refold the
// page each emission for these. An unwindowed subset
// (the common case: aggregate over everything synced) folds `Patch` ops in
// place instead.
const isWindowed = (subset: Subset.Subset): boolean =>
  subset.limit !== undefined || subset.cursor !== undefined;

/**
 * Sync-loop scheduling knobs. `push`/`pull` stay the primitives; these grow
 * `runSync` into a configurable scheduler driven by `Effect.Schedule` and the
 * transport's `statusChanges` seam. Unset, the loop keeps its baseline
 * triggers (pull on poke, push+pull on reconnect) and pushes every journaled
 * mutation at the end of the tick it was journaled in.
 * Retry/backoff is a separate concern the loop composes with, not embeds.
 */
export interface SyncLoopOptions {
  /**
   * How a journaled mutation reaches the server without an explicit `push`.
   *
   * - Unset (the default): at the end of the tick. Every mutation journaled
   *   in the same tick goes out in one push, so a write is on the wire as
   *   soon as the current tick ends and a burst still travels together.
   *   Mutations journaled while a push is in flight go out together in the
   *   next one.
   * - A duration: debounced, so a burst inside the window coalesces into a
   *   single push that leaves once the window passes with no new mutation.
   * - `false`: no auto-push. A journaled mutation waits for a reconnect, a
   *   poke-driven pull cycle or an explicit `push`, so on an
   *   already-connected client it can sit in the journal indefinitely. For a
   *   host that pushes by hand.
   *
   * A push claims the whole unpushed tail, and `Paced.coalesce` only compacts
   * entries no push has claimed, so with the per-tick default it collapses
   * only calls made in the same tick. `Paced.debounce` and `Paced.throttle`
   * journal at most two entries per window either way.
   */
  readonly pushDebounce?: Duration.Input | false;
  /**
   * Periodic pull as the correctness backstop, so the client converges over
   * pull alone even when no pokes arrive ("pull is the correctness path").
   * Unset, convergence depends entirely on pokes arriving — if the poke
   * stream drops or never connects, nothing else notices until a reconnect
   * or an explicit `pull`.
   */
  readonly pullInterval?: Duration.Input;
}

/**
 * Retry/backoff policies for the sync loop's network legs. The scheduler
 * decides *when* to attempt; these `Schedule`s decide *how* an attempt
 * survives transient failure — kept orthogonal to avoid double-retry. Only a
 * `TransportError` and a `SyncRejectedError` whose `reason` is `Unavailable`
 * are retried; any other refusal, and `StoreError`/`MutatorError`, are not
 * transient and propagate to the failure surface immediately. Unset legs use
 * {@link defaultRetryPolicy}.
 */
export interface RetryOptions {
  readonly push?: Schedule.Schedule<unknown>;
  readonly pull?: Schedule.Schedule<unknown>;
  /** Re-establishment policy for a failed poke stream. */
  readonly pokes?: Schedule.Schedule<unknown>;
}

/**
 * Default backoff: exponential from 1s (factor 2), the delay capped at 30s,
 * bounded to 5 retries — mirroring TanStack Query's 1s→30s policy. No jitter,
 * so it composes predictably; add `Schedule.jittered` to taste.
 */
export const defaultRetryPolicy: Schedule.Schedule<unknown> = Schedule.max([
  Schedule.min([
    Schedule.exponential(Duration.seconds(1), 2),
    Schedule.spaced(Duration.seconds(30)),
  ]),
  Schedule.recurs(5),
]);

/**
 * What {@link ClientEngine.reset} did — an identity change is not a silent
 * operation, so the caller is told which branch of the boundary's transition
 * rule ran and what it moved.
 */
export interface ResetOutcome {
  /** The branch {@link Identity.transitionOf} chose. */
  readonly transition: Identity.Transition;
  /** The superseded fingerprint the journal was quarantined under, on a `Reset`. */
  readonly quarantinedUnder?: Identity.Fingerprint;
  /** How many unpushed entries moved into that quarantine. */
  readonly quarantined: number;
  /** How many entries the adopted identity's own quarantine released back into the journal. */
  readonly released: number;
}

/** How many terminal sync failures {@link ClientEngine.recentSyncFailures} keeps. */
export const RECENT_SYNC_FAILURES = 50;

/** A terminal sync failure surfaced after the retry policy was exhausted. */
export interface SyncFailure {
  readonly operation: "push" | "pull" | "pokes";
  readonly error: TransportError | SyncRejectedError | StoreError | MutatorError;
}

/**
 * Options for {@link make}: the client and group ids, the mutator registry, and sync-loop tuning.
 */
export interface ClientEngineOptions {
  readonly clientId: string;
  readonly clientGroupId: ClientGroupId;
  readonly mutators: MutatorRegistry;
  /** Named queries: client-side subset factories for local rendering. */
  readonly queries?: Query.QueryRegistry;
  /** Sync-loop scheduling (push-on-mutate debounce, interval pull). */
  readonly syncLoop?: SyncLoopOptions;
  /** Retry/backoff policies for push, pull, and the poke stream. */
  readonly retry?: RetryOptions;
  /**
   * Capacity of the bounded change hub. A stalled observer cannot make
   * the hub grow without limit: at capacity the hub drops the newest
   * view-changes, and the consumer collapses the resulting seq gap into a
   * lossless `Rebuild` (see {@link make}). Defaults to
   * {@link DEFAULT_CHANGE_HUB_CAPACITY}.
   */
  readonly changeHubCapacity?: number;
  /**
   * Most acknowledged-but-unpulled mutations the overlay keeps. Defaults to 1024. The bound holds
   * strictly: no entry is released early. A push that takes the tail to half this bound starts a pull
   * ahead of the bound, so a healthy transport never has to wait, with or without pokes. A push
   * larger than half the bound goes in chunks of half the bound, with a pull between them, and a
   * chunk never takes the tail past the bound. A tail that is at or above the bound (for example one
   * persisted under a lowered bound) makes a push pull first; if that pull fails, the push fails and the
   * journal stays. An internal seam: a test lowers it to reach the bound with a few mutations. Must be a
   * positive integer; any other value is a defect when the engine is made.
   */
  readonly unpulledLimit?: number;
  /**
   * This build's schema version, sent on every push and pull request. The
   * server's acceptor may reject an unsupported version; omit it for today's
   * version-less behaviour.
   */
  readonly schemaVersion?: string;
  /**
   * Invoked when the server rejects this build's `schemaVersion`
   * (`VersionNotSupportedError`) — the app's cue to prompt an update. It can run while a pull holds the
   * pull lock, so it must not await `engine.push` or `engine.pull`: a pull between chunks waits on
   * that lock, and the callback would wait on the push. Fired **exactly once per occurrence**: a latch
   * dedupes a retry storm / repeated pulls so an ongoing rejection refires it only after the next request
   * succeeds. The pending journal is retained across the rejection (a version
   * rejection is a transport-level "your build is obsolete", not a per-mutation
   * verdict), so intents survive an eventual update. Also emitted as an
   * `UpdateNeeded` engine event.
   */
  readonly onUpdateNeeded?: (info: {
    readonly schemaVersion?: string;
    readonly message: string;
  }) => Effect.Effect<void>;
  /**
   * Declared secondary-index fields per collection: `eq`/`In`/
   * range predicates on these fields resolve via an in-memory index instead
   * of a full scan (`Client.make` derives this from the Node/Collection
   * registry's `indexes`). Unset means no declared indexes.
   */
  readonly indexes?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * Auto-discover indexable fields from registered subsets' predicates (the
   * top-level `eq`/`In`/range conjuncts' fields) and index them, in addition
   * to any declared `indexes` — TanStack DB's `autoIndex: "eager"`. Defaults
   * to `false`: zero-config behaviour is identical to no indexing.
   */
  readonly autoIndex?: boolean;
  /**
   * Retention for terminal (acknowledged/rejected) entries in {@link
   * ClientEngine.mutationStates}. Unset uses {@link
   * MutationState.DEFAULT_MAX_TERMINAL}.
   */
  readonly mutationStateRetention?: MutationState.RetentionOptions;
  /**
   * Whether each optimistic mutate rehearses its handler to check it is
   * replayable, reporting a `HandlerNotReplayable` problem when it mutates its
   * args or writes differently on a second run. `"always"` (the default) runs
   * every handler twice per mutate; `"never"` runs it once, for an app with
   * heavy handlers that has already checked them. The check only reports.
   */
  readonly checkReplayable?: "always" | "never";
}

/**
 * Default bound for the change hub. Large enough that no realistic burst of
 * mutations/pulls fills it under normal consumption, so behaviour is identical
 * to the old unbounded hub until an observer genuinely stalls.
 */
const DEFAULT_CHANGE_HUB_CAPACITY = 1024;

/**
 * A {@link ViewChange} tagged with a monotonic sequence number. The consumer
 * tracks the last seq it saw; a non-contiguous seq means the bounded hub
 * dropped one or more changes, which it collapses into a full `Rebuild`.
 */
interface SeqChange {
  readonly seq: number;
  readonly change: ViewChange;
}

/**
 * The built secondary indexes and the counters that guard installing one. Immutable:
 * every change makes a new value, so a build can compare the value it started from against the
 * current one inside a single `Ref.modify`.
 */
interface IndexState {
  /** The built index per collection; absent means not built yet (or nothing to index). */
  readonly built: ReadonlyMap<string, Index.CollectionIndex>;
  /**
   * Per collection, bumped by every confirmed-row write to it (built or not) and by a field-set
   * change, which makes any index built against the old set stale.
   */
  readonly generations: ReadonlyMap<string, number>;
  /** Bumped by a `Clear`, which touches every collection. */
  readonly clears: number;
}

/**
 * Whether no confirmed-row write or field-set change touching `collection` happened between two
 * states, so an index built from rows read in `from` is still current in `to`.
 */
const indexUnchangedFor = (collection: string, from: IndexState, to: IndexState): boolean =>
  from.clears === to.clears &&
  (from.generations.get(collection) ?? 0) === (to.generations.get(collection) ?? 0);

/** Attempts an index build gets when confirmed-row writes keep racing it; then it full-scans. */
const MAX_INDEX_BUILD_ATTEMPTS = 3;

/**
 * The re-read each running engine built over a store has registered, keyed by the store object. A
 * direct store write (`Hydration.hydrate`) runs them through {@link resyncAttachedEngines}.
 */
const liveEngines = new WeakMap<ClientStore, Set<Effect.Effect<void>>>();

/**
 * Tell every running {@link ClientEngine} built over `store` that the store was written directly
 * (`Hydration.hydrate`): each drops its built indexes and materialized view and reveals the
 * result. A store with no running engine is a no-op. Without this a direct write leaves an
 * engine's built indexes and view showing the old rows.
 */
export const resyncAttachedEngines = (store: ClientStore): Effect.Effect<void> =>
  // Read the attached set when the effect runs, not when it is built: a caller
  // that builds this before its writes (`Effect.ensuring`) must still reach an
  // engine attached during them.
  Effect.suspend(() =>
    Effect.forEach([...(liveEngines.get(store) ?? [])], (resync) => resync, {
      concurrency: 1,
      discard: true,
    })
  );

/** One row of a fallthrough read (ADR-0025). */
export type ReadRow = ReadResponse["rows"][number];

const NOTHING_RESTORED: ReadonlySet<string> = new Set();

/** The pull counters {@link ClientEngine.pullCounts} reports. */
export interface PullCounts {
  /** The number of the last pull to start; a pull is numbered as it takes the pull lock. */
  readonly started: number;
  /** The number of the last pull applied to the replica. */
  readonly applied: number;
  /**
   * The windows (by `Subset.hash`) that the pull the stored cookie came from sent, read from the
   * store: a window among them is pulled as of that cookie, as it would be between two pulls of a
   * running engine (ADR-0029 amendment). Empty once a pull has started here, since that pull
   * need not send them and its patch may drop their rows, and empty after the cookie is cleared.
   */
  readonly restored: ReadonlySet<string>;
}

/**
 * The client-side engine: the journal, the materialized view (confirmed rows plus the optimistic
 * overlay), subscriptions and the push/pull sync loop. Apps reach it through a `Client`.
 */
export interface ClientEngine {
  /**
   * Run a mutator optimistically and journal it for push. Args are
   * validated against the mutator's schema and journaled in encoded
   * (wire/persistence) form; handlers always receive decoded args.
   */
  readonly mutate: (
    mutator: string,
    args: unknown
  ) => Effect.Effect<void, MutatorError | StoreError>;
  /**
   * Run a mutator whose args are already in encoded (wire) form — the
   * entry point for remote surfaces (mirrors, devtools) forwarding
   * mutations over a carrier. Args are validated by decoding.
   */
  readonly mutateEncoded: (
    mutator: string,
    args: unknown
  ) => Effect.Effect<void, MutatorError | StoreError>;
  /**
   * Like {@link mutate}, but returns a {@link MutationHandle} whose
   * `acknowledged` effect resolves with the mutation's authoritative outcome
   * (applied or permanently rejected). Validates and journals identically to
   * `mutate`; the returned handle lets a caller await the backend's verdict.
   */
  readonly mutateWithAck: (
    mutator: string,
    args: unknown
  ) => Effect.Effect<MutationHandle, MutatorError | StoreError>;
  /**
   * The client half of an enhanced form submit (ADR-0030 §4): apply the
   * mutator's local handler to the overlay under the form client's id,
   * **without journaling it**, because the form action is its delivery and a
   * push would apply it twice. Settle the returned {@link FormSubmission} on
   * the action's receipt. The optimistic effect is released by the pull that
   * covers the form client, never by the receipt itself.
   *
   * The entry holds a place in the unpulled tail's bound from the start, so
   * an acknowledgement never takes the tail past it. When the tail has no
   * room, the entry is overlaid without one, and an acknowledgement drops it
   * instead of parking it; the pull it signals then shows the confirmed rows.
   * The entry lives in memory only: a reload before the receipt loses it, and
   * the next pull shows the server's state.
   */
  readonly beginFormMutation: (
    form: FormClient,
    mutator: string,
    args: unknown
  ) => Effect.Effect<FormSubmission, MutatorError | StoreError>;
  /**
   * {@link beginFormMutation} for args already in encoded (wire) form, as a
   * mirror forwards them: validated by decoding against the Mutation's
   * args schema, the counterpart of {@link mutateEncoded}.
   */
  readonly beginFormMutationEncoded: ClientEngine["beginFormMutation"];
  /**
   * Mutation lifecycle events: a `journaled` event for every journaled
   * mutation, then `acknowledged` or `rejected` once the backend settles it.
   * The first outcome the client observes is the one emitted: a settled
   * mutation emits no further settle event.
   */
  readonly mutationEvents: Stream.Stream<MutationEvent>;
  /**
   * A keyed, reactive mutation-state map — TanStack Query's
   * `useMutationState` analogue: every journaled mutation's current lifecycle
   * state (`pending` → `acknowledged` | `rejected`), keyed by `mutationId`.
   * Seeded from the journal at boot (so a reload shows pending intents) and
   * folded forward as mutations are journaled and settled, regardless of
   * whether they were journaled via `mutate`, `mutateEncoded`, or
   * `mutateWithAck`. Emits the current map immediately, then on every change
   * ({@link SubscriptionRef.changes} semantics). Terminal entries are
   * retained only up to `mutationStateRetention` — the journal, not this map,
   * is the durable source of truth for pending mutations.
   */
  readonly mutationStates: Stream.Stream<MutationState.MutationStateMap>;
  /**
   * The unified sync-lifecycle event stream: mutation, push, pull, poke,
   * and view-rebuild events from one hub. {@link mutationEvents} is a filtered
   * projection of this stream. Consumed read-only by `EngineIntrospection`.
   */
  readonly engineEvents: Stream.Stream<EngineEvent>;
  /**
   * Subscribe, in the caller's scope, to every change the engine reveals to
   * its readers, once each, after it is revealed: a pull, a rebase, an
   * optimistic write or its reversal ({@link RevealedChange}). The returned
   * stream holds every change revealed after this effect completes, however
   * late it is run, until the scope closes; it is unbounded, so a reader that
   * falls behind holds every change until it catches up.
   * `ReplicaReactivity` publishes these to `effect/reactivity`.
   */
  readonly revealedChanges: Effect.Effect<Stream.Stream<RevealedChange>, never, Scope.Scope>;
  /**
   * A read-only snapshot of the engine's active subsets — the raw subscriptions
   * plus every named subscription resolved through its local subset factory.
   * The introspection seam (`Introspection.ts`); does not touch private state
   * from outside.
   */
  readonly activeSubscriptions: Effect.Effect<ReadonlyArray<Subset.Subset>>;
  /** Register/replace the engine's subscriptions (synced on next pull). */
  readonly subscribe: (subset: Subset.Subset) => Effect.Effect<void>;
  readonly unsubscribe: (subset: Subset.Subset) => Effect.Effect<void>;
  /**
   * Seed the local view with confirmed rows before any transport call, so
   * observers render them synchronously (the hydration path — pair with
   * `Hydration.hydrate` for a full store, or use `seed` for a targeted warm-up).
   * Writes the rows via the store and publishes one change scoped to exactly the
   * seeded collections.
   *
   * The `version`s must be genuine backend versions for CVR diffing to converge
   * cheaply on the next pull; self-invented versions are safe but degrade to the
   * reset path (the server sends a `Clear` + full puts). See `Hydration.ts`.
   */
  readonly seed: (
    rows: ReadonlyArray<{
      readonly collection: string;
      readonly id: RowId;
      readonly version: RowVersion;
      readonly value: unknown;
    }>
  ) => Effect.Effect<void, StoreError>;
  /**
   * Drop every confirmed row, then the materialized view and the built indexes with them, and
   * reveal the empty state (devtools' `clearStore`). The journal, cookie and subscriptions are
   * untouched. Use this rather than `ClientStore.clearRows` on a running engine: a direct store
   * write leaves the view and indexes showing the cleared rows.
   */
  readonly clearRows: Effect.Effect<void, StoreError>;
  /**
   * Prefetch a subset: `subscribe` to it, and if it currently yields no local
   * rows, `pull` once so the rows are present before the caller proceeds.
   * Concurrent calls for the same subset dedupe — at most one pull runs per
   * `Subset.hash` in flight — so a burst of renders that all need the same data
   * triggers a single network round-trip.
   */
  readonly ensureSubset: (
    subset: Subset.Subset
  ) => Effect.Effect<
    void,
    TransportError | SyncRejectedError | StoreError | MutatorError | VersionNotSupportedError
  >;
  /**
   * Subscribe a named query (Query.ts): the server resolves it to the
   * authoritative subset it syncs; the client renders it locally with its own
   * subset factory. Synced on the next pull.
   */
  readonly subscribeQuery: (name: string, args: unknown) => Effect.Effect<void, QueryError>;
  readonly unsubscribeQuery: (name: string, args: unknown) => Effect.Effect<void, QueryError>;
  /**
   * Query a named query's local result (confirmed + overlay). An `exists`
   * filter in its local subset is resolved against the local rows it tests,
   * which every pull asks for beside the subscription, so the answer matches
   * the server's once they are pulled; before then it can miss rows, never
   * add them.
   */
  readonly queryNamed: (
    name: string,
    args: unknown
  ) => Effect.Effect<ReadonlyArray<LocalRow>, StoreError | MutatorError | QueryError>;
  /** Live named query: re-emits on every local change, with `exists` resolved as {@link queryNamed} does. */
  readonly observeNamed: (
    name: string,
    args: unknown
  ) => Stream.Stream<ReadonlyArray<LocalRow>, StoreError | MutatorError | QueryError>;
  /**
   * Query the current local view (confirmed + overlay). A
   * {@link Subset.TypedSubset} refines the rows to its row type; a plain
   * `Subset` keeps returning untyped {@link LocalRow}s.
   */
  readonly query: {
    <A>(
      subset: Subset.TypedSubset<A>
    ): Effect.Effect<ReadonlyArray<TypedRow<A>>, StoreError | MutatorError>;
    (subset: Subset.Subset): Effect.Effect<ReadonlyArray<LocalRow>, StoreError | MutatorError>;
  };
  /**
   * Live query: emits the result now and after every local change. With a
   * {@link ObserveOptions.select} it emits the projection instead, re-emitting
   * only when the projected value changes. A {@link Subset.TypedSubset} refines
   * the row type; a plain `Subset` keeps returning untyped {@link LocalRow}s.
   */
  readonly observe: {
    <A, B>(
      subset: Subset.TypedSubset<A>,
      options: ObserveOptions<TypedRow<A>, B>
    ): Stream.Stream<B, StoreError | MutatorError>;
    <B>(
      subset: Subset.Subset,
      options: ObserveOptions<LocalRow, B>
    ): Stream.Stream<B, StoreError | MutatorError>;
    <A>(
      subset: Subset.TypedSubset<A>
    ): Stream.Stream<ReadonlyArray<TypedRow<A>>, StoreError | MutatorError>;
    (subset: Subset.Subset): Stream.Stream<ReadonlyArray<LocalRow>, StoreError | MutatorError>;
  };
  /**
   * Reactive window retargeting: like {@link observe}, but returns a
   * {@link WindowObservation} whose `retarget` widens/advances the SAME open
   * observation's `limit`/`cursor` — reusing `LiveView`'s maintained order
   * instead of requiring a fresh `observe(widerSubset)` (a re-subscribe and a
   * rebuild from scratch). The Svelte `useConnection` "load more" paging hook
   * is the reference consumer. Scoped: the underlying change-hub subscription
   * is released (and `retarget` becomes inert) when the scope closes — pair
   * with `Effect.scoped` or a long-lived component scope, the same as
   * {@link runSync}.
   */
  readonly observeWindow: (
    subset: Subset.Subset
  ) => Effect.Effect<WindowObservation, StoreError | MutatorError, Scope.Scope>;
  /**
   * Row-level deltas of a subset's live window: `enter`/`exit` mark
   * predicate/limit-boundary crossings, `update` a same-membership value
   * change, `move` a same-membership/same-value position change (by stable
   * position keys) — batched per view-step (one array per
   * {@link ViewChange} application, mirroring `observe`'s one-page-per-step).
   * A confirmed-row pull `Patch` and a plain local mutation (the engine tracks
   * a mutator's local handler directly onto the cached overlay and publishes
   * exactly what it did) both diff precisely; `Rebuild`/seq-gap collapse — a
   * pull racing a still-pending mutation, an unknown mutator, a `Clear` —
   * emit a `reset` marker + fresh `enter`s instead of a diff, since the
   * overlay could have shifted any row (the same conservative fallback
   * `observe`'s page already takes). `LiveView.put`/`del` already decide
   * predicate/window membership per row; this surfaces that decision instead
   * of discarding it and rescanning two pages.
   *
   * `enter`/`update`/`move` carry the row's stable `position` (a
   * `LiveView.PositionedRow`'s `FractionalIndex` key): a row repositioned by
   * a neighbor's insert/delete without its own value changing is no longer
   * indistinguishable from "unchanged" — it emits `move` with its new and
   * previous position, so a keyed-list consumer re-sorts without diffing
   * pages (`docs/observing-row-changes.md`).
   */
  readonly observeChanges: {
    <A>(
      subset: Subset.TypedSubset<A>,
      options?: ObserveChangesOptions
    ): Stream.Stream<ReadonlyArray<RowChange.RowChange<TypedRow<A>>>, StoreError | MutatorError>;
    (
      subset: Subset.Subset,
      options?: ObserveChangesOptions
    ): Stream.Stream<ReadonlyArray<RowChange.RowChange<LocalRow>>, StoreError | MutatorError>;
  };
  /**
   * One-shot aggregate over the current local view (confirmed + overlay):
   * `query` the subset, then fold it with {@link Aggregate.compute}.
   *
   * Local tier only — the aggregate sees exactly the rows this client has
   * synced (a subset's window included); a server-evaluated tier that folds
   * the whole collection is explicit future work.
   */
  readonly queryAggregate: (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate
  ) => Effect.Effect<Aggregate.AggregateValue, StoreError | MutatorError>;
  /** One-shot grouped aggregate over the current local view (see {@link queryAggregate}). */
  readonly queryAggregateGrouped: (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate,
    groupBy: string
  ) => Effect.Effect<Record<string, Aggregate.AggregateValue>, StoreError | MutatorError>;
  /**
   * Live aggregate over a subset: emits now and after every local change.
   * For an unwindowed subset (no `limit`/`cursor`, the common case), the fold
   * is maintained incrementally from `Patch` row deltas rather than re-scanned;
   * a windowed subset, or a change too large to diff (`Rebuild`),
   * refolds the subset from scratch. Deduped — a change that leaves the
   * aggregate value unchanged does not re-emit. Local tier only, as
   * {@link queryAggregate}.
   */
  readonly observeAggregate: (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate
  ) => Stream.Stream<Aggregate.AggregateValue, StoreError | MutatorError>;
  /** Live grouped aggregate; deduped by structural equality of the record (see {@link observeAggregate}). */
  readonly observeAggregateGrouped: (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate,
    groupBy: string
  ) => Stream.Stream<Record<string, Aggregate.AggregateValue>, StoreError | MutatorError>;
  /**
   * Push pending mutations now. The journal goes out in chunks of at most half the unpulled bound, with
   * a pull before each chunk after the first, so an oversized journal does not take the
   * acknowledged tail past the bound on a healthy transport. One rule covers every stop: when a pull
   * between chunks fails or is refused, the push fails with a transient `TransportError` (a version
   * rejection by that pull included), and the unsent mutations stay journaled for the next push. A chunk
   * that fails stops the push the same way. Overlapping calls share the bound: each chunk reserves its room
   * before it is sent, so the tail stays within the bound across concurrent calls too. Do not await `pull`
   * or `push` inside `onUpdateNeeded`: a refused pull runs the callback under the pull lock, so an awaited
   * pull, or a push that has to pull first, waits on itself. Fails with
   * `VersionNotSupportedError` when the server rejects this build's `schemaVersion` — the journal
   * is retained, and `onUpdateNeeded` fires (deduped) as a side effect.
   */
  readonly push: Effect.Effect<
    void,
    TransportError | SyncRejectedError | StoreError | VersionNotSupportedError
  >;
  /**
   * Compact the unpushed tail of the journal (pacing strategies:
   * debounce/throttle/coalesce drop a superseded entry) and **renumber the
   * survivors so the client's mutation ids stay contiguous**: the
   * backends reject an id gap (ADR-0008), so a bare drop would leave the
   * journal undrainable. The survivors take consecutive ids, in order,
   * continuing from the last entry that may already have been sent (or from
   * the first pending id), and the id counter is rewound to match.
   *
   * Only ever touches entries no push has claimed: it does nothing while a
   * push is in flight, and never drops or renumbers an entry at or below the
   * store's sent watermark (every id any push attempt, successful or not,
   * has included). An entry a push may have sent keeps its id forever — the
   * hard boundary of ADR-0008's exactly-once contract. It is skipped rather
   * than waited for: a caller that cannot compact just leaves one extra,
   * still-contiguous entry that the push delivers.
   *
   * Runs under the journal lock, so it is atomic with respect to `mutate`
   * (an id being allocated is never renumbered under it) and to a push's
   * claim of the pending set. Returns what it did: the `dropped` ids and the
   * `renumbered` `{ from, to }` moves. A caller holding ids for entries it
   * did not drop must apply the moves (`Paced` does) — an id it kept may now
   * name a different entry. `mutateWithAck` deferreds and `mutationStates`
   * follow the moves automatically; a dropped entry's deferred is
   * interrupted.
   */
  readonly dropIfPending: (
    mutationIds: ReadonlyArray<number>
  ) => Effect.Effect<CompactionResult, StoreError>;
  /**
   * Adopt an identity, applying the boundary's transition rule
   * (CONTEXT.md "Identity boundary") — the same rule the store applies on
   * open, so boot and runtime cannot disagree:
   *
   * - **Unchanged** — the same principal; the replica is untouched.
   * - **Upgrade** — {@link Identity.anonymous} → signed in: the warm replica,
   *   its subscriptions and its journal all survive. Public rows are a subset
   *   of what the new identity may read.
   * - **Reset** — every other change, sign-out included. Unpushed journal
   *   entries are quarantined under the **superseded** fingerprint; confirmed
   *   rows, the pull cookie, and every registered subscription are dropped.
   *
   * A quarantine already held under the adopted fingerprint is released back
   * into the journal on every transition, `Unchanged` included: re-signing in
   * is what makes that identity's own unpushed writes pushable again. No
   * transition ever *discards* a quarantine — see
   * {@link ClientEngine.discardQuarantine}.
   *
   * Does not wait for an in-flight push. Quarantining preserves mutation ids
   * exactly, so an entry that was already on the wire is at worst
   * acknowledged and skipped by the backend's exactly-once ledger when it is
   * released, never applied twice.
   */
  readonly reset: (identity: Identity.Fingerprint) => Effect.Effect<ResetOutcome, StoreError>;
  /** The fingerprint this replica is stamped with, if any (see {@link reset}). */
  readonly identity: Effect.Effect<Identity.Fingerprint | undefined, StoreError>;
  /** Fingerprints currently holding quarantined write intents. */
  readonly quarantines: Effect.Effect<ReadonlyArray<Identity.Fingerprint>, StoreError>;
  /** The entries quarantined under a fingerprint, in causal order. */
  readonly quarantinedMutations: (
    identity: Identity.Fingerprint
  ) => Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /**
   * Destroy a quarantine. The **only** path that discards a superseded
   * identity's unpushed write intents, and deliberately an explicit call —
   * no reset and no boot triggers it. Holding a departed user's intents on
   * the device indefinitely is the deliberate trade the quarantine makes, so
   * an app that needs them gone has to say so.
   */
  readonly discardQuarantine: (identity: Identity.Fingerprint) => Effect.Effect<void, StoreError>;
  /**
   * Pull a patch now and rebase. Fails with `VersionNotSupportedError` when the
   * server rejects this build's `schemaVersion`; see {@link push}.
   *
   * Pulls run one at a time. A call made while a pull is in flight waits for it,
   * and resolves once a pull that started after the call has been applied, so
   * the rows and cookie it sees are never older than when it was made. A call
   * whose own pull fails fails with that error, and a call queued behind it then
   * pulls for itself.
   */
  readonly pull: Effect.Effect<
    void,
    TransportError | SyncRejectedError | StoreError | MutatorError | VersionNotSupportedError
  >;
  /**
   * The pull counters, read-only: `started` numbers the pulls that have
   * begun, `applied` the last pull whose rows and cookie are in the replica. A
   * registration made when `started` reads `n` is pulled once `applied`
   * exceeds `n`: a pull already in flight at that moment may predate it. A
   * window made before any pull has started is pulled at once when it is
   * among `restored`, the windows the stored cookie's pull sent.
   */
  readonly pullCounts: Effect.Effect<PullCounts>;
  /**
   * Run `body` with pulls held: under the pull lock, so no pull is in
   * flight while it runs and none starts until it ends, given the pull
   * counters as they stand. It is how a direct store write that must not race
   * a pull is serialised against the engine's pulls (`Hydration.hydrateUnpulled`):
   * `counts.started` is `0` exactly when no pull has begun since the
   * engine was built.
   *
   * `body` must not await {@link pull}, or anything that waits on one: the lock
   * is not re-entrant, so that call would wait for `body` forever.
   */
  readonly withPullsHeld: <A, E, R>(
    body: (counts: PullCounts) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>;
  /**
   * A subset's **total** as the last applied pull reported it: how many
   * rows the server's subset matches under its auth filter, whatever the
   * window, so a windowed subscription's total is the collection's and not the
   * window's. Found by the subscription with the same collection and the same
   * conjunct set (`Coverage.sameConjuncts`), so order, `limit` and `cursor`
   * play no part. `undefined` when the last pull carried no total for such a
   * subscription: the server's backend cannot count, the pull middleware
   * changed the subscription list, no pull has applied since the engine
   * started, or an identity reset cleared them. Kept in memory only, like the
   * pull marks of ADR-0029 amendment.
   */
  readonly totalOf: (subset: Subset.Subset) => Effect.Effect<number | undefined>;
  /**
   * Point-in-time fallthrough read over the transport (ADR-0025): the
   * server evaluates the subsets under its auth filters, with no CVR
   * involvement; results are returned to the caller and **never** written
   * to the local store. Present only when the transport offers `read`. Reads made in
   * the same tick are sent as one read, and each caller gets the rows its own would
   * have returned; a failed read fails each of its callers.
   */
  readonly readThrough?: (
    subsets: ReadonlyArray<Subset.Subset>
  ) => Effect.Effect<
    ReadonlyArray<ReadRow>,
    TransportError | SyncRejectedError | VersionNotSupportedError
  >;
  /**
   * Run the sync loop: pull on poke; push+pull on reconnect. The loop's legs
   * are forked into the given scope and run until it closes. It never fails:
   * a leg's typed failures are retried by its policy and then surfaced
   * ({@link syncFailures}); a leg that dies is logged at `Error` with its
   * cause and reported to any installed `ErrorReporter`.
   */
  readonly runSync: Effect.Effect<void, never, Scope.Scope>;
  /**
   * Terminal sync failures surfaced after the retry policy is exhausted — so
   * bindings can show a "sync degraded" state. Also counted in
   * `Telemetry.syncFailuresTotal`.
   */
  readonly syncFailures: Stream.Stream<SyncFailure>;
  /**
   * The most recent terminal sync failures, oldest first: the last
   * {@link RECENT_SYNC_FAILURES} that {@link syncFailures} surfaced since the
   * engine started. A point-in-time read, for introspection over a boundary
   * that cannot follow the live stream (`Introspection`).
   */
  readonly recentSyncFailures: Effect.Effect<ReadonlyArray<SyncFailure>>;
}

/**
 * The {@link ClientEngine} service, for integrations that take the engine from context
 * (`JsonApiSync.start`).
 */
export const ClientEngine = Context.Service<ClientEngine>("@thomasfosterau/legation/ClientEngine");

// Time an effect and record its wall-clock duration (ms) as the rebase
// histogram — wraps the actual overlay replay (cache misses only).
const timedRebase = Effect.fnUntraced(function* <A, E>(
  effect: Effect.Effect<A, E>
): Effect.fn.Return<A, E> {
  const start = yield* Clock.currentTimeMillis;
  const result = yield* effect;
  const elapsed = (yield* Clock.currentTimeMillis) - start;
  yield* Metric.update(Telemetry.rebaseDurationMs, elapsed);
  return result;
});

// The fields a subset's `where` could narrow via an index: the top-level
// (or top-level-`And`) `Compare`/`In` conjuncts' fields. Used only to
// decide what `autoIndex` should index — never changes evaluation.
const indexableFieldsOf = (where: PredicateModule.Predicate): ReadonlyArray<string> => {
  const conjuncts = P.isTagged(where, "And") ? where.predicates : [where];
  return Arr.flatMap(conjuncts, (conjunct) =>
    // Mirrors `CollectionIndex.conjunctIds`: `IS NOT NULL` never narrows.
    P.isTagged(conjunct, "Compare") ||
    P.isTagged(conjunct, "In") ||
    (P.isTagged(conjunct, "IsNull") && conjunct.negated !== true)
      ? [conjunct.field]
      : []
  );
};

const infoOf = (error: VersionNotSupportedError) => ({
  ...Defined.fields({ schemaVersion: error.schemaVersion }),
  message: error.message,
});

// Retry only transient failures: carrier trouble, and a server whose backend
// was unavailable. A refusal for any other reason, and store and mutator
// errors, would fail the same way again, so they go straight to the failure
// surface.
const isTransient = (error: unknown): boolean =>
  P.isTagged(error, "TransportError") ||
  (error instanceof SyncRejectedError && error.reason === "Unavailable");

const namedKey = (name: string, argsEncoded: unknown) =>
  `${name}:${Hash.canonicalJson(argsEncoded)}`;

// Apply a Patch's deltas for one collection to a LiveView — confirmed-row
// ops from a pull, or optimistic `OverlayOp`s from a mutate; both
// shapes carry the `_tag`/`collection`/`id`/`value` this only reads.
const applyOps = (
  view: LiveView.LiveView,
  collection: string,
  ops: ReadonlyArray<PatchOp | OverlayOp>
): LiveView.LiveView => {
  let next = view;
  for (const op of ops) {
    if (isClear(op) || op.collection !== collection) continue;
    next = P.isTagged(op, "Put")
      ? LiveView.put(next, { id: op.id, value: op.value })
      : LiveView.del(next, op.id);
  }
  return next;
};

// A scoped rebuild that doesn't name the observed collection cannot have
// moved it, so the observer keeps its page (and `changesWith` dedups the
// re-emit). An unscoped rebuild (collections undefined) always recomputes.
const rebuildSkips = (change: ViewChange, collection: string): boolean =>
  P.isTagged(change, "Rebuild") &&
  change.collections !== undefined &&
  !change.collections.has(collection);

// Route a Patch's ops (this subset's collection only) through an
// incremental aggregate state. A Patch's ops are confirmed-row deltas
// from a pull, or optimistic `OverlayOp`s a mutate's local handler just
// performed — both shapes carry the `_tag`/`collection`/`id`/`value`
// this reads. `Put` carries the raw new value — `Aggregate.applyPut`
// re-tests `subset.where` itself to decide insert/update/remove, exactly
// as `applyOps` does for `LiveView` above.
const applyAggregatePatch = (
  state: Aggregate.State,
  agg: Aggregate.Aggregate,
  subset: Subset.Subset,
  ops: ReadonlyArray<PatchOp | OverlayOp>
): Aggregate.State => {
  let next = state;
  for (const op of ops) {
    if (isClear(op) || op.collection !== subset.collection) continue;
    next = P.isTagged(op, "Put")
      ? Aggregate.applyPut(next, agg, subset.where, op.id, op.value)
      : Aggregate.applyDel(next, agg, op.id);
  }
  return next;
};

const applyAggregateGroupedPatch = (
  state: Aggregate.GroupedState,
  agg: Aggregate.Aggregate,
  subset: Subset.Subset,
  groupBy: string,
  ops: ReadonlyArray<PatchOp | OverlayOp>
): Aggregate.GroupedState => {
  let next = state;
  for (const op of ops) {
    if (isClear(op) || op.collection !== subset.collection) continue;
    next = P.isTagged(op, "Put")
      ? Aggregate.applyGroupedPut(next, agg, subset.where, groupBy, op.id, op.value)
      : Aggregate.applyGroupedDel(next, agg, op.id);
  }
  return next;
};

const invalidArgs = (mutator: string) => (cause: unknown) =>
  new MutatorError({ message: `Invalid args for mutator "${mutator}"`, mutator, cause });

const isVersionNotSupported = (error: {
  readonly _tag: string;
}): error is VersionNotSupportedError => P.isTagged(error, "VersionNotSupportedError");

/**
 * Build a {@link ClientEngine} over the `ClientStore` and `ClientTransport` in context; the engine
 * lives as long as the scope.
 */
export const make: (
  options: ClientEngineOptions
) => Effect.Effect<ClientEngine, never, ClientStore | ClientTransport | Scope.Scope> = Effect.fn(
  "legation/ClientEngine.make"
)(function* (options) {
  const unpulledLimit = options.unpulledLimit ?? UNPULLED_LIMIT;
  if (!Number.isInteger(unpulledLimit) || unpulledLimit < 1) {
    return yield* Effect.die(
      new InvalidUnpulledLimit({
        message: `ClientEngine: unpulledLimit must be a positive integer, got ${unpulledLimit}`,
      })
    );
  }
  // The pull-ahead threshold, and the most mutations one push request carries. A push
  // that takes the tail to this many starts a pull ahead of the bound; a push larger than this goes
  // in chunks of this size, with a pull between them.
  const pullAheadAt = Math.ceil(unpulledLimit / 2);
  const store = yield* ClientStore;
  const transport = yield* ClientTransport;
  // Read once, as Effect UI's runtime reads its `MessageLog`: off unless the app provides one.
  const activity = yield* ActivityLog.ActivityLog;
  // The keyed mutation-state map, seeded from the journal so a
  // reload shows pending intents before any push/pull runs. A store read
  // failure here is not fatal to engine construction (mirrors
  // `sampleJournalDepth`'s tolerance elsewhere): the map starts empty and
  // catches up as mutations are journaled.
  const initialPending = yield* store.pendingMutations.pipe(
    Effect.catchTag("StoreError", () => Effect.succeed<ReadonlyArray<Mutation>>([]))
  );
  // Entries journaled by an earlier session may already have been pushed (and
  // a store written before the sent watermark existed has no record of it),
  // so freeze them: paced compaction only ever renumbers entries this
  // session journaled itself.
  yield* freezePending(store).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        "ClientEngine: could not freeze the persisted journal at boot; paced compaction may renumber entries an earlier session pushed",
        { error }
      )
    )
  );
  const mutationStates = yield* SubscriptionRef.make(MutationState.seed(initialPending));
  // Track journal entries the map does not know yet as pending: entries a direct store
  // write appended under this engine, or entries whose boot-time read failed (`initialPending`
  // falls back to none). An entry already tracked keeps its phase. Runs on every reload and on
  // every push claim, so an untracked entry is tracked before the push that sends it can settle it.
  // Each adopted entry announces `MutationJournaled` once, as a local `journal` does, so the
  // outcome that follows it (`MutationAcknowledged` / `MutationRejected`) has its opening event.
  // Callers hold `overlayLock`, so the journal cannot change between the read and the fold. The
  // gate stays a read: `SubscriptionRef.modify` publishes even when nothing moved, so a no-op
  // adoption (the common case on every push) must not reach it.
  const adoptPending = Effect.fnUntraced(function* (
    pending: ReadonlyArray<Mutation>
  ): Effect.fn.Return<void> {
    if (!MutationState.hasUntracked(yield* SubscriptionRef.get(mutationStates), pending)) return;
    const adopted = yield* SubscriptionRef.modify(mutationStates, (map) =>
      MutationState.adopt(map, pending)
    );
    yield* Effect.forEach(adopted, (mutation) => emitEvent(mutation.mutationId, "journaled"), {
      concurrency: 1,
      discard: true,
    });
  });
  // With the identity boundary on, the sync-protocol client identity
  // is scoped to the principal. It has to be: mutation ids are a per-client
  // sequence the backend requires to be contiguous (ADR-0008's exactly-once
  // ledger), so a second principal continuing the first's numbering pushes a
  // gap the backend rejects, and restarting it collides with ids the first
  // already had applied. A derived id gives each principal its own sequence
  // — and gives a returning principal back exactly the sequence they left,
  // so quarantined entries released later are still contiguous under the
  // client that authored them.
  //
  // Derived, not stored, so it survives a reload with no extra durable
  // state; and left exactly as configured when no identity is stamped, so
  // an app that does not use the boundary sees no change at all.
  const clientIdFor = (identity: Option.Option<Identity.Fingerprint>): string =>
    Option.match(identity, {
      onNone: () => options.clientId,
      onSome: (stamped) => `${options.clientId}#${Identity.keySegment(stamped)}`,
    });
  const clientIdRef = yield* Ref.make(
    clientIdFor(
      yield* store.getIdentity.pipe(
        Effect.map(Option.fromUndefinedOr),
        Effect.catchTag("StoreError", () => Effect.succeed(Option.none<Identity.Fingerprint>()))
      )
    )
  );
  const currentClientId: Effect.Effect<string> = Ref.get(clientIdRef);
  // The session's first entry: a devtools server keys the session by its client group.
  yield* Effect.flatMap(currentClientId, (clientId) =>
    ActivityLog.recordTo(activity, () => ({
      _tag: "EngineStarted",
      clientGroupId: options.clientGroupId,
      clientId,
    }))
  );
  const subscriptions = yield* Ref.make<ReadonlyArray<Subset.Subset>>([]);
  // The windows the stored cookie's pull sent (`PullCounts.restored`). Read on start and whenever the
  // store is written directly; a failed read leaves nothing restored, which only costs forwarding.
  const restoredWindows = yield* Ref.make<ReadonlySet<string>>(NOTHING_RESTORED);
  const getPulledWindows = store.getPulledWindows;
  const adoptPulledWindows: Effect.Effect<void> =
    getPulledWindows === undefined
      ? Effect.void
      : getPulledWindows.pipe(
          Effect.flatMap((windows) => Ref.set(restoredWindows, new Set(windows))),
          Effect.catch((error) =>
            Ref.set(restoredWindows, NOTHING_RESTORED).pipe(
              Effect.andThen(
                Effect.logWarning(
                  "ClientEngine: could not read the stored cookie's windows; none count as pulled until a pull lands",
                  { error }
                )
              )
            )
          )
        );
  yield* adoptPulledWindows;
  // The last applied pull's totals, beside the subscriptions it sent.
  const totals = yield* Ref.make<
    ReadonlyArray<{ readonly subset: Subset.Subset; readonly total: number }>
  >([]);
  // In-flight `ensureSubset` pulls, keyed by `Subset.hash`, so concurrent
  // prefetches of the same subset share one pull instead of racing N of them.
  const ensurePulls = yield* Ref.make(
    HashMap.empty<
      string,
      Deferred.Deferred<
        void,
        TransportError | SyncRejectedError | StoreError | MutatorError | VersionNotSupportedError
      >
    >()
  );
  const namedSubs = yield* Ref.make<
    ReadonlyArray<{ readonly name: string; readonly argsEncoded: unknown; readonly key: string }>
  >([]);
  // Bounded, dropping change hub. A stalled observer holds messages in
  // the shared hub; at capacity the hub drops the newest `SeqChange`s rather
  // than growing without limit. Each change carries a monotonic `seq`, so a
  // consumer detects a drop as a seq gap and collapses it into a `Rebuild`
  // that subsumes the dropped `Patch`es — lossless under pressure, identical
  // to the old hub under none (contiguous seqs → same incremental path).
  const changes = yield* Effect.acquireRelease(
    PubSub.dropping<SeqChange>({
      capacity: options.changeHubCapacity ?? DEFAULT_CHANGE_HUB_CAPACITY,
    }),
    (hub) => PubSub.shutdown(hub)
  );
  // Monotonic sequence stamped on every published change. The store mutation
  // a change describes always completes before its seq is assigned here, so
  // "seqRef == R" implies the store reflects every change with seq ≤ R — the
  // invariant the consumer's gap-collapse relies on to skip stale buffered
  // changes after a Rebuild.
  const changeSeq = yield* Ref.make(0);
  // The single unified event hub: every sync-lifecycle event flows
  // through here, and `mutationEvents` is a filtered projection of it.
  // Unbounded: lifecycle events are low-volume, consumer-driven, and lossless (they are
  // observability, not reconstructable via pull).
  const engineEventsHub = yield* Effect.acquireRelease(PubSub.unbounded<EngineEvent>(), (hub) =>
    PubSub.shutdown(hub)
  );
  // Each event is also an activity entry, recorded before it is published so
  // its `seq` is known to what it causes. A push names the mutations it sends.
  const emitEngineEventSeq = (
    event: EngineEvent,
    mutationIds: ReadonlyArray<number> = [],
    clientId?: string
  ): Effect.Effect<Option.Option<number>> =>
    (activity.enabled
      ? Effect.flatMap(Effect.service(Telemetry.CurrentTrigger), (trigger) =>
          ActivityLog.recordTo(activity, () => activityOf(event, trigger, mutationIds, clientId))
        )
      : Effect.succeedNone
    ).pipe(Effect.tap(() => PubSub.publish(engineEventsHub, event)));
  const emitEngineEvent = (event: EngineEvent): Effect.Effect<void> =>
    Effect.asVoid(emitEngineEventSeq(event));
  // A Rebuild change is a view rebuild; carry its scoped collections.
  const viewRebuiltEvent: (change: ViewChange) => Effect.Effect<void> = ViewChange.$match({
    Patch: () => Effect.void,
    Rebuild: ({ collections }) =>
      emitEngineEvent({
        _tag: "ViewRebuilt",
        ...Defined.fields({
          collections: collections !== undefined ? [...collections] : undefined,
        }),
      }),
  });
  // Every revealed change, for `revealedChanges`. Unbounded so no subscriber
  // misses a change; with none subscribed, a publish is dropped at once.
  const revealedHub = yield* Effect.acquireRelease(PubSub.unbounded<RevealedChange>(), (hub) =>
    PubSub.shutdown(hub)
  );
  // A change's rows and collections, computed and published in one
  // synchronous step so the reveal it follows keeps its scheduling.
  const revealedOf: (change: ViewChange) => RevealedChange = ViewChange.$match({
    Patch: ({ ops }): RevealedChange => {
      const rows = Arr.flatMap(ops, (op) =>
        isClear(op) ? [] : [{ collection: op.collection, id: op.id }]
      );
      return { collections: Arr.dedupe(Arr.map(rows, (row) => row.collection)), rows };
    },
    Rebuild: ({ collections }): RevealedChange => ({
      ...Defined.fields({ collections: collections === undefined ? undefined : [...collections] }),
      rows: [],
    }),
  });
  const publishRevealed = (change: ViewChange): Effect.Effect<void> =>
    Effect.suspend(() => {
      const revealed = revealedOf(change);
      if (revealed.collections === undefined || Arr.isReadonlyArrayNonEmpty(revealed.collections)) {
        PubSub.publishUnsafe(revealedHub, revealed);
        return Effect.asVoid(
          ActivityLog.recordTo(activity, () => ({ _tag: "RowsRevealed", ...revealed }))
        );
      }
      return Effect.void;
    });
  const publishChange = (change: ViewChange): Effect.Effect<void> =>
    Ref.updateAndGet(changeSeq, (n) => n + 1).pipe(
      Effect.flatMap((seq) => PubSub.publish(changes, { seq, change })),
      Effect.andThen(viewRebuiltEvent(change)),
      Effect.andThen(publishRevealed(change)),
      Effect.asVoid
    );

  // Fires whenever a mutation is journaled; the sync loop turns it into an
  // auto-push (per tick, or debounced by `syncLoop.pushDebounce`).
  const pushTrigger = yield* Effect.acquireRelease(PubSub.unbounded<void>(), (hub) =>
    PubSub.shutdown(hub)
  );
  const signalPush = Effect.asVoid(PubSub.publish(pushTrigger, undefined));

  // Terminal sync failures (retry exhausted) surfaced to bindings + metrics.
  const failures = yield* Effect.acquireRelease(PubSub.unbounded<SyncFailure>(), (hub) =>
    PubSub.shutdown(hub)
  );
  // The last few, for a point-in-time read (`recentSyncFailures`).
  const recentFailures = yield* Ref.make<ReadonlyArray<SyncFailure>>([]);
  const surfaceFailure = (
    operation: SyncFailure["operation"],
    error: SyncFailure["error"]
  ): Effect.Effect<void> =>
    Metric.update(Telemetry.syncFailuresTotal, 1).pipe(
      Effect.andThen(
        Ref.update(recentFailures, (recent) =>
          [...recent, { operation, error }].slice(-RECENT_SYNC_FAILURES)
        )
      ),
      Effect.andThen(PubSub.publish(failures, { operation, error })),
      Effect.andThen(
        ActivityLog.recordTo(activity, () => ({
          _tag: "SyncFailed",
          operation,
          error: { _tag: error._tag, message: error.message },
        }))
      ),
      Effect.asVoid
    );

  // Per-mutation outcome deferreds registered by `mutateWithAck`, keyed by
  // mutation id. `mutate`/`mutateEncoded` never register one, so their path
  // stays allocation-free.
  const acks = yield* Ref.make(new Map<number, Deferred.Deferred<MutationOutcome>>());
  // Count of `push` calls currently between reading their pending snapshot
  // and settling it (ack/reject) — i.e. mutations that MAY already be in
  // flight to the backend. `dropIfPending` refuses to compact any
  // entry while this is nonzero: a pending id it cannot prove is still
  // untouched by a push is left alone rather than risked (ADR-0008's hard
  // boundary — never mutate or reorder a pushed entry). Retries re-read
  // `pendingMutations` fresh each attempt, so a drop between attempts is
  // always safe; a counter (not a flag) covers overlapping pushes.
  const pushInFlight = yield* Ref.make(0);
  // Emit a mutation-lifecycle event onto the unified hub as its tagged
  // variant; `mutationEvents` projects these four tags back to `phase`s.
  const emitEvent = (
    mutationId: number,
    phase: MutationEvent["phase"],
    reason?: string
  ): Effect.Effect<Option.Option<number>> =>
    currentClientId.pipe(
      Effect.flatMap((clientId) =>
        Match.value(phase).pipe(
          Match.when("journaled", () =>
            emitEngineEventSeq({ _tag: "MutationJournaled", clientId, mutationId })
          ),
          Match.when("acknowledged", () =>
            emitEngineEventSeq({ _tag: "MutationAcknowledged", clientId, mutationId })
          ),
          Match.when("rejected", () =>
            emitEngineEventSeq({
              _tag: "MutationRejected",
              clientId,
              mutationId,
              reason: reason ?? "",
            })
          ),
          Match.when("dropped", () =>
            emitEngineEventSeq({ _tag: "MutationDropped", clientId, mutationId })
          ),
          Match.exhaustive
        )
      )
    );
  // Project the four mutation variants back to the `MutationEvent` shape.
  const toMutationEvent: (event: EngineEvent) => Option.Option<MutationEvent> =
    Match.type<EngineEvent>().pipe(
      Match.withReturnType<Option.Option<MutationEvent>>(),
      Match.tag("MutationJournaled", (e) =>
        Option.some({ clientId: e.clientId, mutationId: e.mutationId, phase: "journaled" })
      ),
      Match.tag("MutationAcknowledged", (e) =>
        Option.some({ clientId: e.clientId, mutationId: e.mutationId, phase: "acknowledged" })
      ),
      Match.tag("MutationRejected", (e) =>
        Option.some({
          clientId: e.clientId,
          mutationId: e.mutationId,
          phase: "rejected",
          reason: e.reason,
        })
      ),
      Match.tag("MutationDropped", (e) =>
        Option.some({ clientId: e.clientId, mutationId: e.mutationId, phase: "dropped" })
      ),
      Match.orElse(() => Option.none())
    );
  // Sample the journal-depth gauge from the current pending count. Called on
  // every append (a new pending mutation), acknowledge (a trim) and paced
  // compaction, so it uses the store's count, which reads no pending bodies,
  //rather than loading the whole journal to take its length.
  const sampleJournalDepth: Effect.Effect<void> = store.pendingCount.pipe(
    Effect.flatMap((count) => Metric.update(Telemetry.journalDepth, count)),
    Effect.ignore
  );
  const forgetAck = (id: number): Effect.Effect<void> =>
    Ref.update(acks, (map) => {
      const next = new Map(map);
      next.delete(id);
      return next;
    });
  // Interrupt any still-pending outcome deferreds on scope close, so a caller
  // awaiting `acknowledged` never hangs and nothing leaks.
  yield* Effect.addFinalizer(() =>
    Ref.get(acks).pipe(
      Effect.flatMap((map) =>
        Effect.forEach([...map.values()], Deferred.interrupt, { concurrency: 1 })
      ),
      Effect.asVoid
    )
  );

  // Shared materialized overlay: `materialize` replays the whole journal, so
  // without a cache K observers of one change cost K full replays. Cache the
  // overlay and invalidate it whenever the journal or confirmed rows shift
  // (append/trim/pull), so one change costs one replay. The semaphore makes
  // the fill single-flight: concurrent observers waiting on the same change
  // recompute once, not once each.
  const overlayCache = yield* Ref.make(Option.none<Map<string, Map<RowId, LocalRow>>>());
  const overlayLock = yield* Semaphore.make(1);
  // Invalidation must serialize with the tracked-write path below:
  // that path holds the permit for its whole read-modify-write of the
  // cache, so an invalidation racing it outside the lock could be clobbered
  // by a stale `Ref.set` once the tracked write finishes. Going through the
  // same semaphore makes "invalidate" and "read cache, mutate, write cache
  // back" mutually exclusive, so whichever runs first is fully visible to
  // the other. Callers inside a block that already holds the permit (the
  // tracked-write path's own failure fallback) must use `Ref.set` directly
  // to avoid deadlocking on the non-reentrant semaphore.
  const invalidateOverlay = Semaphore.withPermit(overlayLock, Ref.set(overlayCache, Option.none()));
  // The rows each materialized overlay's replay wrote (`rowKey`s), keyed by the
  // overlay's map: every row whose effective value can differ from its
  // confirmed one. A pull with pending mutations patches exactly these rows of
  // the overlay before it and the one after it, plus its own patch's rows.
  const overlayWrites = new WeakMap<Map<string, Map<RowId, LocalRow>>, Map<string, RowRef>>();
  const writesOf = (view: Map<string, Map<RowId, LocalRow>>): Map<string, RowRef> => {
    const existing = overlayWrites.get(view);
    if (existing !== undefined) return existing;
    const created = new Map<string, RowRef>();
    overlayWrites.set(view, created);
    return created;
  };

  // The acknowledged-but-unpulled tail (ADR-0008). A push trims the
  // entries the backend applied from the journal, so they are never sent
  // again, but parks them here, oldest first, so the overlay keeps showing
  // their effects until a pull's `lastMutationIds` covers them. That pull's
  // patch carries the effects, and the rebase reveals them in one change.
  // The store holds the tail too, so a restart before the pull that
  // reports it still shows its effects. This is the in-memory copy: seeded
  // from the store at boot, written through under the same lock as every
  // change, and reloaded when the store is written directly. Written only
  // under `overlayLock`, so the tail and the journal read together form one
  // snapshot.
  const bootTail = yield* store.unpulled.pipe(
    Effect.map((entries) => ({ entries, stale: false })),
    Effect.catch((error) =>
      Effect.logWarning(
        "ClientEngine: could not read the unpulled tail at boot; the copy is re-read from the store before its next use",
        { error }
      ).pipe(
        Effect.as<{ readonly entries: ReadonlyArray<Mutation>; readonly stale: boolean }>({
          entries: [],
          stale: true,
        })
      )
    )
  );
  const unpulled = yield* Ref.make<ReadonlyArray<Mutation>>(bootTail.entries);
  // Enhanced form submissions awaiting their action's receipt (ADR-0030
  // §4): overlaid, never journaled. Written only under `overlayLock`.
  const formsInFlight = yield* Ref.make<ReadonlyArray<Mutation>>([]);
  // Set while the copy may differ from the store: its boot read failed, or a reload did. The
  // next reader under `overlayLock` re-reads the store first, so a failed read cannot leave the
  // copy empty for good.
  const unpulledStale = yield* Ref.make(bootTail.stale);
  // The tail as the store holds it, for a caller that holds `overlayLock`.
  const tailLocked = Effect.fnUntraced(function* (): Effect.fn.Return<
    ReadonlyArray<Mutation>,
    StoreError
  > {
    if (yield* Ref.get(unpulledStale)) {
      yield* Ref.set(unpulled, yield* store.unpulled);
      yield* Ref.set(unpulledStale, false);
      yield* Ref.set(overlayCache, Option.none());
    }
    return yield* Ref.get(unpulled);
  });
  // The journal the overlay replays: the unpulled tail, the enhanced form
  // submissions awaiting their receipt, then the pending
  // journal. The caller holds `overlayLock`.
  const overlayJournalLocked = Effect.fnUntraced(function* (): Effect.fn.Return<
    ReadonlyArray<Mutation>,
    StoreError
  > {
    const tail = yield* tailLocked();
    const forms = yield* Ref.get(formsInFlight);
    return [...tail, ...forms, ...(yield* store.pendingMutations)];
  });
  // The same snapshot, for a caller that does not already hold the lock.
  const overlayJournal = Semaphore.withPermit(overlayLock, overlayJournalLocked());

  // Ensure `view` holds a live, mutable map for `collection`, seeding it
  // lazily from confirmed rows the first time it's touched. Shared by
  // `computeOverlay` (fresh materialization, replayed sequentially so no
  // collection is seeded twice) and the tracked-write path (incremental
  // mutation onto the persisted cache) — both agree on what "the
  // collection's rows" means, and once a collection is seeded into a
  // cache-backed `view` it stays seeded across calls.
  const ensureCollectionMap = Effect.fnUntraced(function* (
    view: Map<string, Map<RowId, LocalRow>>,
    collection: string
  ): Effect.fn.Return<Map<RowId, LocalRow>, StoreError> {
    const existing = view.get(collection);
    if (existing !== undefined) return existing;
    const created = new Map<RowId, LocalRow>(
      Arr.map(
        yield* store.listRows(collection),
        (row) => [row.id, { id: row.id, value: row.value }] as const
      )
    );
    view.set(collection, created);
    return created;
  });

  // A `LocalWriter` over `view`'s per-collection maps: `put`/`del` mutate
  // in place (through `ensureCollectionMap`'s lazy seeding) and, when
  // given, report each write via `onPut`/`onDel` — the one seam
  // `replayMutations`' plain replay and `trackedWriter`'s op-recording
  // variant both build on, rather than duplicating the put/del/get
  // wiring.
  const viewWriter = (
    view: Map<string, Map<RowId, LocalRow>>,
    onPut?: (collection: string, id: RowId, value: unknown, prior: Option.Option<unknown>) => void,
    onDel?: (collection: string, id: RowId, prior: Option.Option<unknown>) => void
  ): LocalWriter => ({
    put: (collection, raw, value) =>
      ensureCollectionMap(view, collection).pipe(
        Effect.map((rows) => {
          const id = Ids.rowId(raw);
          const prior = priorValue(rows, id);
          rows.set(id, { id, value });
          writesOf(view).set(rowKey(collection, id), { collection, id });
          onPut?.(collection, id, value, prior);
        })
      ),
    del: (collection, raw) =>
      ensureCollectionMap(view, collection).pipe(
        Effect.map((rows) => {
          const id = Ids.rowId(raw);
          const prior = priorValue(rows, id);
          rows.delete(id);
          writesOf(view).set(rowKey(collection, id), { collection, id });
          onDel?.(collection, id, prior);
        })
      ),
    get: (collection, raw) =>
      ensureCollectionMap(view, collection).pipe(
        Effect.map((rows) => rows.get(Ids.rowId(raw))?.value)
      ),
  });

  // Replay `mutations` (in journal order) onto `view`, mutating its
  // per-collection maps in place. Journal args are encoded (they survive
  // persistence and the wire), so decode before replay. Shared by
  // `computeOverlay` (replays every currently-pending mutation) and the
  // tracked-write cold-cache path (replays every *other* pending mutation
  // before applying the new one on top via `trackedWriter` — passing the
  // pre-append snapshot avoids replaying the new mutation twice, since by
  // the time that path runs it has already been appended to the store).
  const replayMutations = Effect.fnUntraced(function* (
    view: Map<string, Map<RowId, LocalRow>>,
    mutations: ReadonlyArray<Mutation>
  ): Effect.fn.Return<void, StoreError | MutatorError> {
    const writer = viewWriter(view);
    yield* Effect.forEach(
      mutations,
      (mutation) =>
        Effect.gen(function* () {
          const definition = options.mutators.mutators.get(mutation.mutator);
          const handler = options.mutators.handlers.get(mutation.mutator);
          if (definition === undefined || handler === undefined) {
            return yield* new MutatorError({
              message: `Unknown mutator: ${mutation.mutator}`,
              mutator: mutation.mutator,
            });
          }
          const args = yield* Schema.decodeUnknownEffect(definition.args)(mutation.args).pipe(
            Effect.mapError(
              (cause) =>
                new MutatorError({
                  message: `Invalid journaled args for mutator "${mutation.mutator}"`,
                  mutator: mutation.mutator,
                  cause,
                })
            )
          );
          return yield* handler(args, writer);
        }),
      { concurrency: 1, discard: true }
    );
    return undefined;
  });

  // Secondary field-value indexes over confirmed rows.
  // `indexFields` is the declared-plus-auto-discovered field set per
  // collection; `indexState` holds the actual `Index.CollectionIndex`es,
  // built lazily from the store and kept current by `applyPatch`/`seed`
  // deltas. An absent `built` entry means "not built yet" (or the
  // collection has no indexed fields) — the next access rebuilds it.
  // `generations` guard that rebuild against writes racing it.
  const indexFields = yield* Ref.make(
    HashMap.fromIterable(
      R.toEntries(options.indexes ?? {}).map(
        ([collection, fields]) => [collection, HashSet.fromIterable(fields)] as const
      )
    )
  );
  const indexState = yield* Ref.make<IndexState>({
    built: new Map(),
    generations: new Map(),
    clears: 0,
  });

  // Record a subset's indexable fields when `autoIndex` is on, widening
  // that collection's declared field set and invalidating its built index
  // so the next access rebuilds with the new field. No-op otherwise.
  const noteAutoIndexFields = (subset: Subset.Subset): Effect.Effect<void> => {
    if (!options.autoIndex) return Effect.void;
    const discovered = indexableFieldsOf(subset.where);
    if (Arr.isReadonlyArrayEmpty(discovered)) return Effect.void;
    return Ref.modify(indexFields, (map) => {
      const current = Option.getOrElse(HashMap.get(map, subset.collection), () =>
        HashSet.empty<string>()
      );
      const grown = HashSet.union(current, HashSet.fromIterable(discovered));
      if (HashSet.size(grown) === HashSet.size(current)) return [false, map] as const;
      return [true, HashMap.set(map, subset.collection, grown)] as const;
    }).pipe(
      Effect.flatMap((grew) =>
        grew
          ? Ref.update(indexState, (state) => {
              const built = new Map(state.built);
              built.delete(subset.collection); // force a rebuild with the widened field set
              // An in-flight build over the old field set must not install.
              const generations = new Map(state.generations);
              generations.set(subset.collection, (generations.get(subset.collection) ?? 0) + 1);
              return { built, generations, clears: state.clears };
            })
          : Effect.void
      )
    );
  };

  // (Re)build a collection's index from confirmed store rows if it isn't
  // already built for its current declared field set. `undefined` means
  // the collection has no indexed fields, or the build kept losing a race
  // to a write — the caller's cue to full-scan.
  //
  // The build reads rows, yields, then installs, and a write can land in
  // that window: `updateIndexes` skips a collection with no built index, so
  // the write would be missing from `fresh`. The generation is therefore read
  // BEFORE `listRows` and compared inside the install's `Ref.modify`: a write
  // that bumped it after the read discards `fresh` and the build is retried.
  // A write that landed before the read is already in the rows.
  //
  // Serialising the build on `overlayLock` (the lock `applyPull` holds across
  // its patch write) was rejected: it would queue every read and mutation
  // behind a full-collection `listRows`, and the lock is not reentrant, so a
  // caller that already holds it would deadlock. The generation check keeps
  // reads unblocked and needs no lock.
  const buildIndex = (
    collection: string,
    attempt: number
  ): Effect.Effect<Index.CollectionIndex | undefined, StoreError> =>
    attempt >= MAX_INDEX_BUILD_ATTEMPTS
      ? Effect.undefined
      : Effect.gen(function* () {
          // The generation is read BEFORE the field set. `noteAutoIndexFields` widens the
          // fields and then bumps the generation, so a widening that lands after this read
          // bumps past `before` and the install refuses the build. Read the other way round,
          // a widening between the two reads would install an index over the old field set,
          // with nothing left to invalidate it (a missed index until the next rebuild).
          const before = yield* Ref.get(indexState);
          const found = HashMap.get(yield* Ref.get(indexFields), collection);
          if (Option.isNone(found) || HashSet.size(found.value) === 0) return undefined;
          const fields = found.value;
          const existing = before.built.get(collection);
          if (existing !== undefined) return existing;
          const fresh = Index.empty(fields);
          Index.rebuild(fresh, yield* store.listRows(collection));
          const installed = yield* Ref.modify(indexState, (state) => {
            // Another build installed first; it is kept current like any built index.
            const current = state.built.get(collection);
            if (current !== undefined) return [current, state] as const;
            if (!indexUnchangedFor(collection, before, state)) return [undefined, state] as const;
            return [
              fresh,
              { ...state, built: new Map(state.built).set(collection, fresh) },
            ] as const;
          });
          if (installed !== undefined) return installed;
          return yield* buildIndex(collection, attempt + 1);
        });

  const ensureIndexBuilt = (collection: string) => buildIndex(collection, 0);

  // Indexed evaluation is sound only while a collection's confirmed rows
  // equal its materialized view — i.e. no pending mutation's optimistic
  // overlay (or acknowledged-but-unpulled tail) could have shifted it
  // (the index tracks confirmed rows only).
  // Scoped per-collection: a pending mutation's touched collections
  // are already computed for the rebase path (`collectionsTouchedByMutations`,
  // the tracked-write machinery), so a mutation pending against
  // collection A no longer disables index acceleration for a query against
  // untouched collection B. An unscoped result (an unknown mutator,
  // undecodable args — same cases `collectionsTouchedByMutations`'
  // `undefined` already covers for scoped Rebuilds) conservatively falls
  // back to a full scan for every collection, same as before this change.
  const indexForCollection = (
    collection: string
  ): Effect.Effect<Index.CollectionIndex | undefined, StoreError> =>
    overlayJournal.pipe(
      Effect.flatMap((pending) => {
        if (Arr.isReadonlyArrayEmpty(pending)) return ensureIndexBuilt(collection);
        return collectionsTouchedByMutations(pending).pipe(
          Effect.flatMap((touched) =>
            Option.exists(touched, (scoped) => !scoped.has(collection))
              ? ensureIndexBuilt(collection)
              : Effect.undefined
          )
        );
      })
    );

  // Forget every built index, and bump every collection's generation, so the next
  // access rebuilds from the store and an in-flight build discards its result. For a
  // confirmed-row write that does not name its rows (a cleared or rewritten
  // store): unlike a `Clear` patch op, it does not assume the store is now empty.
  const invalidateAllIndexes: Effect.Effect<void> = Ref.update(indexState, (state) => ({
    built: new Map(),
    generations: state.generations,
    clears: state.clears + 1,
  }));

  // Apply confirmed-row deltas (patch ops / seeded rows) to already-built
  // indexes. A collection with no built index yet is left alone — it
  // rebuilds fully from the store (which already reflects these deltas) on
  // next access. Every touched collection's generation is bumped, built or
  // not, so a build that read the rows before this write discards its result
  // rather than installing a snapshot that lacks it. The bump and the
  // `built` snapshot are one `Ref.modify`, so an install is ordered entirely
  // before or entirely after this write.
  const updateIndexes = (ops: ReadonlyArray<PatchOp>): Effect.Effect<void> => {
    if (Arr.isReadonlyArrayEmpty(ops)) return Effect.void;
    return Ref.modify(indexState, (state) => {
      let clears = state.clears;
      const generations = new Map(state.generations);
      for (const op of ops) {
        if (isClear(op)) clears++;
        else generations.set(op.collection, (generations.get(op.collection) ?? 0) + 1);
      }
      return [state.built, { built: state.built, generations, clears }] as const;
    }).pipe(
      Effect.map((built) => {
        if (built.size === 0) return;
        for (const op of ops) {
          if (isClear(op)) {
            for (const index of built.values()) Index.clear(index);
            continue;
          }
          const index = built.get(op.collection);
          if (index === undefined) continue;
          if (P.isTagged(op, "Put")) Index.upsertRow(index, op.id, op.value);
          else Index.deleteRow(index, op.id);
        }
      })
    );
  };

  // Drop every confirmed row: the `reset` writer. The store is cleared first and the
  // indexes second, so a build that read the rows before the clear sees its generation change
  // and discards its result. Under `overlayLock`, so no reader rebuilds the overlay from the
  // half-cleared store.
  const clearConfirmedRows: Effect.Effect<void, StoreError> = Semaphore.withPermit(
    overlayLock,
    store.clearRows
  ).pipe(Effect.andThen(invalidateAllIndexes));

  /** Confirmed rows + the overlay journal (unpulled tail, then pending) replayed on top. */
  const computeOverlay = Effect.fnUntraced(function* (): Effect.fn.Return<
    Map<string, Map<RowId, LocalRow>>,
    StoreError | MutatorError
  > {
    const view = new Map<string, Map<RowId, LocalRow>>();
    yield* replayMutations(view, yield* overlayJournalLocked());
    return view;
  });

  // Cached overlay getter: reuse the last materialization until it is
  // invalidated, computing under the lock so a burst of observers triggers a
  // single replay. Equivalent to `computeOverlay` by construction — the cache
  // is only ever reused inside a window where neither the journal nor the
  // confirmed rows changed (every append/trim/pull invalidates it first).
  const materialize: Effect.Effect<
    Map<string, Map<RowId, LocalRow>>,
    StoreError | MutatorError
  > = Semaphore.withPermit(
    overlayLock,
    Ref.get(overlayCache).pipe(
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            timedRebase(computeOverlay()).pipe(
              Effect.tap((view) => Ref.set(overlayCache, Option.some(view)))
            ),
        })
      )
    )
  );

  // Which collections a mutation touches: run its local handler through a
  // writer that only records the collections its put/del name (get returns
  // undefined, nothing is mutated), so a scoped Rebuild can name exactly the
  // collections the mutation shifts. Returns undefined — the caller's cue to
  // fall back to a global rebuild — when the handler is unknown or errors.
  const collectionsTouchedBy = Effect.fnUntraced(
    function* (mutator: string, decodedArgs: unknown) {
      const handler = options.mutators.handlers.get(mutator);
      if (handler === undefined) return Option.none();
      const touched = new Set<string>();
      const record = (collection: string) =>
        Effect.sync(() => {
          touched.add(collection);
        });
      const writer: LocalWriter = {
        put: (collection) => record(collection),
        del: (collection) => record(collection),
        get: () => Effect.undefined,
      };
      yield* handler(decodedArgs, writer);
      return Option.some<ReadonlySet<string>>(touched);
    },
    Effect.catchTag(["MutatorError", "StoreError"], () => Effect.succeedNone)
  );

  // The union of collections a batch of journaled mutations touches (their
  // args are encoded, so decode before tracking). Any unknown/undecodable
  // mutation collapses to undefined → a global rebuild.
  const collectionsTouchedByMutations = Effect.fnUntraced(function* (
    mutations: ReadonlyArray<Mutation>
  ): Effect.fn.Return<Option.Option<ReadonlySet<string>>> {
    const union = new Set<string>();
    for (const mutation of mutations) {
      const definition = options.mutators.mutators.get(mutation.mutator);
      if (definition === undefined) return Option.none();
      const decoded = yield* Schema.decodeUnknownEffect(definition.args)(mutation.args).pipe(
        Effect.catchTag("SchemaError", () => Effect.undefined)
      );
      const touched = yield* collectionsTouchedBy(mutation.mutator, decoded);
      if (Option.isNone(touched)) return Option.none();
      for (const collection of touched.value) union.add(collection);
    }
    return Option.some<ReadonlySet<string>>(union);
  });

  // Run a mutator's local handler directly onto `view` (mutating its
  // per-collection maps in place) while recording the `put`/`del` it
  // performs as `OverlayOp`s — the delta an observer folds via the same
  // `LiveView.put`/`del` machinery a confirmed-row `Patch` already uses.
  //`get` reads through the same lazily-seeded collection maps as
  // `computeOverlay`'s writer, so a read-modify-write handler sees exactly
  // what a fresh replay would show it. `writes` gathers each touched row's
  // value from before the handler and its last write, for the coverage check.
  const trackedWriter = (
    view: Map<string, Map<RowId, LocalRow>>,
    ops: Array<PatchOp | OverlayOp>,
    writes: MutableHashMap.MutableHashMap<string, TrackedWrite>
  ): LocalWriter => {
    // The first write of a row keeps its prior value; later ones replace only `written`.
    const track = (
      collection: string,
      id: RowId,
      prior: Option.Option<unknown>,
      written: Option.Option<unknown>
    ) => {
      const key = rowKey(collection, id);
      const first = Option.getOrElse(MutableHashMap.get(writes, key), () => ({
        collection,
        id,
        prior,
        written,
      }));
      MutableHashMap.set(writes, key, { ...first, written });
    };
    return viewWriter(
      view,
      (collection, id, value, prior) => {
        ops.push({ _tag: "Put", collection, id, value });
        track(collection, id, prior, Option.some(value));
      },
      (collection, id, prior) => {
        ops.push({ _tag: "Del", collection, id });
        track(collection, id, prior, Option.none());
      }
    );
  };

  // The mutator/collection pairs already reported as `UncoveredWrite`.
  const uncoveredReported = MutableHashSet.empty<string>();

  // Report each row `mutator`'s handler put that no active subscription admits,
  // as it was or as written: the confirmed patch will not carry it, so its
  // optimistic effect vanishes once the mutation is released. Deletes never
  // report. A named subscription with no local subset can't be judged, so
  // its presence skips the check rather than guess.
  const reportUncoveredWrites = Effect.fnUntraced(function* (
    mutator: string,
    writes: MutableHashMap.MutableHashMap<string, TrackedWrite>
  ) {
    const pairKey = (write: TrackedWrite) => Json.stringify([mutator, write.collection]);
    const candidates = Arr.filter(
      Arr.fromIterable(MutableHashMap.values(writes)),
      (write) =>
        Option.isSome(write.written) && !MutableHashSet.has(uncoveredReported, pairKey(write))
    );
    if (Arr.isReadonlyArrayEmpty(candidates)) return;
    const raw = yield* Ref.get(subscriptions);
    const named = yield* Effect.forEach(yield* Ref.get(namedSubs), resolveNamedSubset, {
      concurrency: 1,
    });
    if (named.some(Option.isNone)) return;
    const subsets = [...raw, ...Arr.getSomes(named)];
    // The first uncovered row of each collection stands for it.
    const uncovered = Arr.dedupeWith(
      Arr.filter(candidates, (write) => !isWriteCovered(subsets, write)),
      (a: TrackedWrite, b: TrackedWrite) => a.collection === b.collection
    );
    yield* Effect.forEach(
      uncovered,
      (write) => {
        MutableHashSet.add(uncoveredReported, pairKey(write));
        return Problems.report(
          new Problems.UncoveredWrite({ mutator, collection: write.collection, id: write.id })
        );
      },
      { concurrency: 1, discard: true }
    );
  });

  // A `LocalWriter` that reads through `view` and records its writes in
  // `ops` without applying them to `view`: its own writes shadow `view` for
  // its later reads, so a read-modify-write handler sees what it wrote.
  const recordingWriter = (
    view: Map<string, Map<RowId, LocalRow>>,
    ops: Array<OverlayOp>
  ): LocalWriter => {
    // Each row this run wrote, keyed by collection and id: its value, or none once deleted.
    const written = MutableHashMap.empty<string, Option.Option<unknown>>();
    const record = (collection: string, id: RowId, value: Option.Option<unknown>) =>
      void MutableHashMap.set(written, rowKey(collection, id), value);
    return {
      put: (collection, raw, value) =>
        Effect.sync(() => {
          const id = Ids.rowId(raw);
          record(collection, id, Option.some(value));
          ops.push({ _tag: "Put", collection, id, value });
        }),
      del: (collection, raw) =>
        Effect.sync(() => {
          const id = Ids.rowId(raw);
          record(collection, id, Option.none());
          ops.push({ _tag: "Del", collection, id });
        }),
      get: (collection, raw) => {
        const id = Ids.rowId(raw);
        return Option.match(MutableHashMap.get(written, rowKey(collection, id)), {
          onSome: (shadow) => Effect.succeed(Option.getOrUndefined(shadow)),
          onNone: () =>
            ensureCollectionMap(view, collection).pipe(Effect.map((rows) => rows.get(id)?.value)),
        });
      },
    };
  };

  const checksReplayable = options.checkReplayable !== "never";

  // Mutators already reported as not replayable, by mutator and kind, so a
  // handler that differs on every mutate reports once.
  const notReplayable = MutableHashSet.empty<string>();
  const reportNotReplayable = (mutator: string, kind: Problems.HandlerNotReplayable["kind"]) =>
    Effect.suspend(() => {
      const key = `${kind}:${mutator}`;
      if (MutableHashSet.has(notReplayable, key)) return Effect.void;
      MutableHashSet.add(notReplayable, key);
      return Problems.report(new Problems.HandlerNotReplayable({ mutator, kind }));
    });

  // Compare a handler's two optimistic runs: its args, re-encoded after both
  // runs, against the journal's encoding, and the writes of the two runs when
  // both succeeded. A handler that fails is left to the fallback below.
  const checkReplayable = Effect.fnUntraced(function* (
    mutator: string,
    encodedArgs: unknown,
    decodedArgs: unknown,
    rehearsed: Exit.Exit<void, unknown>,
    recorded: ReadonlyArray<OverlayOp>,
    ran: Exit.Exit<void, unknown>,
    ops: ReadonlyArray<PatchOp | OverlayOp>
  ) {
    const definition = options.mutators.mutators.get(mutator);
    if (definition !== undefined) {
      const after = yield* Effect.exit(Schema.encodeUnknownEffect(definition.args)(decodedArgs));
      if (Exit.isFailure(after) || !Eq.equals(after.value, encodedArgs)) {
        yield* reportNotReplayable(mutator, "MutatedArgs");
      }
    }
    if (Exit.isSuccess(rehearsed) && Exit.isSuccess(ran) && !Eq.equals(recorded, ops)) {
      yield* reportNotReplayable(mutator, "DifferentWrites");
    }
  });

  // Apply a journaled mutation's local effects onto the cached overlay in
  // place instead of invalidating it: the
  // mutate path then costs one `trackedWriter` run over the rows it
  // touches, not a full journal replay. Must run under `overlayLock` — the
  // caller (`journal`) holds the permit for its whole body, so this
  // reads/mutates/writes the cache without racing `materialize`'s fill or
  // another mutation's tracked write. `journalBefore` is the overlay journal
  // snapshot from *before* this mutation was appended to the store — the
  // cold-cache fallback replays exactly that (not a fresh overlay journal,
  // which would already include this mutation by
  // the time this runs), so `trackedWriter` below applies this mutation's
  // effect exactly once rather than once from the replay and once more from
  // the tracked write. Falls back to a Rebuild scoped to the mutator's
  // touched collections (or the unscoped `REBUILD` when that can't be
  // determined either) when the handler is unknown, when materializing a
  // cold cache fails, or when the handler itself fails partway through —
  // every fallback drops the cache via a direct `Ref.set` (not
  // `invalidateOverlay`, which would deadlock re-acquiring this same
  // permit), so the next `materialize` recomputes from scratch, which
  // already includes this mutation since it is appended before this call.
  //
  // `base` is what the caller found under the lock it holds throughout:
  //the warm cache itself, or, only when the cache was cold, the
  // journal snapshot to rebuild it from. Every write of the cache holds
  // `overlayLock`, so the cache the caller saw is the cache this runs on,
  // and a warm cache costs no journal read at all.
  const applyMutationToOverlayLocked = Effect.fnUntraced(function* (
    mutator: string,
    encodedArgs: unknown,
    decodedArgs: unknown,
    base: OverlayBase
  ): Effect.fn.Return<ViewChange> {
    const handler = options.mutators.handlers.get(mutator);
    if (handler === undefined) {
      yield* Ref.set(overlayCache, Option.none());
      return REBUILD;
    }
    let view: Map<string, Map<RowId, LocalRow>>;
    if (P.isTagged(base, "Warm")) {
      view = base.view;
    } else {
      const journalBefore = base.journalBefore;
      const filled = yield* Effect.exit(
        timedRebase(
          Effect.gen(function* () {
            const fresh = new Map<string, Map<RowId, LocalRow>>();
            yield* replayMutations(fresh, journalBefore);
            return fresh;
          })
        )
      );
      if (Exit.isFailure(filled)) {
        yield* Ref.set(overlayCache, Option.none());
        return REBUILD;
      }
      view = filled.value;
    }
    // The replay check's first run records over `view` without touching it,
    // so the real run below sees the same rows.
    const recorded: Array<OverlayOp> = [];
    const rehearsed = checksReplayable
      ? yield* Effect.exit(handler(decodedArgs, recordingWriter(view, recorded)))
      : Exit.void;
    const ops: Array<PatchOp | OverlayOp> = [];
    const writes = MutableHashMap.empty<string, TrackedWrite>();
    const ran = yield* Effect.exit(handler(decodedArgs, trackedWriter(view, ops, writes)));
    if (checksReplayable) {
      yield* checkReplayable(mutator, encodedArgs, decodedArgs, rehearsed, recorded, ran, ops);
    }
    if (Exit.isFailure(ran)) {
      yield* Ref.set(overlayCache, Option.none());
      const touched = yield* collectionsTouchedBy(mutator, decodedArgs);
      return rebuildFor(touched);
    }
    yield* Ref.set(overlayCache, Option.some(view));
    yield* reportUncoveredWrites(mutator, writes);
    return { _tag: "Patch", ops };
  });

  // All local rows of a collection (confirmed + overlay) as an id-keyed
  // map, loading confirmed rows the overlay didn't already touch. Returning
  // the map (not a spread array) lets indexed evaluation look candidates up
  // directly — no extra O(n) copy on top of the O(n) this already pays to
  // seed the map from the store; aggregate consumers below spread it into
  // an array themselves.
  const collectionRows = (collection: string) =>
    materialize.pipe(Effect.flatMap((view) => ensureCollectionMap(view, collection)));

  // The aggregate reducers below fold over a plain array (unindexed —
  // aggregate initialization isn't wired to the secondary-index planner).
  const collectionRowsArray = (collection: string) =>
    collectionRows(collection).pipe(Effect.map((rows) => [...rows.values()]));

  const query = Effect.fnUntraced(function* (subset: Subset.Subset) {
    yield* noteAutoIndexFields(subset);
    const rowsById = yield* collectionRows(subset.collection);
    const index = yield* indexForCollection(subset.collection);
    return Subset.applyIndexed(rowsById, subset, index);
  });

  // Route the whole patch through the store's batched bulk write, so a K-op
  // patch on a large collection costs K row-value writes + ~1 index rewrite
  // per touched collection — I/O scales with patch size, not collection size
  // — instead of one read-whole/rewrite-whole per op. Also maintains
  // the secondary field-value indexes from the same ops.
  const applyPatch = (ops: ReadonlyArray<PatchOp>): Effect.Effect<void, StoreError> =>
    store.applyRowOps(ops).pipe(Effect.tap(() => updateIndexes(ops)));

  // Resolve a `mutateWithAck` deferred for `id`, if one is registered, and
  // drop it from `acks`. A no-op for mutations journaled via `mutate` or
  // `mutateEncoded`, which never register one.
  const resolveAck = (id: number, outcome: MutationOutcome): Effect.Effect<void> =>
    Ref.get(acks).pipe(
      Effect.flatMap((map) => {
        const deferred = map.get(id);
        return deferred === undefined
          ? Effect.void
          : Deferred.succeed(deferred, outcome).pipe(Effect.asVoid);
      }),
      Effect.andThen(forgetAck(id))
    );

  // Fold every still-`"pending"` mutation state at or below `lastId` to
  // `"acknowledged"` — every journaled mutation, not just ones with a
  // registered `mutateWithAck` deferred — then resolve any deferred that IS
  // registered and emit one `acknowledged` event per newly-settled id.
  // States already settled (e.g. rejected by `settleRejected` moments
  // earlier in the same push) are skipped, so this stays idempotent.
  const settleApplied = (lastId: number): Effect.Effect<void> =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        SubscriptionRef.modify(mutationStates, (map) => {
          const settledIds = Arr.flatMap(Arr.fromIterable(map), ([id, state]) =>
            id > lastId || state.phase !== "pending" ? [] : [id]
          );
          // Fold every transition first, evict once (as for the
          // `HashMap`): retention's scan-and-sort is O(size), so evicting
          // per-id inside a K-mutation ack sweep would cost O(K * size).
          const next = MutationState.acknowledgedMany(
            map,
            settledIds,
            now,
            options.mutationStateRetention
          );
          return [settledIds, next] as const;
        })
      ),
      Effect.flatMap((settledIds) =>
        Effect.forEach(
          settledIds,
          (id) =>
            resolveAck(id, { _tag: "applied" }).pipe(Effect.andThen(emitEvent(id, "acknowledged"))),
          { concurrency: 1 }
        )
      ),
      Effect.asVoid
    );

  // Fold one mutation's permanent rejection in, resolve any
  // registered `mutateWithAck` deferred, and emit `rejected` — regardless of
  // whether it was journaled via `mutate`, `mutateEncoded`, or `mutateWithAck`.
  //
  // Only a still-`"pending"` entry settles. A response can repeat a
  // rejection this client already holds (a losing copy's response), or
  // contradict an outcome it already observed. The first committed outcome
  // stands: a settled entry gets no second state change, no second deferred
  // resolution and no second event. The report is logged at debug and ignored.
  const rejectAck = (id: number, reason: string): Effect.Effect<void> =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        SubscriptionRef.modify(mutationStates, (map) => {
          const prior = MutationState.phaseOf(map, id);
          if (prior !== "pending") return [prior, map] as const;
          const next = MutationState.rejected(map, id, reason, now, options.mutationStateRetention);
          return [prior, next] as const;
        })
      ),
      Effect.flatMap((prior) => {
        if (prior === "pending") {
          return resolveAck(id, { _tag: "rejected", reason }).pipe(
            Effect.andThen(emitEvent(id, "rejected", reason)),
            Effect.asVoid
          );
        }
        // A repeat of this rejection, or an id already evicted, is harmless. Any other settled
        // phase contradicts the outcome the client already observed: the server commits one
        // outcome per id, so that means an invariant broke.
        if (prior === undefined || prior === "rejected") {
          return Effect.logDebug("ClientEngine: ignoring a repeated or evicted rejection", {
            mutationId: id,
            phase: prior ?? "untracked",
          });
        }
        return Problems.report(
          new Problems.RejectionContradicted({ mutationId: id, phase: prior })
        );
      })
    );

  // Resolve deferreds for the mutations this client had permanently rejected. A push
  // response and a pull response both report them.
  const settleRejected = Effect.fnUntraced(function* (
    response: Pick<PushResponse, "rejected">
  ): Effect.fn.Return<void> {
    const mine = yield* currentClientId;
    yield* Effect.forEach(
      Arr.filter(response.rejected ?? [], (entry) => entry.clientId === mine),
      (entry) => rejectAck(entry.mutationId, entry.reason),
      { concurrency: 1, discard: true }
    );
  });

  // Settle this client's own entries that a watermark covers as applied.
  const settleOwnApplied = Effect.fnUntraced(function* (
    lastMutationIds: Readonly<Record<string, number>>
  ) {
    const lastId = lastMutationIds[yield* currentClientId];
    if (lastId !== undefined) yield* settleApplied(lastId);
  });

  // Pull ack (ADR-0008). The pull's patch already carries the effects of
  // everything its `lastMutationIds` covers, so the acknowledged tail those
  // entries occupy is released here, under the same invalidation as the
  // journal trim. The caller holds `overlayLock` for the whole of
  // `applyPull`, the patch write included: a read in between would see the
  // new rows with the tail still parked, and replay the tail over them.
  // Takes no lock itself (the lock is not reentrant).
  // The store is written first and the copy second, so a store failure leaves
  // the copy as it was. The store's release also ends the pull's durable
  // marker (`beginRelease`).
  const acknowledgeLocked = Effect.fnUntraced(function* (
    lastMutationIds: Readonly<Record<string, number>>
  ) {
    yield* Effect.forEach(
      R.toEntries(lastMutationIds),
      ([clientId, upTo]) => store.acknowledge(clientId, upTo),
      { concurrency: 1, discard: true }
    );
    yield* settleOwnApplied(lastMutationIds);
    yield* store.releaseUnpulled(lastMutationIds);
    yield* Ref.update(unpulled, (tail) => tail.filter((m) => !isCoveredBy(lastMutationIds, m)));
    yield* Ref.set(overlayCache, Option.none());
    yield* sampleJournalDepth; // the trim changed journal depth
  });

  // What a store write that failed part-way leaves behind: the store may hold more or less of
  // the tail than the copy, so the copy re-reads it before its next use and the cached overlay is
  // dropped. The store then finishes the release it may have recorded. It seals itself only when that
  // finish fails after reading the record. Holds `overlayLock`.
  const settleFailedTail: Effect.Effect<void> = Ref.set(unpulledStale, true).pipe(
    Effect.andThen(Ref.set(overlayCache, Option.none())),
    Effect.andThen(store.finishRelease.pipe(Effect.ignore))
  );

  // Push ack (ADR-0008). The backend applied every journal entry the
  // response covers, so trim them from the journal, where they must never be
  // sent again, and park the applied ones at the end of the unpulled tail:
  // their effects stay overlaid until a pull reports them, so the view does
  // not revert in between. A permanently rejected entry was not applied, so
  // it leaves the overlay now. Returns those rejected entries for the caller
  // to reveal. Holds `overlayLock`, so the store and the copy move together.
  // The store parks the applied entries before it trims the journal, so a
  // crash between the two leaves each entry in both places, which the next
  // open resolves to the tail alone. It never leaves one in neither.
  const acknowledgePushed = (
    response: PushResponse
  ): Effect.Effect<ReadonlyArray<Mutation>, StoreError> =>
    Semaphore.withPermit(
      overlayLock,
      Effect.gen(function* () {
        const rejectedKeys = new Set(
          (response.rejected ?? []).map((entry) => `${entry.clientId}\u0000${entry.mutationId}`)
        );
        const isRejected = (m: Mutation) => rejectedKeys.has(`${m.clientId}\u0000${m.mutationId}`);
        const covered = (yield* store.pendingMutations).filter((m) =>
          isCoveredBy(response.lastMutationIds, m)
        );
        const applied = covered.filter((m) => !isRejected(m));
        // Read before the park, so a reload of a stale copy cannot already hold the
        // entries about to be added.
        const held = yield* tailLocked();
        if (store.commitAcknowledgement !== undefined) {
          // The park and the trim are one atomic batch: a failure leaves neither written.
          yield* store
            .commitAcknowledgement(applied, response.lastMutationIds)
            .pipe(Effect.onError(() => settleFailedTail));
        } else {
          yield* store.parkUnpulled(applied);
          // A trim that fails part-way leaves a parked entry in the journal as well. The store settles
          // that in process, as an open does, and the copy re-reads the tail on its next use.
          yield* Effect.forEach(
            R.toEntries(response.lastMutationIds),
            ([clientId, upTo]) => store.acknowledge(clientId, upTo),
            { concurrency: 1, discard: true }
          ).pipe(Effect.onError(() => settleFailedTail));
        }
        // The store now holds the full tail, and the copy takes it. Nothing is released here: the
        // tail leaves only through a pull, and a push never takes it past the bound, so the
        // copy is never over it.
        yield* Ref.set(unpulled, [...held, ...applied]);
        yield* Ref.set(overlayCache, Option.none());
        return covered.filter(isRejected);
      })
    );

  // Compact superseded, still-pending journal entries for
  // pacing strategies, then renumber the survivors so the ids the backend
  // sees stay contiguous (it rejects a gap, ADR-0008).
  //
  // Safety, in three layers. (1) Everything below runs under `overlayLock`,
  // the same lock `journal` holds while it allocates and appends an id and
  // `push` holds while it claims the pending set, so no id is ever
  // renumbered between being allocated and being appended, and a push can
  // never read a snapshot this call is about to renumber. (2) It refuses
  // outright while a push is in flight (`pushInFlight`). (3) The store only
  // drops or renumbers entries above its sent watermark, which `push` raises
  // (durably) before a request leaves — so an entry any attempt may have
  // put on the wire, even one that failed, keeps its id. The hard boundary
  // is enforced here and in the store, once, rather than trusted to callers.
  //
  // Everything keyed by an old id is moved in step, inside the lock: the
  // `mutateWithAck` deferreds (`acks`) and the `mutationStates` map. The
  // dropped entries' deferreds are interrupted (nothing will ever settle
  // them, and their ids may be reused). A global rebuild is the safe
  // fallback since the dropped mutations' collections aren't known without
  // re-decoding args already gone from the journal.
  const dropIfPending: ClientEngine["dropIfPending"] = Effect.fnUntraced(function* (mutationIds) {
    if (Arr.isReadonlyArrayEmpty(mutationIds)) return NO_COMPACTION;
    const clientId = yield* currentClientId;
    // Uninterruptible from the store's commit to the last re-key: the store has renumbered the journal by the time
    // `compactPending` returns, so an interrupt before the acks, states and
    // events catch up would leave this engine, Paced and every handle on
    // ids that no longer exist. Events and the cache invalidation run
    // inside the lock too, so no `mutate` can interleave a new id between
    // the renumbering and its announcement.
    return yield* Semaphore.withPermit(
      overlayLock,
      Effect.uninterruptible(
        Effect.gen(function* () {
          if ((yield* Ref.get(pushInFlight)) > 0) return NO_COMPACTION;
          const compaction = yield* store.compactPending(clientId, mutationIds);
          if (Arr.isReadonlyArrayEmpty(compaction.dropped)) return NO_COMPACTION;
          // Move the `mutateWithAck` deferreds: detach every old key first, so
          // a survivor landing on a slot a dropped entry vacated cannot clash.
          const orphans = yield* Ref.modify(acks, (map) => {
            const next = new Map(map);
            const dropped = Arr.flatMap(compaction.dropped, (id) => {
              const deferred = next.get(id);
              next.delete(id);
              return deferred === undefined ? [] : [deferred];
            });
            const moved = Arr.flatMap(compaction.renumbered, ({ from, to }) => {
              const deferred = next.get(from);
              if (deferred === undefined) return [];
              next.delete(from);
              return [[to, deferred] as const];
            });
            Arr.forEach(moved, ([to, deferred]) => next.set(to, deferred));
            return [dropped, next] as const;
          });
          // Fold the drop and the moves into `mutationStates` — without
          // the drop, a compacted entry's state would never leave `"pending"`,
          // leaving a devtools journal panel showing a phantom in-flight
          // mutation forever.
          const settledAt = yield* Clock.currentTimeMillis;
          yield* SubscriptionRef.update(mutationStates, (map) =>
            MutationState.compacted(map, compaction, settledAt, options.mutationStateRetention)
          );
          yield* Effect.forEach(orphans, (deferred) => Deferred.interrupt(deferred), {
            concurrency: 1,
            discard: true,
          });
          yield* Effect.forEach(compaction.dropped, (id) => emitEvent(id, "dropped"), {
            concurrency: 1,
            discard: true,
          });
          yield* Effect.forEach(
            compaction.renumbered,
            ({ from, to }) =>
              emitEngineEvent({
                _tag: "MutationRenumbered",
                clientId,
                previousMutationId: from,
                mutationId: to,
              }),
            { concurrency: 1, discard: true }
          );
          // Inside the lock `invalidateOverlay` would deadlock on it; the
          // cache is only ever cleared by setting it empty.
          yield* Ref.set(overlayCache, Option.none());
          yield* sampleJournalDepth;
          yield* publishChange(REBUILD);
          return compaction;
        })
      )
    );
  });

  // The identity boundary at runtime. The transition rule itself
  // lives in `Identity`, so this and the store's open-time check are the
  // same decision applied at two moments — a sign-out mid-session and a
  // reload under a new session must not disagree about whether the replica
  // survives.
  //
  // On a `Reset` the order matters: quarantine the journal FIRST (nothing
  // is destroyed, and the entries leave the keyspace `push` reads), then
  // drop rows, the cookie and every registered subscription. The stamp is
  // written last, so an interrupted reset leaves the store stamped for the
  // superseded identity and the next open re-runs the whole transition
  // rather than trusting a half-applied one.
  const reset: ClientEngine["reset"] = Effect.fn("legation/ClientEngine.reset")(function* (next) {
    const current = (yield* store.getIdentity) ?? Identity.unstamped;
    const transition = Identity.transitionOf(current, next);
    let quarantined = 0;
    if (transition === "Reset") {
      quarantined = yield* store.quarantinePending(current);
      // The unpulled tail's effects belong to the superseded identity's rows,
      // which are cleared just below, so the tail goes with them.
      yield* Semaphore.withPermit(
        overlayLock,
        store.clearUnpulled.pipe(
          Effect.andThen(Ref.set(unpulled, [])),
          Effect.andThen(Ref.set(formsInFlight, []))
        )
      );
      yield* clearConfirmedRows;
      yield* store.clearCookie;
      yield* Ref.set(restoredWindows, NOTHING_RESTORED);
      yield* Ref.set(subscriptions, []);
      yield* Ref.set(namedSubs, []);
      yield* Ref.set(totals, []);
      // Outcome deferreds were issued to the superseded identity's
      // session; that session is over and the backend will never settle
      // them here. Interrupt them so no `mutateWithAck` caller hangs —
      // the same treatment scope close gives them.
      yield* Ref.getAndSet(acks, new Map()).pipe(
        Effect.flatMap((map) =>
          Effect.forEach([...map.values()], Deferred.interrupt, { concurrency: 1 })
        )
      );
    }
    if (transition !== "Unchanged") {
      yield* store.setIdentity(next);
      // The scoped client identity moves with the stamp, so this
      // principal's mutations get their own contiguous id sequence (see
      // `clientIdFor`). Journal entries already written keep the client
      // id they were authored under, and push under it — each ledger
      // stays contiguous on its own.
      yield* Ref.set(clientIdRef, clientIdFor(Option.fromUndefinedOr(next)));
    }
    // Every branch, `Unchanged` included: re-signing in is what makes an
    // identity's own quarantined entries pushable again, and running it
    // unconditionally also closes the window where a reset was
    // interrupted between stamping and releasing.
    const released = yield* store.releaseQuarantine(next);
    if (transition === "Unchanged" && released === 0) {
      return { transition, quarantined: 0, released: 0 };
    }
    // The journal and the confirmed rows both moved: reseed the keyed
    // state map from what is actually pending now, drop the materialized
    // overlay, and reveal the whole thing with one unscoped rebuild.
    yield* SubscriptionRef.set(mutationStates, MutationState.seed(yield* store.pendingMutations));
    yield* invalidateOverlay;
    yield* sampleJournalDepth;
    yield* publishChange(REBUILD);
    return {
      transition,
      ...Defined.fields({ quarantinedUnder: transition === "Reset" ? current : undefined }),
      quarantined,
      released,
    };
  });

  // Latch so an ongoing schema-version rejection fires `onUpdateNeeded`
  // and the `UpdateNeeded` event exactly once — a retry storm or repeated
  // pulls against the same rejection do not refire it. The latch resets on the
  // next successful request, so a fresh rejection after an interim success
  // notifies again. A version rejection never trims the journal: pending
  // intents are retained across it, ready to push once the build is updated.
  const updateNeededLatch = yield* Ref.make(false);
  const onVersionError = (error: VersionNotSupportedError): Effect.Effect<void> =>
    Ref.getAndSet(updateNeededLatch, true).pipe(
      Effect.flatMap((already) =>
        already
          ? Effect.void
          : emitEngineEvent({ _tag: "UpdateNeeded", ...infoOf(error) }).pipe(
              Effect.andThen(options.onUpdateNeeded?.(infoOf(error)) ?? Effect.void)
            )
      )
    );
  const resetUpdateLatch = Ref.set(updateNeededLatch, false);
  // Fire `onVersionError` on a version rejection, reset the latch on success;
  // shared by push and pull so both dedupe against one latch.
  const withVersionLatch = <A, E extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.tap(() => resetUpdateLatch),
      Effect.tapError((error) =>
        isVersionNotSupported(error) ? onVersionError(error) : Effect.void
      )
    );

  // Claim the pending set for one push, atomically with respect to
  // `dropIfPending` and `journal` (all three hold `overlayLock`): read the
  // snapshot, count the push in flight, and durably raise the sent watermark
  // to the highest id per client in it — *before* the request can leave. A
  // failed or interrupted round trip does not prove the backend never
  // applied it, so from here on those ids are frozen: compaction may not
  // drop or renumber them. A chunked push claims its whole journal this way, so the chunks it
  // has not sent yet are frozen as well. The counter is released on every path that does
  // not hand the claim to the push body.
  const claimPending: Effect.Effect<ReadonlyArray<Mutation>, StoreError> = Semaphore.withPermit(
    overlayLock,
    Effect.gen(function* () {
      const pending = yield* store.pendingMutations;
      yield* adoptPending(pending);
      if (Arr.isReadonlyArrayEmpty(pending)) return pending;
      const highest = Arr.reduce(pending, new Map<string, number>(), (acc, m) =>
        m.mutationId > (acc.get(m.clientId) ?? 0) ? acc.set(m.clientId, m.mutationId) : acc
      );
      yield* Ref.update(pushInFlight, (n) => n + 1);
      yield* Effect.forEach(highest, ([clientId, upTo]) => store.markSent(clientId, upTo), {
        concurrency: 1,
        discard: true,
      }).pipe(Effect.onError(() => Ref.update(pushInFlight, (n) => n - 1)));
      return pending;
    })
  );

  // The room a chunk may take. The bound less the acknowledged tail and the chunks other pushes
  // have sent and not yet settled. Overlapping pushes share it: a chunk reserves its room under
  // `overlayLock`, so the tail and the reservations together never exceed the bound, and the reservation
  // is given back when the chunk's acknowledgement or failure has settled, or when the chunk is
  // interrupted (`sendChunk`). The reservation takes no more than `pullAheadAt` and no more than the
  // mutations left to send.
  const reservedRoom = yield* Ref.make(0);
  const reserveChunk = (remaining: number) =>
    Semaphore.withPermit(
      overlayLock,
      Effect.gen(function* () {
        const tail = yield* tailLocked();
        const room = unpulledLimit - tail.length - (yield* Ref.get(reservedRoom));
        const size = Math.max(0, Math.min(pullAheadAt, room, remaining));
        yield* Ref.update(reservedRoom, (n) => n + size);
        return size;
      })
    );
  const releaseChunk = (size: number) => Ref.update(reservedRoom, (n) => n - size);

  const pushClaimed = Effect.fn("legation/ClientEngine.pushClaimed")(function* (
    pending: ReadonlyArray<Mutation>
  ) {
    const started = yield* emitEngineEventSeq(
      { _tag: "PushStarted" },
      pending.map((mutation) => mutation.mutationId),
      soleClientId(pending)
    );
    return yield* pushSent(pending).pipe(ActivityLog.causedBy(started));
  });

  // The body of `pushClaimed`, after `PushStarted`: what it records is caused by that entry.
  const pushSent = Effect.fnUntraced(function* (pending: ReadonlyArray<Mutation>) {
    // The claimed journal goes out in chunks of at most the pull-ahead threshold, in id order,
    // one request at a time. Each chunk reserves the room the tail leaves (see `reserveChunk`), so a
    // chunk never takes the tail past the bound, and an odd bound, or a push that overlaps another,
    // is covered by the same reservation. Before every chunk after the first, a pull releases the tail
    // the earlier chunks left; a push whose first chunk finds no room pulls first. That pull is awaited,
    // and if it fails the push fails with it, so the unsent entries stay journaled for the next push.
    // Nothing is forked per chunk.
    // Reserve the room, send the chunk it sizes, and give the room back, as one acquire/use/release:
    // the reservation is taken uninterruptibly and released on every exit, so an interrupt cannot
    // leak it. Resolves to the mutations sent from `sent`, or 0 when the room is short.
    const sendChunk = (remaining: number, sent: number) =>
      Effect.acquireUseRelease(
        reserveChunk(remaining),
        (size) =>
          size < 1
            ? Effect.succeed(0)
            : Effect.gen(function* () {
                const response = yield* transport.push({
                  clientGroupId: options.clientGroupId,
                  mutations: pending.slice(sent, sent + size),
                  ...Defined.fields({ schemaVersion: options.schemaVersion }),
                });
                // Settle permanently-rejected mutations before the ack sweep, so a
                // rejected id reports `rejected` rather than `applied`.
                yield* settleRejected(response);
                // The applied entries keep their overlay effects in the unpulled tail
                // until a pull reports them, so the view does not change here.
                // Only a permanent rejection leaves the overlay now; reveal just those
                // collections.
                const rejected = yield* acknowledgePushed(response);
                yield* settleOwnApplied(response.lastMutationIds);
                yield* sampleJournalDepth; // the trim changed journal depth
                if (Arr.isReadonlyArrayNonEmpty(rejected)) {
                  yield* publishChange(rebuildFor(yield* collectionsTouchedByMutations(rejected)));
                }
                return size;
              }),
        (size) => releaseChunk(size)
      );
    let sent = 0;
    while (sent < pending.length) {
      const remaining = pending.length - sent;
      if (sent > 0) yield* pullBetweenChunks;
      let size = yield* sendChunk(remaining, sent);
      if (size < 1 && sent === 0) {
        yield* pullBetweenChunks;
        size = yield* sendChunk(remaining, sent);
      }
      // A pull that succeeded but left no room has not released the tail. Sending over it would take
      // the tail past the bound, so the push stops here as it does on a failed pull.
      if (size < 1) {
        return yield* new TransportError({
          message:
            "A pull released no room for the next chunk: the unpulled tail and the chunks other pushes have in flight still fill the bound; the unsent mutations stay journaled",
        });
      }
      sent += size;
    }
    // A tail that has reached half the bound starts a pull ahead of the bound.
    // The push does not wait for it. A push ended early still gets this check.
    if ((yield* Ref.get(unpulled)).length >= pullAheadAt) yield* pullAhead;
    yield* Metric.update(Telemetry.mutationsPushedTotal, sent);
    yield* Metric.update(Telemetry.pushesTotal, 1);
    yield* Metric.update(Telemetry.pushMutations, sent);
    return yield* emitEngineEvent({ _tag: "PushCompleted", mutations: sent });
  });

  // The claim is held for the whole round trip (through the ack sweep) and
  // released on every exit path, including failure and interruption, so a
  // transient push error never wedges the counter.
  const push: ClientEngine["push"] = withVersionLatch(
    Effect.acquireUseRelease(
      claimPending,
      (pending) => (Arr.isReadonlyArrayEmpty(pending) ? Effect.void : pushClaimed(pending)),
      (pending) =>
        Arr.isReadonlyArrayEmpty(pending) ? Effect.void : Ref.update(pushInFlight, (n) => n - 1)
    )
  ).pipe(Telemetry.withTriggerSpan(Telemetry.span.clientPush));

  // The distinct collections and individual rows a pulled patch touches,
  // computed before the patch is applied so a `Clear` can stand for every
  // collection the client currently holds (the patch would otherwise wipe
  // them). Put/Del name their collection and row id directly; a `Clear` has
  // no finite row list, so it contributes to `collections` only. Drives
  // collection- and row-scoped reactions (HTTP-cache tag invalidation)
  // via the `PullCompleted` event.
  interface PullTouched {
    readonly collections: ReadonlyArray<string>;
    readonly rows: ReadonlyArray<{ readonly collection: string; readonly id: RowId }>;
  }
  const pullTouchedCollections = Effect.fnUntraced(function* (
    patch: ReadonlyArray<PatchOp>
  ): Effect.fn.Return<PullTouched, StoreError> {
    const collections = new Set<string>();
    const rows: Array<{ readonly collection: string; readonly id: RowId }> = [];
    let cleared = false;
    for (const op of patch) {
      if (isClear(op)) {
        cleared = true;
        continue;
      }
      collections.add(op.collection);
      rows.push({ collection: op.collection, id: op.id });
    }
    if (cleared) {
      Arr.forEach(yield* store.listCollections, (collection) => collections.add(collection));
    }
    return { collections: [...collections], rows };
  });

  // The in-process roll-forward of a pull whose section failed after its release record.
  // The store finishes the record, as an open would; the copy is re-read before its next use,
  // since the store has released the tail. A failed roll-forward is logged and the pull reports its
  // own error. The store finishes the record on its next write or pull, and seals itself only when
  // the failure came after its read of the record. Holds `overlayLock`.
  const rollForwardPullLocked = (
    lastMutationIds: Readonly<Record<string, number>>
  ): Effect.Effect<void> =>
    // The store may have released part of the tail before it failed, so the copy and the cached
    // overlay are dropped whatever the outcome: a failed roll-forward must not leave a view that
    // still shows what the store no longer holds.
    Ref.set(unpulledStale, true).pipe(
      Effect.andThen(Ref.set(overlayCache, Option.none())),
      Effect.andThen(store.finishRelease),
      Effect.andThen(settleOwnApplied(lastMutationIds)),
      Effect.andThen(publishChange(REBUILD)),
      Effect.catch((error) =>
        Effect.logError(
          "ClientEngine: a pull release could not be finished; the store finishes it on its next write or pull, and seals itself only after a failure past its record read",
          {
            error,
          }
        )
      )
    );

  // The rebase of a pull that landed under pending mutations, as a patch: each
  // row whose effective value (confirmed, then the overlay) can have moved,
  // with its value now. Those are the pull's rows and the rows the overlay
  // wrote before the pull and writes after it; the overlay is a replay over
  // confirmed rows, so it leaves every other row as confirmed, which the pull
  // did not touch. `None`, for a rebuild instead, when the overlay cannot be
  // materialized (an unknown mutator, a handler that failed, a store error).
  const rebasedPatch = Effect.fnUntraced(
    function* (
      patch: ReadonlyArray<PatchOp>,
      before: ReadonlyMap<string, RowRef>
    ): Effect.fn.Return<Option.Option<ViewChange>, StoreError | MutatorError> {
      const view = yield* materialize;
      const rows = new Map(before);
      Arr.forEach(patch, (op) => {
        if (!isClear(op)) rows.set(rowKey(op.collection, op.id), op);
      });
      for (const [key, row] of writesOf(view)) rows.set(key, row);
      const ops = yield* Effect.forEach(
        rows.values(),
        ({ collection, id }) =>
          Effect.gen(function* () {
            const overlaid = view.get(collection);
            const value =
              overlaid === undefined
                ? Option.map(
                    Option.fromUndefinedOr(yield* store.getRow(collection, id)),
                    (row) => row.value
                  )
                : Option.map(Option.fromUndefinedOr(overlaid.get(id)), (row) => row.value);
            return Option.match(value, {
              onNone: (): OverlayOp => ({ _tag: "Del", collection, id }),
              onSome: (current): OverlayOp => ({ _tag: "Put", collection, id, value: current }),
            });
          }),
        { concurrency: 1 }
      );
      return Option.some<ViewChange>({ _tag: "Patch", ops });
    },
    Effect.catchTag(["MutatorError", "StoreError"], () => Effect.succeedNone)
  );

  // `windows` are the hashes of the subscriptions the pull sent, stored beside its cookie.
  const applyPull = Effect.fn("legation/ClientEngine.applyPull")(function* (
    response: PullResponse,
    windows: ReadonlyArray<string>
  ): Effect.fn.Return<PullTouched, StoreError> {
    // Settle the entries the pull reports as rejected before its watermark acknowledges
    // them. The watermark covers a rejected id (its bump is what rejects it), so
    // `settleOwnApplied` below would otherwise fold it as applied. The rejection
    // is a fact the server committed, so it settles now, before the store is written. A
    // failure after this point leaves the settlement in place: a repeat is a no-op.
    yield* settleRejected(response);
    // With an empty journal the patch ops are exactly the materialized-view
    // deltas, so observers maintain incrementally. With a pending overlay,
    // the rebase (confirmed patch + replay of whatever mutations remain
    // pending, and the vanishing of whatever just got acknowledged or
    // rejected) moves only the patch's rows and the rows either overlay
    // wrote, so observers get those rows' new effective values
    // (`rebasedPatch`). When the overlay before the pull was not
    // materialized, or the one after cannot be, the change is a Rebuild
    // scoped to the patch's and the pending mutations' collections; a reset
    // (`Clear`) still forces the unscoped fallback.
    const hasClear = response.patch.some(isClear);
    const touched = yield* pullTouchedCollections(response.patch);
    // One critical section: the overlay journal before this pull
    // (the unpulled tail, then pending), the confirmed-row write and the tail
    // release. A read that runs between the row write and the release would
    // otherwise see the new rows with the tail still replayed over them.
    // Reads and mutations wait on the store's patch write while the lock is
    // held (one IndexedDB transaction in the browser store). The section is
    // not failure-atomic: a store error after `applyPatch` leaves the rows
    // written and the tail unreleased, so the view double-counts until the
    // next successful pull.
    const section = yield* Semaphore.withPermit(
      overlayLock,
      Effect.gen(function* () {
        const before = yield* overlayJournalLocked();
        // The rows the overlay before this pull wrote, when it is materialized:
        // with the pull's rows and the next overlay's, every row the rebase can move.
        const beforeWrites = Option.map(
          yield* Ref.get(overlayCache),
          (view) => new Map(writesOf(view))
        );
        // With an atomic batch in the store, the release is one commit: the rows, the cookie,
        // the journal trim and the tail release, with no record. A failure before the commit point
        // leaves the store as it was; a failure reported after it may still have committed, so the
        // outcome is unknown. Either way the copy is re-read and the view rebuilt, as the record path
        // does on a failed section (rollForwardPullLocked). The in-memory steps follow the commit, in
        // the order the record path runs them, and sit under the same exit handler: a pull that dies
        // or is interrupted after the commit point rolls forward too, rather than leaving the tail
        // replayed over the committed rows.
        const commitPull = store.commitPull;
        if (commitPull !== undefined) {
          yield* Effect.gen(function* () {
            yield* commitPull({
              lastMutationIds: response.lastMutationIds,
              cookie: response.cookie,
              windows,
              patch: response.patch,
            });
            yield* updateIndexes(response.patch);
            yield* settleOwnApplied(response.lastMutationIds);
            yield* Ref.update(unpulled, (tail) =>
              tail.filter((m) => !isCoveredBy(response.lastMutationIds, m))
            );
            yield* Ref.set(overlayCache, Option.none());
            yield* sampleJournalDepth;
          }).pipe(Effect.onError(() => rollForwardPullLocked(response.lastMutationIds)));
          return { before, beforeWrites };
        }
        // A failure in this scope is rolled forward here, from the same record, as the open does.
        // If that fails too, the store finishes the record on its next write or pull. It seals itself
        // only when the failure came after its read of the record, so no later write runs over a
        // part-written release. The marker is written inside this scope too: a
        // `beginRelease` that reports failure may still have written it, so it is finished
        // either way, and finishing is a no-op when nothing landed.
        yield* Effect.gen(function* () {
          // The durable marker goes down before the first row, so a crash mid-section
          // is finished on the next open rather than double-counting.
          yield* store.beginRelease({
            lastMutationIds: response.lastMutationIds,
            cookie: response.cookie,
            windows,
            patch: response.patch,
          });
          yield* applyPatch(response.patch);
          // The cookie goes down before the release removes the record, so a crash between the
          // two leaves the next open to write it again, not an old cookie over new rows.
          yield* store.setCookie(response.cookie, windows);
          yield* acknowledgeLocked(response.lastMutationIds);
        }).pipe(Effect.onError(() => rollForwardPullLocked(response.lastMutationIds)));
        return { before, beforeWrites };
      })
    );
    const { before: journalBefore, beforeWrites } = section;
    const hadPending = Arr.isReadonlyArrayNonEmpty(journalBefore);
    let change: ViewChange;
    if (hasClear) {
      change = REBUILD;
    } else if (!hadPending) {
      change = { _tag: "Patch", ops: response.patch };
    } else {
      const rebased = yield* Option.match(beforeWrites, {
        onNone: () => Effect.succeedNone,
        onSome: (written) => rebasedPatch(response.patch, written),
      });
      if (Option.isSome(rebased)) {
        change = rebased.value;
      } else {
        const mutationCollections = yield* collectionsTouchedByMutations(journalBefore);
        change = rebuildFor(
          Option.map(mutationCollections, (scoped) => new Set([...touched.collections, ...scoped]))
        );
      }
    }
    // Atomic reveal: one change event after patch + ack (rebase is
    // recomputation in `materialize`).
    yield* publishChange(change);
    return touched;
  });

  // Pulls are serialised. Each pull runs in the fibre of the caller that holds `pullLock`,
  // so at most one request is in flight and the caller's context and interruption behave as they
  // always have. `pullsStarted` numbers each pull as it starts, and `pullsApplied` holds the number
  // of the last pull that was applied. A caller reads `pullsStarted` on entry and may skip its own
  // pull only when `pullsApplied > entry`: a pull that started after the caller's entry has been
  // applied while the caller waited, so it fetched everything the caller asked for. A pull that was
  // already in flight at entry may predate the caller's request, so it never counts. A failed pull
  // records nothing, so a caller queued behind it pulls for itself.
  const pullLock = yield* Semaphore.make(1);
  const pullsStarted = yield* Ref.make(0);
  const pullsApplied = yield* Ref.make(0);
  // What the last applied pull asked for (`pulledWith`), which a streamed patch
  // must match.
  const lastPulledWith = yield* Ref.make(Option.none<string>());
  // `pullsApplied` moves to this pull's number as soon as its rows are applied, before
  // `PullCompleted` is published, so an observer of that event reads the new count.
  const pullOnce = (number: number) =>
    withVersionLatch(
      Effect.gen(function* () {
        const started = yield* emitEngineEventSeq({ _tag: "PullStarted" });
        return yield* pullApplied(number).pipe(ActivityLog.causedBy(started));
      })
    );

  // The raw subscriptions plus the foreign windows their `exists` filters and
  // the named subscriptions' local subsets test (`withExistsWindows`).
  const subsetsToPull = (
    named: ReadonlyArray<{ readonly name: string; readonly argsEncoded: unknown }>
  ): Effect.Effect<ReadonlyArray<Subset.Subset>> =>
    Effect.gen(function* () {
      const raw = yield* Ref.get(subscriptions);
      const resolved = yield* Effect.forEach(named, resolveNamedSubset, { concurrency: 1 });
      return withExistsWindows(raw, Arr.getSomes(resolved));
    });

  // The body of `pullOnce`, after `PullStarted`: what it records is caused by that entry.
  const pullApplied = (number: number) =>
    Effect.gen(function* () {
      const cookie = yield* store.getCookie;
      const named = yield* Ref.get(namedSubs);
      const subsets = yield* subsetsToPull(named);
      const namedSubscriptions: ReadonlyArray<NamedSubscription> = named.map((entry) => ({
        name: entry.name,
        args: entry.argsEncoded,
      }));
      const response = yield* transport.pull({
        clientGroupId: options.clientGroupId,
        cookie,
        subscriptions: subsets,
        ...Defined.fields({
          namedSubscriptions: Arr.isReadonlyArrayNonEmpty(namedSubscriptions)
            ? namedSubscriptions
            : undefined,
        }),
        ...Defined.fields({ schemaVersion: options.schemaVersion }),
      });
      yield* settlePull(response, subsets, Ref.set(pullsApplied, number));
      yield* Ref.set(lastPulledWith, Option.some(pulledWith(subsets, namedSubscriptions)));
    });

  // Apply a pull's response: the rows, the totals, the metrics and
  // `PullCompleted`. `applied` runs once the rows are in, before the event.
  const settlePull = (
    response: PullResponse,
    subsets: ReadonlyArray<Subset.Subset>,
    applied: Effect.Effect<void>
  ) =>
    Effect.gen(function* () {
      // The pushed mutations parked until a pull reports them: the ones this
      // pull covers are what it confirmed, for the activity log.
      const parked = activity.enabled ? yield* Ref.get(unpulled) : [];
      const touched = yield* applyPull(response, subsets.map(Subset.hash));
      // The totals go in before the pull counts as applied, so a window the
      // marks call pulled has its total. One per subscription sent,
      // in order; anything else carries none.
      const reported = response.totals;
      yield* Ref.set(
        totals,
        reported !== undefined && reported.length === subsets.length
          ? subsets.flatMap((subset, index) => {
              const total = reported[index];
              return total === undefined ? [] : [{ subset, total }];
            })
          : []
      );
      yield* applied;
      yield* Metric.update(Telemetry.pullsTotal, 1);
      yield* Metric.update(Telemetry.pullPatchOps, response.patch.length);
      const mine = yield* currentClientId;
      yield* emitEngineEventSeq(
        {
          _tag: "PullCompleted",
          ops: response.patch.length,
          collections: touched.collections,
          rows: touched.rows,
        },
        Arr.flatMap(parked, (mutation) =>
          mutation.clientId === mine && isCoveredBy(response.lastMutationIds, mutation)
            ? [mutation.mutationId]
            : []
        )
      );
    });

  const pull: ClientEngine["pull"] = Effect.gen(function* () {
    const entry = yield* Ref.get(pullsStarted);
    yield* Semaphore.withPermit(
      pullLock,
      Effect.gen(function* () {
        if ((yield* Ref.get(pullsApplied)) > entry) return;
        const number = yield* Ref.updateAndGet(pullsStarted, (started) => started + 1);
        yield* pullOnce(number);
      })
    );
  }).pipe(Telemetry.withTriggerSpan(Telemetry.span.clientPull));

  // A streamed patch (`Poke.streamed`): the pull the server ran for this group.
  // It is applied as the answer to a pull, under the pull lock, only when the
  // replica's cookie is the one it was diffed from and the subscriptions are
  // the ones the last pull sent; the lock orders it with pulls, so a pull that
  // lands first moves the cookie and this one is dropped. It does not count as
  // a pull a caller waited for (`pullsApplied`): it may predate the caller.
  // Returns whether it was applied; a store failure returns false, and the
  // caller pulls instead.
  const applyStreamed = (streamed: StreamedPatch): Effect.Effect<boolean> =>
    Semaphore.withPermit(
      pullLock,
      Effect.gen(function* () {
        const cookie = yield* store.getCookie;
        const named = yield* Ref.get(namedSubs);
        const subsets = yield* subsetsToPull(named);
        const asked = pulledWith(
          subsets,
          named.map((entry) => ({ name: entry.name, args: entry.argsEncoded }))
        );
        if (
          cookie !== streamed.baseCookie ||
          !Option.contains(yield* Ref.get(lastPulledWith), asked)
        ) {
          return false;
        }
        const started = yield* emitEngineEventSeq({ _tag: "PullStarted" });
        yield* settlePull(streamed.response, subsets, Effect.void).pipe(
          ActivityLog.causedBy(started)
        );
        return true;
      })
    ).pipe(
      Effect.catch((error) =>
        Effect.logDebug(
          "ClientEngine: a streamed patch failed to apply; pulling instead",
          error
        ).pipe(Effect.as(false))
      ),
      Effect.tap((applied) =>
        Metric.update(Telemetry.streamedPatchesReceived(applied ? "applied" : "dropped"), 1)
      )
    );

  const totalOf: ClientEngine["totalOf"] = (subset) =>
    Effect.map(
      Ref.get(totals),
      (entries) =>
        entries.find(
          (entry) =>
            entry.subset.collection === subset.collection &&
            Coverage.sameConjuncts(entry.subset.where, subset.where)
        )?.total
    );

  const pullCounts: Effect.Effect<PullCounts> = Effect.all(
    {
      started: Ref.get(pullsStarted),
      applied: Ref.get(pullsApplied),
      stored: Ref.get(restoredWindows),
    },
    { concurrency: 1 }
  ).pipe(
    Effect.map(({ started, applied, stored }) => ({
      started,
      applied,
      restored: started === 0 ? stored : NOTHING_RESTORED,
    }))
  );

  const withPullsHeld: ClientEngine["withPullsHeld"] = (body) =>
    Semaphore.withPermit(pullLock, Effect.flatMap(pullCounts, body));

  const subscribeSubset = (subset: Subset.Subset): Effect.Effect<void> =>
    Ref.update(subscriptions, (current) =>
      current.some((s) => Subset.hash(s) === Subset.hash(subset)) ? current : [...current, subset]
    );

  // Seed confirmed rows and reveal them with one scoped rebuild, so observers
  // of the seeded collections re-materialize while others stay put. Confirmed
  // rows shifted, so the overlay cache is invalidated first.
  const seed: ClientEngine["seed"] = Effect.fn("legation/ClientEngine.seed")(function* (rows) {
    const touched = new Set<string>();
    // The row writes run under `overlayLock`, so a pull's release cannot be in flight across
    // them: the rows it writes and the release it records stay one section.
    yield* Semaphore.withPermit(
      overlayLock,
      Effect.gen(function* () {
        for (const row of rows) {
          yield* store.putRow(row.collection, {
            id: row.id,
            version: row.version,
            value: row.value,
          });
          touched.add(row.collection);
        }
      })
    );
    yield* updateIndexes(
      rows.map((row): PatchOp => ({
        _tag: "Put",
        collection: row.collection,
        id: row.id,
        version: row.version,
        value: row.value,
      }))
    );
    yield* invalidateOverlay;
    yield* publishChange(rebuildFor(Option.some(touched)));
  });

  // A direct store write (`Hydration.hydrate`) appends journal entries the map does not track;
  // adopt them so they settle like a locally journaled mutation. A failed read keeps the
  // map as it was (logged); the push claim adopts the journal again before it sends anything.
  // The read and the fold run under `overlayLock`, as every other journal writer does: a pull's
  // trim cannot land between them and leave an adopted id with no journal row behind it.
  const adoptJournal: Effect.Effect<void> = Semaphore.withPermit(
    overlayLock,
    store.pendingMutations.pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "ClientEngine: could not read the journal to track entries written directly to the store",
          { error }
        ).pipe(Effect.as<ReadonlyArray<Mutation>>([]))
      ),
      Effect.flatMap(adoptPending)
    )
  );

  // Reload the tail's in-memory copy from the store, as `adoptJournal` does for the journal: a
  // direct store write (`Hydration.hydrate`) parks entries the copy does not hold. A failed
  // read keeps the copy as it was, and is logged.
  const adoptUnpulled: Effect.Effect<void> = Semaphore.withPermit(
    overlayLock,
    store.unpulled.pipe(
      Effect.flatMap((entries) =>
        Ref.set(unpulled, entries).pipe(Effect.andThen(Ref.set(unpulledStale, false)))
      ),
      Effect.catch((error) =>
        Ref.set(unpulledStale, true).pipe(
          Effect.andThen(
            Effect.logWarning(
              "ClientEngine: could not reload the unpulled tail from the store; re-reading it before its next use",
              { error }
            )
          )
        )
      )
    )
  );

  // Re-read everything derived from the store and reveal it: the built indexes, the overlay
  // (confirmed rows plus the journal) and every observer. Shared by `clearRows` and by a direct
  // store write (`resyncAttachedEngines`).
  const reloadFromStore: Effect.Effect<void> = invalidateAllIndexes.pipe(
    Effect.andThen(adoptJournal),
    Effect.andThen(adoptUnpulled),
    Effect.andThen(adoptPulledWindows),
    Effect.andThen(invalidateOverlay),
    Effect.andThen(sampleJournalDepth),
    Effect.andThen(publishChange(REBUILD))
  );

  // Drop every confirmed row and reveal the empty view. A direct `store.clearRows` would
  // leave the view and the indexes showing the cleared rows.
  const clearRows: ClientEngine["clearRows"] = Semaphore.withPermit(
    overlayLock,
    store.clearRows
  ).pipe(Effect.andThen(reloadFromStore));

  // Register this engine for direct store writes for as long as its scope lasts.
  const attached = liveEngines.get(store) ?? new Set<Effect.Effect<void>>();
  attached.add(reloadFromStore);
  liveEngines.set(store, attached);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => attached.delete(reloadFromStore)).pipe(Effect.asVoid)
  );

  // Register or reuse the in-flight pull for a subset. Returns the deferred to
  // await plus whether this call owns the pull (only the owner runs it), so
  // concurrent prefetches of one subset collapse to a single pull.
  type PullDeferred = Deferred.Deferred<
    void,
    TransportError | SyncRejectedError | StoreError | MutatorError | VersionNotSupportedError
  >;
  type PullMap = HashMap.HashMap<string, PullDeferred>;
  type PullClaim = { readonly deferred: PullDeferred; readonly owner: boolean };
  const claimPull = (hash: string, own: PullDeferred): Effect.Effect<PullClaim> =>
    Ref.modify(ensurePulls, (map): readonly [PullClaim, PullMap] => {
      const existing = HashMap.get(map, hash);
      return Option.isSome(existing)
        ? [{ deferred: existing.value, owner: false }, map]
        : [{ deferred: own, owner: true }, HashMap.set(map, hash, own)];
    });

  const releasePull = (hash: string): Effect.Effect<void> =>
    Ref.update(ensurePulls, HashMap.remove(hash));

  // A single deduped pull for a subset: the owner runs `pull` and settles the
  // shared deferred; everyone else just awaits it.
  const dedupedPull = Effect.fn("legation/ClientEngine.dedupedPull")(function* (
    subset: Subset.Subset
  ): Effect.fn.Return<
    void,
    TransportError | SyncRejectedError | StoreError | MutatorError | VersionNotSupportedError
  > {
    const hash = Subset.hash(subset);
    const own = yield* Deferred.make<
      void,
      TransportError | SyncRejectedError | StoreError | MutatorError | VersionNotSupportedError
    >();
    const { deferred, owner } = yield* claimPull(hash, own);
    if (!owner) return yield* Deferred.await(deferred);
    const exit = yield* Effect.exit(pull.pipe(Telemetry.withTrigger("subscribe")));
    yield* releasePull(hash);
    yield* Deferred.done(own, exit);
    return yield* Deferred.await(own);
  });

  const ensureSubset: ClientEngine["ensureSubset"] = Effect.fn(
    "legation/ClientEngine.ensureSubset"
  )(function* (subset) {
    yield* subscribeSubset(subset);
    const rows = yield* query(subset);
    if (Arr.isReadonlyArrayNonEmpty(rows)) return;
    yield* dedupedPull(subset);
  });

  // Each leg's policy, limited to the failures it retries and counting the
  // retries it schedules (`legation_client_sync_retries_total`). `Schedule.tap`
  // runs only on a decision to recur, after the `while`, so neither a
  // non-transient failure nor the attempt that exhausts the policy counts.
  const counted = (
    policy: Schedule.Schedule<unknown>,
    operation: SyncFailure["operation"],
    retries: P.Predicate<unknown>
  ): Schedule.Schedule<unknown> => {
    const series = Telemetry.syncRetries(operation);
    return policy.pipe(
      Schedule.while(({ input }) => retries(input)),
      Schedule.tap(() => Metric.update(series, 1))
    );
  };
  const pushPolicy = counted(options.retry?.push ?? defaultRetryPolicy, "push", isTransient);
  const pullPolicy = counted(options.retry?.pull ?? defaultRetryPolicy, "pull", isTransient);
  const pokePolicy = counted(options.retry?.pokes ?? defaultRetryPolicy, "pokes", constTrue);

  // A network leg that survives transient failure via its policy, then
  // surfaces (never raises) whatever it could not recover from.
  // A version rejection is already handled by `onUpdateNeeded` inside
  // push/pull and is not a transient failure to retry or a terminal
  // `SyncFailure` to surface, so the loop swallows it here (the app was
  // already told to update). The journal is untouched, so pending intents
  // wait for an updated build.
  const attemptPush = push.pipe(
    Effect.retry(pushPolicy),
    Effect.catchTag("VersionNotSupportedError", () => Effect.void),
    Effect.catch((error) => surfaceFailure("push", error))
  );
  const attemptPull = pull.pipe(
    Effect.retry(pullPolicy),
    Effect.catchTag("VersionNotSupportedError", () => Effect.void),
    Effect.catch((error) => surfaceFailure("pull", error))
  );

  // Pull ahead of the bound. With no pokes and no `pullInterval`, nothing else pulls, so a long
  // run of pushes could fill the tail to the bound and stall. A push that takes the tail to half the bound
  // starts one `attemptPull` in the engine's scope, and the push does not wait for it. The flag
  // admits one such pull at a time and is cleared when it ends, failed or not, so a burst of pushes
  // past the threshold starts at most one pull in flight and a failed pull never blocks a later one.
  // Why half: the pull must land before the tail reaches the bound, and the headroom above the
  // threshold (the other half) has to absorb the pushes acknowledged while that pull is in flight.
  // A lower threshold pulls more often than a healthy transport needs; a higher one leaves too little
  // headroom for a slow pull.
  const pullAheadPending = yield* Ref.make(false);
  const pullAheadScope = yield* Effect.scope;
  const pullAhead: Effect.Effect<void> = Ref.modify(
    pullAheadPending,
    (pending) => [!pending, true] as const
  ).pipe(
    Effect.flatMap((claimed) =>
      claimed
        ? attemptPull.pipe(
            Telemetry.withTrigger("push"),
            Effect.ensuring(Ref.set(pullAheadPending, false)),
            Effect.forkIn(pullAheadScope),
            Effect.asVoid
          )
        : Effect.void
    )
  );

  // The pull a push runs before a chunk that needs the tail released. Unlike `attemptPull`, it
  // does not surface its failure: the push fails with it, and the sync loop's push retry and failure
  // surface take it from there. Transient failures are retried under `pullPolicy` first. A version
  // rejection already reached `onUpdateNeeded`, and a pull that is refused is still a stopped push, so
  // both fail the push as a TransportError; a server's refusal fails it as itself. Stopping is the only safe choice: sending on over a tail
  // that no pull has released would take it past the bound.
  const pullBetweenChunks: Effect.Effect<void, TransportError | SyncRejectedError | StoreError> =
    pull.pipe(
      Telemetry.withTrigger("push"),
      Effect.retry(pullPolicy),
      Effect.catchTags({
        VersionNotSupportedError: (error) =>
          Effect.fail(
            new TransportError({
              message: `A pull between chunks was refused: ${error.message}`,
              cause: error,
            })
          ),
        MutatorError: (error) =>
          Effect.fail(
            new TransportError({
              message: `A pull between chunks failed: ${error.message}`,
              cause: error,
            })
          ),
      })
    );

  const runSync = Effect.fnUntraced(function* (): Effect.fn.Return<void, never, Scope.Scope> {
    // Subscribe to the push trigger here, before anything is forked.
    // `Stream.fromPubSub` would subscribe only once the debounce's forked
    // upstream fibre first pulls, a few scheduler turns after this returns,
    // and a trigger published in between is lost; the connect leg below has
    // already read the journal by then, so that mutation would wait for
    // some unrelated push. Subscribing first leaves no gap: a mutation
    // journaled before this point is in the journal the connect leg reads,
    // and every later one queues a trigger on this subscription.
    const pushDebounce = options.syncLoop?.pushDebounce;
    const pushTriggers = pushDebounce === false ? undefined : yield* PubSub.subscribe(pushTrigger);
    // Pull on every poke; re-establish the poke stream with backoff, and
    // surface if it stays down (the replay-1 hub covers the resubscribe race).
    yield* Effect.forkScoped(
      Stream.runForEach(
        transport.pokes.pipe(
          Stream.retry(pokePolicy),
          Stream.mapEffect((poke) =>
            emitEngineEventSeq({
              _tag: "PokeReceived",
              ...Defined.fields({ reason: poke.reason }),
            }).pipe(
              Effect.tap(() => Metric.update(Telemetry.pokesReceivedTotal, 1)),
              Effect.flatMap((cause) =>
                Effect.map(Clock.currentTimeMillis, (receivedAt) => ({
                  receivedAt,
                  trigger: Telemetry.triggerOfPoke(poke),
                  cause,
                  streamed: poke.streamed,
                }))
              )
            )
          ),
          // While a pull is in flight the consumer below does not take the next poke, so pokes
          // wait here. The buffer keeps only the newest, so a burst costs one follow-up pull.
          //That is sound: a dropped poke arrived before the newer one was taken, and the
          // pull the consumer runs next starts after that, so it covers the dropped poke too.
          // Nothing is forked per poke.
          Stream.buffer({ capacity: 1, strategy: "sliding" })
        ),
        ({ receivedAt, trigger, cause, streamed }) =>
          // A streamed patch saves the pull when it applies; otherwise it is a poke.
          (streamed === undefined
            ? attemptPull
            : Effect.flatMap(applyStreamed(streamed), (applied) =>
                applied ? Effect.void : attemptPull
              )
          ).pipe(
            Telemetry.withTrigger(trigger),
            ActivityLog.causedBy(cause),
            Effect.andThen(Clock.currentTimeMillis),
            Effect.flatMap((now) => Metric.update(Telemetry.pokeLatencyMs, now - receivedAt))
          )
      ).pipe(
        Effect.catch((error) => surfaceFailure("pokes", error)),
        Background.reported("ClientEngine: the sync loop's poke leg")
      )
    );
    // Push + pull on (re)connect.
    yield* Effect.forkScoped(
      Stream.runForEach(transport.statusChanges, (status) =>
        status === "connected"
          ? attemptPush.pipe(Effect.andThen(attemptPull), Telemetry.withTrigger("reconnect"))
          : Effect.void
      ).pipe(Background.reported("ClientEngine: the sync loop's reconnect leg"))
    );
    // Auto-push after mutations. By default per tick: wait for a trigger, yield
    // so every fibre the current tick started can journal its own, drop the
    // triggers that queued meanwhile (this push drains their mutations), push.
    // Triggers published during the push queue for the next round.
    if (pushDebounce !== false && pushTriggers !== undefined) {
      const autoPush = attemptPush.pipe(Telemetry.withTrigger("mutation"));
      const pushes =
        pushDebounce === undefined
          ? Effect.forever(
              PubSub.takeAll(pushTriggers).pipe(
                Effect.andThen(Effect.yieldNow),
                Effect.andThen(PubSub.takeUpTo(pushTriggers, Number.POSITIVE_INFINITY)),
                Effect.andThen(autoPush)
              )
            )
          : Stream.fromSubscription(pushTriggers).pipe(
              Stream.debounce(pushDebounce),
              Stream.runForEach(() => autoPush)
            );
      yield* Effect.forkScoped(
        pushes.pipe(Background.reported("ClientEngine: the sync loop's push leg"))
      );
    }
    // Periodic pull: the correctness backstop when no pokes arrive.
    const pullInterval = options.syncLoop?.pullInterval;
    if (pullInterval !== undefined) {
      yield* Effect.forkScoped(
        attemptPull.pipe(
          Effect.repeat(Schedule.spaced(pullInterval)),
          Telemetry.withTrigger("interval"),
          Background.reported("ClientEngine: the sync loop's interval leg")
        )
      );
    }
  });

  const definitionOf = (mutator: string) => {
    const definition = options.mutators.mutators.get(mutator);
    return definition === undefined || !options.mutators.handlers.has(mutator)
      ? Effect.fail(new MutatorError({ message: `Unknown mutator: ${mutator}`, mutator }))
      : Effect.succeed(definition);
  };

  // Named queries: resolve a name to its client-side definition + subset.
  const queryDefOf = (
    name: string
  ): Effect.Effect<
    { readonly definition: Query.AnyQuery; readonly local: Query.LocalQuery<any> },
    QueryError
  > => {
    const definition = options.queries?.queries.get(name);
    const local = options.queries?.locals.get(name);
    return definition === undefined || local === undefined
      ? Effect.fail(new QueryError({ message: `Unknown query: ${name}`, query: name }))
      : Effect.succeed({ definition, local });
  };
  const localSubsetOf = (name: string, args: unknown): Effect.Effect<Subset.Subset, QueryError> =>
    queryDefOf(name).pipe(Effect.map(({ local }) => local(args)));
  const encodeQueryArgs = (name: string, args: unknown): Effect.Effect<unknown, QueryError> =>
    queryDefOf(name).pipe(
      Effect.flatMap(({ definition }) =>
        Schema.encodeUnknownEffect(definition.args)(args).pipe(
          Effect.mapError(
            (cause) =>
              new QueryError({ message: `Invalid args for query "${name}"`, query: name, cause })
          )
        )
      )
    );
  // Encode + key a named subscription, then update the registry with both.
  const updateNamedSubs = (
    name: string,
    args: unknown,
    update: (
      current: ReadonlyArray<{ name: string; argsEncoded: unknown; key: string }>,
      entry: { name: string; argsEncoded: unknown; key: string }
    ) => ReadonlyArray<{ name: string; argsEncoded: unknown; key: string }>
  ): Effect.Effect<void, QueryError> =>
    encodeQueryArgs(name, args).pipe(
      Effect.flatMap((argsEncoded) =>
        Ref.update(namedSubs, (current) =>
          update(current, { name, argsEncoded, key: namedKey(name, argsEncoded) })
        )
      )
    );

  const sameResult = (a: ReadonlyArray<LocalRow>, b: ReadonlyArray<LocalRow>): boolean =>
    a.length === b.length && a.every((row, i) => row.id === b[i]?.id && row.value === b[i]?.value);

  // One sequenced step's page transition for a query's LiveView: `before`/
  // `after` are the window slices pre/post this step, `reset` marks a
  // Rebuild-touching-this-collection or a gap collapse — the overlay could
  // have shifted any row, so a consumer cannot diff `before` against
  // `after`. `observeSubset` always takes `after` (a scoped rebuild that
  // skips this collection returns `before === after`, so `changesWith`
  // dedups it); `observeSubsetChanges` diffs `before`/`after`, or emits a
  // `reset` batch when `reset` is set — the single seq/gap/rebuild-skip
  // decision both observers share, so they can never step out of sync with
  // each other. Mutates `viewRef`/`lastSeenRef` as a side effect.
  interface ViewStep {
    readonly before: ReadonlyArray<LocalRow>;
    readonly after: ReadonlyArray<LocalRow>;
    readonly reset: boolean;
  }
  // `readSubset` re-reads the *current* subset on every step rather than
  // closing over a fixed one, so a retargeted window (`observeWindow`
  // below) picks up its widened `limit`/advanced `cursor` on the very next
  // Rebuild/gap-collapse — `observeSubset`/`observeSubsetChanges` (whose
  // subset never changes) just pass `Effect.succeed(subset)`.
  const advanceView = Effect.fnUntraced(function* (
    viewRef: Ref.Ref<LiveView.LiveView>,
    lastSeenRef: Ref.Ref<number>,
    readSubset: Effect.Effect<Subset.Subset>,
    item: SeqChange
  ): Effect.fn.Return<ViewStep, StoreError | MutatorError> {
    const lastSeen = yield* Ref.get(lastSeenRef);
    if (item.seq <= lastSeen) {
      const page = LiveView.result(yield* Ref.get(viewRef));
      return { before: page, after: page, reset: false };
    }
    const subset = yield* readSubset;
    if (item.seq === lastSeen + 1) {
      yield* Ref.set(lastSeenRef, item.seq);
      const view = yield* Ref.get(viewRef);
      const before = LiveView.result(view);
      if (rebuildSkips(item.change, subset.collection)) {
        return { before, after: before, reset: false };
      }
      const isRebuild = item.change._tag === "Rebuild";
      const next = isRebuild
        ? LiveView.makeIndexed(
            subset,
            yield* collectionRows(subset.collection),
            yield* indexForCollection(subset.collection)
          )
        : applyOps(view, subset.collection, item.change.ops);
      if (next !== view) yield* Ref.set(viewRef, next);
      return { before, after: LiveView.result(next), reset: isRebuild };
    }
    // A drop happened before this seq: collapse it into a full Rebuild.
    // Read the latest assigned seq FIRST, then re-materialize — the store
    // then reflects every change with seq ≤ latest, so advancing
    // `lastSeenRef` to `latest` safely skips any still-buffered changes
    // already folded into this rebuild (they would otherwise re-apply as
    // stale, regressing rows). A Rebuild subsumes the dropped Patches
    // (ADR-0008), so the view is correct.
    yield* Metric.update(Telemetry.changeCollapsesTotal, 1);
    const before = LiveView.result(yield* Ref.get(viewRef));
    const latest = yield* Ref.get(changeSeq);
    const next = LiveView.makeIndexed(
      subset,
      yield* collectionRows(subset.collection),
      yield* indexForCollection(subset.collection)
    );
    yield* Ref.set(viewRef, next);
    yield* Ref.set(lastSeenRef, latest);
    return { before, after: LiveView.result(next), reset: true };
  });

  const stepView = (
    viewRef: Ref.Ref<LiveView.LiveView>,
    lastSeenRef: Ref.Ref<number>,
    readSubset: Effect.Effect<Subset.Subset>,
    item: SeqChange
  ): Effect.Effect<ReadonlyArray<LocalRow>, StoreError | MutatorError> =>
    advanceView(viewRef, lastSeenRef, readSubset, item).pipe(Effect.map((step) => step.after));

  const stepViewChanges = (
    viewRef: Ref.Ref<LiveView.LiveView>,
    lastSeenRef: Ref.Ref<number>,
    readSubset: Effect.Effect<Subset.Subset>,
    item: SeqChange
  ): Effect.Effect<ReadonlyArray<RowChange.RowChange<LocalRow>>, StoreError | MutatorError> =>
    advanceView(viewRef, lastSeenRef, readSubset, item).pipe(
      Effect.map((step) =>
        step.reset ? RowChange.reset(step.after) : RowChange.diff(step.before, step.after)
      )
    );

  // Shared setup for `observeSubset`/`observeSubsetChanges`: establish the
  // live window a step at a time, so the two observers can never drift in
  // how they get there. Subscribe BEFORE snapshotting: the hub only
  // delivers to live subscribers, so a change published while we
  // materialize must land in this subscription's buffer — subscribing
  // after the snapshot silently loses it, and with no later change to
  // reveal the seq gap the observer sleeps through the write forever. The
  // seq is captured before materializing so the view reflects the store at
  // ≥ that seq, making the first live change contiguous.
  const initSubsetView = Effect.fnUntraced(function* (subset: Subset.Subset) {
    yield* noteAutoIndexFields(subset);
    const subscription = yield* PubSub.subscribe(changes);
    const startSeq = yield* Ref.get(changeSeq);
    const viewRef = yield* Ref.make(
      LiveView.makeIndexed(
        subset,
        yield* collectionRows(subset.collection),
        yield* indexForCollection(subset.collection)
      )
    );
    const lastSeenRef = yield* Ref.make(startSeq);
    return { subscription, viewRef, lastSeenRef };
  });

  const observeSubset = (subset: Subset.Subset) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { subscription, viewRef, lastSeenRef } = yield* initSubsetView(subset);
        const initial = LiveView.result(yield* Ref.get(viewRef));
        // Emit the page on each change, dropping re-emits when it didn't move
        // (e.g. a change outside the limit window, or a skipped stale seq).
        const readSubset = Effect.succeed(subset);
        return Stream.concat(
          Stream.succeed(initial),
          Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect((item) => stepView(viewRef, lastSeenRef, readSubset, item))
          )
        ).pipe(Stream.changesWith(sameResult));
      })
    );

  // A subset whose `exists` filters are resolved against the local rows of
  // the collections they test, as a backend resolves them against its own
  // (`Predicate.resolveExists`). The rows a filter tests are pulled with the
  // subscription that holds it (`withExistsWindows`), so once pulled the
  // answer is the server's; before then it can only miss rows, never add them.
  const resolvedSubset = (subset: Subset.Subset) =>
    PredicateModule.resolveExists(subset.where, (node) =>
      collectionRows(node.collection).pipe(
        Effect.map((rows) =>
          PredicateModule.existsValues(
            node,
            Arr.map(Arr.fromIterable(rows.values()), (row) => row.value)
          )
        )
      )
    ).pipe(Effect.map((where): Subset.Subset => ({ ...subset, where })));

  const queryResolved = (subset: Subset.Subset) =>
    PredicateModule.hasExists(subset.where)
      ? Effect.flatMap(resolvedSubset(subset), query)
      : query(subset);

  // Live form of `queryResolved`: a change to any collection can move an
  // `exists` filter's answer, so each change re-resolves and re-reads the
  // subset rather than stepping a view over one collection.
  const observeResolved = (subset: Subset.Subset) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(queryResolved(subset)),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => queryResolved(subset)))
        ).pipe(Stream.changesWith(sameResult));
      })
    );

  const observeSubsetChanges = (
    subset: Subset.Subset,
    changeOptions?: ObserveChangesOptions
  ): Stream.Stream<ReadonlyArray<RowChange.RowChange<LocalRow>>, StoreError | MutatorError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { subscription, viewRef, lastSeenRef } = yield* initSubsetView(subset);
        const initialRows = LiveView.result(yield* Ref.get(viewRef));
        // `includeInitial` emits the current window as `enter`s in its own
        // batch — no `reset` marker, since there is nothing to reset from.
        const initial: ReadonlyArray<ReadonlyArray<RowChange.RowChange<LocalRow>>> =
          changeOptions?.includeInitial === true && Arr.isReadonlyArrayNonEmpty(initialRows)
            ? [RowChange.enters(initialRows)]
            : [];
        const readSubset = Effect.succeed(subset);
        return Stream.concat(
          Stream.fromIterable(initial),
          Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect((item) => stepViewChanges(viewRef, lastSeenRef, readSubset, item)),
            Stream.filter((batch) => Arr.isReadonlyArrayNonEmpty(batch))
          )
        );
      })
    );

  // Engine-level reactive window retargeting: unlike `observeSubset`
  // (whose subset is fixed for the stream's lifetime), this tracks the
  // *current* subset in a `Ref` that `retarget` can widen/advance, and a
  // `retargetTick` that wakes the stream to reslice immediately — without
  // waiting for an unrelated engine change, and without the caller
  // resubscribing (`observe(widerSubset)`, which would rebuild `LiveView`
  // from scratch instead of reusing the maintained order).
  const observeWindow = Effect.fnUntraced(function* (
    subset: Subset.Subset
  ): Effect.fn.Return<WindowObservation, StoreError | MutatorError, Scope.Scope> {
    const { subscription, viewRef, lastSeenRef } = yield* initSubsetView(subset);
    const subsetRef = yield* Ref.make(subset);
    const retargetTick = yield* SubscriptionRef.make(0);
    // Subscribe to the retarget tick NOW, not when `rows` is eventually
    // pulled ("subscribe before snapshotting" discipline, applied
    // here too): `SubscriptionRef.changes` builds a lazily-subscribing
    // stream, so a `retarget()` call between `observeWindow` returning
    // and the caller actually consuming `rows` would otherwise publish
    // to a PubSub nobody is listening to yet and be silently missed.
    const retargetSubscription = yield* PubSub.subscribe(retargetTick.pubsub);
    const initial = LiveView.result(yield* Ref.get(viewRef));

    const retarget: WindowObservation["retarget"] = Effect.fnUntraced(function* (window) {
      const previous = yield* Ref.get(subsetRef);
      const limit = window.limit !== undefined ? window.limit : previous.limit;
      const cursor = window.cursor !== undefined ? window.cursor : previous.cursor;
      if (limit === previous.limit && cursor === previous.cursor) return;
      const nextSubset: Subset.Subset = {
        ...previous,
        ...Defined.fields({ limit, cursor }),
      };
      yield* Ref.set(subsetRef, nextSubset);
      yield* Ref.update(viewRef, (view) => LiveView.retarget(view, window));
      // Widen this observation's tracked subscription entry in place —
      // matched by the *previous* subset's hash, since limit/cursor are
      // part of what `Subset.hash` covers — so the next pull fetches the
      // wider window from the server too. A caller that never
      // `subscribe`d this exact subset has no server-tracked entry to
      // widen; the local reslice above still runs over whatever rows
      // are already synced.
      const previousHash = Subset.hash(previous);
      yield* Ref.update(subscriptions, (current) =>
        current.map((s) => (Subset.hash(s) === previousHash ? nextSubset : s))
      );
      yield* SubscriptionRef.update(retargetTick, (n) => n + 1);
    });

    const readSubset = Ref.get(subsetRef);
    const engineChanges = Stream.fromSubscription(subscription).pipe(
      Stream.mapEffect((item) => stepView(viewRef, lastSeenRef, readSubset, item))
    );
    // The eager subscription above only ever delivers ticks published
    // *after* it was established — no replay of the seeded current
    // value (0) to skip, unlike `SubscriptionRef.changes`.
    const retargetChanges = Stream.fromSubscription(retargetSubscription).pipe(
      Stream.mapEffect(() => Ref.get(viewRef).pipe(Effect.map(LiveView.result)))
    );
    const rows = Stream.concat(
      Stream.succeed(initial),
      Stream.merge(engineChanges, retargetChanges)
    ).pipe(Stream.changesWith(sameResult));

    return { rows, retarget };
  });

  // Projected observe: map each page through `select` and drop consecutive
  // equal projections, so a change to a field the projection ignores never
  // re-emits. Without `select` it is the plain rows stream (whole-page dedup
  // still handled inside `observeSubset`).
  const observeProjected = <B>(
    subset: Subset.Subset,
    observeOptions?: ObserveOptions<LocalRow, B>
  ): Stream.Stream<B | ReadonlyArray<LocalRow>, StoreError | MutatorError> => {
    const base = observeSubset(subset);
    if (observeOptions === undefined) return base;
    const equals = observeOptions.equals ?? ((a: B, b: B) => a === b);
    return base.pipe(Stream.map(observeOptions.select), Stream.changesWith(equals));
  };

  const queryAggregate = (subset: Subset.Subset, agg: Aggregate.Aggregate) =>
    query(subset).pipe(Effect.map((rows) => Aggregate.compute(agg, rows)));
  const queryAggregateGrouped = (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate,
    groupBy: string
  ) => query(subset).pipe(Effect.map((rows) => Aggregate.computeGrouped(agg, rows, groupBy)));

  /**
   * A push-based reducer over a subset's raw row ops, feeding
   * {@link observeAggregateSubset}: `init` builds state from a full
   * collection scan (subscribe time, `Rebuild`, and gap-collapse), `applyOps`
   * folds a `Patch`'s row-level deltas in place, and `value`/`sameValue`
   * extract + dedupe the observable result.
   */
  interface AggregateReducer<S, V> {
    readonly init: (rows: ReadonlyArray<LocalRow>) => S;
    readonly applyOps: (state: S, ops: ReadonlyArray<PatchOp | OverlayOp>) => S;
    readonly value: (state: S) => V;
    readonly sameValue: (a: V, b: V) => boolean;
  }

  // Live aggregate over a subset's raw row ops: mirrors `observeSubset`'s
  // seq/gap-collapse handling, but folds a `reducer`'s state instead of
  // maintaining a `LiveView`. A `Patch` folds only the ops it carries, in
  // place; a `Rebuild` (or a seq-gap collapse) re-derives state from a full
  // collection scan, same as the page-observing path's `LiveView.make`.
  const observeAggregateSubset = <S, V>(
    subset: Subset.Subset,
    reducer: AggregateReducer<S, V>
  ): Stream.Stream<V, StoreError | MutatorError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const startSeq = yield* Ref.get(changeSeq);
        const stateRef = yield* Ref.make(
          reducer.init(yield* collectionRowsArray(subset.collection))
        );
        const lastSeenRef = yield* Ref.make(startSeq);
        const initial = reducer.value(yield* Ref.get(stateRef));

        const applyContiguousAgg = Effect.fnUntraced(function* (
          change: ViewChange
        ): Effect.fn.Return<V, StoreError | MutatorError> {
          const state = yield* Ref.get(stateRef);
          if (rebuildSkips(change, subset.collection)) return reducer.value(state);
          const next = P.isTagged(change, "Rebuild")
            ? reducer.init(yield* collectionRowsArray(subset.collection))
            : reducer.applyOps(state, change.ops);
          yield* Ref.set(stateRef, next);
          return reducer.value(next);
        });

        const collapseAggregateToRebuild = Effect.fnUntraced(function* (): Effect.fn.Return<
          V,
          StoreError | MutatorError
        > {
          yield* Metric.update(Telemetry.changeCollapsesTotal, 1);
          const latest = yield* Ref.get(changeSeq);
          const next = reducer.init(yield* collectionRowsArray(subset.collection));
          yield* Ref.set(stateRef, next);
          yield* Ref.set(lastSeenRef, latest);
          return reducer.value(next);
        });

        const stepAggregateView = Effect.fnUntraced(function* (
          item: SeqChange
        ): Effect.fn.Return<V, StoreError | MutatorError> {
          const lastSeen = yield* Ref.get(lastSeenRef);
          if (item.seq <= lastSeen) return reducer.value(yield* Ref.get(stateRef));
          if (item.seq === lastSeen + 1) {
            yield* Ref.set(lastSeenRef, item.seq);
            return yield* applyContiguousAgg(item.change);
          }
          return yield* collapseAggregateToRebuild();
        });

        return Stream.concat(
          Stream.succeed(initial),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(stepAggregateView))
        ).pipe(Stream.changesWith(reducer.sameValue));
      })
    );

  const observeAggregate = (subset: Subset.Subset, agg: Aggregate.Aggregate) =>
    isWindowed(subset)
      ? Aggregate.observe(observeSubset(subset), agg)
      : observeAggregateSubset(subset, {
          init: (rows) => Aggregate.initState(agg, Subset.apply(rows, subset)),
          applyOps: (state, ops) => applyAggregatePatch(state, agg, subset, ops),
          value: Aggregate.stateValue,
          sameValue: Aggregate.sameValue,
        });
  const observeAggregateGrouped = (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate,
    groupBy: string
  ) =>
    isWindowed(subset)
      ? Aggregate.observeGrouped(observeSubset(subset), agg, groupBy)
      : observeAggregateSubset(subset, {
          init: (rows) => Aggregate.initGroupedState(agg, Subset.apply(rows, subset), groupBy),
          applyOps: (state, ops) => applyAggregateGroupedPatch(state, agg, subset, groupBy, ops),
          value: Aggregate.groupedStateValue,
          sameValue: Aggregate.sameGroupedValue,
        });

  // Journal a mutation and reveal its local effects. The whole body runs
  // under `overlayLock`: appending to the store then tracking the
  // handler's effects directly onto the cached overlay must be atomic with
  // respect to `materialize`'s fill and any other mutation's tracked write,
  // or a concurrent invalidation (push ack, pull, seed) could be clobbered
  // by this call's stale `Ref.set` once it finishes (see `invalidateOverlay`).
  const journal = (
    mutator: string,
    encoded: unknown,
    decodedArgs: unknown,
    outcome?: Deferred.Deferred<MutationOutcome>
  ) =>
    Semaphore.withPermit(
      overlayLock,
      Effect.gen(function* () {
        // Snapshot the journal *before* appending, so the tracked-write
        // fallback below replays exactly the mutations already pending —
        // not this one too (it is appended next, so `store.pendingMutations`
        // would otherwise double-count it: once from the replay, once from
        // `trackedWriter`). Only a cold overlay cache needs that replay: a
        // warm one already holds the pending set's effects, so the journal
        // (every pending body, on a durable store) is read only when the
        // cache is cold. The lock held here keeps the cache as found
        // until `applyMutationToOverlayLocked` writes it.
        const cachedBefore = yield* Ref.get(overlayCache);
        const base: OverlayBase = Option.isNone(cachedBefore)
          ? { _tag: "Cold", journalBefore: yield* overlayJournalLocked() }
          : { _tag: "Warm", view: cachedBefore.value };
        const clientId = yield* currentClientId;
        const journaledAt = yield* Clock.currentTimeMillis;
        // Allocate the id and append as one store step: a refused or
        // failed append must not consume an id, or the next push hits a gap
        // the backends reject.
        const { mutationId } = yield* store.appendNext({
          clientId,
          mutator,
          args: encoded,
          createdAt: journaledAt,
        });
        // Register the `mutateWithAck` deferred before the lock is released:
        // a compaction also takes it, so the id cannot be renumbered
        // between being allocated and being keyed here.
        if (outcome !== undefined) {
          yield* Ref.update(acks, (map) => new Map(map).set(mutationId, outcome));
        }
        yield* sampleJournalDepth; // the append changed journal depth
        yield* SubscriptionRef.update(mutationStates, (map) =>
          MutationState.journaled(map, { mutationId, mutator, args: encoded, journaledAt })
        );
        const journaled = yield* emitEvent(mutationId, "journaled");
        // Apply the handler's effects onto the cached overlay in place and
        // publish exactly what it did as a Patch, rather than invalidating
        // the cache and forcing every observer to re-materialize.
        const change = yield* applyMutationToOverlayLocked(mutator, encoded, decodedArgs, base);
        yield* publishChange(change).pipe(ActivityLog.causedBy(journaled));
        yield* signalPush; // the sync loop auto-pushes this unless `pushDebounce: false`
        return mutationId;
      })
    );
  // Validate the decoded args now (fail fast at the call site) and produce the
  // journal's encoded (wire/persistence) form — shared by `mutate` and
  // `mutateWithAck`.
  const encodeFor = Effect.fnUntraced(function* (
    mutator: string,
    args: unknown
  ): Effect.fn.Return<unknown, MutatorError> {
    const definition = yield* definitionOf(mutator);
    return yield* Schema.encodeUnknownEffect(definition.args)(args).pipe(
      Effect.mapError(invalidArgs(mutator))
    );
  });

  // Validate encoded (wire) args by decoding them against the mutator's schema
  // — shared by `mutateEncoded` and `beginFormMutationEncoded`.
  const decodeFor = Effect.fnUntraced(function* (
    mutator: string,
    encoded: unknown
  ): Effect.fn.Return<unknown, MutatorError> {
    const definition = yield* definitionOf(mutator);
    return yield* Schema.decodeUnknownEffect(definition.args)(encoded).pipe(
      Effect.mapError(invalidArgs(mutator))
    );
  });

  // The client half of an enhanced form submit (ADR-0030 §4). The entry
  // is overlaid under the form client's id but never journaled: the form
  // action delivers it. It holds one place of the tail's bound from the start
  // (`reserveChunk`), so parking it on acknowledgement never takes the tail
  // past the bound. A pull that covers the form client releases it from the
  // tail as it releases a pushed mutation (`acknowledgeLocked`).
  const engineScope = yield* Effect.scope;
  const signalPull = Effect.forkIn(
    pull.pipe(Effect.ignore, Telemetry.withTrigger("push")),
    engineScope
  ).pipe(Effect.asVoid);
  // `args.encoded` is what the tail persists; `args.decoded` is what the
  // local handler runs on.
  const beginForm = Effect.fn("legation/ClientEngine.beginForm")(function* (
    form: FormClient,
    mutator: string,
    args: FormArgs
  ) {
    const entry: Mutation = {
      clientId: form.clientId,
      mutationId: form.mutationId,
      mutator,
      args: args.encoded,
      createdAt: yield* Clock.currentTimeMillis,
    };
    const reserved = yield* reserveChunk(1);
    const change = yield* Semaphore.withPermit(
      overlayLock,
      Effect.gen(function* () {
        const cachedBefore = yield* Ref.get(overlayCache);
        const base: OverlayBase = Option.isNone(cachedBefore)
          ? { _tag: "Cold", journalBefore: yield* overlayJournalLocked() }
          : { _tag: "Warm", view: cachedBefore.value };
        yield* Ref.update(formsInFlight, (forms) => [...forms, entry]);
        return yield* applyMutationToOverlayLocked(mutator, args.encoded, args.decoded, base);
      })
    ).pipe(Effect.onError(() => releaseChunk(reserved)));
    yield* publishChange(change);
    const open = yield* Ref.make(true);
    // End the entry once: take it out of the in-flight list, park it when
    // `park` and it holds a place, give the place back, and pull.
    const end = Effect.fnUntraced(function* (park: boolean) {
      if (!(yield* Ref.getAndSet(open, false))) return;
      // Whether parking succeeds or the store fails it, the entry has
      // left the in-flight list: rebuild the overlay and pull, so a
      // failed park shows the server's state rather than a stale overlay.
      yield* Semaphore.withPermit(
        overlayLock,
        Effect.gen(function* () {
          yield* Ref.update(formsInFlight, (forms) => forms.filter((m) => m !== entry));
          if (park && reserved > 0) {
            const held = yield* tailLocked();
            yield* store.parkUnpulled([entry]);
            yield* Ref.set(unpulled, [...held, entry]);
          }
        }).pipe(Effect.ensuring(Ref.set(overlayCache, Option.none())))
      ).pipe(
        Effect.ensuring(
          releaseChunk(reserved).pipe(
            Effect.andThen(publishChange(REBUILD)),
            Effect.andThen(signalPull)
          )
        )
      );
    });
    const submission: FormSubmission = {
      form,
      settle: (ruling) => end(ruling.phase === "acknowledged"),
      abandon: end(false).pipe(Effect.ignore),
    };
    return submission;
  });

  // Resolve one named subscription to its local subset, skipping (undefined)
  // any whose args can no longer decode or whose query is unregistered — a
  // read-only best effort for introspection, never a failure.
  const resolveNamedSubset = (entry: {
    readonly name: string;
    readonly argsEncoded: unknown;
  }): Effect.Effect<Option.Option<Subset.Subset>> =>
    queryDefOf(entry.name).pipe(
      Effect.flatMap(({ definition, local }) =>
        Schema.decodeUnknownEffect(definition.args)(entry.argsEncoded).pipe(
          Effect.map((decoded) => Option.some(local(decoded)))
        )
      ),
      Effect.catchTag(["QueryError", "SchemaError"], () => Effect.succeedNone)
    );

  // Read-only snapshot of every active subset: raw subscriptions plus each
  // named subscription resolved through its local factory. The introspection
  // seam — reads the Refs internally, exposes only the resolved subsets.
  const activeSubscriptions = Effect.fnUntraced(function* (): Effect.fn.Return<
    ReadonlyArray<Subset.Subset>
  > {
    const raw = yield* Ref.get(subscriptions);
    const named = yield* Ref.get(namedSubs);
    const resolved = yield* Effect.forEach(named, resolveNamedSubset, { concurrency: 1 });
    return [...raw, ...Arr.getSomes(resolved)];
  });

  // Fallthrough reads made in the same tick go to the server as one read (ADR-0025).
  const transportRead = transport.read;
  const readThrough =
    transportRead === undefined
      ? undefined
      : ReadBatch.make((subsets: ReadonlyArray<Subset.Subset>) =>
          transportRead({
            clientGroupId: options.clientGroupId,
            subsets,
            ...Defined.fields({ schemaVersion: options.schemaVersion }),
          }).pipe(Effect.map((response) => response.rows))
        );
  return ClientEngine.of({
    mutate: (mutator, args) =>
      encodeFor(mutator, args).pipe(
        Effect.flatMap((encoded) => journal(mutator, encoded, args)),
        Effect.asVoid
      ),
    // Decoding validates the encoded form; the journal keeps it as-is.
    mutateEncoded: (mutator, args) =>
      decodeFor(mutator, args).pipe(
        Effect.flatMap((decoded) => journal(mutator, args, decoded)),
        Effect.asVoid
      ),
    mutateWithAck: Effect.fn("legation/ClientEngine.mutateWithAck")(function* (mutator, args) {
      const encoded = yield* encodeFor(mutator, args);
      const deferred = yield* Deferred.make<MutationOutcome>();
      const mutationId = yield* journal(mutator, encoded, args, deferred);
      return { mutationId, acknowledged: Deferred.await(deferred) };
    }),
    beginFormMutation: (form, mutator, args) =>
      encodeFor(mutator, args).pipe(
        Effect.flatMap((encoded) => beginForm(form, mutator, { encoded, decoded: args }))
      ),
    beginFormMutationEncoded: (form, mutator, args) =>
      // Decoding validates the encoded form; the tail keeps it as-is.
      decodeFor(mutator, args).pipe(
        Effect.flatMap((decoded) => beginForm(form, mutator, { encoded: args, decoded }))
      ),
    subscribe: subscribeSubset,
    seed,
    clearRows,
    ensureSubset,
    unsubscribe: (subset) =>
      Ref.update(subscriptions, (current) =>
        current.filter((s) => Subset.hash(s) !== Subset.hash(subset))
      ),
    subscribeQuery: (name, args) =>
      updateNamedSubs(name, args, (current, entry) =>
        current.some((e) => e.key === entry.key) ? current : [...current, entry]
      ).pipe(Effect.andThen(publishChange(REBUILD))),
    unsubscribeQuery: (name, args) =>
      updateNamedSubs(name, args, (current, entry) => current.filter((e) => e.key !== entry.key)),
    query,
    queryNamed: (name, args) => localSubsetOf(name, args).pipe(Effect.flatMap(queryResolved)),
    observe: observeProjected,
    observeWindow,
    observeChanges: observeSubsetChanges,
    queryAggregate,
    queryAggregateGrouped,
    observeAggregate,
    observeAggregateGrouped,
    observeNamed: (name, args) =>
      Stream.unwrap(
        localSubsetOf(name, args).pipe(
          Effect.map((subset) =>
            PredicateModule.hasExists(subset.where)
              ? observeResolved(subset)
              : observeSubset(subset)
          )
        )
      ),
    push,
    pull,
    pullCounts,
    withPullsHeld,
    totalOf,
    dropIfPending,
    reset,
    identity: store.getIdentity,
    quarantines: store.quarantines,
    quarantinedMutations: store.quarantinedMutations,
    discardQuarantine: store.discardQuarantine,
    ...Defined.fields({ readThrough }),
    runSync: runSync(),
    syncFailures: Stream.fromPubSub(failures),
    recentSyncFailures: Ref.get(recentFailures),
    engineEvents: Stream.fromPubSub(engineEventsHub),
    revealedChanges: Effect.map(PubSub.subscribe(revealedHub), Stream.fromSubscription),
    activeSubscriptions: activeSubscriptions(),
    // mutation stream, now a filtered projection of the one hub.
    mutationEvents: Stream.fromPubSub(engineEventsHub).pipe(
      Stream.map(toMutationEvent),
      Stream.filter(Option.isSome),
      Stream.map((event) => event.value)
    ),
    // The keyed mutation-state map: current value now, then every change.
    mutationStates: SubscriptionRef.changes(mutationStates),
  });
});

/** Layer building the engine from ClientStore + ClientTransport. */
export const layer = (
  options: ClientEngineOptions
): Layer.Layer<ClientEngine, never, ClientStore | ClientTransport> =>
  Layer.effect(ClientEngine)(make(options));
