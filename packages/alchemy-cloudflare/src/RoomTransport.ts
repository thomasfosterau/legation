/**
 * RoomTransport
 *
 * The browser-side `ClientTransport` for the room topology: push, pull,
 * and fallthrough reads travel as stateless HTTP POSTs (any room instance
 * can answer one, a freshly constructed one included), shared anonymous
 * pulls as a cacheable `GET` (ADR-0032), while a single
 * WebSocket carries the room's poke frames, which may carry a streamed patch
 * when the socket names its client group. `status` follows
 * the HTTP tier, so a socket that can't open (a blocked upgrade, header
 * auth) never stalls sync: a socket outage only delays pokes. The socket
 * reconnects with backoff, pings the room to notice a half-open connection,
 * and reports its own state as `socketStatus`, so a UI can show live
 * updates as degraded.
 *
 * Runs on Effect's Fetch `HttpClient` and `effect/socket` over the standard
 * `WebSocket` global — no Workers types — so the same transport serves
 * browsers, service workers, and Node 22+. Requests carry no
 * trace-propagation headers, so a cross-origin room needs no extra CORS
 * allowance.
 */

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";
import { TransportError, type Transport } from "@thomasfosterau/legation";
import { Protocol, SharedPullHttp } from "@thomasfosterau/legation/internal";
import { post, requestTimeout } from "./internal/JsonPost.js";
import { clientGroupParam, pingFrame, pokeOfFrame, pongFrame, routes } from "./RoomProtocol.js";

/** Options for {@link make}. */
export interface MakeOptions {
  /** The sync base URL, e.g. `https://app.example.com/sync`. */
  readonly url: string;
  /**
   * Extra headers (e.g. the session token) attached to every HTTP request. They don't reach the
   * poke socket, which a browser can't send headers on: the socket authenticates by cookie only.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * The client group the engine syncs as. The poke socket names it, so the
   * room sends this group's own pokes, each carrying the pull the room ran for
   * the group (a streamed patch) when it can, and the engine skips that pull.
   * Without it, every frame is a contentless poke, as from a room built before
   * streamed patches.
   */
  readonly clientGroupId?: Protocol.ClientGroupId;
  /**
   * Socket reconnect backoff cap, for the default {@link reconnect} schedule.
   * Default 10 seconds. Ignored when `reconnect` is set.
   */
  readonly maxReconnectDelay?: Duration.Input;
  /**
   * When to re-dial the poke socket after it closes, fails to open or goes
   * silent. It restarts once a socket opens, and is fed the socket's
   * `SocketError`. Defaults to {@link defaultReconnect} with
   * `maxReconnectDelay`; a schedule that ends stops re-dialling, and the
   * poke stream fails with a `TransportError`.
   */
  readonly reconnect?: Schedule.Schedule<unknown, Socket.SocketError>;
  /**
   * How often the client writes a `ping` frame on an open poke socket. The
   * room's runtime answers `pong` without waking the room. Default 5 seconds.
   */
  readonly pingInterval?: Duration.Input;
  /**
   * How long the socket may stay silent (no poke, no pong) before the client
   * drops it and re-dials, checked on each ping. Defaults to `pingInterval`,
   * so a dead connection is noticed within two intervals.
   */
  readonly pingTimeout?: Duration.Input;
  /**
   * How long one push, pull or read may take, from sending the request to
   * decoding its answer, before it fails with a `TransportError`. It does not
   * bound the poke socket. Default 30 seconds.
   */
  readonly requestTimeout?: Duration.Input;
}

/**
 * The default reconnect schedule: linear backoff, one second more per failed
 * attempt (1 s, 2 s, 3 s, …), capped at `maxDelay`, forever.
 */
export const defaultReconnect = (
  maxDelay: Duration.Input = Duration.seconds(10)
): Schedule.Schedule<number> => {
  const cap = Duration.fromInputUnsafe(maxDelay);
  return Schedule.spaced(Duration.seconds(1)).pipe(
    Schedule.modifyDelay(({ output }) =>
      Effect.succeed(Duration.min(Duration.seconds(output + 1), cap))
    )
  );
};

/** The transport {@link make} builds: a `ClientTransport` that also reports its poke socket. */
export interface RoomClientTransport extends Transport.ClientTransport {
  /**
   * The poke socket's state: `"connecting"` until it opens and while it re-dials, `"connected"`
   * while it is open, and `"disconnected"` once the `reconnect` schedule ends. It doesn't gate
   * sync; show it as live updates being degraded.
   */
  readonly socketStatus: Effect.Effect<Transport.ConnectionStatus>;
  /** Emits {@link socketStatus} first, then each change. */
  readonly socketStatusChanges: Stream.Stream<Transport.ConnectionStatus>;
}

