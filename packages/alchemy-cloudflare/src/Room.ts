/**
 * Room
 *
 * The per-user Durable Object of ADR-0022's reference topology, as an Alchemy
 * Durable Object: it runs the sync `Server` for one user — push/pull/read over
 * stateless HTTP, CVRs in the object's transactional storage (co-located with
 * the user), a `FanoutBus` over the topic shards for cross-room fan-out, and
 * WebSockets that carry exactly one thing: poke frames, sent when a publish
 * matches the room's leases. A socket opened for one client group
 * (`?clientGroupId=`, as `RoomTransport` does when given one) gets that
 * group's pokes from the sync server, each carrying the pull the room ran for
 * the group (a streamed patch, `streamPatches`) when it can; any other socket
 * gets a contentless poke. A client's liveness `ping` is answered `pong` by
 * the object's WebSocket auto-response, never by room code.
 *
 * **A room instance does not hibernate.** The bus renews the room's shard
 * leases on a heartbeat, a timer that is always pending, and a Durable Object
 * with a pending timer cannot hibernate (Cloudflare's "Durable Object
 * lifecycle"). So a room stays in memory, billed for its duration, from its
 * first request until the platform evicts it; that is also what keeps its
 * leases alive, so publishes keep reaching its sockets. Its sockets are still
 * accepted under the hibernation API and hold no per-socket state, so an
 * eviction loses nothing a pull cannot recover.
 *
 * The app declares the class (the shard class beside it) and binds
 * {@link make} to it, resolving the bindings the room needs at init:
 *
 * ```ts
 * export class LegationRoom extends Cloudflare.DurableObject<LegationRoom, Room.RoomObject>()(
 *   "LegationRoom"
 * ) {}
 *
 * export const LegationRoomLive = LegationRoom.make(
 *   Effect.gen(function* () {
 *     const db = yield* Cloudflare.D1.QueryDatabase(AppDatabase);
 *     return yield* Room.make({
 *       nodes,
 *       backend: Effect.map(D1Executor.make(db), (executor) => SqlBackend.make({ executor, ... })),
 *       policy: Effect.succeed(Authorization.policy({ ... })),
 *       shards: LegationShard,
 *     });
 *   })
 * );
 * ```
 *
 * The server is built once per in-memory instance, in the object's
 * per-instance phase (Alchemy runs it under `blockConcurrencyWhile` when the
 * object is constructed, after an eviction included). Its CVRs, bus and
 * named-set cache live as long as the instance; a `backend` built with
 * `Backend.perRequest` is the one part acquired per request.
 */

