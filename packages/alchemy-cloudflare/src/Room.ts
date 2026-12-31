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
 * **A room can hibernate.** The bus's shard leases are renewed from the
 * object's alarm, not from a timer, and the alarm re-arms only while the room
 * has poke sockets; a room nobody listens to lets its leases lapse, since
 * pokes are latency only (ADR-0009). The leased topic set is persisted in the
 * object's storage whenever it changes, so an instance woken from hibernation
 * (or rebuilt after an eviction) re-leases it at once, before any client group
 * has pulled on it, and keeps leasing it until every socket's group has. The
 * sockets are accepted under the hibernation API and hold no per-socket state,
 * so hibernation and eviction lose nothing a pull cannot recover. A `hints`
 * source that polls holds a timer and keeps its room resident.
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
 *       backend: Effect.map(D1Executor.make(db), (executor) => SqlBackend.make({ executor, dialect: Sql.d1, ... })),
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
import { RuntimeContext, type BaseRuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import type * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Authorization, Backend, Query, Transport, type Node } from "@thomasfosterau/legation";
import {
  Cvr,
  Defined,
  FanoutBus,
  type FanoutTopics,
  HintSource,
  InvalidationBus,
  Protocol,
  SharedPullHttp,
  type Subset,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import * as DurableCvrStore from "./DurableCvrStore.js";
import { answer } from "./internal/Answer.js";
import { bodyTooLarge, declaresOver, limitOf } from "./internal/BodyLimit.js";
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
  viewerOfTags,
  viewerTag,
  openedOfTags,
  openedTag,
} from "./RoomProtocol.js";

/** What the room's per-instance phase runs with: the object's state and runtime context. */
export type RoomServices = Workers.DurableObjectState | RuntimeContext;