/** The poke each socket open and each subscription emits: a pull catches up what was missed. */
const connectPoke: Protocol.Poke = { reason: "connect" };

/**
 * What one socket run emits: that it opened (`None`, restarting the backoff),
 * or a poke.
 */
type SocketEvent = Option.Option<Protocol.Poke>;

const opened: SocketEvent = Option.none();

const pingTimeoutError = new Socket.SocketError({
  reason: new Socket.SocketReadError({ cause: "no frame within the ping timeout" }),
});

/**
 * Ping on `interval` and watch for frames: `silent` fails once a ping tick
 * finds no frame since the previous ping and the last one older than
 * `timeout`. `seen` records a frame. The pinger lives in the socket's scope.
 */
const watchLiveness = Effect.fnUntraced(function* (
  ping: Effect.Effect<void, Socket.SocketError>,
  interval: Duration.Duration,
  timeout: Duration.Duration
) {
  const lastSeen = yield* Ref.make({ at: yield* Clock.currentTimeMillis, awaiting: false });
  const dead = yield* Deferred.make<never, Socket.SocketError>();
  const tick = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { at, awaiting } = yield* Ref.get(lastSeen);
    if (awaiting && now - at > Duration.toMillis(timeout)) {
      return yield* Deferred.fail(dead, pingTimeoutError);
    }
    yield* Ref.set(lastSeen, { at, awaiting: true });
    // A failed write needs no handling here: the read side fails with the socket.
    return yield* Effect.ignore(ping);
  });
  yield* tick.pipe(Effect.delay(interval), Effect.forever, Effect.forkScoped);

  return {
    seen: Effect.flatMap(Clock.currentTimeMillis, (at) =>
      Ref.set(lastSeen, { at, awaiting: false })
    ),
    silent: Deferred.await(dead),
  };
});

/**
 * Build the transport. `status` follows the HTTP tier, as `Transport.withFallback` infers it:
 * `"connecting"` until a push, pull or read settles, `"connected"` after each success and
 * `"disconnected"` after each `TransportError`. The poke stream emits one poke as soon as it is
 * subscribed, so the sync loop's first pull settles `status` without waiting for the socket.
 *
 * The poke socket dials lazily on first subscription and re-dials on the `reconnect` schedule;
 * each frame becomes one contentless poke, and each open one more, so a pull catches up the
 * pokes the outage missed. An open socket that answers no ping within `pingTimeout` is dropped
 * and re-dialled, so a half-open connection doesn't read `"connected"` on `socketStatus`. Push,
 * pull and read never wait on the socket, so a socket outage only delays pokes.
 */
