/**
 * DurableFanoutBroker
 *
 * The room-side `FanoutBroker` over the shard namespace of an Alchemy Durable
 * Object (`yield* LegationShard`): registration and publishing address one
 * shard **per topic** (`getByName(topic)` is the shard function), through the
 * shard's typed RPC stub (`FanoutShard.ShardObject`). A publish asks each topic's
 * shard for its leased rooms and pokes every room once, with all of its
 * matched topics (and the publish's hints on their collections, when the bus
 * carries them), through {@link MakeOptions.poke}; the poke feed is fed by
 * {@link DurableBroker.notify} — the room hands an inbound poke to its bus.
 *
 * Registration sends one `register` per topic; a room's topic set is small
 * (one entry per active window), and leases make the calls idempotent. Both
 * are fire-and-forget latency optimizations: a lost call only delays the next
 * interval pull, so a failed call is dropped and a hung one is bounded by
 * {@link MakeOptions.timeout}. Alchemy's RPC stubs take no abort signal, so a
 * call that times out is abandoned rather than aborted: the broker stops
 * waiting for it, and workerd cancels it with the event that made it.
 *
 * {@link publishOutOfBand} is the same publish for a writer outside any room:
 * a cron or queue Worker that wrote rows without a mutation hands it the
 * write's `ChangeHint`s, and every room leased on the derived topics is poked
 * through the room namespace, as a push's publish pokes them.
 * {@link publishEntities} does the same for a writer that knows which entities
 * changed but not their rows.
 */

import type * as Workers from "@alchemy.run/cloudflare/Workers";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import type { Backend, Node } from "@thomasfosterau/legation";
import { FanoutBroker, FanoutTopics } from "@thomasfosterau/legation/internal";
import type * as FanoutShard from "./FanoutShard.js";

/** Options for {@link make}. */
export interface MakeOptions {
  /** The shard namespace (`yield* LegationShard` at the room's init). */
  readonly shards: Workers.DurableObject<FanoutShard.ShardObject>;
  /**
   * Poke one room with the topics of a publish that matched its leases, and the publish's hints
   * on their collections when it carried any. The room passes its own namespace's `poke` RPC
   * (and delivers its own pokes locally).
   */
  readonly poke: (
    roomId: string,
    topics: ReadonlyArray<FanoutTopics.Topic>,
    hints?: ReadonlyArray<Backend.ChangeHint>
  ) => Effect.Effect<void, never, RuntimeContext>;
  /**
   * Bound on one shard or room call. A call that exceeds it is logged and
   * dropped, so a hung shard cannot hold the publish that awaits it. A poke of a
   * room gets a fifth of it, so rooms that do not answer cannot hold every slot
   * until the publish is out of time. Default 5 seconds.
   */
  readonly timeout?: Duration.Input | undefined;
}

/** A room's poke RPC: what a publish calls on each room whose lease matched. */
export interface PokeSurface {
  /**
   * Deliver the topics of a publish that matched the room's leases, with the publish's hints on
   * their collections when it carried any (`FanoutBroker.Hints`; a room decodes them).
   */
  readonly poke: (
    topics: ReadonlyArray<FanoutTopics.Topic>,
    hints?: ReadonlyArray<Backend.ChangeHint>
  ) => Effect.Effect<void, never, RuntimeContext>;
}

/** The broker plus the room's poke inlet (wire it to the room's `poke` RPC). */
export interface DurableBroker {
  readonly broker: FanoutBroker.FanoutBroker;
  /**
   * Feed an inbound poke into the broker's subscribers. Its hints came over RPC, so they are
   * decoded; malformed ones are dropped and the poke stays collection-level.
   */
  readonly notify: (
    topics: ReadonlyArray<FanoutTopics.Topic>,
    hints?: ReadonlyArray<Backend.ChangeHint>
  ) => Effect.Effect<void>;
}

/** A shard's answer when its call failed or timed out: nobody to poke. */
const noRooms: ReadonlyArray<string> = [];

/** How many shard calls run at once. */
const CONCURRENCY = 8;

/**
 * How many rooms are poked at once. Each room is its user's own, which they can keep busy, so
 * slow ones must take neither most of the slots nor the whole of the publish's time.
 */
const POKE_CONCURRENCY = 32;

/** The share of a publish's bound that one poke gets. */
const POKE_SHARE = 1 / 5;

/**
 * Build the room's {@link DurableBroker} over the shard namespace; its poke feed
 * lives as long as the scope. Needs the room's `RuntimeContext`, which it
 * captures for its calls.
 */
