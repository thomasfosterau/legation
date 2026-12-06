/**
 * PokeHub
 *
 * The sync server's poke fan-out: one hub per sync server, keyed by client
 * group. A private piece of `SyncServer`, not on any entry: a carrier reads a
 * group's pokes through `ServerHandler.pokes`.
 */

import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type { Poke } from "./Protocol.js";
import type { ClientGroupId } from "./Protocol.js";

/** A poke hub: publish a poke to a client group, or subscribe to a group's pokes. */
export interface PokeHub {
  /** Publish `poke` to every current and next subscriber of `clientGroupId`. */
  readonly publish: (clientGroupId: ClientGroupId, poke: Poke) => Effect.Effect<void>;
  /** The pokes of `clientGroupId`: the latest one first, if any, then each new one. */
  readonly subscribe: (clientGroupId: ClientGroupId) => Stream.Stream<Poke>;
  /**
   * Whether a stream from {@link PokeHub.subscribe} for `clientGroupId` is
   * running now: someone is listening for the group's pokes.
   */
  readonly subscribed: (clientGroupId: ClientGroupId) => Effect.Effect<boolean>;
}

/**
 * Build a poke hub: pokes keyed by client group, scoped to the sync server
 * that owns it.
 *
 * Delivery guarantee: one `sliding(1)` PubSub per client group, so a
 * poke storm dedupes. A poke is a contentless "pull soon" hint, so an
 * outstanding, not-yet-consumed poke absorbs any number of fresh ones — the
 * sliding strategy replaces the queued poke rather than growing the queue, and
 * N hints in a tick still deliver at most one queued poke per group. Correctness
 * never depends on the poke: a dropped/collapsed poke only delays the next pull
 * (ADR-0008), which is the correctness path. A poke carrying a streamed patch
 * collapses the same way: the client applies only one diffed from the cookie
 * it holds, and pulls on any other, so dropping or replaying one is safe.
 *
 * `replay: 1` on each group's hub keeps the reconnect-race behaviour — a late
 * subscriber (a (re)connecting poke stream) still sees the most recent poke,
 * costing at most a redundant pull. `sliding(1)` already gives the
 * late-subscriber-sees-latest property for active buffers; `replay` extends it
 * across the subscribe gap.
 *
 * Hubs are created lazily per group under a lock (single-flight) and all shut
 * down together when the enclosing scope closes.
 */
export const make: Effect.Effect<PokeHub, never, Scope.Scope> = Effect.gen(function* () {
  const hubs = yield* Ref.make(HashMap.empty<ClientGroupId, PubSub.PubSub<Poke>>());
  const lock = yield* Semaphore.make(1);
  // How many subscriptions each group has running.
  const listeners = yield* Ref.make(HashMap.empty<ClientGroupId, number>());
  const count = (clientGroupId: ClientGroupId, delta: number) =>
    Ref.update(listeners, (all) => {
      const next = Option.getOrElse(HashMap.get(all, clientGroupId), () => 0) + delta;
      return next > 0 ? HashMap.set(all, clientGroupId, next) : HashMap.remove(all, clientGroupId);
    });
  // One finalizer shuts every group's hub down when the scope closes.
  yield* Effect.addFinalizer(() =>
    Ref.get(hubs).pipe(
      Effect.flatMap((map) =>
        Effect.forEach(HashMap.values(map), (hub) => PubSub.shutdown(hub), { concurrency: 1 })
      ),
      Effect.asVoid
    )
  );
  // Get-or-create a group's `sliding(1)` hub; the lock makes creation
  // single-flight so concurrent publish/subscribe for a new group share one hub.
  const hubFor = (clientGroupId: ClientGroupId): Effect.Effect<PubSub.PubSub<Poke>> =>
    Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        const existing = HashMap.get(yield* Ref.get(hubs), clientGroupId);
        if (Option.isSome(existing)) return existing.value;
        const hub = yield* PubSub.sliding<Poke>({ capacity: 1, replay: 1 });
        yield* Ref.update(hubs, HashMap.set(clientGroupId, hub));
        return hub;
      })
    );
  return {
    publish: (clientGroupId, poke) =>
      hubFor(clientGroupId).pipe(Effect.flatMap((hub) => Effect.asVoid(PubSub.publish(hub, poke)))),
    subscribe: (clientGroupId) =>
      Stream.unwrap(
        Effect.acquireRelease(count(clientGroupId, 1), () => count(clientGroupId, -1)).pipe(
          Effect.andThen(hubFor(clientGroupId)),
          Effect.map((hub) => Stream.fromPubSub(hub))
        )
      ),
    subscribed: (clientGroupId) =>
      Effect.map(Ref.get(listeners), (all) => HashMap.has(all, clientGroupId)),
  } satisfies PokeHub;
}).pipe(Effect.withSpan("legation/PokeHub.make"));
