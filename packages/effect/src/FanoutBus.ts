/**
 * FanoutBus
 *
 * An {@link InvalidationBus} over a {@link FanoutBroker} — the piece that
 * makes ADR-0023's topic routing a drop-in: `Server.make({ bus })` accepts
 * it unchanged, and the room deployment gets topic-precise cross-room
 * fan-out instead of a flat channel.
 *
 * Publishing derives each hint's topics (coarse always; fine per derivable
 * field of the old and new values) and hands them to the broker. The
 * subscription side surfaces the broker's topic pokes as collection-level
 * hints — within a room the group count is small (typically one user), so
 * the sync server's existing matcher finishes the job.
 *
 * Registration: the room's current windows compile to topics
 * ({@link FanoutTopics.topicForSubset}) and are leased on a heartbeat —
 * registration is idempotent, so the heartbeat IS renewal, and a crashed
 * room simply ages out shard-side.
 */

import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { FanoutBroker } from "./FanoutBroker.js";
import * as FanoutTopics from "./FanoutTopics.js";
import type { InvalidationBus } from "./InvalidationBus.js";
import type * as Node from "./Node.js";
import type * as Subset from "./Subset.js";

/**
 * Options for {@link make}: this room's id at the broker, the broker, and the node graph topics
 * are derived from.
 */
export interface MakeOptions {
  /** This room's identity at the broker (typically the user id). */
  readonly roomId: string;
  readonly broker: FanoutBroker;
  /** The node graph — the derivable sets both derivation sides agree on. */
  readonly nodes: Node.NodeRegistry;
  /**
   * The room's current windows (e.g. the authorized subsets of its client
   * groups, from the sync server's introspection). Re-evaluated on every
   * heartbeat, so new subscriptions register within one beat.
   */
  readonly subsets: Effect.Effect<ReadonlyArray<Subset.Subset>>;
  /** Lease heartbeat. Default 10 seconds. */
  readonly heartbeat?: Duration.Input;
  /** Lease time-to-live. Default 3× the heartbeat. */
  readonly ttl?: Duration.Input;
  /**
   * Bound on each broker call the bus makes (a publish, a lease registration). A call that
   * exceeds it is logged and dropped, since a lost poke only delays the next pull (ADR-0009).
   * `publish` awaits only the broker publish; the lease renewal beside it runs in the bus's scope. `publish`
   * runs inside the sync server's uninterruptible commit-and-publish region, so these bounds are
   * what keep a hung broker from holding that region open indefinitely. With Durable Objects one
   * broker publish is many shard calls under its single bound, so a multi-topic publish can be cut
   * short and its unsent pokes dropped. That is acceptable per ADR-0009: a lost poke only delays
   * the next pull, which `syncLoop.pullInterval` bounds when it is configured. Default 5 seconds.
   */
  readonly timeout?: Duration.Input | undefined;
}

/** A topic set's identity, whatever its order. */
const keyOf = (topics: ReadonlySet<string>): string => [...topics].toSorted().join("\u0000");

/** Build the bus; the lease heartbeat runs until the scope closes. */
export const make: (options: MakeOptions) => Effect.Effect<InvalidationBus, never, Scope.Scope> =
  Effect.fn("legation/FanoutBus.make")(function* (options) {
    const derivable = FanoutTopics.derivableSets(options.nodes);
    const heartbeat = options.heartbeat ?? "10 seconds";
    const ttl = options.ttl ?? Duration.times(Duration.fromInputUnsafe(heartbeat), 3);
    const timeout = options.timeout ?? "5 seconds";
    // Every broker call is bounded, so a hung broker drops its call instead of
    // stalling the publish that awaits it (ADR-0009: correctness never depends on the bus).
    const bounded = (what: string, call: Effect.Effect<void>): Effect.Effect<void> =>
      call.pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.logWarning(
              `FanoutBus: ${what} timed out; dropped (the next heartbeat or pull recovers it)`
            ),
        })
      );

    const halfBeat = Duration.toMillis(Duration.fromInputUnsafe(heartbeat)) / 2;
    const leasedTopics = options.subsets.pipe(
      Effect.map(
        (subsets) =>
          new Set(
            subsets.map((subset) =>
              FanoutTopics.topicForSubset(subset, derivable.get(subset.collection))
            )
          )
      )
    );
    // The topic set last registered and when, so a publish renews only what
    // the heartbeat has not: a new topic, or a lease older than half a beat.
    const lastRegistered = yield* Ref.make(
      Option.none<{ readonly key: string; readonly at: number }>()
    );
    const register = (topics: ReadonlySet<string>) =>
      bounded(
        "lease registration",
        options.broker.register(options.roomId, topics, ttl).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((at) => Ref.set(lastRegistered, Option.some({ key: keyOf(topics), at })))
        )
      );
    const registerNow = Effect.flatMap(leasedTopics, register);
    yield* registerNow;
    yield* Effect.forkScoped(
      Effect.forever(Effect.sleep(heartbeat).pipe(Effect.andThen(registerNow)))
    );
    const scope = yield* Effect.scope;
    // Freshen the lease beside a write, off the publish's path: a busy room's
    // new windows register before the next beat, and its lease never lapses
    // (the TTL is three beats).
    const renew = Effect.fnUntraced(function* () {
      const topics = yield* leasedTopics;
      const now = yield* Clock.currentTimeMillis;
      const last = yield* Ref.get(lastRegistered);
      const fresh = Option.exists(
        last,
        (registered) => registered.key === keyOf(topics) && now - registered.at < halfBeat
      );
      if (!fresh) yield* Effect.forkIn(register(topics), scope);
    });

    return {
      publish: (hints) => {
        const topics = FanoutTopics.topicsForHints(hints, derivable);
        return bounded("publish", options.broker.publish(topics)).pipe(Effect.andThen(renew()));
      },
      subscribe: Effect.map(
        options.broker.pokes(options.roomId),
        Stream.map((topics) => {
          const collections = Arr.dedupe(topics.map(FanoutTopics.collectionOf));
          return collections.map((collection) => ({ collection, ids: [] }));
        })
      ),
    };
  });
