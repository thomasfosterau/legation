/**
 * Transport
 *
 * The customisable carrier seam for protocol messages (CONTEXT.md: "sync
 * transport"). Core defines the service interfaces and an in-memory pair;
 * the RPC-backed implementation (RpcTransport.ts) is the shipped default,
 * and alternative carriers (HttpApi + SSE, BroadcastChannel mirror↔service-
 * worker, bespoke) implement the same interfaces.
 */

import * as Predicate from "effect/Predicate";
import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import type { RequestCredentials } from "./Authorization.js";
import { TransportError } from "./Errors.js";
import type { SyncRejectedError, SyncRejectedReason, VersionNotSupportedError } from "./Errors.js";
import type {
  ClientGroupId,
  Poke,
  PresenceFrame,
  PresenceRequest,
  PresenceResponse,
  PullRequest,
  PullResponse,
  PushRequest,
  PushResponse,
  ReadRequest,
  ReadResponse,
  SharedPullRequest,
  SharedPullResponse,
} from "./Protocol.js";

/**
 * What a push, pull or read can fail with: carrier trouble (`TransportError`,
 * the only one a fallback or a status inference treats as such), or the
 * server's answer that it would not serve the request (`SyncRejectedError`, or
 * `VersionNotSupportedError` for this build's schema version).
 */
export type CallError = TransportError | SyncRejectedError | VersionNotSupportedError;

const rejectionMessages = {
  Unauthorized: "the sync server did not accept the request's credentials",
  Forbidden: "the sync server denied the request",
  Invalid: "the sync server refused the request as invalid",
  Unavailable: "the sync server could not reach its backend",
  Internal: "the sync server failed to handle the request",
} as const satisfies Record<SyncRejectedReason, string>;

/**
 * The fixed message a carrier sends a client in place of a failure's own,
 * which can carry what the client should not see (a backend's detail, a
 * policy's wording): one per refusal `reason`, and one for a handler's
 * `TransportError`.
 */
export const publicMessage = (error: TransportError | SyncRejectedError): string =>
  Predicate.isTagged(error, "SyncRejectedError")
    ? rejectionMessages[error.reason]
    : "the sync server could not reach an upstream service";

/** Connectivity of a client transport. */
export type ConnectionStatus = "connecting" | "connected" | "disconnected";

/** The client side of a sync connection. */
export interface ClientTransport {
  readonly push: (request: PushRequest) => Effect.Effect<PushResponse, CallError>;
  readonly pull: (request: PullRequest) => Effect.Effect<PullResponse, CallError>;
  /**
   * Point-in-time fallthrough read (ADR-0025). Optional: carriers that
   * don't offer it simply don't serve the third read tier — the Client
   * degrades to answering locally.
   */
  readonly read?: (request: ReadRequest) => Effect.Effect<ReadResponse, CallError>;
  /**
   * Shared pull (ADR-0032): one public subscription from a shared cookie.
   * Optional: a client whose carrier has none pulls every subscription per
   * session. Fails with a `Forbidden` `SyncRejectedError` when the server will
   * not share it, and the client pulls it per session from then on.
   */
  readonly sharedPull?: (
    request: SharedPullRequest
  ) => Effect.Effect<SharedPullResponse, CallError>;
  /**
   * Send a presence request (ADR-0043), answered with the instance's live peers. Optional, with
   * {@link ClientTransport.presenceFrames}: a carrier without both has no presence, and
   * `client.presence` fails with `PresenceUnavailable`.
   */
  readonly presence?: (request: PresenceRequest) => Effect.Effect<PresenceResponse, CallError>;
  /** Presence frames for the instances this client group joined; lossy, never replayed. */
  readonly presenceFrames?: Stream.Stream<PresenceFrame, TransportError>;
  /** Pokes from the server; may be empty for pull-only carriers. */
  readonly pokes: Stream.Stream<Poke, TransportError>;
  readonly status: Effect.Effect<ConnectionStatus>;
  /**
   * Emits the current status first, then changes. It is an edge trigger for the
   * sync loop, not a mirror of `status`: a wrapper may emit `connected` to
   * start a push and pull while `status` still reads `disconnected` (as
   * `BrowserConnectivity` does on a navigator reconnect), so a label should
   * read `status`.
   */
  readonly statusChanges: Stream.Stream<ConnectionStatus>;
  /**
   * Drop every connection opened so far, so the next call and the poke stream open new ones. A
   * connection can carry the session it was opened under (a WebSocket keeps its upgrade request's
   * cookies), so the engine renews its transport when the signed-in user changes. Optional: a
   * carrier that sends its credentials with each call has nothing to renew. {@link renewable}
   * adds it to any other.
   */
  readonly renew?: Effect.Effect<void>;
}

