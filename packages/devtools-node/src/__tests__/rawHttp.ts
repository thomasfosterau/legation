/**
 * Raw HTTP for the devtools server tests: a minimal Streamable HTTP MCP
 * client, a WebSocket upgrade with a chosen `Origin`, and the listener.
 * They check the wire itself (headers an `HttpClient` would set or refuse),
 * so they use `fetch` and `node:http` directly.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Http from "node:http";

/** Node's HTTP server on an ephemeral loopback port. */
export const ephemeral = NodeHttpServer.layer(Http.createServer, { port: 0, host: "127.0.0.1" });

const baseHeaders = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2025-06-18",
};

const headersFor = (session: string | undefined) =>
  session === undefined ? baseHeaders : { ...baseHeaders, "mcp-session-id": session };

/** The JSON-RPC message in a reply, which is JSON or a server-sent event stream. */
const messageOf = (contentType: string | null, text: string): any =>
  text === ""
    ? null
    : JSON.parse(
        contentType?.includes("text/event-stream") === true
          ? (text
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .at(-1) ?? "null")
          : text
      );

/** A tool call's outcome: its result, or its error message. */
export interface Called {
  readonly isError: boolean;
  readonly value: any;
  readonly text: string;
}

/** A JSON value, as a JSON-RPC request carries it. */
type Json = string | number | boolean | ReadonlyArray<Json> | { readonly [key: string]: Json };

/** A minimal Streamable HTTP MCP client for `server`'s `/mcp`. */
export const mcpClient = (server: string) => {
  let session: string | undefined;
  let id = 0;
  const send = (body: { readonly [key: string]: Json }) =>
    Effect.orDie(
      Effect.tryPromise({
        try: async () => {
          const response = await fetch(`${server}/mcp`, {
            method: "POST",
            headers: headersFor(session),
            body: JSON.stringify(body),
          });
          session = response.headers.get("mcp-session-id") ?? session;
          return messageOf(response.headers.get("content-type"), await response.text());
        },
        catch: String,
      })
    );
  const post = (method: string, params: { readonly [key: string]: Json }) => {
    id += 1;
    return send({ jsonrpc: "2.0", id, method, params });
  };
  const call = (name: string, args: { readonly [key: string]: Json } = {}): Effect.Effect<Called> =>
    Effect.map(post("tools/call", { name, arguments: args }), (reply) => {
      const result = reply.result;
      const isError = result.isError === true;
      const text: string = result.content[0]?.text ?? "";
      return {
        isError,
        value: isError ? text : (result.structuredContent?.result ?? JSON.parse(text).result),
        text,
      };
    });
  return {
    initialize: Effect.andThen(
      post("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      }),
      send({ jsonrpc: "2.0", method: "notifications/initialized" })
    ),
    listTools: Effect.map(post("tools/list", {}), (reply): ReadonlyArray<string> =>
      reply.result.tools.map((tool: { readonly name: string }) => tool.name)
    ),
    call,
  };
};

/** The status of a POST to `/mcp` from a page at `origin`. */
export const mcpStatusFrom = (server: string, origin: string) =>
  Effect.orDie(
    Effect.tryPromise({
      try: () =>
        fetch(`${server}/mcp`, {
          method: "POST",
          headers: { ...headersFor(undefined), origin },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }).then((response) => response.status),
      catch: String,
    })
  );

/** The status of a WebSocket upgrade of `path` from a page at `origin`: 101 when upgraded. */
export const upgradeStatusFrom = (server: string, path: string, origin: string) =>
  Effect.callback<number>((resume) => {
    const request = Http.request(`${server}${path}`, {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        origin,
      },
    });
    request.on("response", (response) => resume(Effect.succeed(response.statusCode ?? 0)));
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      resume(Effect.succeed(101));
    });
    request.on("error", (error) => resume(Effect.die(error)));
    request.end();
  });

/** The status of `GET <server>/` sent with the given `Host`, which `fetch` would not let through. */
export const homeStatus = (server: string, host: string): Effect.Effect<number | undefined> =>
  Effect.callback((resume) => {
    const request = Http.get(`${server}/`, { headers: { host } }, (response) => {
      response.resume();
      resume(Effect.succeed(response.statusCode));
    });
    request.on("error", (cause) => resume(Effect.die(cause)));
  });
