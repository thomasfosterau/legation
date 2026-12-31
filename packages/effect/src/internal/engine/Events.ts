/**
 * Events
 *
 * The client engine's event subsystem: sequenced view changes, unified
 * lifecycle events, revealed changes, push triggers, and terminal sync
 * failures. Owns the hubs and their scope finalizers.
 *
 * This module is private.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ActivityLog from "../../ActivityLog.js";
import type {
  EngineEvent,
  MutationEvent,
  RevealedChange,
  SyncFailure,
  ViewChange,
} from "../../ClientEngine.js";
import * as Defined from "../../Defined.js";
import * as Telemetry from "../../Telemetry.js";
import { isClear } from "./Overlay.js";

/** A {@link ViewChange} tagged with the monotonic sequence the change hub assigned it. */
export interface SeqChange {
  readonly seq: number;
  readonly change: ViewChange;
}

/** The collaborators and limits the event subsystem needs from the engine. */
export interface EventsDeps {
  readonly activity: ActivityLog.ActivityLog;
  readonly changeHubCapacity: number;
  readonly recentFailureLimit: number;
  readonly currentClientId: Effect.Effect<string>;
}

/** An engine event as the activity entry the unified hub records before publishing it. */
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
      Array.isReadonlyArrayNonEmpty(mutationIds)
        ? { ...completed, confirmed: mutationIds }
        : completed
    ),
    Match.orElse((other): ActivityLog.Input => other)
  );

/** Build the engine's event hubs and operations over the supplied collaborators. */
export const make = Effect.fnUntraced(function* (deps: EventsDeps) {
  const { activity } = deps;

  // Bounded, dropping change hub. A stalled observer holds messages in
  // the shared hub; at capacity the hub drops the newest `SeqChange`s rather
  // than growing without limit. Each change carries a monotonic `seq`, so a
  // consumer detects a drop as a seq gap and collapses it into a `Rebuild`
  // that subsumes the dropped `Patch`es — lossless under pressure, identical
  // to the old hub under none (contiguous seqs → same incremental path).
  const changes = yield* Effect.acquireRelease(
    PubSub.dropping<SeqChange>({ capacity: deps.changeHubCapacity }),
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
  const viewRebuiltEvent: (change: ViewChange) => Effect.Effect<void> =
    Match.type<ViewChange>().pipe(
      Match.withReturnType<Effect.Effect<void>>(),
      Match.tag("Patch", () => Effect.void),
      Match.tag("Rebuild", ({ collections }) =>
        emitEngineEvent({
          _tag: "ViewRebuilt",
          ...Defined.fields({
            collections: collections !== undefined ? [...collections] : undefined,
          }),
        })
      ),
      Match.exhaustive
    );
  // Every revealed change, for `revealedChanges`. Unbounded so no subscriber
  // misses a change; with none subscribed, a publish is dropped at once.
  const revealedHub = yield* Effect.acquireRelease(PubSub.unbounded<RevealedChange>(), (hub) =>
    PubSub.shutdown(hub)
  );
  const revealedOf: (change: ViewChange) => RevealedChange = Match.type<ViewChange>().pipe(
    Match.withReturnType<RevealedChange>(),
    Match.tag("Patch", ({ ops }): RevealedChange => {
      const rows = Array.flatMap(ops, (op) =>
        isClear(op) ? [] : [{ collection: op.collection, id: op.id }]
      );
      return { collections: Array.dedupe(Array.map(rows, (row) => row.collection)), rows };
    }),
    Match.tag("Rebuild", ({ collections }): RevealedChange => ({
      ...Defined.fields({ collections: collections === undefined ? undefined : [...collections] }),
      rows: [],
    })),
    Match.exhaustive
  );
  // A change's rows and collections, computed and published in one
  // synchronous step so the reveal it follows keeps its scheduling.
  const publishRevealed = (change: ViewChange): Effect.Effect<void> =>
    Effect.suspend(() => {
      const revealed = revealedOf(change);
      if (
        revealed.collections === undefined ||
        Array.isReadonlyArrayNonEmpty(revealed.collections)
      ) {
        PubSub.publishUnsafe(revealedHub, revealed);
        return Effect.asVoid(
          ActivityLog.recordTo(activity, () => ({ _tag: "RowsRevealed", ...revealed }))
        );
      }
      return Effect.void;
    });
  const publishChange = (change: ViewChange): Effect.Effect<void> =>
    Ref.updateAndGet(changeSeq, (count) => count + 1).pipe(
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
          [...recent, { operation, error }].slice(-deps.recentFailureLimit)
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

  // Emit a mutation-lifecycle event onto the unified hub as its tagged
  // variant; `mutationEvents` projects these four tags back to `phase`s.
  const emitEvent = (
    mutationId: number,
    phase: MutationEvent["phase"],
    reason?: string
  ): Effect.Effect<Option.Option<number>> =>
    deps.currentClientId.pipe(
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
      Match.tag("MutationJournaled", (mutationJournaled) =>
        Option.some({
          clientId: mutationJournaled.clientId,
          mutationId: mutationJournaled.mutationId,
          phase: "journaled",
        })
      ),
      Match.tag("MutationAcknowledged", (mutationAcknowledged) =>
        Option.some({
          clientId: mutationAcknowledged.clientId,
          mutationId: mutationAcknowledged.mutationId,
          phase: "acknowledged",
        })
      ),
      Match.tag("MutationRejected", (mutationRejected) =>
        Option.some({
          clientId: mutationRejected.clientId,
          mutationId: mutationRejected.mutationId,
          phase: "rejected",
          reason: mutationRejected.reason,
        })
      ),
      Match.tag("MutationDropped", (mutationDropped) =>
        Option.some({
          clientId: mutationDropped.clientId,
          mutationId: mutationDropped.mutationId,
          phase: "dropped",
        })
      ),
      Match.orElse(() => Option.none())
    );

  return {
    state: { changes, changeSeq, pushTrigger },
    publishChange,
    emitEngineEventSeq,
    emitEngineEvent,
    emitEvent,
    surfaceFailure,
    signalPush,
    syncFailures: Stream.fromPubSub(failures),
    recentSyncFailures: Ref.get(recentFailures),
    engineEvents: Stream.fromPubSub(engineEventsHub),
    revealedChanges: Effect.map(PubSub.subscribe(revealedHub), Stream.fromSubscription),
    mutationEvents: Stream.fromPubSub(engineEventsHub).pipe(
      Stream.map(toMutationEvent),
      Stream.filter(Option.isSome),
      Stream.map((event) => event.value)
    ),
  };
});

/** The event subsystem built by {@link make}. */
export type Events = Effect.Success<ReturnType<typeof make>>;
