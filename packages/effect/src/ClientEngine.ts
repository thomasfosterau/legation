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

import { constTrue } from "effect/Function";
import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ActivityLog from "./ActivityLog.js";
import * as Attachment from "./Attachment.js";
import * as Aggregate from "./Aggregate.js";
import * as Background from "./internal/Background.js";
import * as EngineOverlay from "./internal/engine/Overlay.js";
import * as EngineIndexes from "./internal/engine/Indexes.js";
import * as LocalRows from "./internal/engine/LocalRows.js";
import type { Indexes } from "./internal/engine/Indexes.js";
import * as EngineEvents from "./internal/engine/Events.js";
import * as EnginePublicPulls from "./internal/engine/PublicPulls.js";
import * as EnginePullLoop from "./internal/engine/PullLoop.js";
import type { Asked, PullLoop, PullTouched, SharedPullDeps } from "./internal/engine/PullLoop.js";
import * as EnginePushLoop from "./internal/engine/PushLoop.js";
import * as EngineNamedQueries from "./internal/engine/NamedQueries.js";
import * as EngineForms from "./internal/engine/Forms.js";
import * as EngineReset from "./internal/engine/Reset.js";
import type { Forms } from "./internal/engine/Forms.js";
import type { NamedEntry, NamedQueries } from "./internal/engine/NamedQueries.js";
import type { SharedRows } from "./internal/SharedRows.js";
import type { Events, SeqChange } from "./internal/engine/Events.js";
import type { Overlay, OverlayState, OverlayOp, OverlayBase } from "./internal/engine/Overlay.js";
import { REBUILD, rebuildFor, isClear } from "./internal/engine/Overlay.js";
import {
  hydrate as hydrateStore,
  type HydrateOptions,
  type Snapshot,
} from "./internal/HydrationStore.js";
import * as ReadBatch from "./internal/ReadBatch.js";
import * as Coverage from "./Coverage.js";
import type { RowId, RowVersion } from "./Collection.js";
import { ClientStore, NO_COMPACTION, freezePending, type CompactionResult } from "./ClientStore.js";
import type { ClientViewError } from "./ClientView.js";
import * as Identity from "./Identity.js";
import * as IdentityGate from "./internal/IdentityGate.js";
import {
  MutatorError,
  QueryError,
  StoreError,
  SyncRejectedError,
  TransportError,
  VersionNotSupportedError,
  type SealError,
} from "./Errors.js";
import type { Sealer } from "./internal/Seal.js";
import * as LiveView from "./LiveView.js";
import { isLocalMutation, type MutatorRegistry } from "./Mutator.js";
import * as MutationState from "./MutationState.js";
import * as Problems from "./Problems.js";
import * as PredicateModule from "./Predicate.js";
import type {
  ClientGroupId,
  Mutation,
  MutationId,
  PatchOp,
  PullResponse,
  PushResponse,
  ReadRequest,
  ReadResponse,
  SharedPullRequest,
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
 * A {@link LocalRow} whose `value` is refined to the collection's stored row
 * type `A` (`Collection.StoredOf`, ADR-0041). Produced by the typed
 * `query`/`observe` overloads when handed a {@link Subset.TypedSubset}. The
 * refinement is a trust-cast: server data already passed the row schema on
 * write, so the read path never decodes (ADR-0014); only the static type is
 * narrowed, to the form the replica actually holds.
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
export type WindowRetarget = Subset.WindowRetarget;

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
 *   `mutateEncoded`, or `mutateWithAck`), or a journal entry hydration appended
 *   was adopted into this engine, once per entry.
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
 * The subsets a pull asks for: the raw subscriptions, then the foreign rows
 * each `exists` filter of a subscription tests (its collection where its
 * `where` holds), so the replica can resolve the filter itself. The server
 * refuses an `Exists` from a client, so a window whose own `where` nests one is
 * widened past it; the nested one has a window too, and the replica applies
 * both. A window already asked for is not repeated.
 */
const withExistsWindows = (
  raw: ReadonlyArray<Subset.Subset>,
  named: ReadonlyArray<Subset.Subset>
): ReadonlyArray<Subset.Subset> => {
  const windows = [...raw, ...named].flatMap((subset) =>
    PredicateModule.existsNodes(subset.where).map((node) =>
      Subset.make({ collection: node.collection, where: PredicateModule.widenExists(node.where) })
    )
  );
  const asked = new Set(raw.map(Subset.hash));
  const extra = Array.dedupeWith(
    windows.filter((window) => !asked.has(Subset.hash(window))),
    (left, right) => Subset.hash(left) === Subset.hash(right)
  );
  return Array.isReadonlyArrayEmpty(extra) ? raw : [...raw, ...extra];
};

/** Whether two row lists hold the same ids and values in the same order. */
const sameResult = (left: ReadonlyArray<LocalRow>, right: ReadonlyArray<LocalRow>): boolean =>
  left.length === right.length &&
  left.every((row, index) => row.id === right[index]?.id && row.value === right[index]?.value);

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
export type ViewChange =
  | { readonly _tag: "Patch"; readonly ops: ReadonlyArray<PatchOp | OverlayOp> }
  | { readonly _tag: "Rebuild"; readonly collections?: ReadonlySet<string> };

/**
 * Most acknowledged-but-unpulled mutations the engine keeps in the overlay.
 * A push acknowledges entries that the next pull reports. The tail
 * never grows past this bound: a push sends only as many mutations as the
 * room left, and a full tail waits for a pull. Nothing releases an
 * entry early.
 */
const UNPULLED_LIMIT = 1024;

/** The most mutations one push carries, whatever `unpulledLimit` is: under a server's own limit. */
const MAX_PUSH = 512;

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
  subset.limit !== undefined || subset.cursor !== undefined || subset.after !== undefined;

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

/** What becomes of an account that never signed out when another takes over: `Accounts.switchTo`. */
export type Last = "lock" | "keep";

/** Options for {@link ClientEngine.reset}. */
export interface ResetOptions {
  /**
   * With {@link ClientEngineOptions.accounts}, what becomes of the last account. An engine over one
   * replica has nowhere to keep it, so `"keep"` fails.
   */
  readonly last?: Last;
}

/**
 * The replicas of a device that holds several accounts (`Accounts.open`). An engine built over
 * them runs on the active account's, and a {@link ClientEngine.reset} moves it to another.
 */
export interface Replicas {
  /** The ids the active account's mutations and requests go under. */
  readonly current: Effect.Effect<{
    readonly clientId: string;
    readonly clientGroupId: ClientGroupId;
  }>;
  /** What moving to `next` would be: `Upgrade` where the signed-out replica becomes its own. */
  readonly plan: (
    next: Identity.Fingerprint,
    options: ResetOptions
  ) => Effect.Effect<
    { readonly current: Identity.Fingerprint; readonly transition: Identity.Transition },
    StoreError
  >;
  /**
   * Lock or keep the active account's replica and open `next`'s in its place. Called with no
   * request or write under way. After a failure the replica in place may be either one's.
   */
  readonly move: (
    next: Identity.Fingerprint,
    options: ResetOptions
  ) => Effect.Effect<Pick<ResetOutcome, "quarantined" | "released">, StoreError>;
  /**
   * Before a sign-out: try to send what is unsent, for the time the app sets. It cannot fail, as the
   * lock seals what is left.
   */
  readonly sendFirst: (next: Identity.Fingerprint, options: ResetOptions) => Effect.Effect<void>;
  /**
   * Fails where the move would have to lock the active account and cannot, with a `SealError` as the
   * cause, having changed nothing. Called with no write under way.
   */
  readonly prepare: (
    next: Identity.Fingerprint,
    options: ResetOptions
  ) => Effect.Effect<void, StoreError>;
  /** The engine that runs on them. The last one built counts. */
  readonly attach: (engine: AttachedEngine) => Effect.Effect<void>;
  /** What `Accounts.switchTo` moves with, where it is more than the engine's own reset. */
  readonly resetWith: (reset: AttachedEngine["reset"]) => Effect.Effect<void>;
  /** Sync the open accounts too, for the scope's life, where the app lets them. */
  readonly runSync: Effect.Effect<void, never, Scope.Scope>;
  /** The public rows the device keeps once for every account, beside the active one's. */
  readonly shared?: SharedRows;
  /** The engines the open accounts sync on. */
  readonly open: OpenEngines;
}

/** The engines that sync the accounts that are open and not active. */
export interface OpenEngines {
  /** Those that run now, once any that are starting do. */
  readonly engines: Effect.Effect<ReadonlyArray<ClientEngine>>;
  /** What the sync loop of any of them could not get past ({@link ClientEngine.syncFailures}). */
  readonly failures: Stream.Stream<SyncFailure>;
}