import * as Workers from "@alchemy.run/cloudflare/Workers";
import type { HttpEffect } from "alchemy/Http";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  Authorization,
  Backend,
  Query,
  type Node,
  type ProtocolError,
  type TransportError,
  type VersionNotSupportedError,
} from "@thomasfosterau/legation";
import {
  Cvr,
  FanoutBus,
  type FanoutTopics,
  HintSource,
  InvalidationBus,
  Protocol,
  type Subset,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import * as DurableCvrStore from "./DurableCvrStore.js";
import * as DurableFanoutBroker from "./DurableFanoutBroker.js";
import type * as FanoutShard from "./FanoutShard.js";
import {
  clientGroupParam,
  decodePullRequest,
  decodePushRequest,
  decodeReadRequest,
  encodePokeFrame,
  groupOfTags,
  groupTag,
  pingFrame,
  pokeFrame,
  pokeFrameOf,
  pongFrame,
  routeOf,
  routes,
} from "./RoomProtocol.js";

/** What the room's per-instance phase runs with: the object's state and runtime context. */
export type RoomServices = Workers.DurableObjectState | RuntimeContext;

/** The room's surface: its HTTP routes, its poke RPC and its socket handlers. */
export interface RoomObject extends DurableFanoutBroker.PokeSurface {
  /** The room's HTTP routes ({@link routes}): push, pull, read and the poke socket. */
  readonly fetch: HttpEffect<RoomServices>;
  /**
   * The RPC a publish calls when it matched this room's leases: the topics go
   * to the room's bus, whose fan-out pokes the client groups they affect over
   * their sockets, and every socket the sync server is not poking for its
   * group gets a contentless poke frame.
   */
  readonly poke: (topics: ReadonlyArray<string>) => Effect.Effect<void, never, RuntimeContext>;
  /**
   * The poke channel is one-way; inbound frames are ignored. A client's
   * liveness `ping` never reaches it: the runtime answers it (see {@link make}).
   */
  readonly webSocketMessage: (
    socket: Workers.WebSocket,
    message: string | ArrayBuffer
  ) => Effect.Effect<void>;
  /**
   * A client closed its poke socket: the room reciprocates the close, so the
   * socket isn't left half-closed, and keeps no per-socket state to clean up.
   */
  readonly webSocketClose: (
    socket: Workers.WebSocket,
    code: number,
    reason: string,
    wasClean: boolean
  ) => Effect.Effect<void>;
}

/** Configuration for {@link make}: the node graph, the backend, the auth policy and the shards. */
export interface RoomConfig<R = never> {
  readonly nodes: Node.NodeRegistry;
  /**
   * The authoritative storage contract (e.g. `SqlBackend` over
   * `D1Executor.make(db)`), built in the room's per-instance phase and used
   * by every request until the instance is evicted.
   *
   * Its `Scope` is the instance's, so a resource the backend holds (a
   * PostgreSQL pool from `Layer.build(PgClient.layer(...))`) lives as long as
   * the instance. That scope is never closed: an evicted instance's
   * connections are dropped by the platform, with no finalizer, and the next
   * instance builds its own. What is safe to hold across requests, and what is
   * not (Hyperdrive), is in `docs/alchemy-postgres.md`.
   *
   * For a store that must be opened per request (a Hyperdrive client, whose
   * credentials are valid only within the current invocation), return
   * `Backend.perRequest(acquire)` here: the room's sync server then runs
   * `acquire` once per push, pull and read, in that request's scope, so one
   * push's transaction stays on the connection it opened, and closes it when
   * the request ends. `acquire` may need the room's services (the
   * `RuntimeContext` a `Hyperdrive.ConnectClient` accessor reads); they are
   * captured here. Bind it to a Hyperdrive configuration with query caching
   * disabled: the pull's reads run outside a transaction, and a cached answer
   * would give a CVR a stale view.
   */
  readonly backend: Effect.Effect<Backend.Backend, never, RoomServices | Scope.Scope>;
  /** Deny-by-default per-collection filters, built in the per-instance phase. */
  readonly policy: Effect.Effect<Authorization.AuthPolicy, never, RoomServices>;
  /**
   * Resolve a request's identity from its credentials and client group. The
   * room presents each push, pull and read request's headers (the session
   * cookie, an API key) as its `Authorization.RequestCredentials`.
   */
  readonly identity?:
    | Effect.Effect<Authorization.IdentityResolver, never, RoomServices>
    | undefined;
  /** Named-query resolution (server-authoritative subsets). */
  readonly queries?: Effect.Effect<Query.QueryResolver, never, RoomServices> | undefined;
  /**
   * A source of hints for writes that bypass the room's mutations, run on the room's bus for as long
   * as the in-memory instance lives (built in the per-instance phase, like `backend`). Its hints are
   * published like a push's: to the shards, poking every room leased on their topics. A hint
   * without values (a polling source's) derives only its collection's coarse topic, so it pokes
   * the rooms whose windows leased that topic, not those that leased a fine one.
   *
   * A polling source (`PollingHintSource`) polls only while the platform keeps the instance in
   * memory. Every room instance runs its own source, so N resident rooms poll N times and publish
   * each change N times. For a cron or queue writer, publish from
   * the writer instead (`DurableFanoutBroker.publishOutOfBand`).
   */
  readonly hints?: Effect.Effect<HintSource.HintSource, never, RoomServices | Scope.Scope>;
  /** The topic-shard namespace: the app's shard class (`LegationShard`), yielded at init. */
  readonly shards: Effect.Effect<Workers.DurableObject<FanoutShard.ShardObject>, never, R>;
  /**
   * Shard lease heartbeat (default 30 seconds; TTL is 3×). Its pending timer keeps the room
   * instance in memory: a room does not hibernate while it lives.
   */
  readonly heartbeat?: Duration.Input | undefined;
  /**
   * Bound on each shard or room call the room makes and each lease
   * registration; a call that exceeds it is logged and dropped, so a hung
   * shard cannot keep a push's publish running in the room. A push answers
   * without waiting for its publish. Default 5 seconds.
   */
  readonly publishTimeout?: Duration.Input | undefined;
  /**
   * The clock the room's boot, heartbeat and request handling run on, as a test seam.
   * Unset in production (the real clock); a test passes its `TestClock` so
   * `publishTimeout` and the heartbeat move with virtual time.
   */
  readonly clock?: Clock.Clock | undefined;
  /**
   * Stream patches over sockets opened for one client group
   * (`SyncServerOptions.streamPatches`): on a write, the room runs the group's
   * last pull and sends the response on the poke, and the client applies it
   * without a request when it still holds the cookie it was computed from.
   * The room keeps each group's last pull request and credentials in memory
   * for it, which eviction drops: a group then gets contentless pokes until it
   * pulls again. Default on; `false` sends every socket contentless pokes
   * from the sync server.
   */
  readonly streamPatches?: boolean | SyncServer.StreamPatchesOptions;
}

/** Run an effect on the room's clock: the configured one, or the real clock when none is set. */
const onRoomClock = <A, E, R>(
  clock: Option.Option<Clock.Clock>,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Option.match(clock, {
    onNone: () => effect,
    onSome: (configured) => effect.pipe(Effect.provideService(Clock.Clock, configured)),
  });

/** What a protocol request can fail with: an undecodable body, or the handler's own errors. */
type AnswerError = ProtocolError | TransportError | VersionNotSupportedError;

/** A failed protocol request, answered as a 400 carrying the error's message. */
const badRequest = (error: AnswerError) =>
  Effect.succeed(HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 400 }));