export const make = (options: MakeOptions): RoomClientTransport => {
  const target = {
    base: options.url,
    headers: options.headers ?? {},
    label: "room",
    timeout: requestTimeout(options.requestTimeout),
  };
  const socketBase = `${options.url.replace(/^http/, "ws")}${routes.socket}`;
  const socketUrl =
    options.clientGroupId === undefined
      ? socketBase
      : `${socketBase}?${new URLSearchParams({ [clientGroupParam]: options.clientGroupId }).toString()}`;
  const reconnect =
    options.reconnect ?? defaultReconnect(options.maxReconnectDelay ?? Duration.seconds(10));
  const pingInterval = Duration.fromInputUnsafe(options.pingInterval ?? Duration.seconds(5));
  const pingTimeout = Option.fromUndefinedOr(options.pingTimeout).pipe(
    Option.map(Duration.fromInputUnsafe),
    Option.getOrElse(() => pingInterval)
  );

  // Both statuses, made on first use so `make` stays a plain function. The first pair made
  // wins, so every reader, the HTTP calls and the socket share one.
  interface Statuses {
    readonly http: SubscriptionRef.SubscriptionRef<Transport.ConnectionStatus>;
    readonly socket: SubscriptionRef.SubscriptionRef<Transport.ConnectionStatus>;
    /** How many times `renew` has run: each one re-dials the socket. */
    readonly renewals: SubscriptionRef.SubscriptionRef<number>;
  }
  let made = Option.none<Statuses>();
  const statuses = Effect.suspend(() =>
    Option.match(made, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.map(
          Effect.all(
            {
              http: SubscriptionRef.make<Transport.ConnectionStatus>("connecting"),
              socket: SubscriptionRef.make<Transport.ConnectionStatus>("connecting"),
              renewals: SubscriptionRef.make(0),
            },
            { concurrency: 1 }
          ),
          (pair) => {
            if (Option.isNone(made)) made = Option.some(pair);
            return Option.getOrElse(made, () => pair);
          }
        ),
    })
  );
  const setSocketStatus = (next: Transport.ConnectionStatus) =>
    Effect.flatMap(statuses, ({ socket }) => SubscriptionRef.set(socket, next));
  const setHttpStatus = (next: Transport.ConnectionStatus) =>
    Effect.flatMap(statuses, ({ http }) => SubscriptionRef.set(http, next));

  // A success shows the room is reachable; a TransportError that it isn't. A
  // refusal or a `VersionNotSupportedError` is the room's answer, so it shows the
  // room is reachable too.
  const observed =
    <R, A>(call: (request: R) => Effect.Effect<A, Transport.CallError>) =>
    (request: R): Effect.Effect<A, Transport.CallError> =>
      call(request).pipe(
        Effect.tap(() => setHttpStatus("connected")),
        Effect.tapError((error) =>
          setHttpStatus(Predicate.isTagged(error, "TransportError") ? "disconnected" : "connected")
        )
      );

  // One connection per run of the stream: the socket opens when the stream
  // starts (acquiring its reader waits for `open`) and closes with its scope.
  // A close or a failed open fails the run, and `Stream.retry` dials again on
  // the schedule, as does a socket that goes silent past the ping timeout.
  // Each run emits `"opened"` first, so the schedule restarts on every open.
  // A `WebSocketConstructor` in the context (a test's fake) replaces the
  // global one.
  const connection = Stream.unwrap(
    Effect.gen(function* () {
      const construct = yield* Effect.serviceOption(Socket.WebSocketConstructor);
      const { renewals } = yield* statuses;
      // Read before the dial, so a renewal while it is under way replaces it too.
      const dialled = yield* SubscriptionRef.get(renewals);
      const renewed = SubscriptionRef.changes(renewals).pipe(
        Stream.filter((count) => count !== dialled),
        Stream.runHead,
        Effect.andThen(Cause.done())
      );
      const socket = yield* Socket.makeWebSocket(socketUrl).pipe(
        Option.match(construct, {
          onNone: () => Effect.provide(Socket.layerWebSocketConstructorGlobal),
          onSome: (constructor) => Effect.provideService(Socket.WebSocketConstructor, constructor),
        })
      );
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      yield* setSocketStatus("connected");
      const liveness = yield* watchLiveness(writer.write(pingFrame), pingInterval, pingTimeout);

      const frames = Stream.fromPull(
        Effect.succeed(
          Effect.raceAllFirst([reader.pull, liveness.silent, renewed]).pipe(
            Effect.tap(() => liveness.seen)
          )
        )
      );
      return Stream.concat(
        Stream.succeed(opened),
        frames.pipe(
          // A pong is liveness, not a poke.
          Stream.filter((frame) => frame !== pongFrame),
          Stream.map((frame): SocketEvent =>
            Option.some(Predicate.isString(frame) ? pokeOfFrame(frame) : {})
          )
        )
      );
    })
  ).pipe(Stream.ensuring(setSocketStatus("connecting")));

  const socketPokes = connection.pipe(
    Stream.retry(reconnect),
    // The room tells the socket's viewer by its upgrade request, so a renewal
    // ends the connection and this dials the next at once.
    Stream.forever,
    Stream.map((event): Protocol.Poke => Option.getOrElse(event, () => connectPoke)),
    Stream.tapError(() => setSocketStatus("disconnected")),
    Stream.mapError((cause) => new TransportError({ message: "room poke socket failed", cause }))
  );
  const pokes: Stream.Stream<Protocol.Poke, TransportError> = Stream.concat(
    Stream.succeed(connectPoke),
    socketPokes
  );

  return {
    push: observed(post(target, routes.push, Protocol.PushResponse)),
    pull: observed(post(target, routes.pull, Protocol.PullResponse)),
    read: observed(post(target, routes.read, Protocol.ReadResponse)),
    // Without `headers`: a shared pull is anonymous, and its URL is its cache key.
    sharedPull: SharedPullHttp.sharedPull({
      url: `${options.url}${routes.sharedPull}`,
      timeout: target.timeout,
    }),
    pokes,
    renew: Effect.flatMap(statuses, ({ renewals }) =>
      SubscriptionRef.update(renewals, (count) => count + 1)
    ),
    status: Effect.flatMap(statuses, ({ http }) => SubscriptionRef.get(http)),
    statusChanges: Stream.unwrap(
      Effect.map(statuses, ({ http }) => SubscriptionRef.changes(http))
    ).pipe(Stream.changesWith((left, right) => left === right)),
    socketStatus: Effect.flatMap(statuses, ({ socket }) => SubscriptionRef.get(socket)),
    socketStatusChanges: Stream.unwrap(
      Effect.map(statuses, ({ socket }) => SubscriptionRef.changes(socket))
    ).pipe(Stream.changesWith((left, right) => left === right)),
  };
};