/** What {@link Replicas} needs of the engine that runs on them. */
export interface AttachedEngine {
  readonly reset: (
    identity: Identity.Fingerprint,
    options?: ResetOptions
  ) => Effect.Effect<ResetOutcome, ClientViewError>;
  readonly discardQuarantine: ClientEngine["discardQuarantine"];
  readonly push: ClientEngine["push"];
  /** Everything the app keeps beside the replica. */
  readonly beside: Required<IdentityScoped>;
  /**
   * Another engine with this one's mutations and queries, over the replica of an open account.
   * Nothing subscribes on it, so it pulls for what the replica was last pulled for.
   */
  readonly open: (replica: {
    readonly clientId: string;
    readonly clientGroupId: ClientGroupId;
    readonly store: ClientStore;
    readonly transport: ClientTransport;
    readonly sharedRows?: SharedRows;
  }) => Effect.Effect<ClientEngine, never, Scope.Scope>;
}

/**
 * Options for {@link make}: the client and group ids, the mutator registry, and sync-loop tuning.
 */
export interface ClientEngineOptions {
  readonly clientId: string;
  readonly clientGroupId: ClientGroupId;
  readonly mutators: MutatorRegistry;
  /**
   * The local-only collections (ADR-0038): never subscribed or pulled, read
   * from the store's local rows, and written only by local mutations.
   */
  readonly localCollections?: ReadonlyArray<string>;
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
   * Pull plain public subscriptions through shared conversations (ADR-0032)
   * when the carrier offers `sharedPull` and the journal is empty: every
   * anonymous reader at a cookie gets the same answer, which an edge can cache.
   * A subscription the server will not share (a collection whose auth filter
   * is not public) is pulled per session from then on, and a replica stamped
   * for a signed-in user pulls every one per session. Defaults to `false`.
   */
  readonly sharedPulls?: boolean;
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
  /**
   * Hold back the end of the journal from a push: given the pending mutations in journal order,
   * return the prefix that may be sent now. A held mutation and everything after it wait for a
   * later push, so the journal's order is kept. `Attachment` uses it to hold a mutation until the
   * files its args reference have uploaded. Unset sends the whole journal.
   */
  readonly pushGate?: (pending: ReadonlyArray<Mutation>) => Effect.Effect<ReadonlyArray<Mutation>>;
  /**
   * What the app keeps on the device beside the replica, which must change hands with it: told
   * the replica's identity as the engine starts, and each one a {@link ClientEngine.reset} adopts.
   * `Attachment.identityScoped(queue)` is one, for offline attachments, and the browser package's
   * `CacheApiHttpCache.identityScoped(cache)` another, for cached responses.
   */
  readonly identityScoped?: IdentityScoped | ReadonlyArray<IdentityScoped>;
  /**
   * {@link Identity.TransitionOptions.keepAnonymous}, for {@link ClientEngine.reset}. Give the
   * store and `Attachment.identityScoped` the same value.
   */
  readonly keepAnonymous?: boolean;
  /**
   * Several accounts on the device (`Accounts.open`), whose store and transport the engine must be
   * given (`Accounts.layer`). `clientId`, `clientGroupId` and `keepAnonymous` are then theirs, and
   * the ones here are not used.
   */
  readonly accounts?: Replicas;
  /** The public rows beside the replica, for the engine of an account that is open and not active. */
  readonly sharedRows?: SharedRows;
}

/** A count of the replica's changes of identity ({@link ClientEngine.identityEpoch}). */
export interface IdentityEpoch {
  /** Every `Upgrade` and `Reset`: each gives the engine another client id. */
  readonly changes: number;
  /** The `Reset`s alone. */
  readonly resets: number;
}

/** Something kept on the device that belongs to one identity, as the replica does. */
export interface IdentityScoped {
  /**
   * Belong to `identity` from now on: drop what only the last one may read, set its unsent work
   * aside, and bring back what was set aside for this one. Runs before the replica is stamped, so
   * it runs again if it is cut short, and must be safe to repeat.
   */
  readonly adopt: (identity: Identity.Fingerprint) => Effect.Effect<void, StoreError>;
  /** Destroy what was set aside for `identity`, with its quarantined mutations. */
  readonly discard: (identity: Identity.Fingerprint) => Effect.Effect<void, StoreError>;
  /**
   * The user's work kept here that the server has not had, if any, so that locking an account
   * (`Accounts`) seals it with the rest. Without it, what `adopt` sets aside stays readable.
   */
  readonly unsent?: UnsentBeside;
}

export type {
  /** Seals and opens one account's records with one key. */
  Sealer,
} from "./internal/Seal.js";

/** Work kept beside the replica that the server has not had: a queue of attachments to upload, say. */
export interface UnsentBeside {
  /** Try to send it, before the mutations that may need it. */
  readonly send: Effect.Effect<void, StoreError>;
  /** Whether there is any of `identity`'s, set aside or not. */
  readonly exists: (identity: Identity.Fingerprint) => Effect.Effect<boolean, StoreError>;
  /**
   * Replace all of `identity`'s with sealed copies. It runs again if it is cut short, so it must
   * carry on from what is already sealed under the same {@link Sealer.id}.
   */
  readonly seal: (
    identity: Identity.Fingerprint,
    sealer: Sealer
  ) => Effect.Effect<void, StoreError | SealError>;
  /**
   * Replace what was sealed under {@link Sealer.id} with what it was, set aside for `identity`:
   * `adopt` for it follows.
   */
  readonly unseal: (
    identity: Identity.Fingerprint,
    sealer: Sealer
  ) => Effect.Effect<void, StoreError | SealError>;
}

/**
 * Default bound for the change hub. Large enough that no realistic burst of
 * mutations/pulls fills it under normal consumption, so behaviour is identical
 * to the old unbounded hub until an observer genuinely stalls.
 */
const DEFAULT_CHANGE_HUB_CAPACITY = 1024;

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

