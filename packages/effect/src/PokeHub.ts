/**
 * PokeHub
 *
 * The sync server's poke fan-out: one hub per sync server, keyed by client
 * group. A private piece of `SyncServer`, not on any entry: a carrier reads a
 * group's pokes through `ServerHandler.pokes`.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type { Poke } from "./Protocol.js";
import type { ClientGroupId } from "./Protocol.js";

/** The most evicted groups a hub remembers, to poke when they subscribe again. */
const MAX_EVICTED = 10_000;

// Any one member of `set` removed, to make room.
const dropOne = <A>(set: HashSet.HashSet<A>): HashSet.HashSet<A> => {
  const first = set[Symbol.iterator]().next();
  return first.done === true ? set : HashSet.remove(set, first.value);
};

/**
 * Who a streamed patch is for, or who is listening: the key of a resolved
 * identity. `None` is a listener whose identity is unknown, which never gets a
 * streamed patch.
 */
export type Viewer = Option.Option<string>;

/** A poke, and the viewer its streamed patch was pulled for. */
interface Delivery {
  readonly poke: Poke;
  readonly viewer: Viewer;
}

const sameViewer = (left: Viewer, right: Viewer): boolean =>
  Option.isSome(left) && Option.isSome(right) && left.value === right.value;

/** A delivery as `viewer` may see it: without its streamed patch, unless that was pulled for them. */
const seenBy =
  (viewer: Viewer) =>
  ({ poke, viewer: pulledFor }: Delivery): Poke =>
    poke.streamed === undefined || sameViewer(viewer, pulledFor) ? poke : { reason: poke.reason };