/** The {@link ClientTransport} service a Client syncs over. */
export const ClientTransport = Context.Service<ClientTransport>(
  "@thomasfosterau/legation/ClientTransport"
);

/**
 * The server side: what a carrier needs from the sync server to answer
 * clients. Implemented by SyncServer; bound by each carrier (RPC handlers,
 * HTTP routes, message listeners). SyncServer fails a request only with a
 * `SyncRejectedError` or a `VersionNotSupportedError`; a `TransportError` is
 * for a handler that relays to another server and could not reach it.
 */
export interface ServerHandler {
  /** Apply a push's mutations; `options` carries the transport request's credentials. */
  readonly handlePush: (
    request: PushRequest,
    options?: HandleOptions
  ) => Effect.Effect<PushResponse, CallError>;
  /** Answer a pull with a patch; `options` carries the transport request's credentials. */
  readonly handlePull: (
    request: PullRequest,
    options?: HandleOptions
  ) => Effect.Effect<PullResponse, CallError>;
  /**
   * Answer a shared pull (ADR-0032): one public subscription's patch from a
   * shared cookie, the same for every anonymous reader at that cookie. Fails
   * with a `Forbidden` `SyncRejectedError` for a signed-in identity or a
   * collection whose auth filter is not shareable, and the client then pulls
   * the subscription per session. Absent on a handler that serves none.
   */
  readonly handleSharedPull?: (
    request: SharedPullRequest,
    options?: HandleOptions
  ) => Effect.Effect<SharedPullResponse, CallError>;
  /** Point-in-time fallthrough read (ADR-0025): auth-filtered, no CVR. */
  readonly handleRead: (
    request: ReadRequest,
    options?: HandleOptions
  ) => Effect.Effect<ReadResponse, CallError>;
  /**
   * Answer a presence request (ADR-0043): admit the join under the session's read authorisation,
   * record the peer's state and send it to the instance's other members. Absent on a handler with
   * no presence channels.
   */
  readonly handlePresence?: (
    request: PresenceRequest,
    options?: HandleOptions
  ) => Effect.Effect<PresenceResponse, CallError>;
  /**
   * Presence frames addressed to one client group, as the identity `options` carries: a listener
   * gets only what that identity joined as the group, so a carrier passes the credentials of the
   * request that opened the stream. Absent with {@link ServerHandler.handlePresence}.
   */
  readonly presenceFrames?: (
    clientGroupId: ClientGroupId,
    options?: HandleOptions
  ) => Stream.Stream<PresenceFrame>;
  /**
   * Pokes addressed to one client group. A poke carries a streamed patch only for a listener that
   * resolves to the identity the patch was pulled for, so a carrier passes the credentials of the
   * request that opened the stream (or the {@link PokeOptions.viewer} they resolved to); any other
   * listener gets the poke without its patch, and pulls.
   */
  readonly pokes: (clientGroupId: ClientGroupId, options?: PokeOptions) => Stream.Stream<Poke>;
  /**
   * The key of the identity `options`' credentials resolve to, for a carrier that outlives the
   * request that opened its poke stream (a hibernating socket) to keep instead of the credentials,
   * and pass to {@link ServerHandler.pokes} later. `None` when they resolve to no identity it can
   * stream to, or the server streams no patches. Absent on a handler that streams none.
   */
  readonly pokeViewer?: (
    clientGroupId: ClientGroupId,
    options?: HandleOptions
  ) => Effect.Effect<Option.Option<string>>;
}

/**
 * What a carrier hands the sync server beside a protocol request (ADR-0035):
 * the credentials of the transport request it arrived on.
 */
export interface HandleOptions {
  /**
   * The transport request's credential-bearing headers
   * (`Authorization.credentialsFromHeaders(request.headers)`), which only the
   * `IdentityResolver` sees. A carrier that has a request passes them; absent
   * or `None` means the request carried none (`Authorization.noCredentials`).
   */
  readonly credentials?: Option.Option<RequestCredentials>;
}

