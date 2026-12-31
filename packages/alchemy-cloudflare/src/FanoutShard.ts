/**
 * FanoutShard
 *
 * The Durable Object side of ADR-0023's broker, as an Alchemy Durable Object:
 * one shard instance per topic (the object is named BY the topic, so
 * cardinality is managed by the platform — cold topics cost nothing until
 * registered). The shard holds **leases** in its transactional storage:
 * `roomId → expiresAt` for its topic, mirrored in memory. `register` writes a
 * lease when the stored one would not outlive the next renewal; `publish`
 * answers the unexpired rooms from memory, and expired leases are dropped as
 * publishes pass by — crashed rooms age out with no distributed cleanup.
 *
 * The publishing room pokes the rooms a shard answers
 * (`DurableFanoutBroker`), rather than the shard calling the rooms itself:
 * a shard that called rooms would need the room namespace, and the room needs
 * the shard namespace, which Alchemy's layers cannot provide to each other.
 * Answering the room ids keeps the shard free of any binding.
 *
 * The app declares the class and binds this implementation to it:
 *
 * ```ts
 * export class LegationShard extends Cloudflare.DurableObject<
 *   LegationShard,
 *   FanoutShard.ShardObject
 * >()("LegationShard") {}
 *
 * export const LegationShardLive = LegationShard.make(FanoutShard.make);
 * ```
 */

import * as Workers from "@alchemy.run/cloudflare/Workers";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type { ShardRpc } from "./internal/ShardRpc.js";

const LEASE_PREFIX = "legation:lease:";

/** The shard's surface: the RPC the room-side broker calls through a stub, and its alarm. */
export interface ShardObject extends ShardRpc {
  /**
   * The object's alarm, set for when a lease may have lapsed: it deletes the
   * expired ones, so a topic nobody writes to again gives its storage back.
   */
  readonly alarm: (
    alarmInfo?: Workers.AlarmInvocationInfo
  ) => Effect.Effect<void, never, RuntimeContext>;
}

/** A shard's leases: `register` and `live`, over one instance's storage. */
export interface Leases {
  /**
   * Lease `roomId` until `now + ttlMillis`. Storage is written only when the
   * stored expiry falls short of `now + ttlMillis − ttlMillis / 3`: a room
   * renews every third of its TTL, so the stored lease still outlives the
   * next renewal, and a restarted shard never loses a live one.
   */
  readonly register: (
    roomId: string,
    ttlMillis: number,
    now: number
  ) => Effect.Effect<void, never, RuntimeContext>;
  /** The unexpired room ids, in key order; expired entries are deleted as a side effect. */
  readonly live: (now: number) => Effect.Effect<ReadonlyArray<string>, never, RuntimeContext>;
  /** When the last of the leases held expires, or `None` when there are none. */
  readonly nextExpiry: Effect.Effect<Option.Option<number>, never, RuntimeContext>;
}

/**
 * The lease operations over `storage`, with an in-memory mirror of it read
 * once per instance, so a publish reads no storage (exported for direct
 * testing). One instance's storage has one writer, this mirror, so the two
 * cannot drift.
 */
export const leases = (storage: Workers.DurableObjectStorage): Leases => {
  let mirror = Option.none<MutableHashMap.MutableHashMap<string, number>>();
  const loaded = Effect.suspend(() =>
    Option.match(mirror, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.map(storage.list<number>({ prefix: LEASE_PREFIX }), (entries) => {
          const held = Option.getOrElse(mirror, () =>
            MutableHashMap.fromIterable(
              [...entries].map(
                ([key, expiresAt]) => [key.slice(LEASE_PREFIX.length), expiresAt] as const
              )
            )
          );
          mirror = Option.some(held);
          return held;
        }),
    })
  );
  return {
    register: (roomId, ttlMillis, now) =>
      Effect.flatMap(loaded, (held) => {
        const expiresAt = now + ttlMillis;
        const fresh = Option.exists(
          MutableHashMap.get(held, roomId),
          (stored) => stored >= expiresAt - ttlMillis / 3
        );
        if (fresh) return Effect.void;
        MutableHashMap.set(held, roomId, expiresAt);
        return storage.put(`${LEASE_PREFIX}${roomId}`, expiresAt);
      }),
    live: Effect.fnUntraced(function* (now) {
      const held = yield* loaded;
      const entries = [...held].toSorted(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0
      );
      const expired = entries.filter(([, expiresAt]) => expiresAt <= now).map(([room]) => room);
      if (Array.isReadonlyArrayNonEmpty(expired)) {
        Array.forEach(expired, (room) => MutableHashMap.remove(held, room));
        yield* storage.delete(expired.map((room) => `${LEASE_PREFIX}${room}`));
      }

      return entries.filter(([, expiresAt]) => expiresAt > now).map(([room]) => room);
    }),
    nextExpiry: Effect.map(loaded, (held) => {
      const expiries = Array.fromIterable(MutableHashMap.values(held));
      return Array.isArrayNonEmpty(expiries)
        ? Option.some(Array.max(expiries, Order.Number))
        : Option.none();
    }),
  };
};

/**
 * The shard's Durable Object implementation, for `LegationShard.make(...)`:
 * its state is resolved at init, its leases mirrored in memory per instance.
 */
export const make: Effect.Effect<
  Effect.Effect<ShardObject>,
  never,
  Workers.DurableObjectState
> = Effect.map(
  Workers.DurableObjectState,
  // Alchemy's two-phase Durable Object contract: init resolves the state, and
  // its result is the per-instance Effect the provider runs for each instance.
  (state): Effect.Effect<ShardObject> =>
    Effect.sync(() => {
      const held = leases(state.storage);
      // One alarm at a time: while leases are renewed, each sweep sets the next.
      const armSweep = Effect.fnUntraced(function* (at: number) {
        if ((yield* state.storage.getAlarm()) === null) yield* state.storage.setAlarm(at);
      });
      return {
        register: Effect.fnUntraced(function* (roomId, ttlMillis) {
          const now = yield* Clock.currentTimeMillis;
          yield* held.register(roomId, ttlMillis, now);
          yield* armSweep(now + ttlMillis);
        }),
        publish: () => Effect.flatMap(Clock.currentTimeMillis, (now) => held.live(now)),
        alarm: Effect.fnUntraced(function* () {
          yield* held.live(yield* Clock.currentTimeMillis);
          const next = yield* held.nextExpiry;
          if (Option.isSome(next)) yield* armSweep(next.value);
        }),
      };
    })
);
