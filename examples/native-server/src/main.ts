/**
 * A sync server for the native client prototypes: the todo domain served over
 * the stock RPC carriers, NDJSON-framed, as an app's carriers do. State is
 * in memory; restarting the process resets every client to a `Clear` patch.
 */
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpIncomingMessage, HttpRouter } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { createServer } from "node:http";
import {
  Authorization,
  MemoryBackend,
  Mutation,
  Node,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import { Protocol, RpcTransport } from "@thomasfosterau/legation/internal";

const PORT = Number(process.env.PORT ?? 8787);
/** This machine only unless told otherwise: the server has no authentication. */
const HOST = process.env.HOST ?? "127.0.0.1";

/**
 * How much one request may send. The server reads a body, or a WebSocket
 * message, into memory before anything looks at it, and anyone may call this one.
 */
const maxRequest = ByteSize.mebibytes(4);
const maxRequestBytes = Number(maxRequest);

const Id = Schema.String.check(Schema.isMaxLength(128));

const Todo = Schema.Struct({
  id: Id,
  title: Schema.String.check(Schema.isMaxLength(1000)),
  done: Schema.Boolean,
  createdAt: Schema.Number,
});
const RemoveArgs = Schema.Struct({ id: Id });

const { id: _id, ...attributes } = Todo.fields;
const nodes = Node.registry([
  Node.make("todos", { attributes, filterable: { done: ["eq"] }, sortable: ["createdAt"] }),
]);

const setTodo = Mutation.make("todo/set", Todo);
const removeTodo = Mutation.make("todo/remove", RemoveArgs);

/** The server's `Transport.ServerHandler`: one `Server` over the in-memory backend. */
const handler = Layer.effect(Transport.ServerHandler)(
  Effect.gen(function* () {
    const backend = yield* MemoryBackend.make(
      MemoryBackend.validatedHandlers([
        MemoryBackend.handler(setTodo, (todo, writer) =>
          writer.put("todos", Protocol.RowId.make(todo.id), todo)
        ),
        MemoryBackend.handler(removeTodo, ({ id }, writer) =>
          writer.del("todos", Protocol.RowId.make(id))
        ),
      ])
    );
    const server = yield* Server.make({
      backend,
      auth: {
        policy: Authorization.policy(
          { todos: Authorization.allowAll },
          { collections: nodes.collections }
        ),
      },
    });

    return server.handler;
  })
);

const carrier = (
  protocol: Layer.Layer<
    RpcServer.Protocol,
    never,
    RpcSerialization.RpcSerialization | HttpRouter.HttpRouter
  >
) =>
  RpcServer.layer(RpcTransport.SyncRpcs, { disableFatalDefects: true }).pipe(
    Layer.provide(RpcTransport.layerHandlers),
    // Another site's page could otherwise push and pull with a visitor's cookies.
    Layer.provide(RpcTransport.sameOrigin(protocol)),
    Layer.provide(RpcSerialization.layerNdjsonWith({ maxBufferSize: maxRequestBytes }))
  );

const carriers = Layer.mergeAll(
  carrier(RpcServer.layerProtocolWebsocket({ path: "/sync-ws" })),
  carrier(RpcServer.layerProtocolHttp({ path: "/sync" }))
);

HttpRouter.serve(carriers).pipe(
  Layer.provide(handler),
  Layer.provide(Layer.succeed(HttpIncomingMessage.MaxBodySize)(maxRequest)),
  Layer.provide(
    NodeHttpServer.layer(createServer, { port: PORT, host: HOST, websocket: { maxPayload: maxRequestBytes } })
  ),
  Layer.tap(() => Effect.log(`native sync server on ${HOST}:${PORT} (http POST /sync, ws /sync-ws)`)),
  Layer.launch,
  NodeRuntime.runMain
);