/** What a carrier hands {@link ServerHandler.pokes}: who is listening. */
export interface PokeOptions extends HandleOptions {
  /** A key {@link ServerHandler.pokeViewer} gave, used instead of resolving `credentials`. */
  readonly viewer?: Option.Option<string>;
}

/** Options for {@link makeInMemory}. */
export interface InMemoryOptions {
  /**
   * The credentials each call presents to the handler, for a same-process
   * carrier acting for a real request (an SSR render under the browser's
   * session). Either fixed when the transport is built, or an effect evaluated
   * on every push, pull and read and when its pokes are subscribed, for a client whose session changes (a cookie
   * jar a sign-in or sign-out writes). Absent or `None` means none
   * (`Authorization.noCredentials`).
   */
  readonly credentials?:
    | Option.Option<RequestCredentials>
    | Effect.Effect<Option.Option<RequestCredentials>>;
}

/** The loopback {@link makeInMemory} builds: a {@link ClientTransport} with connectivity controls. */
export interface InMemoryTransport extends ClientTransport {
  /**
   * Set the status the transport reports, which is all it changes: calls go
   * through or fail as {@link setOnline} decides. For driving the engine's
   * status-triggered sync in a test.
   */
  readonly setStatus: (status: ConnectionStatus) => Effect.Effect<void>;
  /**
   * Take the loopback offline (`false`) or back online (`true`). Offline, every
   * push, pull and read fails with a `TransportError`, as a real network's
   * would, and the status reads `"disconnected"`; back online, calls reach the
   * handler again and the status reads `"connected"`. Pokes are unaffected.
   */
  readonly setOnline: (online: boolean) => Effect.Effect<void>;
}

/** The {@link ServerHandler} service a carrier answers clients with. */
export const ServerHandler = Context.Service<ServerHandler>(
  "@thomasfosterau/legation/ServerHandler"
);

/**
 * A gate that fails a carrier call with a `TransportError` (`message`) while
 * `isOffline` reads true, as a real network would, and runs it otherwise.
 */
const failWhileOffline =
  (isOffline: Effect.Effect<boolean>, message: string) =>
  <A>(effect: Effect.Effect<A, CallError>): Effect.Effect<A, CallError> =>
    Effect.flatMap(isOffline, (offline) =>
      offline ? Effect.fail(new TransportError({ message })) : effect
    );

/**
 * An in-memory client transport bound directly to a ServerHandler — the
 * loop-back carrier for tests and same-process client/server setups. It has no
 * transport request, so it presents `Authorization.noCredentials` unless
 * `options.credentials` supplies the request it acts for, read on every call
 * when it is an effect. It starts online and `"connected"`; `setOnline(false)`
 * makes its calls fail until `setOnline(true)`.
 */
export const makeInMemory: (
  handler: ServerHandler,
  clientGroupId: ClientGroupId,
  options?: InMemoryOptions
) => Effect.Effect<InMemoryTransport, never, Scope.Scope> = Effect.fn(
  "legation/Transport.makeInMemory"
)(function* (handler, clientGroupId, options) {
  const status = yield* SubscriptionRef.make<ConnectionStatus>("connected");
  const offline = yield* Ref.make(false);
  const renewals = yield* SubscriptionRef.make(0);

  const given = options?.credentials ?? Option.none();
  const credentials = Effect.isEffect(given) ? given : Effect.succeed(given);
  const gate = failWhileOffline(Ref.get(offline), "in-memory transport offline");
  const call = <A>(
    transform: (handle: HandleOptions) => Effect.Effect<A, CallError>
  ): Effect.Effect<A, CallError> =>
    gate(Effect.flatMap(credentials, (current) => transform({ credentials: current })));
  const handleSharedPull = handler.handleSharedPull;
  const handlePresence = handler.handlePresence;
  const presenceFrames = handler.presenceFrames;
  // Subscribed again on each renewal, and only then, so what is heard is the current session's.
  const asCurrent = <A>(subscribe: (handle: HandleOptions) => Stream.Stream<A>): Stream.Stream<A> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const seen = yield* SubscriptionRef.get(renewals);

        const renewed = SubscriptionRef.changes(renewals).pipe(
          Stream.filter((count) => count !== seen),
          Stream.take(1),
          Stream.runDrain
        );
        return subscribe({ credentials: yield* credentials }).pipe(
          Stream.concat(Stream.never),
          Stream.interruptWhen(renewed)
        );
      })
    ).pipe(Stream.forever);
  return {
    push: (request) => call((handle) => handler.handlePush(request, handle)),
    pull: (request) => call((handle) => handler.handlePull(request, handle)),
    read: (request) => call((handle) => handler.handleRead(request, handle)),
    ...Defined.fields({
      sharedPull:
        handleSharedPull === undefined
          ? undefined
          : (request: SharedPullRequest) => call((handle) => handleSharedPull(request, handle)),
      presence:
        handlePresence === undefined || presenceFrames === undefined
          ? undefined
          : (request: PresenceRequest) => call((handle) => handlePresence(request, handle)),
      presenceFrames:
        handlePresence === undefined || presenceFrames === undefined
          ? undefined
          : asCurrent((handle) => presenceFrames(clientGroupId, handle)),
    }),
    pokes: asCurrent((handle) => handler.pokes(clientGroupId, handle)),
    renew: SubscriptionRef.update(renewals, (count) => count + 1),
    status: SubscriptionRef.get(status),
    statusChanges: SubscriptionRef.changes(status),
    setStatus: (next) => SubscriptionRef.set(status, next),
    setOnline: (online) =>
      Ref.set(offline, !online).pipe(
        Effect.andThen(SubscriptionRef.set(status, online ? "connected" : "disconnected"))
      ),
  };
});