export const make: (
  options: MakeOptions
) => Effect.Effect<DurableBroker, never, Scope.Scope | RuntimeContext> = Effect.fn(
  "legation-alchemy-cloudflare/DurableFanoutBroker.make"
)(function* (options) {
  const runtime = yield* RuntimeContext;
  const hub = yield* Effect.acquireRelease(
    PubSub.dropping<FanoutBroker.Poke>({ capacity: 256 }),
    (pubsub) => PubSub.shutdown(pubsub)
  );
  const timeout = Duration.fromInputUnsafe(options.timeout ?? "5 seconds");
  const pokeTimeout = Duration.times(timeout, POKE_SHARE);

  /**
   * One bounded, fire-and-forget call: a failure (the stub's `RpcCallError`
   * included, which its types do not show) is dropped, since pull is the
   * correctness path; a call past the bound is logged and dropped.
   */
  const call = <A>(
    what: string,
    effect: Effect.Effect<A, never, RuntimeContext>,
    fallback: A,
    bound: Duration.Duration = timeout
  ): Effect.Effect<A> =>
    effect.pipe(
      Effect.provideService(RuntimeContext, runtime),
      Effect.exit,
      Effect.map(Exit.match({ onFailure: () => fallback, onSuccess: (value) => value })),
      Effect.timeoutOrElse({
        duration: bound,
        orElse: () =>
          Effect.as(Effect.logWarning(`DurableFanoutBroker: ${what} timed out; dropped`), fallback),
      })
    );

  return {
    broker: {
      register: (roomId, topics, ttl) =>
        Effect.forEach(
          topics,
          (topic) =>
            call(
              `register to shard "${topic}"`,
              options.shards.getByName(topic).register(roomId, Duration.toMillis(ttl)),
              undefined
            ),
          { discard: true, concurrency: CONCURRENCY }
        ),
      publish: Effect.fnUntraced(function* (topics, hints) {
        // Each topic's shard answers its leased rooms; a room leased on
        // several of the topics is poked once, with all of them.
        const answers = yield* Effect.forEach(
          [...topics],
          (topic) =>
            call(
              `publish to shard "${topic}"`,
              options.shards.getByName(topic).publish(),
              noRooms
            ).pipe(Effect.map((rooms) => ({ topic, rooms }))),
          { concurrency: CONCURRENCY }
        );
        const matched = Array.groupBy(
          Array.flatMap(answers, ({ topic, rooms }) =>
            Array.map(rooms, (roomId) => ({ roomId, topic }))
          ),
          ({ roomId }) => roomId
        );
        yield* Effect.forEach(
          Record.toEntries(matched),
          ([roomId, matches]) => {
            const roomTopics = Array.map(matches, ({ topic }) => topic);
            return call(
              `poke of room "${roomId}"`,
              hints === undefined
                ? options.poke(roomId, roomTopics)
                : options.poke(roomId, roomTopics, FanoutBroker.hintsFor(roomTopics, hints)),
              undefined,
              pokeTimeout
            );
          },
          { discard: true, concurrency: POKE_CONCURRENCY }
        );
      }),
      pokes: () => Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
    },
    notify: (
      topics: ReadonlyArray<FanoutTopics.Topic>,
      hints?: ReadonlyArray<Backend.ChangeHint>
    ) =>
      PubSub.publish(
        hub,
        FanoutBroker.pokeOf(
          topics,
          Option.flatMap(Option.fromUndefinedOr(hints), FanoutBroker.decodeHints)
        )
      ).pipe(Effect.asVoid),
  };
});

/** Options for {@link publishOutOfBand}. */
export interface OutOfBandOptions {
  /** The shard namespace (`yield* LegationShard` at the writer Worker's init). */
  readonly shards: Workers.DurableObject<FanoutShard.ShardObject>;
  /** The room namespace (`yield* LegationRoom`), through which the matched rooms are poked. */
  readonly rooms: Workers.DurableObject<PokeSurface>;
  /** The node graph the rooms derive their topics from, so the writer derives the same fine topics. */
  readonly nodes: Node.NodeRegistry;
  /**
   * Bound on the whole publish and on each shard call in it; a room's poke gets a fifth of it. A
   * call past its bound is logged and dropped. Default 5 seconds.
   */
  readonly timeout?: Duration.Input;
  /**
   * Carry the write's hints (ids and values, not old values) in the pokes, as the rooms' own
   * buses do with `carryHints`, so each room matches them against its groups' predicates. A
   * write with more than `FanoutBroker.MAX_CARRIED_ENTRIES` ids and values carries none. Off by
   * default.
   */
  readonly carryHints?: boolean;
}

