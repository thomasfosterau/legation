/**
 * A sync server for the native client prototypes: the todo domain served over
 * the stock RPC carriers, NDJSON-framed, as an app's carriers do. State is
 * in memory; restarting the process resets every client to a `Clear` patch.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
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

const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  done: Schema.Boolean,
  createdAt: Schema.Number,
});
const RemoveArgs = Schema.Struct({ id: Schema.String });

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
    Layer.provide(RpcSerialization.layerNdjson)
  );

const carriers = Layer.mergeAll(
  carrier(RpcServer.layerProtocolWebsocket({ path: "/sync-ws" })),
  carrier(RpcServer.layerProtocolHttp({ path: "/sync" }))
);

HttpRouter.serve(carriers).pipe(
  Layer.provide(handler),
  Layer.provide(NodeHttpServer.layer(createServer, { port: PORT })),
  Layer.tap(() => Effect.log(`native sync server on :${PORT} (http POST /sync, ws /sync-ws)`)),
  Layer.launch,
  NodeRuntime.runMain
);
