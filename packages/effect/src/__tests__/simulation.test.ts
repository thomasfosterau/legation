/**
 * The convergence harness: a well-behaved app converges over generated
 * scenarios, and a mutation the engine would report is caught and shrunk to
 * the step that reported it.
 */
import { describe, expect, layer } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Authorization, MemoryBackend, Mutation, Node, Server } from "@thomasfosterau/legation";
import { Simulation } from "@thomasfosterau/legation/testing";

const Todo = Schema.Struct({ id: Schema.String, title: Schema.String, isDone: Schema.Boolean });
const { id: _id, ...attributes } = Todo.fields;
const nodes = Node.registry([Node.make("todos", { attributes, filterable: { isDone: ["eq"] } })]);
const Remove = Schema.Struct({ id: Schema.String });

class SetTodo extends Mutation.Service<SetTodo>()("todo/set", { args: Todo }) {}
class RemoveTodo extends Mutation.Service<RemoveTodo>()("todo/remove", { args: Remove }) {}

const makeServer = Effect.fn("makeServer")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(SetTodo.definition, (todo, writer) =>
        writer.put("todos", todo.id, todo)
      ),
      MemoryBackend.handler(RemoveTodo.definition, (removal, writer) =>
        writer.del("todos", removal.id)
      ),
    ])
  );
  return yield* Server.make({
    backend,
    auth: {
      policy: Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: nodes.collections }
      ),
    },
  });
});

/** Three ids, so clients write the same rows. */
const ids = Schema.Literals(["a", "b", "c"]);
const narrowed = {
  "todo/set": Arbitrary.schema(
    Schema.Struct({ id: ids, title: Schema.Literals(["x", "y"]), isDone: Schema.Boolean })
  ),
  "todo/remove": Arbitrary.schema(Schema.Struct({ id: ids })),
};

const app = {
  nodes,
  mutations: [SetTodo, RemoveTodo] as const,
  server: makeServer(),
  subscriptions: () => [{ collection: "todos" }],
  args: narrowed,
};

const replayable = Layer.mergeAll(
  SetTodo.toLayer((todo) => Mutation.put("todos", todo.id, todo)),
  RemoveTodo.toLayer((removal) => Mutation.del("todos", removal.id))
);

let runs = 0;
const counting = Layer.mergeAll(
  SetTodo.toLayer((todo) =>
    Effect.suspend(() => Mutation.put("todos", todo.id, { ...todo, title: `run ${++runs}` }))
  ),
  RemoveTodo.toLayer((removal) => Mutation.del("todos", removal.id))
);

describe("Simulation", () => {
  layer(replayable)("with replayable mutators", (it) => {
    it.effect("three clients converge over generated scenarios", () =>
      Simulation.check(app, { clients: 3, maxSteps: 30, runs: 30, seed: 949 })
    );

    it.effect("a scenario replays its steps: offline writes and a restart still converge", () =>
      Simulation.run(
        {
          clients: 2,
          steps: [
            { _tag: "Offline", client: 0 },
            {
              _tag: "Mutate",
              client: 0,
              mutator: "todo/set",
              args: { id: "a", title: "x", isDone: false },
            },
            { _tag: "Restart", client: 0 },
            {
              _tag: "Mutate",
              client: 1,
              mutator: "todo/set",
              args: { id: "a", title: "y", isDone: true },
            },
            { _tag: "Push", client: 1 },
            { _tag: "Mutate", client: 0, mutator: "todo/remove", args: { id: "a" } },
          ],
        },
        app
      )
    );

    it.effect("a write no read holds breaks Covered at its step", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          Simulation.run(
            {
              clients: 1,
              steps: [
                { _tag: "Pull", client: 0 },
                {
                  _tag: "Mutate",
                  client: 0,
                  mutator: "todo/set",
                  args: { id: "a", title: "x", isDone: true },
                },
              ],
            },
            { ...app, subscriptions: () => [{ collection: "todos", where: { isDone: false } }] }
          )
        );
        expect(error).toMatchObject({ invariant: "Covered", step: 1, client: 0 });
      })
    );
  });

  layer(counting)("with a mutator that writes differently each run", (it) => {
    it.effect("the failure is caught and shrunk to one write", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          Simulation.check(app, { clients: 2, maxSteps: 30, runs: 50, seed: 949 })
        );
        expect(error.violation).toMatchObject({ invariant: "Replayable" });
        expect(error.scenario).toMatchObject({
          steps: [{ _tag: "Mutate", mutator: "todo/set" }],
        });
        expect(error.message).toContain("Replay:");
      })
    );
  });
});
