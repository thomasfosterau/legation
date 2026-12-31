/**
 * DurableCvrStore
 *
 * `Cvr.CvrStore` over a room's Durable Object storage, through Alchemy's
 * Effect-native `DurableObjectStorage` (`state.storage` of
 * `Cloudflare.DurableObjectState`): the CVRs live co-located with the user's
 * room (ADR-0022's reference topology, superseding the shared-KV variant of
 * ADR-0011 for this deployment). DO storage structured-clones `Map`s
 * natively, so the CVR's nested maps round-trip without serialization code.
 *
 * The storage's effects need Alchemy's `RuntimeContext`; {@link make} captures
 * it once. A failed storage call is a defect there (its effects have no error
 * channel); the store turns it into a `StoreError`.
 */

import type { DurableObjectStorage } from "@alchemy.run/cloudflare/Workers";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import { StoreError } from "@thomasfosterau/legation";
import { type Cvr, Defined } from "@thomasfosterau/legation/internal";

const KEY_PREFIX = "legation:cvr:";

/** When each CVR was last used, under its own small key, so a sweep reads no CVR. */
const USED_PREFIX = "legation:cvr-used:";

/**
 * How long, and how many, CVRs a room keeps. A client that never returns leaves
 * its CVRs behind, and anyone can start one in an anonymous room, so the store
 * deletes those unused for `ttl`, and the longest unused past `max`. A client that
 * comes back to a deleted one gets a reset patch.
 */
export interface CvrRetention {
  /** Default 30 days. */
  readonly ttl?: Duration.Input;
  /** Default 10,000. */
  readonly max?: number;
}

const DEFAULT_TTL = Duration.days(30);
const DEFAULT_MAX = 10_000;

/** How often, at most, a room looks for CVRs past their `ttl`. */
const SWEEP_EVERY_MILLIS = Duration.toMillis(Duration.hours(1));

/** The most keys one Durable Object storage delete takes. */
const DELETE_BATCH = 128;

/**
 * The stored form of one CVR: the CVR itself, or (written before CVRs named
 * their predecessor) its bare nested row map.
 */
type Stored = Cvr.Cvr | Cvr.Cvr["rows"];

/** Reads either stored form back as a CVR. */
const fromStored = (stored: Stored): Cvr.Cvr => ("rows" in stored ? stored : { rows: stored });

/** Build the store over the room's `state.storage`, in the room's runtime context. */
export const make = (
  storage: DurableObjectStorage,
  retention?: CvrRetention
): Effect.Effect<Cvr.CvrStore, never, RuntimeContext> =>
  Effect.map(Effect.service(RuntimeContext), (runtime) => {
    /** Run one storage call with the captured context; a failure is a `StoreError`. */
    const execute = <A>(operation: string, call: Effect.Effect<A, never, RuntimeContext>) =>
      call.pipe(
        Effect.provideService(RuntimeContext, runtime),
        Effect.catchDefect((cause) =>
          Effect.fail(
            new StoreError({ message: `Durable Object storage ${operation} failed`, cause })
          )
        )
      );
    const ttl = Duration.toMillis(Duration.fromInputUnsafe(retention?.ttl ?? DEFAULT_TTL));
    const max = retention?.max ?? DEFAULT_MAX;
    // Each CVR's last use, mirrored from storage, which only this instance writes.
    let mirror = Option.none<MutableHashMap.MutableHashMap<string, number>>();
    let sweptAt = Number.NEGATIVE_INFINITY;
    const loaded = Effect.suspend(() =>
      Option.match(mirror, {
        onSome: Effect.succeed,
        onNone: () =>
          Effect.map(execute("list", storage.list<number>({ prefix: USED_PREFIX })), (entries) => {
            const used = Option.getOrElse(mirror, () =>
              MutableHashMap.fromIterable(
                [...entries].map(([key, at]) => [key.slice(USED_PREFIX.length), at] as const)
              )
            );
            mirror = Option.some(used);
            return used;
          }),
      })
    );
    const removeAll = Effect.fnUntraced(function* (cookies: ReadonlyArray<string>) {
      const used = yield* loaded;
      Array.forEach(cookies, (cookie) => MutableHashMap.remove(used, cookie));
      const keys = cookies.flatMap((cookie) => [
        `${KEY_PREFIX}${cookie}`,
        `${USED_PREFIX}${cookie}`,
      ]);
      yield* Effect.forEach(
        Array.chunksOf(keys, DELETE_BATCH),
        (batch) => execute("delete", storage.delete(batch)),
        { concurrency: 1, discard: true }
      );
    });
    // Delete what has lapsed, and past `max` the longest unused down to nine
    // tenths of it, so a full store does not sort itself on every pull.
    const sweep = Effect.fnUntraced(function* (now: number) {
      const used = yield* loaded;
      if (MutableHashMap.size(used) <= max && now - sweptAt < SWEEP_EVERY_MILLIS) return;
      sweptAt = now;
      const oldest = [...used].toSorted(([, first], [, second]) => first - second);
      const excess =
        MutableHashMap.size(used) > max ? MutableHashMap.size(used) - Math.floor(max * 0.9) : 0;
      yield* removeAll(
        oldest
          .filter(([, at], index) => index < excess || now - at >= ttl)
          .map(([cookie]) => cookie)
      );
    });
    // Record a use. A read of a CVR used lately writes nothing.
    const use = Effect.fnUntraced(function* (cookie: string, written: boolean) {
      const used = yield* loaded;
      const now = yield* Clock.currentTimeMillis;
      const recent = Option.exists(MutableHashMap.get(used, cookie), (at) => now - at < ttl / 4);
      if (!written && recent) return;
      MutableHashMap.set(used, cookie, now);
      yield* execute("put", storage.put(`${USED_PREFIX}${cookie}`, now));
      yield* sweep(now);
    });
    return {
      get: (cookie) =>
        execute("get", storage.get<Stored>(`${KEY_PREFIX}${cookie}`)).pipe(
          Effect.tap((stored) => (stored === undefined ? Effect.void : use(cookie, false))),
          Effect.map((stored) => (stored === undefined ? undefined : fromStored(stored)))
        ),
      set: (cookie, cvr) =>
        execute(
          "put",
          storage.put<Stored>(`${KEY_PREFIX}${cookie}`, {
            rows: cvr.rows,
            ...Defined.fields({ clientGroupId: cvr.clientGroupId, previous: cvr.previous }),
          })
        ).pipe(Effect.andThen(use(cookie, true))),
      remove: (cookie) => removeAll([cookie]),
    };
  });