/** Answer one JSON protocol request with the matching handler operation. */
const answer = (handle: Effect.Effect<unknown, AnswerError>) =>
  handle.pipe(
    Effect.map((response) => HttpServerResponse.jsonUnsafe(response)),
    Effect.catchTags({
      ProtocolError: badRequest,
      TransportError: badRequest,
      VersionNotSupportedError: badRequest,
    })
  );

const notFound = HttpServerResponse.text("not found", { status: 404 });

/** workerd's `WebSocketRequestResponsePair`, typed from the state method that takes one. */
type AutoResponsePair = NonNullable<
  Parameters<Workers.DurableObjectState["Service"]["setWebSocketAutoResponse"]>[0]
>;

/** The pair's constructor: a workerd global, so any function found under its name is it. */
const isPairConstructor = (
  value: unknown
): value is new (request: string, response: string) => AutoResponsePair => P.isFunction(value);

/**
 * Register `ping` → `pong` as the object's WebSocket auto-response, so a
 * client's liveness check is answered by the runtime without waking the room.
 * Outside workerd there is no pair constructor, and nothing is registered.
 */
const registerAutoResponse = (state: Workers.DurableObjectState["Service"]) =>
  Effect.suspend(() => {
    const runtime: unknown = globalThis;
    if (!P.hasProperty(runtime, "WebSocketRequestResponsePair")) return Effect.void;
    const Pair = runtime.WebSocketRequestResponsePair;
    return isPairConstructor(Pair)
      ? state.setWebSocketAutoResponse(new Pair(pingFrame, pongFrame))
      : Effect.void;
  });

/**
 * Close codes a peer reports but an endpoint may not send (RFC 6455 §7.4.1):
 * a close reciprocating one of them sends a normal closure instead.
 */