/**
 * Pokes every room leased on the topics of a write that bypassed the rooms (a cron or queue
 * Worker's own SQL, an import): build it once at the writer's init, then call it with the write's
 * change hints after the write commits.
 *
 * The topics are those a room's own publish derives (`FanoutTopics.topicsForHints`): the coarse
 * topic of each collection, plus a fine topic per edge or hint key in the hints' `values` and
 * `oldValues`. A hint without values derives only the coarse topic, which reaches the rooms whose
 * windows leased it; a window that leased a fine topic (an equality on an edge or hint key) then
 * converges on its next interval pull instead. Pass the written rows as `values` (and the previous
 * ones as `oldValues` for a row that moved or was deleted) to poke those too, or name the entities
 * with {@link publishEntities}. Each shard and room call is bounded by {@link OutOfBandOptions.timeout} and
 * fire-and-forget, like a room's publish: a failed or hung call is dropped, and the rooms converge
 * on their next pull. It never fails.
 *
 * @example
 * ```ts
 * const publish = DurableFanoutBroker.publishOutOfBand({
 *   shards: yield* LegationShard,
 *   rooms: yield* LegationRoom,
 *   nodes,
 * });
 * // after the cron job's write commits
 * yield* publish([{ collection: "results", ids: [] }]);
 * ```
 */
export const publishOutOfBand = (
  options: OutOfBandOptions
): ((hints: ReadonlyArray<Backend.ChangeHint>) => Effect.Effect<void, never, RuntimeContext>) => {
  const derivable = FanoutTopics.derivableSets(options.nodes);
  const publish = publishWith(options);
  return (hints) =>
    publish(
      FanoutTopics.topicsForHints(hints, derivable),
      options.carryHints === true ? FanoutBroker.carried(hints) : Option.none()
    );
};

/** Options for {@link publishEntities}: those of {@link publishOutOfBand}, which carry no hints. */
export type EntitiesOptions = Omit<OutOfBandOptions, "carryHints">;

/**
 * Pokes every room leased on the topics of entities a writer outside any room changed, when it
 * knows which entities they are but not their rows: build it once at the writer's init, then
 * call it with the entities after the write commits.
 *
 * Each entity names its collection and the values it knows of the collection's derivable fields
 * (`one`-edge keys and `hintKeys`), and derives that collection's coarse topic plus a fine topic
 * per key (`FanoutTopics.topicsForEntities`). So a window leased on `results/contestId=c-1` is
 * poked by `{ collection: "results", keys: { contestId: "c-1" } }`, without the results' values.
 * The pokes carry no hints, since the writer has no rows to carry. Bounded and fire-and-forget
 * like {@link publishOutOfBand}; it never fails.
 *
 * @example
 * ```ts
 * const publishEntities = DurableFanoutBroker.publishEntities({
 *   shards: yield* LegationShard,
 *   rooms: yield* LegationRoom,
 *   nodes,
 * });
 * // after the count import for contest c-1 commits
 * yield* publishEntities([{ collection: "results", keys: { contestId: "c-1" } }]);
 * ```
 */
export const publishEntities = (
  options: EntitiesOptions
): ((
  entities: ReadonlyArray<FanoutTopics.EntityRef>
) => Effect.Effect<void, never, RuntimeContext>) => {
  const derivable = FanoutTopics.derivableSets(options.nodes);
  const publish = publishWith(options);
  return (entities) => publish(FanoutTopics.topicsForEntities(entities, derivable), Option.none());
};

// One out-of-band publish of `topics` through a broker over the shard and room namespaces,
// bounded by the options' timeout as a whole.
const publishWith =
  (options: EntitiesOptions) =>
  (
    topics: ReadonlySet<FanoutTopics.Topic>,
    carry: Option.Option<ReadonlyArray<Backend.ChangeHint>>
  ): Effect.Effect<void, never, RuntimeContext> => {
    const timeout = options.timeout ?? "5 seconds";
    return make({
      shards: options.shards,
      poke: (roomId, roomTopics, carried) =>
        carried === undefined
          ? options.rooms.getByName(roomId).poke(roomTopics)
          : options.rooms.getByName(roomId).poke(roomTopics, carried),
      timeout,
    }).pipe(
      Effect.flatMap(({ broker }) =>
        Option.match(carry, {
          onNone: () => broker.publish(topics),
          onSome: (hints) => broker.publish(topics, hints),
        })
      ),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.logWarning("DurableFanoutBroker: out-of-band publish timed out; dropped"),
      }),
      Effect.scoped
    );
  };