/**
 * A transport's presence members (ADR-0043), each request passed through `wrap`: both or neither,
 * as a carrier offers them.
 */
const presenceOf = (
  transport: ClientTransport,
  wrap: (
    effect: Effect.Effect<PresenceResponse, CallError>
  ) => Effect.Effect<PresenceResponse, CallError> = (effect) => effect
): Pick<ClientTransport, "presence" | "presenceFrames"> => {
  const presence = transport.presence;
  const frames = transport.presenceFrames;
  return presence === undefined || frames === undefined
    ? {}
    : { presence: (request) => wrap(presence(request)), presenceFrames: frames };
};

/** A renewal of every one of `transports` that has one; none when no carrier does. */
const renewOf = (...transports: ReadonlyArray<ClientTransport>): Pick<ClientTransport, "renew"> => {
  const renewals = Array.getSomes(
    transports.map((transport) => Option.fromUndefinedOr(transport.renew))
  );
  return Array.isReadonlyArrayEmpty(renewals)
    ? {}
    : { renew: Effect.all(renewals, { concurrency: 1, discard: true }) };
};

const unsupported = (what: string) => new TransportError({ message: `the carrier has no ${what}` });

/** One build of a {@link renewable} transport: open until a renewal replaces it. */
interface Connection {
  readonly transport: ClientTransport;
  readonly scope: Scope.Closeable;
  /** Fails once the connection is replaced. */
  readonly replaced: Deferred.Deferred<never, TransportError>;
}

/**
 * Give a carrier a {@link ClientTransport.renew} that builds it again. `build` opens the carrier
 * in its scope; a renewal closes that scope and runs `build` once more, so a WebSocket is dialled
 * again with the browser's current cookies. A call in flight then fails with a `TransportError`,
 * and so does the poke stream, which the sync loop subscribes to again. `RpcTransport.fromOrigin`
 * is built this way; wrap your own WebSocket carrier in it if users can switch without a reload.
 */