/** A poke hub: publish a poke to a client group, or subscribe to a group's pokes. */
export interface PokeHub {
  /**
   * Publish `poke` to every current and next subscriber of `clientGroupId`. A
   * streamed patch reaches only the subscribers that are `viewer`; the others
   * get the poke without it.
   */
  readonly publish: (
    clientGroupId: ClientGroupId,
    poke: Poke,
    viewer?: Viewer
  ) => Effect.Effect<void>;
  /**
   * The pokes of `clientGroupId` as `viewer` may see them: the latest one first,
   * if any, then each new one. `current` is asked who the viewer is now before a
   * streamed patch is handed over; without it they are `viewer` throughout.
   */
  readonly subscribe: (
    clientGroupId: ClientGroupId,
    viewer?: Viewer,
    current?: Effect.Effect<Viewer>
  ) => Stream.Stream<Poke>;
  /**
   * Whether `viewer` has a stream from {@link PokeHub.subscribe} for
   * `clientGroupId` running now, so a patch streamed to them would be read.
   */
  readonly listening: (clientGroupId: ClientGroupId, viewer: Viewer) => Effect.Effect<boolean>;
  /**
   * Whether a stream from {@link PokeHub.subscribe} for `clientGroupId` is
   * running now: someone is listening for the group's pokes.
   */
  readonly subscribed: (clientGroupId: ClientGroupId) => Effect.Effect<boolean>;
  /**
   * Shut down and forget `clientGroupId`'s hub, unless someone is listening.
   * A later subscription gets a new hub that starts with a poke.
   */
  readonly evict: (clientGroupId: ClientGroupId) => Effect.Effect<void>;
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
 * down together when the enclosing scope closes. An evicted group's next hub,
 * when a subscription creates it, starts with a poke: the pokes the old hub
 * would have replayed are gone, so its client pulls once. The hub remembers at
 * most {@link MAX_EVICTED} evicted groups; past that, one it forgets loses only
 * that poke's latency (a pull still converges).
 *
 * `retained` says whether the server still serves a group. Anyone may subscribe
 * under any group id, so when the last listener of a group it does not serve
 * leaves, the group's hub goes too: no eviction would ever reach it.
 */
export const make: (
  retained: (clientGroupId: ClientGroupId) => Effect.Effect<boolean>
) => Effect.Effect<PokeHub, never, Scope.Scope> = Effect.fn("legation/PokeHub.make")(
  function* (retained) {
    const hubs = yield* Ref.make(HashMap.empty<ClientGroupId, PubSub.PubSub<Delivery>>());
    const lock = yield* Semaphore.make(1);
    // Evicted groups whose next hub starts with a poke.
    const evicted = yield* Ref.make(HashSet.empty<ClientGroupId>());
    // The viewer of each subscription a group has running.
    const listeners = yield* Ref.make(HashMap.empty<ClientGroupId, ReadonlyArray<Viewer>>());
    const viewersOf = (
      all: HashMap.HashMap<ClientGroupId, ReadonlyArray<Viewer>>,
      id: ClientGroupId
    ) => Option.getOrElse(HashMap.get(all, id), () => Array.empty<Viewer>());
    const join = (clientGroupId: ClientGroupId, viewer: Viewer) =>
      Ref.update(listeners, (all) =>
        HashMap.set(all, clientGroupId, [...viewersOf(all, clientGroupId), viewer])
      );
    const leave = (clientGroupId: ClientGroupId, viewer: Viewer) =>
      Ref.update(listeners, (all) => {
        const current = viewersOf(all, clientGroupId);
        const at = current.indexOf(viewer);
        const next = current.filter((_, index) => index !== at);
        return Array.isReadonlyArrayNonEmpty(next)
          ? HashMap.set(all, clientGroupId, next)
          : HashMap.remove(all, clientGroupId);
      });
    // Shut a group's hub down unless someone listens for it: whether it did. Under the lock.
    const drop = Effect.fnUntraced(function* (clientGroupId: ClientGroupId) {
      if (HashMap.has(yield* Ref.get(listeners), clientGroupId)) return false;
      const hub = HashMap.get(yield* Ref.get(hubs), clientGroupId);
      if (Option.isNone(hub)) return false;
      yield* Ref.update(hubs, HashMap.remove(clientGroupId));
      yield* PubSub.shutdown(hub.value);

      return true;
    });
    // Drop a group's hub once nobody listens for it and the server does not serve it.
    const release = (clientGroupId: ClientGroupId) =>
      Semaphore.withPermit(
        lock,
        Effect.flatMap(retained(clientGroupId), (kept) =>
          kept ? Effect.void : Effect.asVoid(drop(clientGroupId))
        )
      );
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
    const hubFor = (
      clientGroupId: ClientGroupId,
      first: Option.Option<Delivery>
    ): Effect.Effect<PubSub.PubSub<Delivery>> =>
      Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          const existing = HashMap.get(yield* Ref.get(hubs), clientGroupId);
          if (Option.isSome(existing)) return existing.value;
          const hub = yield* PubSub.sliding<Delivery>({ capacity: 1, replay: 1 });
          const wasEvicted = HashSet.has(yield* Ref.get(evicted), clientGroupId);
          if (wasEvicted && Option.isSome(first)) {
            yield* Ref.update(evicted, HashSet.remove(clientGroupId));
            yield* PubSub.publish(hub, first.value);
          }
          yield* Ref.update(hubs, HashMap.set(clientGroupId, hub));

          return hub;
        })
      );
    return {
      publish: (clientGroupId, poke, viewer = Option.none()) =>
        hubFor(clientGroupId, Option.none()).pipe(
          Effect.flatMap((hub) => Effect.asVoid(PubSub.publish(hub, { poke, viewer })))
        ),
      subscribe: (clientGroupId, viewer = Option.none(), current = Effect.succeed(viewer)) =>
        Stream.unwrap(
          Effect.acquireRelease(join(clientGroupId, viewer), () =>
            Effect.andThen(leave(clientGroupId, viewer), release(clientGroupId))
          ).pipe(
            Effect.andThen(
              hubFor(
                clientGroupId,
                Option.some({ poke: { reason: undefined }, viewer: Option.none() })
              )
            ),
            Effect.map((hub) =>
              Stream.mapEffect(Stream.fromPubSub(hub), (delivery) =>
                delivery.poke.streamed === undefined
                  ? Effect.succeed(delivery.poke)
                  : Effect.map(current, (now) => seenBy(now)(delivery))
              )
            )
          )
        ),
      listening: (clientGroupId, viewer) =>
        Effect.map(Ref.get(listeners), (all) =>
          Array.some(viewersOf(all, clientGroupId), (listener) => sameViewer(listener, viewer))
        ),
      subscribed: (clientGroupId) =>
        Effect.map(Ref.get(listeners), (all) => HashMap.has(all, clientGroupId)),
      evict: (clientGroupId) =>
        Semaphore.withPermit(
          lock,
          Effect.gen(function* () {
            if (!(yield* drop(clientGroupId))) return;
            yield* Ref.update(evicted, (all) =>
              HashSet.add(HashSet.size(all) >= MAX_EVICTED ? dropOne(all) : all, clientGroupId)
            );
          })
        ),
    } satisfies PokeHub;
  }
);
