/**
 * The sync carriers: the default RPC sync transport (ADR-0007) registered on
 * the app's `HttpRouter`, over WebSockets and over plain HTTP POST.
 *
 * This is the whole of what a carrier is: the engine's sync RPCs
 * (`RpcTransport.SyncRpcs`) and their handlers, served by `effect/rpc` on a
 * protocol, NDJSON-framed. Nothing here is Node-specific; the router is served
 * by `NodeHttpServer` in `main.ts` (and by the test harness).
 */
import * as Layer from "effect/Layer";
import type { HttpRouter } from "effect/http";
import { type RpcSerialization, RpcServer } from "effect/rpc";
import type { Transport } from "@thomasfosterau/legation";
import { RpcTransport } from "@thomasfosterau/legation/internal";
import { serialization } from "./limits.js";

const carrier = (
  protocol: Layer.Layer<
    RpcServer.Protocol,
    never,
    RpcSerialization.RpcSerialization | HttpRouter.HttpRouter
  >
): Layer.Layer<never, never, Transport.ServerHandler | HttpRouter.HttpRouter> =>
  // `disableFatalDefects`: a defect the handlers don't catch (they answer
  // their own with a generic error) fails only its call, not the connection.
  RpcServer.layer(RpcTransport.SyncRpcs, { disableFatalDefects: true }).pipe(
    Layer.provide(RpcTransport.layerHandlers),
    // Another site's page could otherwise push and pull with a visitor's cookies.
    Layer.provide(RpcTransport.sameOrigin(protocol)),
    Layer.provide(serialization)
  );

/** WebSockets at `/sync-ws` (the live path) and HTTP POST at `/sync` (the fallback). */
export const carriers = Layer.mergeAll(
  carrier(RpcServer.layerProtocolWebsocket({ path: "/sync-ws" })),
  carrier(RpcServer.layerProtocolHttp({ path: "/sync" }))
);