export const renewable: <R>(
  build: Effect.Effect<ClientTransport, never, R>
) => Effect.Effect<ClientTransport, never, R | Scope.Scope> = Effect.fn(
  "legation/Transport.renewable"
)(function* <R>(build: Effect.Effect<ClientTransport, never, R>) {
  const context = yield* Effect.context<R>();
  const parent = yield* Effect.scope;
  const connect = Effect.fnUntraced(function* () {
    const scope = yield* Scope.fork(parent);
    const transport = yield* build.pipe(Scope.provide(scope), Effect.provideContext(context));

    return {
      transport,
      scope,
      replaced: yield* Deferred.make<never, TransportError>(),
    } satisfies Connection;
  });
  const first = yield* connect();
  const current = yield* SubscriptionRef.make<Connection>(first);

  const call = <A>(transform: (transport: ClientTransport) => Effect.Effect<A, CallError>) =>
    Effect.flatMap(SubscriptionRef.get(current), ({ transport, replaced }) =>
      Effect.raceFirst(transform(transport), Deferred.await(replaced))
    );
  const subscribe = <A>(
    transform: (transport: ClientTransport) => Stream.Stream<A, TransportError>
  ) =>
    Stream.unwrap(
      Effect.map(SubscriptionRef.get(current), ({ transport, replaced }) =>
        Stream.interruptWhen(transform(transport), Deferred.await(replaced))
      )
    );
  const { read, sharedPull, presence, presenceFrames } = first.transport;
  return {
    push: (request) => call((transport) => transport.push(request)),
    pull: (request) => call((transport) => transport.pull(request)),
    ...Defined.fields({
      read:
        read === undefined
          ? undefined
          : (request: ReadRequest) =>
              call((transport) => transport.read?.(request) ?? Effect.fail(unsupported("read"))),
      sharedPull:
        sharedPull === undefined
          ? undefined
          : (request: SharedPullRequest) =>
              call(
                (transport) =>
                  transport.sharedPull?.(request) ?? Effect.fail(unsupported("shared pull"))
              ),
      presence:
        presence === undefined
          ? undefined
          : (request: PresenceRequest) =>
              call(
                (transport) => transport.presence?.(request) ?? Effect.fail(unsupported("presence"))
              ),
      presenceFrames:
        presenceFrames === undefined
          ? undefined
          : subscribe(
              (transport) => transport.presenceFrames ?? Stream.fail(unsupported("presence"))
            ),
    }),
    pokes: subscribe((transport) => transport.pokes),
    status: Effect.flatMap(SubscriptionRef.get(current), ({ transport }) => transport.status),
    statusChanges: SubscriptionRef.changes(current).pipe(
      Stream.switchMap(({ transport }) => transport.statusChanges)
    ),
    renew: Effect.uninterruptible(
      Effect.gen(function* () {
        const old = yield* SubscriptionRef.getAndSet(current, yield* connect());
        yield* Deferred.fail(
          old.replaced,
          new TransportError({ message: "the connection was renewed for a new session" })
        );
        yield* Scope.close(old.scope, Exit.void);
      })
    ),
  } satisfies ClientTransport;
});

/**
 * The no-server transport: every wire call fails with a `TransportError`,
 * pokes never arrive, status is permanently `"disconnected"`. This is
 * `Client.make`'s default when nothing else is wired — a purely local,
 * optimistic Client (the journal retains every intent, so attaching a real
 * transport later pushes the backlog).
 */
export const offline: ClientTransport = {
  push: () => Effect.fail(new TransportError({ message: "offline transport: no server wired" })),
  pull: () => Effect.fail(new TransportError({ message: "offline transport: no server wired" })),
  read: () => Effect.fail(new TransportError({ message: "offline transport: no server wired" })),
  pokes: Stream.empty,
  status: Effect.succeed("disconnected"),
  statusChanges: Stream.succeed("disconnected"),
};

/**
 * Layer wiring the in-memory transport to an in-context ServerHandler, with
 * {@link makeInMemory}'s options (the credentials each call presents).
 */
export const layerInMemory = (
  clientGroupId: ClientGroupId,
  options?: InMemoryOptions
): Layer.Layer<ClientTransport, never, ServerHandler> =>
  Layer.effect(ClientTransport)(
    Effect.gen(function* () {
      const handler = yield* ServerHandler;
      return yield* makeInMemory(handler, clientGroupId, options);
    })
  );

/** Only a TransportError signals carrier trouble; the server's refusals pass through. */
const isTransportError = (error: CallError): boolean => Predicate.isTagged(error, "TransportError");

/** A transport wrapped by {@link simulateOffline}, plus the toggle driving it. */
export interface SimulatedOffline {
  /** The wrapped transport: fails push/pull/read while simulated-offline. */
  readonly transport: ClientTransport;
  /** Flip simulated connectivity. */
  readonly setOffline: (offline: boolean) => Effect.Effect<void>;
  /** Current simulated-offline state. */
  readonly isOffline: Effect.Effect<boolean>;
}

/**
 * Wrap any transport with a simulated-offline gate: while toggled offline,
 * every push/pull/read *fails* with a `TransportError` (as a real network
 * would), so the engine keeps mutations in the journal and its sync loop
 * flushes them on reconnect — exactly the behaviour a devtools "simulated
 * offline" action needs, generalising the demo examples'
 * hand-rolled offline-gate transport into reusable substrate.
 *
 * `status`/`statusChanges` report `"disconnected"` while the gate is closed,
 * otherwise defer to the wrapped transport's own reported status — so this
 * composes under {@link withInferredStatus} or over a carrier that already
 * tracks real connectivity.
 */
