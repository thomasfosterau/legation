/**
 * PullLoop
 *
 * The pull half of the client engine: pulls serialised under one lock and
 * numbered so a caller queued behind a pull that covers its request skips its
 * own, and streamed patches applied as the answer to the last pull only while
 * the replica still matches what that pull sent.
 *
 * This module is private.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as ActivityLog from "../../ActivityLog.js";
import type { ClientStore } from "../../ClientStore.js";
import type { RowId } from "../../Collection.js";
import * as Defined from "../../Defined.js";
import type {
  MutatorError,
  StoreError,
  SyncRejectedError,
  TransportError,
  VersionNotSupportedError,
} from "../../Errors.js";
import * as Hash from "../../Hash.js";
import type {
  ClientGroupId,
  Mutation,
  NamedSubscription,
  PullResponse,
  StreamedPatch,
} from "../../Protocol.js";
import * as Subset from "../../Subset.js";
import * as Telemetry from "../../Telemetry.js";
import type { ClientTransport } from "../../Transport.js";
import type { Events } from "./Events.js";

/** What a pull can fail with. */
type PullError =
  | TransportError
  | SyncRejectedError
  | StoreError
  | MutatorError
  | VersionNotSupportedError;

/** The collections and rows an applied pull touched, for `PullCompleted`. */
export interface PullTouched {
  readonly collections: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<{ readonly collection: string; readonly id: RowId }>;
}

/** A named subscription as the engine holds it: its args already encoded. */
export interface NamedEntry {
  readonly name: string;
  readonly argsEncoded: unknown;
}

/** What the pull loop needs from the engine around it. */
export interface PullLoopDeps {
  readonly store: ClientStore;
  readonly transport: ClientTransport;
  readonly clientGroupId: ClientGroupId;
  readonly schemaVersion?: string;
  /** The named subscriptions the next pull sends. */
  readonly namedSubs: Effect.Effect<ReadonlyArray<NamedEntry>>;
  /** The subsets a pull sends for the current subscriptions and these named ones. */
  readonly subsetsToPull: (
    named: ReadonlyArray<NamedEntry>
  ) => Effect.Effect<ReadonlyArray<Subset.Subset>>;
  /** Writes a response to the store and the view; `windows` are the hashes it was pulled for. */
  readonly applyPull: (
    response: PullResponse,
    windows: ReadonlyArray<string>
  ) => Effect.Effect<PullTouched, StoreError>;
  readonly totals: Ref.Ref<
    ReadonlyArray<{ readonly subset: Subset.Subset; readonly total: number }>
  >;
  /** The pushed mutations awaiting a pull, read before it applies; empty when the activity log is off. */
  readonly parkedMutations: Effect.Effect<ReadonlyArray<Mutation>>;
  readonly isCoveredBy: (
    lastMutationIds: Readonly<Record<string, number>>,
    mutation: Mutation
  ) => boolean;
  readonly currentClientId: Effect.Effect<string>;
  readonly emitEngineEventSeq: Events["emitEngineEventSeq"];
  /** Fires the version callback on a version rejection and resets it on success. */
  readonly withVersionLatch: <A, E extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>;
}

/** The pull loop: a serialised pull, streamed patches, and the lock and counters around them. */
export interface PullLoop {
  /** Pull now, or skip when a pull that started after this call was applied meanwhile. */
  readonly pull: Effect.Effect<void, PullError>;
  /** Apply a streamed patch as the answer to the last pull; false when it no longer matches. */
  readonly applyStreamed: (streamed: StreamedPatch) => Effect.Effect<boolean>;
  /** Run `effect` with no pull in flight and none starting. */
  readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** How many pulls have started, and the number of the last one applied. */
  readonly started: Effect.Effect<number>;
  readonly applied: Effect.Effect<number>;
}

// What a pull asked for, as a key: a streamed patch is the server's replay of
// the client's last pull, so it is applied only while the client still asks
// for the same subscriptions.
const pulledWith = (
  subsets: ReadonlyArray<Subset.Subset>,
  named: ReadonlyArray<NamedSubscription>
): string => Hash.canonicalJson({ subsets: subsets.map(Subset.hash), named });

/** Build the pull loop over the engine's store, transport and view. */
export const make = Effect.fnUntraced(function* (deps: PullLoopDeps) {
  const {
    store,
    transport,
    clientGroupId,
    schemaVersion,
    namedSubs,
    subsetsToPull,
    applyPull,
    totals,
    parkedMutations,
    isCoveredBy,
    currentClientId,
    emitEngineEventSeq,
    withVersionLatch,
  } = deps;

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

  // The body of `pullOnce`, after `PullStarted`: what it records is caused by that entry.
  const pullApplied = (number: number) =>
    Effect.gen(function* () {
      const cookie = yield* store.getCookie;
      const named = yield* namedSubs;
      const subsets = yield* subsetsToPull(named);
      const namedSubscriptions: ReadonlyArray<NamedSubscription> = named.map((entry) => ({
        name: entry.name,
        args: entry.argsEncoded,
      }));
      const response = yield* transport.pull({
        clientGroupId,
        cookie,
        subscriptions: subsets,
        ...Defined.fields({
          namedSubscriptions: Arr.isReadonlyArrayNonEmpty(namedSubscriptions)
            ? namedSubscriptions
            : undefined,
        }),
        ...Defined.fields({ schemaVersion }),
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
      const parked = yield* parkedMutations;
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

  const pull: Effect.Effect<void, PullError> = Effect.gen(function* () {
    const entry = yield* Ref.get(pullsStarted);
    yield* Semaphore.withPermit(
      pullLock,
      Effect.gen(function* () {
        if ((yield* Ref.get(pullsApplied)) > entry) return;
        const number = yield* Ref.updateAndGet(pullsStarted, (started) => started + 1);
        yield* pullOnce(number);
      })
    );
  });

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
        const named = yield* namedSubs;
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

  const loop: PullLoop = {
    pull,
    applyStreamed,
    withLock: (effect) => Semaphore.withPermit(pullLock, effect),
    started: Ref.get(pullsStarted),
    applied: Ref.get(pullsApplied),
  };
  return loop;
});
