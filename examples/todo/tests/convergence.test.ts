/**
 * The todo app's mutations converge: three clients write the same few todos
 * offline and online, restart, and end up with the server's list.
 */
import { describe, layer } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MemoryBackend, Server } from "@thomasfosterau/legation";
import { Simulation } from "@thomasfosterau/legation/testing";
import { AllTodos, mutationLayer, mutations, nodes, Todo } from "../src/lib/domain";
import { authPolicy, backendHandlers } from "../src/lib/sync";

/** Three ids, so the clients edit the same todos. */
const id = Schema.Literals(["a", "b", "c"]);

describe("todo convergence", () => {
  layer(mutationLayer)((it) => {
  it.effect("clients converge on the server's todos", () =>
    Simulation.check(
      {
        nodes,
        mutations,
        server: Effect.flatMap(MemoryBackend.make(backendHandlers), (backend) =>
          Server.make({ backend, auth: { policy: authPolicy } })
        ),
        subscriptions: () => [AllTodos.read({})],
        args: {
          "todo/set": Arbitrary.schema(
            Schema.Struct({
              ...Todo.fields,
              id,
              title: Schema.Literals(["milk", "eggs"]),
              createdAt: Schema.Literals([1, 2]),
            })
          ),
          "todo/remove": Arbitrary.schema(Schema.Struct({ id })),
        },
      },
      { clients: 3, maxSteps: 40, runs: 40, seed: 949 }
    )
  );
  });
});
