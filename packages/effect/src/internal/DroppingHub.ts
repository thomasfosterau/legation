/**
 * The backpressure primitive of the invalidation bus and its brokers: a bounded PubSub that drops
 * what a slow consumer has no room for.
 */
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Telemetry from "../Telemetry.js";

/**
 * Default capacity for the bounded in-process bus and memory broker. Hints are
 * small "pull soon" batches; 1024 buffered batches is ample headroom before a
 * slow consumer sheds load, and correctness never depends on the bus.
 */
const DEFAULT_CAPACITY = 1024;

/**
 * Count a dropped publish: a bounded bus PubSub returns `false` when a publish
 * overflows (dropping strategy at capacity). A dropped hint only delays the
 * next pull (ADR-0009), so we tally it and move on.
 */
const countIfDropped = (published: boolean): Effect.Effect<void> =>
  published ? Effect.void : Metric.update(Telemetry.hintsDroppedTotal, 1);

/**
 * Allocate a bounded, dropping PubSub (shut down with the scope) plus a
 * `publish` that tallies overflows — the backpressure primitive shared by the
 * in-process bus and the brokers.
 */
export const make = Effect.fnUntraced(function* <A>(capacity?: number): Effect.fn.Return<
  {
    readonly pubsub: PubSub.PubSub<A>;
    readonly publish: (value: A) => Effect.Effect<void>;
    /** {@link publish} for a callback outside any fiber. */
    readonly publishUnsafe: (value: A) => void;
  },
  never,
  Scope.Scope
> {
  const context = yield* Effect.context();
  const pubsub = yield* Effect.acquireRelease(
    PubSub.dropping<A>({ capacity: capacity ?? DEFAULT_CAPACITY }),
    (hub) => PubSub.shutdown(hub)
  );

  return {
    pubsub,
    publish: (value) => PubSub.publish(pubsub, value).pipe(Effect.flatMap(countIfDropped)),
    publishUnsafe: (value) => {
      if (!PubSub.publishUnsafe(pubsub, value)) {
        Telemetry.hintsDroppedTotal.updateUnsafe(1, context);
      }
    },
  };
});