/** Write a hydration snapshot through an engine or while its pulls are held. */
export type Hydrate = (
  snapshot: Snapshot,
  options?: HydrateOptions
) => Effect.Effect<void, StoreError>;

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
   * Write a hydration snapshot under the engine's pull and overlay locks, then
   * reload its views, indexes, journal tracking and unpulled tail. Pulls and
   * local writes cannot cross the snapshot write; a failed write still reloads
   * whatever reached the store. Use `Hydration.hydrate` only before an engine
   * exists over the store.
   */
  readonly hydrate: Hydrate;
  /**
   * Seed the local view with confirmed rows before any transport call, so
   * observers render them synchronously (use {@link hydrate} for a full store,
   * or `seed` for a targeted warm-up). Writes the rows via the store and
   * publishes one change scoped to exactly the seeded collections.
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
   * A push or pull in flight is interrupted, and started again under the new
   * identity: its answer belongs to the superseded one. Quarantining preserves
   * mutation ids exactly, so an entry that was already on the wire is at worst
   * acknowledged and skipped by the backend's exactly-once ledger when it is
   * released, never applied twice. The transport's connection is renewed
   * (`ClientTransport.renew`), as it may carry the old session.
   *
   * Call it for the same user too once they are signed in again: if the server had refused a push
   * or a pull (`Unauthorized`), the sync loop renews the connection and makes both again.
   *
   * A reset that fails leaves the engine shut, since whose data the store then holds is not
   * known: views read as empty, mutations fail with a `StoreError`, and pushes and pulls wait.
   * Call it again until it succeeds. A mutation made while a reset runs fails the same way.
   */
  readonly reset: (
    identity: Identity.Fingerprint,
    options?: ResetOptions
  ) => Effect.Effect<ResetOutcome, StoreError>;
  /** The fingerprint this replica is stamped with, if any (see {@link reset}). */
  readonly identity: Effect.Effect<Identity.Fingerprint | undefined, StoreError>;
  /** What {@link reset} would do to the replica to adopt `identity`. */
  readonly transitionTo: (
    identity: Identity.Fingerprint
  ) => Effect.Effect<Identity.Transition, StoreError>;
  /**
   * How often the replica has changed hands since the engine was built. Anything that holds a
   * user's input or a mutation id outside the engine compares it, as `Paced` and `Undo` do: a
   * mutation id is stale once `changes` moves, and what a user typed once `resets` does (see
   * {@link beforeReset} to journal it in time).
   */
  readonly identityEpoch: Effect.Effect<IdentityEpoch>;
  /**
   * For the scope's life, run `check` before each push, pull and read: the request waits for it,
   * and fails with its error. A host that can tell the signed-in user is not the one the replica
   * belongs to stops its requests with it. A check that waits, as while a session is over, should
   * fail a `"read"` instead: a query then answers from the replica, as it does offline.
   */
  readonly guardRequests: (check: RequestCheck) => Effect.Effect<void, never, Scope.Scope>;
  /**
   * For the scope's life, acquire `hold` before each `Reset`, while the engine still belongs to
   * the last user, and release it once the reset is done or has failed. What holds a user's input
   * outside the engine journals it there, so it is quarantined with the rest, and lets no more in.
   */
  readonly beforeReset: (
    hold: Effect.Effect<void, never, Scope.Scope>
  ) => Effect.Effect<void, never, Scope.Scope>;
  /** Fingerprints currently holding a quarantine: write intents, local rows or both. */
  readonly quarantines: Effect.Effect<ReadonlyArray<Identity.Fingerprint>, StoreError>;
  /** The entries quarantined under a fingerprint, in causal order. */
  readonly quarantinedMutations: (
    identity: Identity.Fingerprint
  ) => Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /**
   * Destroy a quarantine. The **only** path that discards a superseded
   * identity's unpushed write intents and local rows, and deliberately an
   * explicit call — no reset and no boot triggers it. Holding a departed user's intents on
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
   * counters as they stand. `counts.started` is `0` exactly when no pull has
   * begun since the engine was built. The second argument hydrates under the
   * held pull lock; use it instead of {@link hydrate}, which would wait for
   * the same non-reentrant lock (`Hydration.hydrateUnpulled`).
   *
   * `body` must not await {@link pull}, or anything that waits on one: the lock
   * is not re-entrant, so that call would wait for `body` forever.
   */
  readonly withPullsHeld: <A, E, R>(
    body: (counts: PullCounts, hydrate: Hydrate) => Effect.Effect<A, E, R>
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

const infoOf = (error: VersionNotSupportedError) => ({
  ...Defined.fields({ schemaVersion: error.schemaVersion }),
  message: error.message,
});

// Retry only transient failures: carrier trouble, and a server whose backend
// was unavailable. A refusal for any other reason, and store and mutator
// errors, would fail the same way again, so they go straight to the failure
// surface.
const isTransient = (error: unknown): boolean =>
  Predicate.isTagged(error, "TransportError") ||
  (error instanceof SyncRejectedError && error.reason === "Unavailable");

// Each leg's policy, limited to the failures it retries and counting the
// retries it schedules (`legation_client_sync_retries_total`). `Schedule.tap`
// runs only on a decision to recur, after the `while`, so neither a
// non-transient failure nor the attempt that exhausts the policy counts.
const counted = (
  policy: Schedule.Schedule<unknown>,
  operation: SyncFailure["operation"],
  retries: Predicate.Predicate<unknown>
): Schedule.Schedule<unknown> => {
  const series = Telemetry.syncRetries(operation);
  return policy.pipe(
    Schedule.while(({ input }) => retries(input)),
    Schedule.tap(() => Metric.update(series, 1))
  );
};

// Apply a Patch's deltas for one collection to a LiveView — confirmed-row
// ops from a pull, or optimistic `OverlayOp`s from a mutate; both
// shapes carry the `_tag`/`collection`/`id`/`value` this only reads.
const applyOps = (
  view: LiveView.LiveView,
  collection: string,
  ops: ReadonlyArray<PatchOp | OverlayOp>
): LiveView.LiveView =>
  Array.reduce(ops, view, (next, op) =>
    isClear(op) || op.collection !== collection
      ? next
      : Predicate.isTagged(op, "Put")
        ? LiveView.put(next, { id: op.id, value: op.value })
        : LiveView.del(next, op.id)
  );

// A scoped rebuild that doesn't name the observed collection cannot have
// moved it, so the observer keeps its page (and `changesWith` dedups the
// re-emit). An unscoped rebuild (collections undefined) always recomputes.
const rebuildSkips = (change: ViewChange, collection: string): boolean =>
  Predicate.isTagged(change, "Rebuild") &&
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
): Aggregate.State =>
  Array.reduce(ops, state, (next, op) =>
    isClear(op) || op.collection !== subset.collection
      ? next
      : Predicate.isTagged(op, "Put")
        ? Aggregate.applyPut(next, agg, subset.where, op.id, op.value)
        : Aggregate.applyDel(next, agg, op.id)
  );

const applyAggregateGroupedPatch = (
  state: Aggregate.GroupedState,
  agg: Aggregate.Aggregate,
  subset: Subset.Subset,
  groupBy: string,
  ops: ReadonlyArray<PatchOp | OverlayOp>
): Aggregate.GroupedState =>
  Array.reduce(ops, state, (next, op) =>
    isClear(op) || op.collection !== subset.collection
      ? next
      : Predicate.isTagged(op, "Put")
        ? Aggregate.applyGroupedPut(next, agg, subset.where, groupBy, op.id, op.value)
        : Aggregate.applyGroupedDel(next, agg, op.id)
  );

const invalidArgs = (mutator: string) => (cause: unknown) =>
  new MutatorError({ message: `Invalid args for mutator "${mutator}"`, mutator, cause });

const isVersionNotSupported = (error: {
  readonly _tag: string;
}): error is VersionNotSupportedError => Predicate.isTagged(error, "VersionNotSupportedError");

const isRejection = Schema.is(SyncRejectedError);

/** Whether the server did not accept the request's credentials. */
const isUnauthorized = (error: unknown): boolean =>
  isRejection(error) && error.reason === "Unauthorized";

/**
 * An engine for an account that is open and not active. What the app keeps beside the replica is the
 * active account's, so the files a mutation names cannot be sent for this one: it waits.
 */
const openWith =
  (options: ClientEngineOptions): AttachedEngine["open"] =>
  ({ clientId, clientGroupId, store, transport, sharedRows }) =>
    Effect.gen(function* () {
      const {
        accounts: _accounts,
        identityScoped: _identityScoped,
        onUpdateNeeded: _onUpdateNeeded,
        pushGate,
        ...shared
      } = options;
      return yield* make({
        ...shared,
        clientId,
        clientGroupId,
        ...Defined.fields({
          sharedRows,
          pushGate:
            pushGate === undefined
              ? undefined
              : (pending: ReadonlyArray<Mutation>) =>
                  Effect.succeed(
                    Array.takeWhile(pending, ({ args }) =>
                      Array.isReadonlyArrayEmpty(Attachment.idsIn(args))
                    )
                  ),
        }),
      }).pipe(
        Effect.provideService(ClientStore, store),
        Effect.provideService(ClientTransport, transport)
      );
    });

/** The ids to sync under: the active account's, where there are several. */
const idsOf = (options: ClientEngineOptions): Replicas["current"] =>
  options.accounts?.current ?? Effect.succeed(options);

/** Have the accounts, if there are several, move this engine. */
const attachTo = ({ accounts }: ClientEngineOptions, engine: AttachedEngine) =>
  accounts === undefined ? Effect.void : accounts.attach(engine);

/** Everything the app keeps beside the replica, as one. */
const besideOf = ({ identityScoped = [] }: ClientEngineOptions): Required<IdentityScoped> => {
  const each = (act: (kept: IdentityScoped) => Effect.Effect<void, StoreError>) =>
    Effect.forEach(Array.ensure(identityScoped), act, { concurrency: 1, discard: true });
  const unsents = Array.filterMap(Array.ensure(identityScoped), ({ unsent }) =>
    unsent === undefined ? Result.failVoid : Result.succeed(unsent)
  );
  const eachUnsent = <E>(act: (unsent: UnsentBeside) => Effect.Effect<void, E>) =>
    Effect.forEach(unsents, act, { concurrency: 1, discard: true });
  return {
    adopt: (identity) => each((kept) => kept.adopt(identity)),
    discard: (identity) => each((kept) => kept.discard(identity)),
    unsent: {
      send: eachUnsent((unsent) => unsent.send),
      exists: (identity) =>
        Effect.map(
          Effect.forEach(unsents, (unsent) => unsent.exists(identity), { concurrency: 1 }),
          Array.some((exists) => exists)
        ),
      seal: (identity, sealer) => eachUnsent((unsent) => unsent.seal(identity, sealer)),
      unseal: (identity, sealer) => eachUnsent((unsent) => unsent.unseal(identity, sealer)),
    },
  };
};

/** `transport`, running `check` before each request. */
const checkedBefore = (
  transport: ClientTransport,
  check: (request: RequestKind) => Effect.Effect<void, TransportError>
): ClientTransport => {
  const { push, pull, read, sharedPull } = transport;
  return {
    ...transport,
    push: (request) => Effect.andThen(check("push"), push(request)),
    pull: (request) => Effect.andThen(check("pull"), pull(request)),
    ...Defined.fields({
      read: read && ((request: ReadRequest) => Effect.andThen(check("read"), read(request))),
      sharedPull:
        sharedPull &&
        ((request: SharedPullRequest) => Effect.andThen(check("pull"), sharedPull(request))),
    }),
  };
};

