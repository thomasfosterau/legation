/**
 * RpcTransport
 *
 * The default sync transport (ADR-0007): the protocol's push/pull/pokes
 * exposed as a typed `RpcGroup` over `effect/rpc`. The carrier is
 * whichever RPC protocol layer is provided — HTTP, WebSocket, worker, or
 * the in-memory test transport — so the customisable seam (ADR-0008) costs
 * nothing: bind `layerHandlers` to a ServerHandler server-side, provide an
 * `RpcClient.Protocol` client-side, and schema serialization, streaming,
 * and interruption are Effect's RPC machinery.
 */

import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import * as Authorization from "./Authorization.js";
import { TransportError, VersionNotSupportedError } from "./Errors.js";
import {
  ClientGroupId,
  Poke,
  PullRequest,
  PullResponse,
  PushRequest,
  PushResponse,
  ReadRequest,
  ReadResponse,
} from "./Protocol.js";
import { ClientTransport, ServerHandler } from "./Transport.js";
import * as Transport from "./Transport.js";

/** The wire-serializable failure carried on sync RPCs. */
export class SyncRpcError extends Schema.TaggedError<
  SyncRpcError,
  { readonly brand: unique symbol }
>()("SyncRpcError", {
  message: Schema.String,
}) {}

/**
 * What a push, pull or read can fail with on the wire: a carrier-level
 * {@link SyncRpcError}, or the server's {@link VersionNotSupportedError}
 * verdict, which crosses as itself so the client's `onUpdateNeeded` fires.
 */
const SyncCallError = Schema.Union([SyncRpcError, VersionNotSupportedError]);

/**
 * The sync protocol as a typed RPC group. Apps embedding it next to their
 * own RPCs can namespace it with `SyncRpcs.prefix("sync.")`.
 */
export const SyncRpcs = RpcGroup.make(
  Rpc.make("push", {
    payload: PushRequest,
    success: PushResponse,
    error: SyncCallError,
  }),
  Rpc.make("pull", {
    payload: PullRequest,
    success: PullResponse,
    error: SyncCallError,
  }),
  Rpc.make("read", {
    payload: ReadRequest,
    success: ReadResponse,
    error: SyncCallError,
  }),
  Rpc.make("pokes", {
    payload: { clientGroupId: ClientGroupId },
    success: Poke,
    error: SyncRpcError,
    stream: true,
  })
);

/** The sync RPCs ({@link SyncRpcs}) as a union of their definitions. */
export type SyncRpc = RpcGroup.Rpcs<typeof SyncRpcs>;

const isVersionNotSupported = Schema.is(VersionNotSupportedError);

const toRpcError = (
  error: TransportError | VersionNotSupportedError
): SyncRpcError | VersionNotSupportedError =>
  isVersionNotSupported(error) ? error : new SyncRpcError({ message: error.message });

/** The message a client sees when a handler dies: the defect itself stays in the server's log. */
const internalErrorMessage = "the sync server failed to handle the request";

const died = (rpc: string, cause: Cause.Cause<unknown>): Effect.Effect<SyncRpcError> =>
  Effect.logError(`legation/RpcTransport: the ${rpc} handler died`, cause).pipe(
    Effect.as(new SyncRpcError({ message: internalErrorMessage }))
  );

/**
 * A handler's failure as the wire carries it. A defect is logged here and
 * answered with a generic {@link SyncRpcError}, so its message stays off the
 * wire and the RPC server never sees a die, which it would otherwise
 * broadcast to every call on that client's connection, pokes included.
 */
const served =
  (rpc: string) =>
  <A>(
    effect: Effect.Effect<A, TransportError | VersionNotSupportedError>
  ): Effect.Effect<A, SyncRpcError | VersionNotSupportedError> =>
    effect.pipe(
      Effect.mapError(toRpcError),
      Effect.catchCauseIf(Cause.hasDies, (cause) => Effect.flatMap(died(rpc, cause), Effect.fail))
    );

/**
 * The credentials an RPC call presents (ADR-0035): the headers `effect/rpc`
 * hands the handler. Over `RpcServer.layerProtocolHttp` they are the HTTP
 * request's headers, over `layerProtocolWebsocket` the upgrade request's,
 * each merged with the headers the RPC client attached to the call
 * (`RpcClient.withHeaders`), which win on a clash. They are as client-asserted
 * as any credential: the resolver verifies them, and never trusts a header an
 * upstream proxy sets to vouch for a user, which a client could set per call.
 */
const rpcCredentials = (headers: Headers.Headers): Transport.HandleOptions => ({
  credentials: Option.some(Authorization.credentialsFromHeaders(headers)),
});

