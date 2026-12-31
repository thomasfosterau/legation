import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  Authorization,
  Client,
  MemoryBackend,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import { ClientEngine, EngineAtoms } from "@thomasfosterau/legation/internal";
import { nodes, SetTodo } from "./todos.js";

/**
 * The engine, synced over a loopback to a server in the same page. A real app
 * passes `transport: { url }` to `Client.make` and drops the server.
 */
export const engineLayer = Layer.effect(ClientEngine.ClientEngine)(
  Effect.gen(function* () {
    const backend = yield* MemoryBackend.make(
      MemoryBackend.validatedHandlers([
        MemoryBackend.handler(SetTodo.definition, (todo, writer) =>
          writer.put("todos", todo.id, todo)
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
    const clientGroupId = Client.ClientGroupId.make(`react-todo-${crypto.randomUUID()}`);
    const { engine } = yield* Client.make({
      nodes,
      mutations: [SetTodo],
      clientGroupId,
      transport: yield* Transport.makeInMemory(server.handler, clientGroupId),
    });

    return engine;
  })
).pipe(Layer.provide(SetTodo.layer));

/**
 * The engine's atoms. Each `RegistryProvider` builds its own engine on first
 * use and releases it when the registry is disposed.
 */
export const atoms = EngineAtoms.fromLayer(engineLayer, { nodes });