const reservedCloseCodes: ReadonlyArray<number> = [1005, 1006, 1015];

/**
 * Reciprocate a client's close. Best-effort: the runtime may have already
 * answered it, and a throwing `close` is logged at debug, never raised.
 */
const reciprocateClose = (socket: Workers.WebSocket, code: number, reason: string) =>
  socket
    .close(Arr.contains(reservedCloseCodes, code) ? 1000 : code, reason)
    .pipe(Effect.ignoreCause({ log: "Debug", message: "room: poke socket close failed" }));

/**
 * Send one socket a poke frame. Each send stands alone: a socket whose `send`
 * throws (its outgoing side already closed) is logged at debug and skipped, so
 * it can't take the poke from the room's other sockets.
 */
const sendFrame = (socket: Workers.WebSocket, frame: string) =>
  socket
    .send(frame)
    .pipe(Effect.ignoreCause({ log: "Debug", message: "room: poke socket send failed" }));

const contentlessFrame = encodePokeFrame(pokeFrame);

/** The client group a socket was opened for, from its hibernation tags. */
const groupOfSocket = (state: Workers.DurableObjectState["Service"], socket: Workers.WebSocket) =>
  Effect.map(state.getTags(socket.ws), groupOfTags);

/**
 * The room's Durable Object implementation, for `LegationRoom.make(...)`. Init
 * resolves the object's state, its own namespace (to poke sibling rooms) and
 * the shard namespace; the per-instance phase builds the sync server.
 */
export const make = <R>(
  config: RoomConfig<R>
): Effect.Effect<
  Effect.Effect<RoomObject, never, RoomServices>,
  never,
  Workers.DurableObjectState | Workers.DurableObjectScope | R