export const simulateOffline: (
  transport: ClientTransport
) => Effect.Effect<SimulatedOffline, never, Scope.Scope> = Effect.fn(
  "legation/Transport.simulateOffline"
)(function* (transport) {
  const offlineRef = yield* SubscriptionRef.make(false);

  const gate = failWhileOffline(SubscriptionRef.get(offlineRef), "simulated offlineRef");

  const status = SubscriptionRef.get(offlineRef).pipe(
    Effect.flatMap((isOffline): Effect.Effect<ConnectionStatus> =>
      isOffline ? Effect.succeed("disconnected") : transport.status
    )
  );

  const statusChanges = Stream.zipLatestWith(
    SubscriptionRef.changes(offlineRef),
    transport.statusChanges,
    (isOffline, real): ConnectionStatus => (isOffline ? "disconnected" : real)
  ).pipe(Stream.changesWith((left, right) => left === right));

  const read = transport.read;
  const sharedPull = transport.sharedPull;
  const wrapped: ClientTransport = {
    push: (request) => gate(transport.push(request)),
    pull: (request) => gate(transport.pull(request)),
    ...Defined.fields({
      read: read === undefined ? undefined : (request: ReadRequest) => gate(read(request)),
      sharedPull:
        sharedPull === undefined
          ? undefined
          : (request: SharedPullRequest) => gate(sharedPull(request)),
    }),
    ...presenceOf(transport, gate),
    ...renewOf(transport),
    pokes: transport.pokes,
    status,
    statusChanges,
  };

  return {
    transport: wrapped,
    setOffline: (next) => SubscriptionRef.set(offlineRef, next),
    isOffline: SubscriptionRef.get(offlineRef),
  };
});

/**
 * Wrap a transport with connectivity inferred from observed behaviour:
 * `"connecting"` until the first push/pull settles, then `"connected"` after
 * each success and `"disconnected"` after each `TransportError`. Carriers
 * that report their own status (the in-memory pair, a status-aware socket)
 * don't need this; the default RPC carrier does — it reports permanently
 * `"connected"` (RpcTransport.ts), so wrap it with this to give the engine's
 * reconnect trigger something real to react to.
 */
export const withInferredStatus: (
  transport: ClientTransport
) => Effect.Effect<ClientTransport, never, Scope.Scope> = Effect.fn(
  "legation/Transport.withInferredStatus"
)(function* (transport) {
  const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");

  const observe = <A>(effect: Effect.Effect<A, CallError>): Effect.Effect<A, CallError> =>
    effect.pipe(
      Effect.tap(() => SubscriptionRef.set(status, "connected")),
      Effect.tapError((error) =>
        isTransportError(error) ? SubscriptionRef.set(status, "disconnected") : Effect.void
      )
    );
  const sharedPull = transport.sharedPull;
  const inferred: ClientTransport = {
    push: (request) => observe(transport.push(request)),
    pull: (request) => observe(transport.pull(request)),
    ...Defined.fields({
      sharedPull:
        sharedPull === undefined
          ? undefined
          : (request: SharedPullRequest) => observe(sharedPull(request)),
    }),
    ...presenceOf(transport),
    ...renewOf(transport),
    pokes: transport.pokes,
    status: SubscriptionRef.get(status),
    // Dedup consecutive repeats so a burst of successful calls doesn't spam
    // the engine's reconnect trigger with "connected" re-emissions.
    statusChanges: SubscriptionRef.changes(status).pipe(
      Stream.changesWith((left, right) => left === right)
    ),
  };
  // The fallthrough read (ADR-0025) is optional: forwarded, and observed
  // like push and pull, only when the wrapped carrier has one.
  const read = transport.read;
  return read === undefined ? inferred : { ...inferred, read: (request) => observe(read(request)) };
});

/**
 * A poke stream that is resubscribed on `schedule` when it fails (a defect
 * included), so its failures never reach the consumer; one that completes
 * stays completed. `onFailure` runs before each resubscription.
 */