/** What a {@link RequestCheck} is asked about: a shared pull is a `"pull"`, a server read a `"read"`. */
export type RequestKind = "push" | "pull" | "read";

/** What {@link ClientEngine.guardRequests} runs before a request, given its kind if it is a function. */
export type RequestCheck =
  | Effect.Effect<void, TransportError>
  | ((request: RequestKind) => Effect.Effect<void, TransportError>);

/** The stamps of a replica that is no signed-in user's. */
const NOBODY = [Identity.anonymous, Identity.unstamped, Identity.locked];

/** The refusal of a write an identity reset overtook. */
const overtaken = () =>
  new StoreError({
    message:
      "ClientEngine: the replica is changing hands, or its last identity reset failed; the mutation was not made",
  });

/** A carrier with nothing to renew authenticates each request. */
const renewalOf = (transport: ClientTransport): Effect.Effect<void> =>
  transport.renew ?? Effect.void;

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
  const pullAheadAt = Math.min(Math.ceil(unpulledLimit / 2), MAX_PUSH);
  const localCollections = LocalRows.collections(options.localCollections);
  const replica = yield* ClientStore;
  const sharedRows = Option.fromUndefinedOr(options.accounts?.shared ?? options.sharedRows);
  const store = LocalRows.routed(
    Option.match(sharedRows, { onNone: () => replica, onSome: ({ routed }) => routed }),
    localCollections
  );
  const mutators = LocalRows.guarded(options.mutators, localCollections);
  const checks = yield* Ref.make<ReadonlyArray<RequestCheck>>([]);
  const guardRequests: ClientEngine["guardRequests"] = (check) =>
    Effect.acquireRelease(
      Ref.update(checks, (all) => [...all, check]),
      () => Ref.update(checks, (all) => all.filter((held) => held !== check))
    );
  const holds = yield* Ref.make<ReadonlyArray<Effect.Effect<void, never, Scope.Scope>>>([]);
  const beforeReset: ClientEngine["beforeReset"] = (hold) =>
    Effect.acquireRelease(
      Ref.update(holds, (all) => [...all, hold]),
      () => Ref.update(holds, (all) => all.filter((held) => held !== hold))
    );
  const transport = checkedBefore(yield* ClientTransport, (request) =>
    Effect.flatMap(
      Ref.get(checks),
      Effect.forEach((check) => (Predicate.isFunction(check) ? check(request) : check), {
        concurrency: 1,
        discard: true,
      })
    )
  );
  // What a request brings back stays with the identity it was sent under.
  const gate = yield* IdentityGate.make;
  const identityEpoch = yield* Ref.make<IdentityEpoch>({ changes: 0, resets: 0 });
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
  const ids = idsOf(options);
  const clientGroupId = Effect.map(ids, (current) => current.clientGroupId);
  const clientIdFor = (identity: Option.Option<Identity.Fingerprint>): Effect.Effect<string> =>
    Effect.map(ids, ({ clientId }) =>
      Option.match(identity, {
        onNone: () => clientId,
        onSome: (stamped) => `${clientId}#${Identity.keySegment(stamped)}`,
      })
    );
  const stamped = yield* store.getIdentity.pipe(
    Effect.map(Option.fromUndefinedOr),
    Effect.catchTag("StoreError", () => Effect.succeed(Option.none<Identity.Fingerprint>()))
  );
  const clientIdRef = yield* Effect.flatMap(clientIdFor(stamped), Ref.make);
  // The store may have changed hands as it opened, before this engine could say so.
  const beside = besideOf(options);
  yield* Effect.forEach(Option.toArray(stamped), beside.adopt, { concurrency: 1 }).pipe(
    Effect.catchTag("StoreError", (error) =>
      Effect.logError(
        "ClientEngine: what is kept beside the replica could not follow its identity",
        error
      )
    )
  );
  const currentClientId: Effect.Effect<string> = Ref.get(clientIdRef);
  // The session's first entry: a devtools server keys the session by its client group.
  const startedAs = { clientGroupId: yield* clientGroupId, clientId: yield* currentClientId };
  yield* ActivityLog.recordTo(activity, () => ({ _tag: "EngineStarted", ...startedAs }));
  const subscriptions = yield* Ref.make<ReadonlyArray<Subset.Subset>>([]);
  // The windows the stored cookie's pull sent (`PullCounts.restored`). Read on start and whenever the
  // store is hydrated; a failed read leaves nothing restored, which only costs forwarding.
  const restoredWindows = yield* Ref.make<ReadonlySet<string>>(NOTHING_RESTORED);
  // How many pulls had started when they were read: the next one supersedes them.
  const restoredAt = yield* Ref.make(0);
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
  const named: NamedQueries = yield* EngineNamedQueries.make(options.queries ?? Query.registry([]));
  const events: Events = yield* EngineEvents.make({
    activity,
    changeHubCapacity: options.changeHubCapacity ?? DEFAULT_CHANGE_HUB_CAPACITY,
    recentFailureLimit: RECENT_SYNC_FAILURES,
    currentClientId,
  });
  const changes = events.state.changes;
  const changeSeq = events.state.changeSeq;
  const emitEngineEventSeq = events.emitEngineEventSeq;
  const emitEngineEvent = events.emitEngineEvent;
  const publishChange = events.publishChange;
  const pushTrigger = events.state.pushTrigger;
  const signalPush = events.signalPush;
  const surfaceFailure = events.surfaceFailure;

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
  const emitEvent = events.emitEvent;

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

  // The overlay subsystem: the materialized view cache, the unpulled tail,
  // and the journal replay that combines them. All state is guarded by a
  // single semaphore owned by the Overlay module.
  const overlay: Overlay = yield* EngineOverlay.make({
    store,
    mutators,
    checkReplayable: options.checkReplayable !== "never",
    subscriptions,
    namedSubsets: named.subsets,
    sampleJournalDepth,
    settleOwnApplied: () => settleOwnApplied,
    isCoveredBy,
  });
  const overlayState: OverlayState = overlay.state;
  const overlayCache = overlayState.cache;
  const overlayLock = overlayState.lock;
  const unpulled = overlayState.unpulled;
  const unpulledStale = overlayState.unpulledStale;
  const invalidateOverlay = overlay.invalidate;
  const writesOf = overlay.writesOf;
  const overlayJournalLocked = overlay.journalLocked;
  const overlayJournal = overlay.journal;
  const collectionRows = overlay.collectionRows;
  const collectionRowsArray = overlay.collectionRowsArray;
  const collectionsTouchedByMutations = overlay.collectionsTouchedByMutations;
  const rebasedPatch = overlay.rebasedPatch;
  const applyMutationToOverlayLocked = overlay.applyMutationLocked;
  const acknowledgeLocked = overlay.acknowledgeLocked;
  const rollForwardPullLocked = overlay.rollForwardLocked;

  // Secondary field-value indexes over confirmed rows: the declared-plus-
  // auto-discovered field set, the built indexes, and the build/invalidate
  // discipline live in the Indexes module. `indexForCollection` falls back
  // to a full scan while a pending mutation could have shifted the
  // collection (the indexes track confirmed rows only).
  const indexes: Indexes = yield* EngineIndexes.make({
    store,
    indexes: options.indexes ?? {},
    autoIndex: options.autoIndex ?? false,
    journal: overlayJournal,
    collectionsTouchedByMutations,
  });

  // Drop every confirmed row: the `reset` writer. The store is cleared first and the
  // indexes second, so a build that read the rows before the clear sees its generation change
  // and discards its result. Under `overlayLock`, so no reader rebuilds the overlay from the
  // half-cleared store.
  const clearConfirmedRows: Effect.Effect<void, StoreError> = Semaphore.withPermit(
    overlayLock,
    store.clearRows
  ).pipe(Effect.andThen(indexes.invalidateAll));

  const query = Effect.fnUntraced(function* (subset: Subset.Subset) {
    yield* indexes.noteAutoIndexFields(subset);
    const rowsById = yield* collectionRows(subset.collection);
    const index = yield* indexes.indexForCollection(subset.collection);

    return Subset.applyIndexed(rowsById, subset, index);
  });

  // Route the whole patch through the store's batched bulk write, so a K-op
  // patch on a large collection costs K row-value writes + ~1 index rewrite
  // per touched collection — I/O scales with patch size, not collection size
  // — instead of one read-whole/rewrite-whole per op. Also maintains
  // the secondary field-value indexes from the same ops.
  const applyPatch = (ops: ReadonlyArray<PatchOp>): Effect.Effect<void, StoreError> =>
    store.applyRowOps(ops).pipe(Effect.tap(() => indexes.update(ops)));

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
          const settledIds = Array.flatMap(Array.fromIterable(map), ([id, state]) =>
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
      Array.filter(response.rejected ?? [], (entry) => entry.clientId === mine),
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
    if (Array.isReadonlyArrayEmpty(mutationIds)) return NO_COMPACTION;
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
          if (Array.isReadonlyArrayEmpty(compaction.dropped)) return NO_COMPACTION;
          // Move the `mutateWithAck` deferreds: detach every old key first, so
          // a survivor landing on a slot a dropped entry vacated cannot clash.
          const orphans = yield* Ref.modify(acks, (map) => {
            const next = new Map(map);
            const dropped = Array.flatMap(compaction.dropped, (id) => {
              const deferred = next.get(id);
              next.delete(id);
              return deferred === undefined ? [] : [deferred];
            });
            const moved = Array.flatMap(compaction.renumbered, ({ from, to }) => {
              const deferred = next.get(from);
              if (deferred === undefined) return [];
              next.delete(from);
              return [[to, deferred] as const];
            });
            Array.forEach(moved, ([to, deferred]) => next.set(to, deferred));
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

  const boundaryTo = Effect.fnUntraced(function* (
    next: Identity.Fingerprint,
    resetOptions: ResetOptions = {}
  ) {
    if (options.accounts !== undefined) return yield* options.accounts.plan(next, resetOptions);
    const current = (yield* store.getIdentity) ?? Identity.unstamped;

    return {
      current,
      transition: Identity.transitionOf(
        current,
        next,
        Defined.fields({ keepAnonymous: options.keepAnonymous })
      ),
    };
  });
  // The identity boundary at runtime: `internal/engine/Reset`.
  const resetTo: ClientEngine["reset"] = EngineReset.make({
    store,
    gate,
    turn: yield* Semaphore.make(1),
    holdInput: Effect.flatMap(Ref.get(holds), (all) =>
      Effect.all(all, { concurrency: 1, discard: true })
    ),
    transitionTo: boundaryTo,
    check: (next, resetOptions) => {
      if (options.accounts !== undefined) return options.accounts.plan(next, resetOptions);
      return resetOptions.last === "keep"
        ? Effect.fail(
            new StoreError({
              message:
                "ClientEngine: one replica cannot keep the last account; open several with Accounts",
            })
          )
        : Effect.void;
    },
    ...Defined.fields({ accounts: options.accounts }),
    adoptReplica: Effect.gen(function* () {
      yield* indexes.invalidateAll;
      yield* overlay.reloadTail;
      yield* pullLoop.forgetShared;
      yield* adoptPulledWindows;
      yield* Effect.flatMap(pullLoop.started, (started) => Ref.set(restoredAt, started));
    }),
    countChange: (transition) =>
      Ref.update(identityEpoch, (epoch) => ({
        changes: epoch.changes + 1,
        resets: transition === "Reset" ? epoch.resets + 1 : epoch.resets,
      })),
    renewTransport: renewalOf(transport),
    adoptBeside: beside.adopt,
    overlay,
    clearConfirmedRows,
    forgetSession: Effect.gen(function* () {
      yield* Ref.set(restoredWindows, NOTHING_RESTORED);
      yield* Ref.set(subscriptions, []);
      yield* named.clear;
      yield* Ref.set(totals, []);
      // Outcome deferreds were issued to the superseded identity's
      // session; that session is over and the backend will never settle
      // them here. Interrupt them so no `mutateWithAck` caller hangs —
      // the same treatment scope close gives them.
      const pending = yield* Ref.getAndSet(acks, new Map());
      yield* Effect.forEach([...pending.values()], Deferred.interrupt, { concurrency: 1 });
    }),
    switchClient: (next) =>
      Effect.flatMap(clientIdFor(Option.some(next)), (id) => Ref.set(clientIdRef, id)),
    reseedStates: (pending) => SubscriptionRef.set(mutationStates, MutationState.seed(pending)),
    sampleJournalDepth,
    publishChange,
  });

  // A push or pull refused for its credentials is not retried, so a reset that finds the same user
  // still here, whose session may be new, has the sync loop make both again.
  const wasRefused = yield* Ref.make(false);
  const resumed = yield* PubSub.sliding<void>(1);
  const noteRefusal = <A, E, R>(request: Effect.Effect<A, E, R>) =>
    Effect.tapError(request, (error) =>
      isUnauthorized(error) ? Ref.set(wasRefused, true) : Effect.void
    );
  const reset: ClientEngine["reset"] = (identity, resetOptions) =>
    Effect.tap(resetTo(identity, resetOptions), ({ transition }) =>
      Effect.flatMap(Ref.getAndSet(wasRefused, false), (refused) =>
        refused && transition === "Unchanged" ? PubSub.publish(resumed, undefined) : Effect.void
      )
    );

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

  // Read from the stamp for each request, as a reset and an account switch move it.
  const signedIn = Effect.map(store.getIdentity, (stamp) =>
    Defined.fields({
      signedIn: stamp !== undefined && !Array.contains(NOBODY, stamp) ? true : undefined,
    })
  );

  // The push loop: claiming the journal, sending it in chunks the tail's bound allows, and
  // settling what each chunk's response reports.
  const pushLoop = yield* EnginePushLoop.make({
    store,
    transport,
    gate,
    overlay,
    events,
    clientGroupId,
    ...Defined.fields({ schemaVersion: options.schemaVersion }),
    signedIn,
    unpulledLimit,
    pullAheadAt,
    inFlight: pushInFlight,
    adoptPending,
    sampleJournalDepth,
    settleRejected,
    settleOwnApplied,
    pullBetweenChunks: Effect.suspend(() => pullBetweenChunks),
    pullAhead: Effect.suspend(() => pullAhead),
    pushGate: options.pushGate ?? Effect.succeed,
  });
  const push: ClientEngine["push"] = noteRefusal(withVersionLatch(pushLoop.push)).pipe(
    Telemetry.withTriggerSpan(Telemetry.span.clientPush)
  );

  // The distinct collections and individual rows a pulled patch touches,
  // computed before the patch is applied so a `Clear` can stand for every
  // collection the client currently holds (the patch would otherwise wipe
  // them). Put/Del name their collection and row id directly; a `Clear` has
  // no finite row list, so it contributes to `collections` only. Drives
  // collection- and row-scoped reactions (HTTP-cache tag invalidation)
  // via the `PullCompleted` event.
  const pullTouchedCollections = Effect.fnUntraced(function* (
    patch: ReadonlyArray<PatchOp>
  ): Effect.fn.Return<PullTouched, StoreError> {
    const collections = new Set<string>();
    const rows: Array<{ readonly collection: string; readonly id: RowId }> = [];
    let cleared = false;
    Array.forEach(patch, (op) => {
      if (isClear(op)) {
        cleared = true;
        return;
      }
      collections.add(op.collection);
      rows.push({ collection: op.collection, id: op.id });
    });
    if (cleared) {
      Array.forEach(yield* store.listCollections, (collection) => collections.add(collection));
    }

    return { collections: [...collections], rows };
  });

  const isSharedCollection = ({ collection }: { readonly collection: string }) =>
    Option.exists(sharedRows, ({ collections }) => Array.contains(collections, collection));
  // The rows an account's replica still holds of a collection it no longer reads there. The server
  // deletes the ones it sent; the others (a server's render, an earlier build's) it does not know.
  const ownRowsLeft = Effect.fnUntraced(function* (own: Option.Option<HashSet.HashSet<string>>) {
    if (Option.isNone(sharedRows) || Option.isNone(own)) return [];
    const { account, collections } = sharedRows.value;
    const left = Array.filter(collections, (collection) => !HashSet.has(own.value, collection));
    const dels = yield* Effect.forEach(
      left,
      (collection) =>
        Effect.map(
          account.listRows(collection),
          Array.map(({ id }): PatchOp => ({ _tag: "Del", collection, id }))
        ),
      { concurrency: 1 }
    );

    return Array.flatten(dels);
  });
  // Read `own` from the account's replica, now that its rows are in: the collections that moved.
  const takeOwnLocked = (own: Option.Option<HashSet.HashSet<string>>) =>
    Option.match(Option.all([sharedRows, own]), {
      onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
      onSome: ([rows, next]) =>
        rows
          .take(next)
          .pipe(
            Effect.tap((moved) =>
              Array.isReadonlyArrayEmpty(moved)
                ? Effect.void
                : Effect.andThen(overlay.forgetConfirmedLocked(moved), indexes.invalidateAll)
            )
          ),
    });
  const adoptShared = Option.match(sharedRows, {
    onNone: () => Effect.void,
    onSome: ({ adopt }) => adopt,
  });
  // Which collections are own is stored with the rows, so it is read again with them.
  const rollForward = (lastMutationIds: Readonly<Record<string, number>>) =>
    Effect.andThen(rollForwardPullLocked(lastMutationIds), adoptShared);

  // `windows` are the hashes of the subscriptions the pull sent, stored beside its cookie.
  // `own` names the shared collections the account's replica answers once the pull is in.
  const applyPull = Effect.fn("legation/ClientEngine.applyPull")(function* (
    answer: PullResponse,
    windows: ReadonlyArray<string>,
    own: Option.Option<HashSet.HashSet<string>>
  ): Effect.fn.Return<PullTouched, StoreError> {
    const response = { ...answer, patch: [...answer.patch, ...(yield* ownRowsLeft(own))] };
    // The patch as reads see it: without the account's rows of what the public replica answers.
    const visible = Option.match(own, {
      onNone: () => response.patch,
      onSome: (kept) =>
        Array.filter(
          response.patch,
          (op) => isClear(op) || HashSet.has(kept, op.collection) || !isSharedCollection(op)
        ),
    });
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
        yield* overlay.checkConfirmedLocked;
        const before = yield* overlayJournalLocked;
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
          return yield* Effect.gen(function* () {
            yield* commitPull({
              lastMutationIds: response.lastMutationIds,
              cookie: response.cookie,
              windows,
              patch: response.patch,
            });
            yield* overlay.foldPullLocked(visible, response.cookie);
            yield* indexes.update(visible);
            const moved = yield* takeOwnLocked(own);
            yield* settleOwnApplied(response.lastMutationIds);
            yield* Ref.update(unpulled, (tail) =>
              tail.filter((match) => !isCoveredBy(response.lastMutationIds, match))
            );
            yield* Ref.set(overlayCache, Option.none());
            yield* sampleJournalDepth;

            return { before, beforeWrites, moved };
          }).pipe(Effect.onError(() => rollForward(response.lastMutationIds)));
        }
        // A failure in this scope is rolled forward here, from the same record, as the open does.
        // If that fails too, the store finishes the record on its next write or pull. It seals itself
        // only when the failure came after its read of the record, so no later write runs over a
        // part-written release. The marker is written inside this scope too: a
        // `beginRelease` that reports failure may still have written it, so it is finished
        // either way, and finishing is a no-op when nothing landed.
        return yield* Effect.gen(function* () {
          // The durable marker goes down before the first row, so a crash mid-section
          // is finished on the next open rather than double-counting.
          yield* store.beginRelease({
            lastMutationIds: response.lastMutationIds,
            cookie: response.cookie,
            windows,
            patch: response.patch,
          });
          yield* store.applyRowOps(response.patch);
          yield* indexes.update(visible);
          // The cookie goes down before the release removes the record, so a crash between the
          // two leaves the next open to write it again, not an old cookie over new rows.
          yield* store.setCookie(response.cookie, windows);
          yield* overlay.foldPullLocked(visible, response.cookie);
          const moved = yield* takeOwnLocked(own);
          yield* acknowledgeLocked(response.lastMutationIds);

          return { before, beforeWrites, moved };
        }).pipe(Effect.onError(() => rollForward(response.lastMutationIds)));
      })
    );
    const { before: journalBefore, beforeWrites, moved } = section;
    const hadPending = Array.isReadonlyArrayNonEmpty(journalBefore);
    let change: ViewChange;
    if (hasClear) {
      change = REBUILD;
    } else if (Array.isReadonlyArrayNonEmpty(moved)) {
      // Read from the other replica from now on, whose rows no patch describes.
      const written = yield* collectionsTouchedByMutations(journalBefore);
      change = rebuildFor(
        Option.map(written, (scoped) => new Set([...touched.collections, ...moved, ...scoped]))
      );
    } else if (!hadPending) {
      change = { _tag: "Patch", ops: visible };
    } else {
      const rebased = yield* Option.match(beforeWrites, {
        onNone: () => Effect.succeedNone,
        onSome: (written) => rebasedPatch(visible, written),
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

  // What the last pull asked for, for an engine nothing is subscribed to: a worker woken with no page
  // open, or whose last page has closed. What the app no longer has is left out, as the server
  // refuses it.
  const lastReads = Effect.fnUntraced(function* () {
    const held = yield* store.getReads ?? Effect.succeedNone;
    if (Option.isNone(held)) return { subsets: [], entries: [] };
    const entries = yield* Effect.filter(
      Array.map(held.value.named, ({ name, args }): NamedEntry => ({ name, argsEncoded: args })),
      (entry) => Effect.map(named.resolve(entry), Option.isSome),
      { concurrency: 1 }
    );

    const subsets = Array.filter(
      held.value.subsets,
      ({ collection }) => !Array.contains(localCollections, collection)
    );
    return { subsets, entries };
  });

  const keepReads = Effect.fnUntraced(
    function* (subsets: ReadonlyArray<Subset.Subset>, entries: ReadonlyArray<NamedEntry>) {
      if (store.setReads === undefined) return;
      if (Array.isReadonlyArrayEmpty(subsets) && Array.isReadonlyArrayEmpty(entries)) return;
      yield* store.setReads({
        subsets,
        named: Array.map(entries, ({ name, argsEncoded }) => ({ name, args: argsEncoded })),
      });
    },
    // The rows are in place, and only an engine with nothing subscribed reads this.
    Effect.catch((error) =>
      Effect.logWarning("ClientEngine: what the replica was pulled for could not be kept", error)
    )
  );

  // The raw subscriptions plus the foreign windows their `exists` filters and
  // the named subscriptions' local subsets test (`withExistsWindows`).
  const asked = Effect.fnUntraced(function* (): Effect.fn.Return<Asked, StoreError> {
    const now = yield* Effect.all(
      { subsets: Ref.get(subscriptions), entries: named.entries },
      { concurrency: 1 }
    );
    const isIdle =
      Array.isReadonlyArrayEmpty(now.subsets) && Array.isReadonlyArrayEmpty(now.entries);
    const { subsets, entries } = isIdle ? yield* lastReads() : now;
    const resolved = yield* Effect.forEach(entries, named.resolve, { concurrency: 1 });

    return {
      named: entries,
      subsets: withExistsWindows(subsets, Array.getSomes(resolved)),
      shareable: Array.filter(
        subsets,
        (subset) => !PredicateModule.hasExists(subset.where) && !isSharedCollection(subset)
      ),
      namedCollections: Array.map(Array.getSomes(resolved), ({ collection }) => collection),
      keep: keepReads(subsets, entries),
    };
  });

  // Shared pulls (ADR-0032): plain subscriptions, applied outside a per-session pull.
  const sharedPullDeps: Option.Option<SharedPullDeps> = Option.fromUndefinedOr(
    transport.sharedPull
  ).pipe(
    Option.filter(() => options.sharedPulls === true),
    Option.map((sharedPull) => ({
      pull: sharedPull,
      journalEmpty: Effect.gen(function* () {
        const pending = yield* store.pendingCount;
        const tail = yield* Ref.get(unpulled);

        return pending === 0 && Array.isReadonlyArrayEmpty(tail);
      }),
      startOver: Effect.suspend(() => clearRows).pipe(Effect.andThen(store.clearCookie)),
      apply: (ops) =>
        Effect.gen(function* () {
          if (Array.isReadonlyArrayEmpty(ops)) return;
          const journal = yield* Semaphore.withPermit(
            overlayLock,
            Effect.gen(function* () {
              const before = yield* overlayJournalLocked;
              yield* applyPatch(ops);
              yield* overlay.foldConfirmedLocked(ops);
              yield* Ref.set(overlayCache, Option.none());

              return before;
            }).pipe(Effect.onError(() => overlay.discardLocked))
          );
          // Over a pending overlay the rows' effective values need the replay: rebuild.
          yield* publishChange(
            Array.isReadonlyArrayEmpty(journal) ? { _tag: "Patch", ops } : REBUILD
          );
        }),
    }))
  );

  // The collections the overlay's mutations write to, from the rows their replay wrote: a handler
  // that writes only to a row it finds names none to a caller with no rows.
  const writtenNow = Effect.gen(function* () {
    if (Array.isReadonlyArrayEmpty(yield* overlayJournal)) {
      return Option.some(HashSet.empty<string>());
    }
    const view = yield* overlay.materialize;

    return Option.some(
      HashSet.fromIterable(
        Array.map(Array.fromIterable(writesOf(view).values()), ({ collection }) => collection)
      )
    );
  }).pipe(Effect.catchTag("MutatorError", () => Effect.succeedNone));

  const publicPulls = yield* Effect.transposeOption(
    Option.map(sharedRows, (rows) =>
      EnginePublicPulls.make({
        rows,
        gate,
        ...Defined.fields({ schemaVersion: options.schemaVersion }),
        written: writtenNow,
        confirms: (lastMutationIds) =>
          Effect.map(
            overlayJournal,
            Array.some((mutation) => isCoveredBy(lastMutationIds, mutation))
          ),
        apply: Effect.fnUntraced(function* (write, ops) {
          const visible = Array.filter(ops, (op) => isClear(op) || rows.isPublic(op.collection));
          const journalNow = yield* Semaphore.withPermit(
            overlayLock,
            Effect.gen(function* () {
              const before = yield* overlayJournalLocked;
              yield* write;
              if (Array.isReadonlyArrayEmpty(visible)) return before;
              yield* overlay.foldConfirmedLocked(visible);
              yield* indexes.update(visible);
              yield* Ref.set(overlayCache, Option.none());

              return before;
            }).pipe(Effect.onError(() => overlay.discardLocked))
          );
          if (Array.isReadonlyArrayEmpty(visible)) return;
          yield* publishChange(
            Array.isReadonlyArrayEmpty(journalNow) && !Array.some(visible, isClear)
              ? { _tag: "Patch", ops: visible }
              : REBUILD
          );
        }),
      })
    )
  );

  // The pull loop: serialised pulls, their counters and streamed patches.
  const pullLoop: PullLoop = yield* EnginePullLoop.make({
    store,
    transport,
    gate,
    clientGroupId,
    ...Defined.fields({ schemaVersion: options.schemaVersion }),
    signedIn,
    asked: asked(),
    applyPull,
    totals,
    parkedMutations: activity.enabled ? Ref.get(unpulled) : Effect.succeed([]),
    isCoveredBy,
    currentClientId,
    emitEngineEventSeq,
    withVersionLatch,
    ...Defined.fields({
      shared: Option.getOrUndefined(sharedPullDeps),
      publicPulls: Option.getOrUndefined(publicPulls),
    }),
  });
  const pull: ClientEngine["pull"] = noteRefusal(pullLoop.pull).pipe(
    Telemetry.withTriggerSpan(Telemetry.span.clientPull)
  );
  const applyStreamed = pullLoop.applyStreamed;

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
      started: pullLoop.started,
      applied: pullLoop.applied,
      stored: Ref.get(restoredWindows),
      storedAt: Ref.get(restoredAt),
    },
    { concurrency: 1 }
  ).pipe(
    Effect.map(({ started, applied, stored, storedAt }) => ({
      started,
      applied,
      restored: started === storedAt ? stored : NOTHING_RESTORED,
    }))
  );

  // A local collection is never pulled, so subscribing to one holds nothing.
  const subscribeSubset = (subset: Subset.Subset): Effect.Effect<void> =>
    Array.contains(localCollections, subset.collection)
      ? Effect.void
      : Ref.update(subscriptions, (current) =>
          current.some((state) => Subset.hash(state) === Subset.hash(subset))
            ? current
            : [...current, subset]
        );

  // Seeded rows are the account's. A few of them would hide the public rows of their collection,
  // so they are left out where there are any; where there are none, the account's are read.
  const seedable = Effect.fnUntraced(function* (rows: Parameters<ClientEngine["seed"]>[0]) {
    if (Option.isNone(sharedRows)) return rows;
    const { own, isPublic, store: publicRows, take } = sharedRows.value;
    const publicly = Array.filter(Array.dedupe(Array.map(rows, (row) => row.collection)), isPublic);
    const bare = yield* Effect.filter(
      publicly,
      (collection) => Effect.map(publicRows.listRows(collection), Array.isReadonlyArrayEmpty),
      { concurrency: 1 }
    );
    yield* take(HashSet.union(yield* own, HashSet.fromIterable(bare)));

    return Array.filter(rows, ({ collection }) => !isPublic(collection));
  });

  // Seed confirmed rows and reveal them with one scoped rebuild, so observers
  // of the seeded collections re-materialize while others stay put. Confirmed
  // rows shifted, so the overlay cache is invalidated first.
  const seed: ClientEngine["seed"] = Effect.fn("legation/ClientEngine.seed")(function* (given) {
    const touched = new Set<string>();
    const rows = yield* seedable(given);
    // The row writes run under `overlayLock`, so a pull's release cannot be in flight across
    // them: the rows it writes and the release it records stay one section.
    yield* Semaphore.withPermit(
      overlayLock,
      Effect.forEach(
        rows,
        (row) =>
          Effect.map(
            store.putRow(row.collection, { id: row.id, version: row.version, value: row.value }),
            () => {
              touched.add(row.collection);
            }
          ),
        { concurrency: 1, discard: true }
      )
    );
    yield* indexes.update(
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

  // Hydration appends journal entries the map does not track; adopt them so they settle like a
  // locally journaled mutation. A failed read keeps the
  // map as it was (logged); the push claim adopts the journal again before it sends anything.
  // The read and the fold run under `overlayLock`, as every other journal writer does: a pull's
  // trim cannot land between them and leave an adopted id with no journal row behind it.
  const adoptJournal: Effect.Effect<void> = Semaphore.withPermit(
    overlayLock,
    store.pendingMutations.pipe(
      Effect.catch((error) =>
        Effect.logWarning("ClientEngine: could not read the journal to track hydrated entries", {
          error,
        }).pipe(Effect.as<ReadonlyArray<Mutation>>([]))
      ),
      Effect.flatMap(adoptPending)
    )
  );

  // Reload the tail's in-memory copy from the store, as `adoptJournal` does for the journal:
  // hydration parks entries the copy does not hold. A failed read keeps the copy as it was, and
  // is logged.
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
  // (confirmed rows plus the journal) and every observer. Shared by `clearRows` and `hydrate`.
  const reloadFromStore: Effect.Effect<void> = adoptShared.pipe(
    Effect.andThen(indexes.invalidateAll),
    Effect.andThen(adoptJournal),
    Effect.andThen(adoptUnpulled),
    Effect.andThen(adoptPulledWindows),
    Effect.andThen(invalidateOverlay),
    Effect.andThen(sampleJournalDepth),
    Effect.andThen(publishChange(REBUILD))
  );

  const hydrateHeld: Hydrate = (snapshot, hydrateOptions) =>
    Semaphore.withPermit(overlayLock, hydrateStore(store, snapshot, hydrateOptions)).pipe(
      Effect.ensuring(reloadFromStore),
      gate.exclusively
    );

  const hydrate: ClientEngine["hydrate"] = Effect.fn("legation/ClientEngine.hydrate")(
    function* (snapshot, hydrateOptions) {
      yield* pullLoop.withLock(hydrateHeld(snapshot, hydrateOptions));
    }
  );

  const withPullsHeld: ClientEngine["withPullsHeld"] = (body) =>
    pullLoop.withLock(Effect.flatMap(pullCounts, (counts) => body(counts, hydrateHeld)));

  // Drop every confirmed row and reveal the empty view. A direct `store.clearRows` would
  // leave the view and the indexes showing the cleared rows.
  const clearRows: ClientEngine["clearRows"] = Semaphore.withPermit(
    overlayLock,
    store.clearRows
  ).pipe(Effect.andThen(reloadFromStore));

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
    if (Array.isReadonlyArrayNonEmpty(rows) || Array.contains(localCollections, subset.collection))
      return;
    yield* dedupedPull(subset);
  });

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
    if (options.accounts !== undefined) yield* options.accounts.runSync;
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
              Effect.zipWith(Clock.currentTimeMillis, (cause, receivedAt) => ({
                receivedAt,
                trigger: Telemetry.triggerOfPoke(poke),
                cause,
                streamed: poke.streamed,
              }))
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
    // Push + pull once the user whose requests were refused is signed in again, over a new
    // connection, as the last one may carry the session that ended.
    const resumes = yield* PubSub.subscribe(resumed);
    yield* Effect.forkScoped(
      Stream.runForEach(Stream.fromSubscription(resumes), () =>
        Effect.andThen(renewalOf(transport), Effect.andThen(attemptPush, attemptPull)).pipe(
          Telemetry.withTrigger("reconnect")
        )
      ).pipe(Background.reported("ClientEngine: the sync loop's resume leg"))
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
    const definition = mutators.mutators.get(mutator);
    return definition === undefined || !mutators.handlers.has(mutator)
      ? Effect.fail(new MutatorError({ message: `Unknown mutator: ${mutator}`, mutator }))
      : Effect.succeed(definition);
  };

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
            yield* indexes.indexForCollection(subset.collection)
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
      yield* indexes.indexForCollection(subset.collection)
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
    yield* indexes.noteAutoIndexFields(subset);
    const subscription = yield* PubSub.subscribe(changes);
    const startSeq = yield* Ref.get(changeSeq);
    const viewRef = yield* Ref.make(
      LiveView.makeIndexed(
        subset,
        yield* collectionRows(subset.collection),
        yield* indexes.indexForCollection(subset.collection)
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
            Array.map(Array.fromIterable(rows.values()), (row) => row.value)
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
          changeOptions?.includeInitial === true && Array.isReadonlyArrayNonEmpty(initialRows)
            ? [RowChange.enters(initialRows)]
            : [];
        const readSubset = Effect.succeed(subset);
        return Stream.concat(
          Stream.fromIterable(initial),
          Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect((item) => stepViewChanges(viewRef, lastSeenRef, readSubset, item)),
            Stream.filter((batch) => Array.isReadonlyArrayNonEmpty(batch))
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
      const nextSubset = Subset.retarget(previous, window);
      if (Subset.sameWindow(nextSubset, previous)) return;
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
        current.map((state) => (Subset.hash(state) === previousHash ? nextSubset : state))
      );
      yield* SubscriptionRef.update(retargetTick, (count) => count + 1);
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
    const equals = observeOptions.equals ?? ((left: B, right: B) => left === right);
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
          const next = Predicate.isTagged(change, "Rebuild")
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
  // A form submit is rebased onto the server's state (ADR-0030); a local
  // mutation never reaches the server, so it cannot be one.
  const refuseLocalForm = (mutator: string): Effect.Effect<void, MutatorError> =>
    isLocalMutation(mutators, mutator)
      ? Effect.fail(
          new MutatorError({
            message: `Local mutation ${mutator} cannot be submitted as a form`,
            mutator,
          })
        )
      : Effect.void;

  // A local mutation (ADR-0038 §3) is committed, not journaled: it runs once
  // against the confirmed rows, writes its local rows in one batch and
  // reveals them, with no id, journal entry or push. The lock keeps the
  // cached overlay's local maps in step with the store.
  const journalNow = (
    mutator: string,
    encoded: unknown,
    decodedArgs: unknown,
    outcome?: Deferred.Deferred<MutationOutcome>
  ): Effect.Effect<number, StoreError | MutatorError> =>
    isLocalMutation(mutators, mutator)
      ? Semaphore.withPermit(
          overlayLock,
          Effect.gen(function* () {
            const handler = yield* Effect.fromNullishOr(mutators.handlers.get(mutator)).pipe(
              Effect.mapError(
                () => new MutatorError({ message: `Unknown mutator: ${mutator}`, mutator })
              )
            );
            const ops = yield* LocalRows.runLocal(
              mutator,
              handler,
              decodedArgs,
              store,
              localCollections
            );
            if (Array.isReadonlyArrayNonEmpty(ops)) {
              yield* store.applyLocalOps(ops).pipe(Effect.onError(() => overlay.discardLocked));
              yield* overlay.foldConfirmedLocked(ops);
              yield* indexes.update(ops);
              const cached = yield* Ref.get(overlayCache);
              if (Option.isSome(cached)) LocalRows.applyToView(cached.value, ops);
              yield* publishChange({ _tag: "Patch", ops });
            }
          })
        ).pipe(
          Effect.andThen(
            outcome === undefined ? Effect.void : Deferred.succeed(outcome, { _tag: "applied" })
          ),
          Effect.as(0)
        )
      : Semaphore.withPermit(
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
              ? { _tag: "Cold", journalBefore: yield* overlayJournalLocked }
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
  // A write is made for whoever the replica belongs to as it is called, or not at all: one that a
  // reset overtook would otherwise be journaled, and pushed, as the next user.
  const written = <A, E>(write: Effect.Effect<A, E>) =>
    gate
      .writing(write)
      .pipe(Effect.catchIf(IdentityGate.isSuperseded, () => Effect.fail(overtaken())));
  const journal = (...args: Parameters<typeof journalNow>) => written(journalNow(...args));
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

  const engineScope = yield* Effect.scope;
  // Enhanced form submits (ADR-0030 §4): overlaid under the form client, never journaled.
  const forms: Forms = EngineForms.make({
    store,
    overlay,
    reserveChunk: pushLoop.reserveChunk,
    releaseChunk: pushLoop.releaseChunk,
    publishChange,
    signalPull: Effect.forkIn(
      pull.pipe(Effect.ignore, Telemetry.withTrigger("push")),
      engineScope
    ).pipe(Effect.asVoid),
  });

  // Read-only snapshot of every active subset: raw subscriptions plus each
  // named subscription resolved through its local factory. The introspection
  // seam — reads the Refs internally, exposes only the resolved subsets.
  const activeSubscriptions = Effect.fnUntraced(function* (): Effect.fn.Return<
    ReadonlyArray<Subset.Subset>
  > {
    const raw = yield* Ref.get(subscriptions);

    return [...raw, ...Array.getSomes(yield* named.subsets)];
  });

  // Fallthrough reads made in the same tick go to the server as one read (ADR-0025).
  const transportRead = transport.read;
  const readSender = Effect.mapError(
    signedIn,
    (cause) => new TransportError({ message: "The replica's owner could not be read", cause })
  );
  const readThrough =
    transportRead === undefined
      ? undefined
      : ReadBatch.make((subsets: ReadonlyArray<Subset.Subset>) =>
          IdentityGate.restarting(
            Effect.flatMap(gate.enter, (session) =>
              Effect.flatMap(Effect.zip(clientGroupId, readSender), ([group, sender]) =>
                gate.during(
                  session,
                  transportRead({
                    clientGroupId: group,
                    subsets,
                    ...Defined.fields({ schemaVersion: options.schemaVersion }),
                    ...sender,
                  })
                )
              )
            )
          ).pipe(Effect.map((response) => response.rows))
        );
  const discardQuarantine: ClientEngine["discardQuarantine"] = (identity) =>
    Effect.andThen(beside.discard(identity), store.discardQuarantine(identity));
  yield* attachTo(options, { reset, discardQuarantine, push, beside, open: openWith(options) });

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
      refuseLocalForm(mutator).pipe(
        Effect.andThen(encodeFor(mutator, args)),
        Effect.flatMap((encoded) => written(forms.begin(form, mutator, { encoded, decoded: args })))
      ),
    beginFormMutationEncoded: (form, mutator, args) =>
      // Decoding validates the encoded form; the tail keeps it as-is.
      refuseLocalForm(mutator).pipe(
        Effect.andThen(decodeFor(mutator, args)),
        Effect.flatMap((decoded) => written(forms.begin(form, mutator, { encoded: args, decoded })))
      ),
    subscribe: subscribeSubset,
    hydrate,
    seed,
    clearRows,
    ensureSubset,
    unsubscribe: (subset) =>
      Ref.update(subscriptions, (current) =>
        current.filter((state) => Subset.hash(state) !== Subset.hash(subset))
      ),
    subscribeQuery: (name, args) =>
      named.subscribe(name, args).pipe(Effect.andThen(publishChange(REBUILD))),
    unsubscribeQuery: (name, args) => named.unsubscribe(name, args),
    query,
    queryNamed: (name, args) => named.localSubset(name, args).pipe(Effect.flatMap(queryResolved)),
    observe: observeProjected,
    observeWindow,
    observeChanges: observeSubsetChanges,
    queryAggregate,
    queryAggregateGrouped,
    observeAggregate,
    observeAggregateGrouped,
    observeNamed: (name, args) =>
      Stream.unwrap(
        named
          .localSubset(name, args)
          .pipe(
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
    transitionTo: (identity) => Effect.map(boundaryTo(identity), ({ transition }) => transition),
    identityEpoch: Ref.get(identityEpoch),
    guardRequests,
    beforeReset,
    quarantines: store.quarantines,
    quarantinedMutations: store.quarantinedMutations,
    discardQuarantine,
    ...Defined.fields({ readThrough }),
    runSync: runSync(),
    syncFailures: events.syncFailures,
    recentSyncFailures: events.recentSyncFailures,
    engineEvents: events.engineEvents,
    revealedChanges: events.revealedChanges,
    activeSubscriptions: activeSubscriptions(),
    mutationEvents: events.mutationEvents,
    // The keyed mutation-state map: current value now, then every change.
    mutationStates: SubscriptionRef.changes(mutationStates),
  });
});

/** Layer building the engine from ClientStore + ClientTransport. */
export const layer = (
  options: ClientEngineOptions
): Layer.Layer<ClientEngine, never, ClientStore | ClientTransport> =>
  Layer.effect(ClientEngine)(make(options));