> =>
  // Alchemy's two-phase Durable Object contract: init resolves the object's
  // state and namespaces, and its result is the per-instance Effect the
  // provider runs for each instance.
  Effect.map(
    Effect.all(
      {
        state: Workers.DurableObjectState,
        scope: Workers.DurableObjectScope,
        shards: config.shards,
      },
      { concurrency: 1 }
    ),
    ({ state, scope, shards }) => {
      // SAFETY: this implementation is bound to the room class, so its own
      // namespace's objects are rooms with this `RoomObject`.
      const rooms = scope as Workers.DurableObject<RoomObject>;
      return onRoomClock(
        Option.fromUndefinedOr(config.clock),
        Effect.gen(function* () {
          // The scope lives as long as this in-memory instance; eviction tears
          // the whole isolate down, so no explicit close is needed.
          const instanceScope = yield* Scope.make();
          const runtime = yield* RuntimeContext;
          const roomId = state.id.name ?? state.id.toString();

          yield* registerAutoResponse(state);

          return yield* Effect.gen(function* () {
            // Both bounds apply: FanoutBus wraps every broker call (lease registration included)
            // with `publishTimeout`, and the broker bounds each shard call with it too. The
            // broker's own 5 second default would cap any `publishTimeout` above 5 seconds, so the
            // forwarding here is what honours a longer bound.
            const durable: DurableFanoutBroker.DurableBroker = yield* DurableFanoutBroker.make({
              shards,
              // A publish that matched this room's own lease is delivered here, not over RPC.
              poke: (target, topics) =>
                target === roomId ? deliver(topics) : rooms.getByName(target).poke(topics),
              timeout: config.publishTimeout,
            });
            /**
             * An inbound poke: the bus's matcher pokes the affected groups, whose
             * sockets their forwarders serve, and every other socket gets a
             * contentless frame.
             */
            const deliver = (topics: ReadonlyArray<FanoutTopics.Topic>) =>
              Effect.andThen(durable.notify(topics), nudgeSockets());
            // Late binding: the bus leases the room's windows, which the
            // handler's introspection provides once built.
            const subsetsRef = yield* Ref.make<Effect.Effect<ReadonlyArray<Subset.Subset>>>(
              Effect.succeed([])
            );
            const bus = yield* FanoutBus.make({
              roomId,
              broker: durable.broker,
              nodes: config.nodes,
              subsets: Ref.get(subsetsRef).pipe(Effect.flatten),
              heartbeat: config.heartbeat ?? "30 seconds",
              timeout: config.publishTimeout,
            });
            const cvrs = yield* DurableCvrStore.make(state.storage);
            let build = SyncServer.makeWithIntrospectionWith({
              streamPatches: config.streamPatches ?? true,
            }).pipe(
              Effect.provideService(Backend.Backend, yield* config.backend),
              Effect.provideService(Authorization.AuthPolicy, yield* config.policy),
              Effect.provideService(Cvr.CvrStore, cvrs),
              Effect.provideService(InvalidationBus.InvalidationBus, bus)
            );
            if (config.identity !== undefined) {
              build = build.pipe(
                Effect.provideService(Authorization.IdentityResolver, yield* config.identity)
              );
            }
            if (config.queries !== undefined) {
              build = build.pipe(Effect.provideService(Query.QueryResolver, yield* config.queries));
            }
            const { handler, introspection } = yield* build;
            if (config.hints !== undefined) {
              yield* HintSource.run(yield* config.hints).pipe(
                Effect.provideService(InvalidationBus.InvalidationBus, bus)
              );
            }
            yield* Ref.set(
              subsetsRef,
              introspection.groups.pipe(
                Effect.map((groups) => groups.flatMap((group) => group.subsets))
              )
            );

            // A forwarder per client group with a socket: it carries the sync
            // server's pokes for the group, streamed patches included, to every
            // socket tagged with it, and ends once none is left. Forwarders live
            // in memory only: after an eviction, the next delivery starts them
            // again from the sockets' tags.
            const forwarders = yield* Ref.make(
              HashMap.empty<Protocol.ClientGroupId, Fiber.Fiber<void>>()
            );
            const forward = (clientGroupId: Protocol.ClientGroupId, tag: string) =>
              Stream.runForEach(handler.pokes(clientGroupId), (poke) =>
                Effect.flatMap(state.getWebSockets(tag), (sockets) => {
                  const frame = encodePokeFrame(pokeFrameOf(poke));
                  return Effect.forEach(sockets, (socket) => sendFrame(socket, frame), {
                    concurrency: "unbounded",
                    discard: true,
                  });
                })
              ).pipe(
                Effect.provideService(RuntimeContext, runtime),
                Effect.ensuring(Ref.update(forwarders, HashMap.remove(clientGroupId)))
              );
            const ensureForwarder = (clientGroupId: Protocol.ClientGroupId) =>
              Option.match(groupTag(clientGroupId), {
                onNone: () => Effect.void,
                onSome: (tag) =>
                  Effect.gen(function* () {
                    if (HashMap.has(yield* Ref.get(forwarders), clientGroupId)) return;
                    // Started at once, so the group is listening before this returns.
                    const fiber = yield* forward(clientGroupId, tag).pipe(
                      Effect.forkIn(instanceScope, { startImmediately: true })
                    );
                    yield* Ref.update(forwarders, HashMap.set(clientGroupId, fiber));
                  }),
              });
            /** Stop a group's forwarder once `closing` was its last socket. */
            const releaseForwarder = (
              clientGroupId: Protocol.ClientGroupId,
              closing: Workers.WebSocket
            ) =>
              Option.match(groupTag(clientGroupId), {
                onNone: () => Effect.void,
                onSome: (tag) =>
                  Effect.gen(function* () {
                    const open = (yield* state.getWebSockets(tag)).filter(
                      (socket) => socket.ws !== closing.ws
                    );
                    if (Arr.isReadonlyArrayNonEmpty(open)) return;
                    const running = HashMap.get(yield* Ref.get(forwarders), clientGroupId);
                    yield* Ref.update(forwarders, HashMap.remove(clientGroupId));
                    if (Option.isSome(running)) yield* Fiber.interrupt(running.value);
                  }),
              });

            /**
             * A contentless frame for every socket the sync server is not
             * poking: one opened for no client group, or for a group with no
             * forwarder yet (started here, as after an eviction) or no pull
             * served on this instance, which the server's fan-out does not
             * reach yet.
             */
            const nudgeSockets = Effect.fn("legation-alchemy-cloudflare/Room.nudgeSockets")(
              function* () {
                const known = HashSet.fromIterable(
                  (yield* introspection.groups).map((group) => group.clientGroupId)
                );
                const sockets = yield* state.getWebSockets();
                yield* Effect.forEach(
                  sockets,
                  (socket) =>
                    Effect.gen(function* () {
                      const group = yield* groupOfSocket(state, socket);
                      if (Option.isSome(group)) {
                        const forwarded = HashMap.has(yield* Ref.get(forwarders), group.value);
                        yield* ensureForwarder(group.value);
                        if (forwarded && HashSet.has(known, group.value)) return;
                      }
                      yield* sendFrame(socket, contentlessFrame);
                    }),
                  { concurrency: 1, discard: true }
                );
              }
            );

            const fetch: RoomObject["fetch"] = onRoomClock(
              Option.fromUndefinedOr(config.clock),
              Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                const route = routeOf(new URL(request.url, "https://room").pathname);
                // The request's headers are its credentials (ADR-0035): the room's
                // IdentityResolver, and nothing else, sees the cookie or API key the
                // Worker forwarded unchanged.
                const presented = {
                  credentials: Option.some(Authorization.credentialsFromHeaders(request.headers)),
                };
                if (route === routes.socket) {
                  // The poke channel: accept under the hibernation API, tagged
                  // with the client group it serves, if it names one, and hold
                  // no per-socket state, so eviction costs nothing.
                  const group = Option.flatMap(
                    Option.fromNullishOr(
                      new URL(request.url, "https://room").searchParams.get(clientGroupParam)
                    ),
                    (id) => Option.map(groupTag(id), (tag) => ({ id, tag }))
                  );
                  const [response] = yield* Workers.upgrade(
                    Option.match(group, {
                      onNone: () => ({}),
                      onSome: ({ tag }) => ({ tags: [tag] }),
                    })
                  );
                  if (Option.isSome(group)) {
                    yield* ensureForwarder(Protocol.ClientGroupId.make(group.value.id));
                  }
                  return response;
                }
                if (route === routes.push) {
                  const body = yield* request.json;
                  return yield* answer(
                    Effect.flatMap(decodePushRequest(body), (decoded) =>
                      handler.handlePush(decoded, presented)
                    )
                  );
                }
                if (route === routes.pull) {
                  const body = yield* request.json;
                  return yield* answer(
                    Effect.flatMap(decodePullRequest(body), (decoded) =>
                      handler.handlePull(decoded, presented)
                    )
                  );
                }
                if (route === routes.read) {
                  const body = yield* request.json;
                  return yield* answer(
                    Effect.flatMap(decodeReadRequest(body), (decoded) =>
                      handler.handleRead(decoded, presented)
                    )
                  );
                }
                return notFound;
              })
            );

            return {
              fetch,
              poke: (topics) =>
                onRoomClock(
                  Option.fromUndefinedOr(config.clock),
                  deliver(topics).pipe(Effect.provideService(RuntimeContext, runtime))
                ),
              webSocketMessage: () => Effect.void,
              webSocketClose: (socket, code, reason) =>
                reciprocateClose(socket, code, reason).pipe(
                  Effect.andThen(
                    groupOfSocket(state, socket).pipe(
                      Effect.flatMap(
                        Option.match({
                          onNone: () => Effect.void,
                          onSome: (group) => releaseForwarder(group, socket),
                        })
                      ),
                      Effect.provideService(RuntimeContext, runtime)
                    )
                  )
                ),
            } satisfies RoomObject;
          }).pipe(Scope.provide(instanceScope));
        })
      );
    }
  );