const resubscribing = (
  pokes: Stream.Stream<Poke, TransportError>,
  schedule: Schedule.Schedule<unknown, TransportError>,
  onFailure: Effect.Effect<void>
): Stream.Stream<Poke> =>
  pokes.pipe(
    Stream.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Stream.fromEffect(
          Effect.flatMap(onFailure, () =>
            Effect.fail(
              new TransportError({ message: "poke stream failed", cause: Cause.squash(cause) })
            )
          )
        )
    ),
    Stream.retry(schedule),
    // `retry` ends when the schedule does; a schedule that gives up leaves
    // that leg without pokes, while the other leg carries on.
    Stream.catchCause(() => Stream.empty)
  );

/**
 * {@link withFallback}'s pokes: the primary's, resubscribed after a failure,
 * and the fallback's only while the primary's are down (its stream not
 * subscribed, or `primarySuspect` set). State that belongs to one
 * subscription is made per run, so the stream can be consumed more than once.
 */
const fallbackPokes = (
  primary: Stream.Stream<Poke, TransportError>,
  fallback: Stream.Stream<Poke, TransportError>,
  primarySuspect: SubscriptionRef.SubscriptionRef<boolean>,
  schedule: Schedule.Schedule<unknown, TransportError>
): Stream.Stream<Poke> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const subscribed = yield* SubscriptionRef.make(true);

      const primaryLeg = Stream.fromEffectDrain(SubscriptionRef.set(subscribed, true)).pipe(
        Stream.concat(primary),
        Stream.tap(() => SubscriptionRef.set(primarySuspect, false)),
        (pokes) =>
          resubscribing(
            pokes,
            schedule,
            SubscriptionRef.set(subscribed, false).pipe(
              Effect.andThen(SubscriptionRef.set(primarySuspect, true))
            )
          ),
        // A primary that completes has no pokes to give: the fallback serves.
        Stream.concat(Stream.fromEffectDrain(SubscriptionRef.set(subscribed, false)))
      );
      const fallbackLeg = Stream.zipLatestWith(
        SubscriptionRef.changes(subscribed),
        SubscriptionRef.changes(primarySuspect),
        (isSubscribed, suspect) => !isSubscribed || suspect
      ).pipe(
        Stream.changesWith((left, right) => left === right),
        Stream.switchMap((primaryDown) =>
          primaryDown ? resubscribing(fallback, schedule, Effect.void) : Stream.empty
        )
      );
      return Stream.merge(primaryLeg, fallbackLeg);
    })
  );

/** Options for {@link withFallback}. */
export interface FallbackOptions {
  /**
   * How long a failed primary is sidelined before a call probes it again.
   * Default 30 seconds.
   */
  readonly restoreAfter?: Duration.Input;
  /**
   * Time budget for each primary call. A primary that neither succeeds nor
   * fails within it is interrupted and treated as a `TransportError`:
   * sidelined, with the call falling to the fallback. Without a budget, a
   * carrier that hangs rather than fails stalls sync indefinitely — the
   * fallback never gets a chance. No default: a cold-start pull over a slow
   * link can legitimately be slow, so pick a budget suited to your payloads.
   * (A delivered-but-timed-out push re-sent through the fallback is safe:
   * the server's mutation ledger deduplicates by mutation id.)
   */
  readonly primaryTimeout?: Duration.Input;
  /**
   * When to resubscribe a failed poke stream, either carrier's. Default:
   * exponential from half a second, jittered, capped at `restoreAfter`. The
   * schedule restarts once the stream delivers a poke again.
   */
  readonly pokeRetry?: Schedule.Schedule<unknown, TransportError>;
}

/**
 * Layer a fallback carrier under a primary one (e.g. plain HTTP under
 * WebSockets): each push, pull and fallthrough read tries the primary and
 * falls back on a `TransportError`. After a primary failure the primary is sidelined for
 * `restoreAfter`, so subsequent calls go straight to the fallback until the
 * cooldown elapses and a call probes the primary again.
 *
 * Status is inferred from observed behaviour: `"connected"` while either
 * carrier serves (sync is a progressive enhancement — a working fallback IS
 * connected), `"disconnected"` once a call exhausts both. A `VersionNotSupportedError` propagates without falling
 * back — it is the server's verdict, not carrier trouble.
 *
 * Pokes come from the primary while its poke stream is up, and from the
 * fallback only while it is down, so a healthy client holds one poke
 * subscription and sees each poke once. The primary's is down from the moment
 * its stream fails or a primary call fails with a `TransportError`, until a
 * poke arrives on it or a primary call succeeds; a failed stream, either
 * carrier's, is resubscribed on `pokeRetry`, and one that completes is a
 * carrier without pokes and is not. So the combined poke stream neither fails
 * nor completes because a leg did.
 *
 * `read` (ADR-0025) is optional on a carrier: with both legs offering it, it
 * takes the same path as push and pull; with one, that leg serves every read
 * as it would unwrapped; with neither, the combined transport has none and
 * the Client answers uncovered reads locally.
 */
