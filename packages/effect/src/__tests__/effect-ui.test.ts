/**
 * Legation's read and mutation classes as Effect UI stream queries and
 * Commands, over a Client in Effect UI's query cache.
 */
import {
  Authorization,
  Backend,
  Client,
  MemoryBackend,
  Mutation,
  Node,
  Query as LegationQuery,
  MutationCommand,
  StreamQuery,
  Transport,
} from "../index.js";
import { Cvr, InvalidationBus, Protocol, SyncServer } from "../internal.js";
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult } from "effect/reactivity";
import { Command, Query, Renderer } from "effect/ui";
// The type gate is one program, where the devtools overlay loads
// `effect/ui/html` and its host service; load it here too, so the lint's
// per-package program types the Commands below the same way.
import type {} from "effect/ui/html";

const Todo = Node.make("todos", {
  attributes: { title: Schema.String, listId: Schema.String, done: Schema.Boolean },
  filterable: { listId: ["eq"], done: ["eq"] },
});
const nodes = Node.registry([Todo]);

class SetTodo extends Mutation.Service<SetTodo>()("todo/set", {
  args: { id: Schema.String, title: Schema.String, listId: Schema.String },
}) {
  static readonly layer = this.toLayer(({ id, title, listId }) =>
    Mutation.put("todos", id, { id, title, listId, done: false })
  );
}

class OpenTodos extends LegationQuery.Service<OpenTodos>()("todos/Open", {
  args: { listId: Schema.String },
  read: ({ listId }) => ({ collection: "todos", where: { listId, done: false } }),
  success: Schema.Array(Schema.Struct({ value: Schema.Struct({ title: Schema.String }) })),
}) {}

class OpenTodosQuery extends StreamQuery.Service<OpenTodosQuery>()(OpenTodos) {}
class SetTodoCommand extends MutationCommand.Service<SetTodoCommand>()(SetTodo) {}
class SetTodoAcked extends MutationCommand.Service<SetTodoAcked>()(SetTodo, {
  name: "todo/set/Acked",
  acknowledge: true,
}) {}

/** A server that stores titles upper-cased, so its rows differ from the optimistic ones. */
const makeHandler = Effect.fn("makeHandler")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(SetTodo.definition, (args, writer) =>
        writer.put("todos", Protocol.RowId.make(args.id), {
          id: args.id,
          title: args.title.toUpperCase(),
          listId: args.listId,
          done: false,
        })
      ),
    ])
  );
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
});

/** The Client, the adapters' layers over it, and Effect UI's query cache. */
const appLayer = (online: boolean) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const clientGroupId = Protocol.ClientGroupId.make("group-ui");
      const transport = online
        ? yield* Transport.makeInMemory(yield* makeHandler(), clientGroupId)
        : Transport.offline;
      const bodies = yield* Layer.build(SetTodo.layer);
      const { client } = yield* Client.make({
        nodes,
        mutations: [SetTodo],
        clientGroupId,
        transport,
        // Auto-push, so an acknowledged write settles without an explicit push.
        syncLoop: { pushDebounce: "1 millis" },
      }).pipe(Effect.provideContext(bodies));

      return Layer.mergeAll(OpenTodosQuery.layer, SetTodoCommand.layer, SetTodoAcked.layer).pipe(
        Layer.provideMerge(Layer.succeed(Client.Client, client)),
        Layer.merge(Query.layer()),
        // A Command's body may read framework services; these read none.
        Layer.merge(Layer.succeed(Renderer.Refs, { lookup: () => Effect.succeedNone }))
      );
    })
  );

/** Run `body` in the app, built afresh for it and torn down after. */
// A Command's function requires every registered framework service, and a
// host package in the same program (`effect/ui/html`) registers its own host.
// These Commands run outside any component and never read a host.
type Hosts = Exclude<
  Command.FrameworkService,
  Layer.Success<ReturnType<typeof appLayer>> | Scope.Scope
>;

const inApp = <A, E>(
  online: boolean,
  body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof appLayer>> | Scope.Scope | Hosts>
) =>
  Effect.scoped(
    Layer.build(appLayer(online)).pipe(
      Effect.flatMap((context) =>
        // SAFETY: the context lacks only `Hosts`, which these Command bodies never read (see above).
        Effect.provideContext(
          body,
          context as Context.Context<Layer.Success<ReturnType<typeof appLayer>> | Hosts>
        )
      )
    )
  );

const titles = (rows: ReadonlyArray<{ readonly value: { readonly title: string } }>) =>
  rows.map((row) => row.value.title);

describe("StreamQuery.Service", () => {
  it.effect("takes the read class's name and args", () =>
    Effect.sync(() => {
      expect(OpenTodosQuery.key).toBe("todos/Open");
      expect(OpenTodosQuery.read).toBe(OpenTodos);
    })
  );

  it.effect("a cold replica's empty partial answer waits out the grace", () =>
    inApp(
      false,
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(OpenTodosQuery.get({ listId: "l1" }));
        yield* TestClock.adjust(Duration.seconds(1));
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Fiber.join(fiber)).toEqual([]);
      })
    )
  );

  it.effect("a partial answer that holds rows shows at once, with the optimistic write", () =>
    inApp(
      false,
      Effect.gen(function* () {
        const setTodo = yield* SetTodoCommand;
        yield* setTodo({ id: "1", title: "ship", listId: "l1" });
        expect(titles(yield* OpenTodosQuery.get({ listId: "l1" }))).toEqual(["ship"]);
      })
    )
  );

  it.live("a watcher sees the optimistic write, then the server's", () =>
    inApp(
      true,
      Effect.gen(function* () {
        const seen = yield* OpenTodosQuery.changes({ listId: "l1" }).pipe(
          Stream.filter(AsyncResult.isSuccess),
          Stream.map((result) => titles(result.value)),
          Stream.filter(Array.isReadonlyArrayNonEmpty),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild
        );
        yield* Effect.sleep("20 millis");
        // Acknowledged, so the push has landed before the pull.
        const setTodo = yield* SetTodoAcked;
        yield* setTodo({ id: "1", title: "ship", listId: "l1" });
        // Nothing pokes the in-memory carrier: the read class's own `invalidate` pulls.
        yield* OpenTodos.invalidate();
        expect(yield* Fiber.join(seen)).toEqual([["ship"], ["SHIP"]]);
      })
    )
  );
});

describe("MutationCommand.Service", () => {
  it.effect("is named after the mutation, apart from its key", () =>
    Effect.sync(() => {
      expect(SetTodoCommand.key).toBe("todo/set/Command");
      expect(SetTodoCommand.mutation).toBe(SetTodo);
      expect(() => MutationCommand.Service<never>()(SetTodo, { name: "todo/set" })).toThrow(
        MutationCommand.CommandNameError
      );
    })
  );

  it.live("acknowledge succeeds with the authoritative outcome", () =>
    inApp(
      true,
      Effect.gen(function* () {
        const setTodo = yield* SetTodoAcked;
        expect(yield* setTodo({ id: "1", title: "ship", listId: "l1" })).toEqual({
          _tag: "applied",
        });
      })
    )
  );
});