/**
 * Server side: implement the sync RPCs from an in-context ServerHandler. Each
 * push, pull and read passes the call's headers to the handler as its
 * credentials, so the `IdentityResolver` sees the session cookie or API key the
 * request carried; see `Authorization.RequestCredentials`.
 *
 * A handler that dies (push, pull, read or the poke stream) is logged here
 * and fails only its own call, with a generic `SyncRpcError`: the defect's
 * message never reaches the client. Serve the group with
 * `RpcServer.layer(SyncRpcs, { disableFatalDefects: true })` as well, so a
 * defect raised outside these handlers (in middleware, say) also fails only
 * its own call rather than every call on the connection.
 *
 * A typed failure is not redacted: a `TransportError` from the handler, the
 * backend or the `IdentityResolver` reaches the client as a `SyncRpcError`
 * carrying its `message`. Keep secrets, SQL and hostnames out of those
 * messages, or map them before they reach the handler.
 */
export const layerHandlers: Layer.Layer<
  Rpc.ToHandler<SyncRpc>,
  never,
  ServerHandler
> = SyncRpcs.toLayer(
  Effect.gen(function* () {
    const handler = yield* ServerHandler;
    return SyncRpcs.of({
      push: (request, { headers }) =>
        handler.handlePush(request, rpcCredentials(headers)).pipe(served("push")),
      pull: (request, { headers }) =>
        handler.handlePull(request, rpcCredentials(headers)).pipe(served("pull")),
      read: (request, { headers }) =>
        handler.handleRead(request, rpcCredentials(headers)).pipe(served("read")),
      pokes: ({ clientGroupId }) =>
        handler
          .pokes(clientGroupId)
          .pipe(
            Stream.catchCauseIf(Cause.hasDies, (cause) =>
              Stream.fromEffect(Effect.flatMap(died("pokes", cause), Effect.fail))
            )
          ),
    });
  })
);

const asTransportError = (cause: { readonly message: string }): TransportError =>
  new TransportError({ message: cause.message, cause });

/**
 * A call's failure as the engine sees it: a version rejection as itself,
 * anything else (a `SyncRpcError`, an `RpcClientError`, a defect such as an
 * answer this build cannot decode) as a `TransportError`, carrier trouble that
 * `withFallback` and the engine's retry handle.
 */
const fromCall = <A, E extends { readonly message: string }>(
  effect: Effect.Effect<A, E>
): Effect.Effect<A, TransportError | VersionNotSupportedError> =>
  effect.pipe(
    Effect.mapError((error) => (isVersionNotSupported(error) ? error : asTransportError(error))),
    Effect.catchDefect((defect) =>
      Effect.fail(new TransportError({ message: "the sync RPC call died", cause: defect }))
    )
  );

/** Options for the RPC client transport. */
export interface RpcTransportOptions {
  readonly clientGroupId: ClientGroupId;
}

/**
 * Adapt a generated `SyncRpcs` client into a ClientTransport. Connectivity
 * is reported as permanently "connected": RPC protocols reconnect (or fail
 * per call) internally, and sync stays correct over pull alone. Wrap the
 * result with `Transport.withInferredStatus` for behaviour-derived status
 * (and `Transport.withFallback` to degrade to a second carrier); in browsers
 * add `BrowserConnectivity.withBrowserConnectivity` on top.
 *
 * A `VersionNotSupportedError` reaches the engine as itself; every other
 * failure of a call or of the poke stream, defects included, is a
 * `TransportError`.
 */
export const fromRpcClient = <E extends { readonly message: string }>(
  client: RpcClient.RpcClient<SyncRpc, E>,
  options: RpcTransportOptions
): ClientTransport => ({
  push: (request) => fromCall(client.push(request)),
  pull: (request) => fromCall(client.pull(request)),
  read: (request) => fromCall(client.read(request)),
  pokes: client.pokes({ clientGroupId: options.clientGroupId }).pipe(
    Stream.mapError(asTransportError),
    Stream.catchDefect((defect) =>
      Stream.fail(new TransportError({ message: "the sync RPC poke stream died", cause: defect }))
    )
  ),
  status: Effect.succeed("connected"),
  statusChanges: Stream.succeed("connected"),
});

/** Build a ClientTransport over a real RPC protocol (HTTP, WebSocket, …). */
export const make = (
  options: RpcTransportOptions
): Effect.Effect<ClientTransport, never, RpcClient.Protocol | Scope.Scope> =>
  RpcClient.make(SyncRpcs).pipe(Effect.map((client) => fromRpcClient(client, options)));