export const withFallback: (
  primary: ClientTransport,
  fallback: ClientTransport,
  options?: FallbackOptions
) => Effect.Effect<ClientTransport, never, Scope.Scope> = Effect.fn(
  "legation/Transport.withFallback"
)(function* (primary, fallback, options) {
  const restoreAfter = options?.restoreAfter ?? "30 seconds";
  const restoreAfterMillis = Duration.toMillis(restoreAfter);
  const primaryTimeout = options?.primaryTimeout;
  const pokeRetry =
    options?.pokeRetry ??
    Schedule.min([
      Schedule.exponential("500 millis").pipe(Schedule.jittered),
      Schedule.spaced(restoreAfter),
    ]);
  const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");
  const sidelinedUntil = yield* Ref.make(0);
  // Whether the primary carrier is suspected down for pokes: set by a primary
  // failure, cleared by evidence it serves (a poke on it, a successful call).
  const primarySuspect = yield* SubscriptionRef.make(false);

  // A hang is carrier trouble just like a failure: interrupt the primary
  // and surface a TransportError so the sideline-and-fall-back path runs.
  const budgeted = <A>(effect: Effect.Effect<A, CallError>): Effect.Effect<A, CallError> =>
    primaryTimeout === undefined
      ? effect
      : Effect.timeoutOrElse(effect, {
          duration: primaryTimeout,
          orElse: () =>
            Effect.fail(
              new TransportError({
                message: `primary transport call exceeded ${Duration.format(
                  Duration.fromInputUnsafe(primaryTimeout)
                )}`,
              })
            ),
        });

  const call = Effect.fnUntraced(function* <A>(
    transform: (transport: ClientTransport) => Effect.Effect<A, CallError>
  ): Effect.fn.Return<A, CallError> {
    const now = yield* Clock.currentTimeMillis;
    if ((yield* Ref.get(sidelinedUntil)) <= now) {
      const first = yield* Effect.result(budgeted(transform(primary)));
      if (Result.isSuccess(first)) {
        yield* SubscriptionRef.set(status, "connected");
        yield* SubscriptionRef.set(primarySuspect, false);
        return first.success;
      }
      if (!isTransportError(first.failure)) return yield* first.failure;
      yield* Ref.set(sidelinedUntil, now + restoreAfterMillis);
      yield* SubscriptionRef.set(primarySuspect, true);
    }
    const second = yield* Effect.result(transform(fallback));
    if (Result.isSuccess(second)) {
      yield* SubscriptionRef.set(status, "connected");
      return second.success;
    }
    if (isTransportError(second.failure)) yield* SubscriptionRef.set(status, "disconnected");
    return yield* second.failure;
  });

  // The fallthrough read (ADR-0025) is optional on each leg: both legs
  // carry it through `call`, like push and pull; one leg serves it alone,
  // as that leg does; neither leaves it off, so the Client answers locally.
  const primaryRead = primary.read;
  const fallbackRead = fallback.read;
  const read: ClientTransport["read"] =
    primaryRead !== undefined && fallbackRead !== undefined
      ? (request) =>
          call((transport) => (transport === primary ? primaryRead : fallbackRead)(request))
      : (primaryRead ?? fallbackRead);

  const combined: ClientTransport = {
    push: (request) => call((transport) => transport.push(request)),
    pull: (request) => call((transport) => transport.pull(request)),
    // Presence is lossy and re-announced (ADR-0043): the first leg that carries it serves it.
    ...(primary.presence === undefined ? presenceOf(fallback) : presenceOf(primary)),
    ...renewOf(primary, fallback),
    pokes: fallbackPokes(primary.pokes, fallback.pokes, primarySuspect, pokeRetry),
    status: SubscriptionRef.get(status),
    statusChanges: SubscriptionRef.changes(status).pipe(
      Stream.changesWith((left, right) => left === right)
    ),
  };
  return read === undefined ? combined : { ...combined, read };
});