/** The room's surface: its HTTP routes, its poke RPC and its socket handlers. */
export interface RoomObject extends DurableFanoutBroker.PokeSurface {
  /** The room's HTTP routes ({@link routes}): push, pull, read and the poke socket. */
  readonly fetch: HttpEffect<RoomServices>;
  /**
   * The RPC a publish calls when it matched this room's leases: the topics (and the publish's
   * hints, when the publisher carried them; see {@link Config.carryHints}) go to the room's bus,
   * whose fan-out pokes the client groups they affect over their sockets, and every socket the
   * sync server is not poking for its group gets a contentless poke frame.
   */
  readonly poke: (
    topics: ReadonlyArray<string>,
    hints?: ReadonlyArray<Backend.ChangeHint>
  ) => Effect.Effect<void, never, RuntimeContext>;
  /**
   * The object's alarm: while the room has poke sockets it renews the room's shard leases and
   * re-arms one heartbeat later; with none it does neither, and the room can hibernate.
   */
  readonly alarm: (
    alarmInfo?: Workers.AlarmInvocationInfo
  ) => Effect.Effect<void, never, RuntimeContext>;
  /**
   * Close every poke socket of the room. Call it (`rooms.getByName(id).disconnect()`)
   * when a user's sessions are revoked: a client that is still signed in dials again
   * at once, and any other is refused. Without the call, a revoked session's socket
   * lasts until {@link RoomConfig.maxSocketAge}. `reason` is the close frame's.
   */
  readonly disconnect: (reason?: string) => Effect.Effect<void, never, RuntimeContext>;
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
  /**
   * Deny-by-default per-collection filters, built in the per-instance phase.
   * Clients may filter by what `nodes` declares, unless the policy names its
   * own `collections`.
   */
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
   * Shard lease heartbeat: the interval the room's alarm renews its leases at while it has poke
   * sockets (default 30 seconds; the TTL is 3×). Each beat is one short wake of the room.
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
   * Carry each write's change hints, ids and row values, in the pokes its publish sends to other
   * rooms (`FanoutBus.MakeOptions.carryHints`), so a receiving room pokes or streams only to the
   * groups whose windows the write can affect, as it does for its own writes, instead of every
   * group on a poked collection. Row values then cross Durable Object RPC between rooms; they
   * never reach a client. A write with more than 256 ids and values together carries none.
   * Default off.
   */
  readonly carryHints?: boolean;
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
  /**
   * Answer a refused request with the sync server's own message instead of
   * the fixed message for its reason. For development: the message can carry
   * what a client should not see (a backend's detail, a policy's wording).
   * Default `false`; every refusal is logged with its message either way.
   */
  readonly exposeErrorMessages?: boolean | undefined;
  /**
   * The largest request body the room reads; a larger one is a 413, before it is
   * held in the object's memory. Default 10 MiB.
   */
  readonly maxBodySize?: ByteSize.Input;
  /**
   * How long a poke socket stays open before the room closes it. The client dials
   * again at once, so its session is checked again: a socket whose session has
   * ended sees the user's streamed changes for this long at most. Checked before
   * each streamed patch and on every `heartbeat`. Default 15 minutes.
   */
  readonly maxSocketAge?: Duration.Input;
  /**
   * The most poke sockets the room holds open. The next is a 503, and its client
   * goes on syncing over HTTP while it tries again. Default 10,000, well inside
   * what the platform lets one object hold.
   */
  readonly maxSockets?: number;
  /** How much one request may ask for (`SyncServerOptions.limits`). */
  readonly limits?: SyncServer.SyncServerOptions["limits"];
  /** How long the room remembers a client group that stopped pulling (`SyncServerOptions.groupIdleTtl`). */
  readonly groupIdleTtl?: Duration.Input;
  /** How many client groups nobody listens for the room remembers (`SyncServerOptions.maxIdleGroups`). */
  readonly maxIdleGroups?: number;
  /** How long, and how many, client view records the room keeps in its storage. */
  readonly cvrs?: DurableCvrStore.CvrRetention;
  /** The most topics the room leases one by one (`FanoutBus.MakeOptions.maxTopics`). */
  readonly maxTopics?: number;
  /**
   * Shared anonymous pulls (ADR-0032), answered on the `GET`
   * `routes.sharedPull` (`SyncServer.SharedPullOptions`). Their `maxAge` is
   * also the answer's `Cache-Control` `max-age`. `Worker.routeSync` sends every
   * shared pull to one room, which hears no other room's writes, so `maxAge`
   * is how stale an answer can be. **Unset, the route is a 404.** Set, anyone may
   * read a collection whose auth filter is the same for every anonymous
   * reader, `Authorization.allowAll` included.
   */
  readonly shared?: SyncServer.SharedPullOptions;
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

const notFound = HttpServerResponse.text("not found", { status: 404 });

/** workerd's `WebSocketRequestResponsePair`, typed from the state method that takes one. */
type AutoResponsePair = NonNullable<
  Parameters<Workers.DurableObjectState["Service"]["setWebSocketAutoResponse"]>[0]
>;

/** The pair's constructor: a workerd global, so any function found under its name is it. */
const isPairConstructor = (
  value: unknown
): value is new (request: string, response: string) => AutoResponsePair =>
  Predicate.isFunction(value);

/**
 * Register `ping` → `pong` as the object's WebSocket auto-response, so a
 * client's liveness check is answered by the runtime without waking the room.
 * Outside workerd there is no pair constructor, and nothing is registered.
 */
const registerAutoResponse = (state: Workers.DurableObjectState["Service"]) =>
  Effect.suspend(() => {
    const runtime: unknown = globalThis;
    if (!Predicate.hasProperty(runtime, "WebSocketRequestResponsePair")) return Effect.void;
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
    .close(Array.contains(reservedCloseCodes, code) ? 1000 : code, reason)
    .pipe(Effect.ignoreCause({ log: "Debug", message: "room: poke socket close failed" }));

/** Close a socket whose client is to dial again, and be asked who it is again. */
const closeSocket = (socket: Workers.WebSocket, reason = "dial again") =>
  reciprocateClose(socket, 1000, reason);

/** The most poke sockets a room holds when its `maxSockets` names none. */
const DEFAULT_MAX_SOCKETS = 10_000;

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

/** The storage key of the room's leased topic set. */
const withRuntime = <A>(
  runtime: BaseRuntimeContext,
  call: Effect.Effect<A, never, RuntimeContext>
) => Effect.provideService(call, RuntimeContext, runtime);

const topicsKey = "legation:room:topics";

/**
 * Run a storage call for the room's lease bookkeeping. The provider reports a failed call as a
 * defect; here it is logged and `fallback` stands in, since a lost lease only delays a poke.
 */
const bestEffort = <A>(what: string, call: Effect.Effect<A>, fallback: A): Effect.Effect<A> =>
  call.pipe(
    Effect.catchDefect((cause) =>
      Effect.logWarning(`room: ${what} failed`, cause).pipe(Effect.as(fallback))
    )
  );

/** The client group a socket was opened for, from its hibernation tags. */
const groupOfSocket = (state: Workers.DurableObjectState["Service"], socket: Workers.WebSocket) =>
  Effect.map(state.getTags(socket.ws), groupOfTags);

/** A client group's pokes as one viewer may see them, which one forwarder carries. */
interface Feed {
  readonly clientGroupId: Protocol.ClientGroupId;
  readonly viewer: Option.Option<string>;
}

const feedKey = ({ clientGroupId, viewer }: Feed): string =>
  `${Option.getOrElse(viewer, () => "")}:${clientGroupId}`;

/** The feed a socket is served, from its hibernation tags; none when it names no client group. */
const feedOfSocket = (
  state: Workers.DurableObjectState["Service"],
  socket: Workers.WebSocket
): Effect.Effect<Option.Option<Feed>, never, RuntimeContext> =>
  Effect.map(state.getTags(socket.ws), (tags) =>
    Option.map(groupOfTags(tags), (clientGroupId) => ({
      clientGroupId,
      viewer: viewerOfTags(tags),
    }))
  );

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
              poke: (target, topics, hints) =>
                target === roomId
                  ? deliver(topics, hints)
                  : hints === undefined
                    ? rooms.getByName(target).poke(topics)
                    : rooms.getByName(target).poke(topics, hints),
              timeout: config.publishTimeout,
            });
            /**
             * An inbound poke: the bus's matcher pokes the affected groups, whose
             * sockets their forwarders serve, and every other socket gets a
             * contentless frame.
             */
            const deliver = (
              topics: ReadonlyArray<FanoutTopics.Topic>,
              hints?: ReadonlyArray<Backend.ChangeHint>
            ) => Effect.andThen(durable.notify(topics, hints), nudgeSockets());
            // The topics leased before this instance was built (it woke from hibernation, or
            // replaced an evicted one), leased again until the groups behind them pull here.
            const restored = yield* Ref.make<ReadonlyArray<FanoutTopics.Topic>>(
              yield* bestEffort(
                "reading the leased topics",
                withRuntime(
                  runtime,
                  Effect.map(
                    state.storage.get<ReadonlyArray<FanoutTopics.Topic>>(topicsKey),
                    (stored) => stored ?? []
                  )
                ),
                []
              )
            );
            // Late binding: the bus leases the room's windows, which the
            // handler's introspection provides once built.
            const subsetsRef = yield* Ref.make<Effect.Effect<ReadonlyArray<Subset.Subset>>>(
              Effect.succeed([])
            );
            const extraRef = yield* Ref.make<Effect.Effect<ReadonlyArray<FanoutTopics.Topic>>>(
              Ref.get(restored)
            );
            const heartbeat = config.heartbeat ?? "30 seconds";
            const { bus, renew } = yield* FanoutBus.makeLeased({
              roomId,
              broker: durable.broker,
              nodes: config.nodes,
              subsets: Ref.get(subsetsRef).pipe(Effect.flatten),
              extraTopics: Ref.get(extraRef).pipe(Effect.flatten),
              onRegistered: (topics) =>
                bestEffort(
                  "persisting the leased topics",
                  withRuntime(runtime, state.storage.put(topicsKey, [...topics].toSorted())),
                  undefined
                ),
              heartbeat,
              timeout: config.publishTimeout,
              carryHints: config.carryHints ?? false,
              ...Defined.fields({ maxTopics: config.maxTopics }),
            });
            const beat = Duration.toMillis(Duration.fromInputUnsafe(heartbeat));
            /** Arm the alarm one beat from now, unless one is already set. */
            const armAlarm = bestEffort(
              "arming the lease alarm",
              withRuntime(
                runtime,
                Effect.gen(function* () {
                  if ((yield* state.storage.getAlarm()) !== null) return;
                  const now = yield* Clock.currentTimeMillis;
                  yield* state.storage.setAlarm(now + beat);
                })
              ),
              undefined
            );
            const hasSockets = Effect.map(state.getWebSockets(), Array.isReadonlyArrayNonEmpty);
            if (yield* hasSockets) yield* armAlarm;
            const cvrs = yield* DurableCvrStore.make(state.storage, config.cvrs);
            let build = SyncServer.makeWithIntrospectionWith({
              streamPatches: config.streamPatches ?? true,
              ...Defined.fields({
                shared: config.shared,
                limits: config.limits,
                groupIdleTtl: config.groupIdleTtl,
                maxIdleGroups: config.maxIdleGroups,
              }),
            }).pipe(
              Effect.provideService(Backend.Backend, yield* config.backend),
              Effect.provideService(
                Authorization.AuthPolicy,
                Authorization.declaring(yield* config.policy, config.nodes.collections)
              ),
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
            const maxBodySize = limitOf(config.maxBodySize);
            const answerOptions = { exposeErrorMessages: config.exposeErrorMessages ?? false };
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
            // The restored topics stand in until every socket's group has pulled here; then the
            // groups' own windows are the whole lease, and the restored set is dropped.
            yield* Ref.set(
              extraRef,
              withRuntime(
                runtime,
                Effect.gen(function* () {
                  const held = yield* Ref.get(restored);
                  if (Array.isReadonlyArrayEmpty(held)) return held;
                  const known = HashSet.fromIterable(
                    (yield* introspection.groups).map((group) => group.clientGroupId)
                  );
                  if (HashSet.size(known) === 0) return held;
                  const sockets = yield* state.getWebSockets();
                  const groups = yield* Effect.forEach(
                    sockets,
                    (socket) => groupOfSocket(state, socket),
                    { concurrency: 1 }
                  );
                  const covered = groups.every((group) =>
                    Option.match(group, {
                      onNone: () => true,
                      onSome: (id) => HashSet.has(known, id),
                    })
                  );
                  if (!covered) return held;
                  yield* Ref.set(restored, []);

                  return [];
                })
              )
            );

            // A forwarder per client group and viewer with a socket: it carries the
            // sync server's pokes for the group, with the patches streamed for that
            // viewer, to every socket tagged with both, and ends once none is left.
            // Forwarders live in memory only: after an eviction, the next delivery
            // starts them again from the sockets' tags.
            const forwarders = yield* Ref.make(HashMap.empty<string, Fiber.Fiber<void>>());
            const maxSocketAge = Duration.toMillis(
              Duration.fromInputUnsafe(config.maxSocketAge ?? "15 minutes")
            );
            const maxSockets = config.maxSockets ?? DEFAULT_MAX_SOCKETS;
            /** Of `sockets`, those young enough to serve; the others are closed. */
            const closeExpired = Effect.fnUntraced(function* (
              sockets: ReadonlyArray<Workers.WebSocket>
            ) {
              const now = yield* Clock.currentTimeMillis;
              const [live, expired] = yield* Effect.partition(sockets, (socket) =>
                Effect.flatMap(state.getTags(socket.ws), (tags) =>
                  Option.exists(openedOfTags(tags), (at) => now - at < maxSocketAge)
                    ? Effect.succeed(socket)
                    : Effect.fail(socket)
                )
              );
              yield* Effect.forEach(expired, (socket) => closeSocket(socket), {
                concurrency: "unbounded",
                discard: true,
              });

              return live;
            });
            const socketsOf = (feed: Feed, tag: string) =>
              Effect.flatMap(state.getWebSockets(tag), (sockets) =>
                Effect.filter(sockets, (socket) =>
                  Effect.map(
                    feedOfSocket(state, socket),
                    Option.exists((other) => feedKey(other) === feedKey(feed))
                  )
                )
              );
            const forward = (feed: Feed, tag: string) =>
              Stream.runForEach(
                handler.pokes(feed.clientGroupId, { viewer: feed.viewer }),
                (poke) =>
                  Effect.flatMap(Effect.flatMap(socketsOf(feed, tag), closeExpired), (sockets) => {
                    const frame = encodePokeFrame(pokeFrameOf(poke));
                    return Effect.forEach(sockets, (socket) => sendFrame(socket, frame), {
                      concurrency: "unbounded",
                      discard: true,
                    });
                  })
              ).pipe(
                Effect.provideService(RuntimeContext, runtime),
                Effect.ensuring(Ref.update(forwarders, HashMap.remove(feedKey(feed))))
              );
            const ensureForwarder = (feed: Feed) =>
              Option.match(groupTag(feed.clientGroupId), {
                onNone: () => Effect.void,
                onSome: (tag) =>
                  Effect.gen(function* () {
                    if (HashMap.has(yield* Ref.get(forwarders), feedKey(feed))) return;
                    // Started at once, so the group is listening before this returns.
                    const fiber = yield* forward(feed, tag).pipe(
                      Effect.forkIn(instanceScope, { startImmediately: true })
                    );
                    yield* Ref.update(forwarders, HashMap.set(feedKey(feed), fiber));
                  }),
              });
            /** Stop a feed's forwarder once `closing` was its last socket. */
            const releaseForwarder = (feed: Feed, closing: Workers.WebSocket) =>
              Option.match(groupTag(feed.clientGroupId), {
                onNone: () => Effect.void,
                onSome: (tag) =>
                  Effect.gen(function* () {
                    const open = (yield* socketsOf(feed, tag)).filter(
                      (socket) => socket.ws !== closing.ws
                    );
                    if (Array.isReadonlyArrayNonEmpty(open)) return;
                    const running = HashMap.get(yield* Ref.get(forwarders), feedKey(feed));
                    yield* Ref.update(forwarders, HashMap.remove(feedKey(feed)));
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
                      const feed = yield* feedOfSocket(state, socket);
                      if (Option.isSome(feed)) {
                        const forwarded = HashMap.has(
                          yield* Ref.get(forwarders),
                          feedKey(feed.value)
                        );
                        yield* ensureForwarder(feed.value);
                        if (forwarded && HashSet.has(known, feed.value.clientGroupId)) return;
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
                if (declaresOver(request, maxBodySize)) return bodyTooLarge;
                const route = routeOf(new URL(request.url, "https://room").pathname);
                // The request's headers are its credentials (ADR-0035): the room's
                // IdentityResolver, and nothing else, sees the cookie or API key the
                // Worker forwarded unchanged.
                const presented = {
                  credentials: Option.some(Authorization.credentialsFromHeaders(request.headers)),
                };
                if (route === routes.socket) {
                  if ((yield* state.getWebSockets()).length >= maxSockets) {
                    return HttpServerResponse.text("too many sockets", { status: 503 });
                  }
                  // The poke channel: accept under the hibernation API, tagged
                  // with the client group it serves, if it names one, and who opened
                  // it, and hold no per-socket state, so eviction costs nothing.
                  const group = Option.flatMap(
                    Option.fromNullishOr(
                      new URL(request.url, "https://room").searchParams.get(clientGroupParam)
                    ),
                    (id) => Option.map(groupTag(id), (tag) => ({ id, tag }))
                  );
                  const feed = yield* Effect.transposeOption(
                    Option.map(group, ({ id, tag }) => {
                      const clientGroupId = Protocol.ClientGroupId.make(id);
                      const resolved =
                        handler.pokeViewer?.(clientGroupId, presented) ?? Effect.succeedNone;
                      return Effect.map(resolved, (viewer) => ({ tag, clientGroupId, viewer }));
                    })
                  );
                  const opened = openedTag(yield* Clock.currentTimeMillis);
                  const [response] = yield* Workers.upgrade({
                    tags: Option.match(feed, {
                      onNone: () => [opened],
                      onSome: ({ tag, viewer }) => [
                        opened,
                        tag,
                        ...Array.fromOption(Option.map(viewer, viewerTag)),
                      ],
                    }),
                  });
                  if (Option.isSome(feed)) yield* ensureForwarder(feed.value);
                  yield* armAlarm;
                  return response;
                }
                if (route === routes.sharedPull) {
                  // Anyone may ask, so a room answers only when it was told to.
                  if (config.shared === undefined) {
                    return notFound;
                  }
                  return yield* SharedPullHttp.serve({
                    ...answerOptions,
                    ...Defined.fields({ maxAge: config.shared.maxAge }),
                  }).pipe(Effect.provideService(Transport.ServerHandler, handler));
                }
                if (route === routes.push) {
                  const body = yield* request.json;
                  return yield* answer(
                    Effect.flatMap(decodePushRequest(body), (decoded) =>
                      handler.handlePush(decoded, presented)
                    ),
                    answerOptions
                  );
                }
                if (route === routes.pull) {
                  const body = yield* request.json;
                  return yield* answer(
                    Effect.flatMap(decodePullRequest(body), (decoded) =>
                      handler.handlePull(decoded, presented)
                    ),
                    answerOptions
                  );
                }
                if (route === routes.read) {
                  const body = yield* request.json;
                  return yield* answer(
                    Effect.flatMap(decodeReadRequest(body), (decoded) =>
                      handler.handleRead(decoded, presented)
                    ),
                    answerOptions
                  );
                }

                return notFound;
              }).pipe(Effect.provideService(HttpServerRequest.MaxBodySize, maxBodySize))
            );

            return {
              fetch,
              poke: (topics, hints) =>
                onRoomClock(
                  Option.fromUndefinedOr(config.clock),
                  deliver(topics, hints).pipe(Effect.provideService(RuntimeContext, runtime))
                ),
              alarm: () =>
                onRoomClock(
                  Option.fromUndefinedOr(config.clock),
                  Effect.gen(function* () {
                    // With no socket to poke, leases buy nothing: let them lapse and the
                    // room hibernate. The next socket re-arms the alarm.
                    if (!(yield* hasSockets)) return;
                    yield* Effect.flatMap(state.getWebSockets(), closeExpired).pipe(
                      Effect.provideService(RuntimeContext, runtime)
                    );
                    yield* renew;
                    yield* armAlarm;
                  })
                ),
              disconnect: (reason) =>
                Effect.flatMap(state.getWebSockets(), (sockets) =>
                  Effect.forEach(sockets, (socket) => closeSocket(socket, reason), {
                    concurrency: "unbounded",
                    discard: true,
                  })
                ).pipe(Effect.provideService(RuntimeContext, runtime)),
              webSocketMessage: () => Effect.void,
              webSocketClose: (socket, code, reason) =>
                reciprocateClose(socket, code, reason).pipe(
                  Effect.andThen(
                    feedOfSocket(state, socket).pipe(
                      Effect.flatMap(
                        Option.match({
                          onNone: () => Effect.void,
                          onSome: (feed) => releaseForwarder(feed, socket),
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