/** Layer building the ClientTransport from an in-context RPC protocol. */
export const layer = (
  options: RpcTransportOptions
): Layer.Layer<ClientTransport, never, RpcClient.Protocol> =>
  Layer.effect(ClientTransport)(make(options));

// ─── The standard remote composition ─────────────────────────────────────────

/**
 * The fetch client with trace propagation off. `b3` and `traceparent` are not
 * CORS-safelisted, so a cross-origin sync server would have to allow both or
 * the browser's preflight fails, losing the fallback carrier.
 */
const fetchWithoutPropagation = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(
    HttpClient.HttpClient,
    HttpClient.transformResponse(Effect.provideService(HttpClient.TracerPropagationEnabled, false))
  )
).pipe(Layer.provide(FetchHttpClient.layer));

/** Options for {@link fromOrigin}. */
export interface FromOriginOptions {
  readonly clientGroupId: ClientGroupId;
  /** The sync server's origin, e.g. `https://sync.example.com`. */
  readonly origin: string;
  /** The HTTP POST route (the fallback carrier). Default `/sync`. */
  readonly httpPath?: string;
  /** The WebSocket route (the live carrier). Default `/sync-ws`. */
  readonly wsPath?: string;
  /**
   * Fallback tuning ({@link Transport.withFallback}). Defaults: sidelined
   * primaries retry after 30 seconds; each WebSocket call gets a 10-second
   * budget before the call falls to HTTP.
   */
  readonly fallback?: Transport.FallbackOptions;
  /**
   * How long one push, pull or read over the HTTP carrier may take, from
   * sending it to decoding its answer, before it fails with a
   * `TransportError`. The WebSocket's own bound is `fallback.primaryTimeout`.
   * Default 30 seconds.
   */
  readonly requestTimeout?: Duration.Input;
}

/** Bound each push, pull and read of `transport`; one that runs past `timeout` fails. */
const withCallTimeout = (
  transport: ClientTransport,
  timeout: Duration.Duration
): ClientTransport => {
  const bound = <A, E>(call: string, effect: Effect.Effect<A, E>) =>
    Effect.timeoutOrElse(effect, {
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new TransportError({
            message: `the sync HTTP ${call} timed out after ${Duration.format(timeout)}`,
          })
        ),
    });
  return {
    ...transport,
    push: (request) => bound("push", transport.push(request)),
    pull: (request) => bound("pull", transport.pull(request)),
    ...Option.match(Option.fromUndefinedOr(transport.read), {
      onNone: () => ({}),
      onSome: (read) => ({
        read: (request: ReadRequest) => bound("read", read(request)),
      }),
    }),
  };
};

/**
 * The standard remote transport: sync RPCs over a WebSocket (the live
 * path, pokes included) with plain HTTP POST as the fallback carrier —
 * `Client.make`'s `transport: { url }` shorthand builds exactly this. The
 * HTTP carrier sends no `b3` / `traceparent` headers, so a cross-origin
 * sync server needs no CORS allowance for them.
 * Wrap with `BrowserConnectivity.withBrowserConnectivity`
 * (`@thomasfosterau/legation-browser`) for navigator-aware status in browsers.
 */
export const fromOrigin: (
  options: FromOriginOptions
) => Effect.Effect<ClientTransport, never, Scope.Scope> = Effect.fn(
  "legation/RpcTransport.fromOrigin"
)(function* (options) {
  const httpUrl = `${options.origin}${options.httpPath ?? "/sync"}`;
  const wsUrl = `${options.origin.replace(/^http/, "ws")}${options.wsPath ?? "/sync-ws"}`;
  // Layer.build ties each protocol's resources to the enclosing scope
  // (Effect.provide here would finalize them on return).
  const wsContext = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(wsUrl)),
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
      Layer.provide(RpcSerialization.layerNdjson)
    )
  );
  const ws = yield* make({ clientGroupId: options.clientGroupId }).pipe(Effect.provide(wsContext));
  const httpContext = yield* Layer.build(
    RpcClient.layerProtocolHttp({ url: httpUrl }).pipe(
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(fetchWithoutPropagation)
    )
  );
  const http = withCallTimeout(
    yield* make({ clientGroupId: options.clientGroupId }).pipe(Effect.provide(httpContext)),
    Duration.fromInputUnsafe(options.requestTimeout ?? Duration.seconds(30))
  );
  // primaryTimeout: a hanging WebSocket must not stall sync — time it
  // out, sideline it, serve through HTTP.
  return yield* Transport.withFallback(ws, http, {
    restoreAfter: options.fallback?.restoreAfter ?? "30 seconds",
    primaryTimeout: options.fallback?.primaryTimeout ?? "10 seconds",
  });
});
