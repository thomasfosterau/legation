/**
 * Reads and writes as Service classes, shaped like Effect UI's (`Query.Service`,
 * `Mutation.Service`): the class statics run through the Client in context,
 * the Client takes the classes and their args, and `Mutation.afterRefetch`
 * holds a mutation until the pull that covers it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import {
  Authorization,
  Backend,
  Client,
  MemoryBackend,
  Mutation,
  Node,
  Query,
  Transport,
} from "../index.js";
import { Cvr, InvalidationBus, SyncServer } from "../internal.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import { stringField } from "./shapes.js";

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

class OpenTodos extends Query.Service<OpenTodos>()("todos/Open", {
  args: { listId: Schema.String },
  read: ({ listId }) => ({ collection: "todos", where: { listId, done: false } }),
}) {}

class TodoTitles extends Query.Service<TodoTitles>()("todos/Titles", {
  read: () => ({ collection: "todos" }),
  success: Schema.Array(Schema.Struct({ value: Schema.Struct({ title: Schema.String }) })),
}) {}

class BadlyDecoded extends Query.Service<BadlyDecoded>()("todos/Bad", {
  read: () => ({ collection: "todos" }),
  success: Schema.Array(Schema.Struct({ value: Schema.Struct({ title: Schema.Finite }) })),
}) {}

/** A server whose handler stores the title upper-cased, so its rows differ from the optimistic ones. */
const makeHandler = Effect.fn("makeHandler")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(SetTodo.definition, (args, writer) =>
        writer.put("todos", RowId.make(args.id), {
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

const makeClient = Effect.fn("makeClient")(function* (online: boolean) {
  const clientGroupId = ClientGroupId.make("group-services");
  const transport = online
    ? yield* Transport.makeInMemory(yield* makeHandler(), clientGroupId)
    : Transport.offline;
  const bodies = yield* Layer.build(SetTodo.layer);
  return yield* Client.make({ nodes, mutations: [SetTodo], clientGroupId, transport }).pipe(
    Effect.provideContext(bodies)
  );
});

const titleOf = stringField("title");
/** The rows' titles: the test registers no graph, so the rows are untyped. */
const titles = (rows: ReadonlyArray<{ readonly value: unknown }>) =>
  rows.map((row) => titleOf(row.value));

describe("Mutation.Service", () => {
  it.effect("make issues the invocation the journal stores", () =>
    Effect.sync(() => {
      const issued = SetTodo.make({ id: "1", title: "ship", listId: "l1" });
      expect(Mutation.isIssued(issued)).toBe(true);
      expect(issued.name).toBe("todo/set");
      expect(issued.args).toEqual({ id: "1", title: "ship", listId: "l1" });
      expect(issued.afterRefetch).toBeUndefined();
      expect(SetTodo.key).toBe("todo/set");
      expect(SetTodo.definition.name).toBe("todo/set");
    })
  );

  it.effect("a Client made with the classes runs each body optimistically", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* makeClient(false);
        yield* client.mutate(SetTodo.make({ id: "1", title: "ship", listId: "l1" }));
        expect(titles(yield* client.query(OpenTodos, { listId: "l1" }))).toEqual(["ship"]);
      })
    )
  );

  it.effect("registryFrom merges the classes after a base registry, refusing a duplicate", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const bodies = yield* Layer.build(SetTodo.layer);
        const other = Mutation.make("todo/other", Schema.Unknown);
        const base = Mutation.registry([{ mutator: other, local: () => Effect.void }]);
        const merged = yield* Mutation.registryFrom([SetTodo], base).pipe(
          Effect.provideContext(bodies)
        );
        expect([...merged.mutators.keys()]).toEqual(["todo/other", "todo/set"]);
        const twice = yield* Effect.exit(
          Mutation.registryFrom([SetTodo], merged).pipe(Effect.provideContext(bodies))
        );
        expect(Exit.isFailure(twice)).toBe(true);
      })
    )
  );

  it.live(
    "afterRefetch holds the success until the pull reveals the server's rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { client } = yield* makeClient(true);
          // The replica's rows, whatever the server holds.
          const replica = OpenTodos.peek({ listId: "l1" }).pipe(
            Effect.provideService(Client.Client, client),
            Effect.map((result) => (AsyncResult.isSuccess(result) ? titles(result.value) : []))
          );
          yield* client.subscribe(OpenTodos, { listId: "l1" });
          // Without it, the success comes on journal, over the optimistic row.
          yield* client.mutate(SetTodo.make({ id: "0", title: "draft", listId: "l1" }));
          expect(yield* replica).toEqual(["draft"]);
          yield* client.mutate(
            SetTodo.make({ id: "1", title: "ship", listId: "l1" }).pipe(
              Mutation.afterRefetch("10 seconds")
            )
          );
          expect(yield* replica).toContain("SHIP");
        })
      ),
    { timeout: 10_000 }
  );

  it.live("afterRefetch gives up when its budget runs out, the mutation still journaled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* makeClient(false);
        const issued = Mutation.afterRefetch(
          SetTodo.make({ id: "1", title: "ship", listId: "l1" }),
          "20 millis"
        );
        yield* client.mutate(issued).pipe(Effect.timeout("5 seconds"));
        expect(titles(yield* client.query(OpenTodos, { listId: "l1" }))).toEqual(["ship"]);
      })
    )
  );
});

describe("Query.Service", () => {
  it.effect("read builds the declarative read from the args", () =>
    Effect.sync(() => {
      expect(OpenTodos.read({ listId: "l1" })).toEqual({
        collection: "todos",
        where: { listId: "l1", done: false },
      });
      expect(Query.isService(OpenTodos)).toBe(true);
      expect(OpenTodos.key).toBe("todos/Open");
    })
  );

  it.effect("the statics run through the Client in context", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* makeClient(false);
        yield* client.mutate(SetTodo.make({ id: "1", title: "ship", listId: "l1" }));
        yield* client.mutate(SetTodo.make({ id: "2", title: "other", listId: "l2" }));
        const run = <A, E>(effect: Effect.Effect<A, E, Client.Client>) =>
          Effect.provideService(effect, Client.Client, client);

        expect(titles(yield* run(OpenTodos.get({ listId: "l1" })))).toEqual(["ship"]);
        const answer = yield* run(OpenTodos.answer({ listId: "l1" }));
        // Offline and uncovered: the replica answered, so possibly short.
        expect(answer.completeness).toBe("partial");

        const peeked = yield* run(OpenTodos.peek({ listId: "l2" }));
        expect(AsyncResult.isSuccess(peeked) && titles(peeked.value)).toEqual(["other"]);

        const first = yield* run(
          OpenTodos.changes({ listId: "l1" }).pipe(Stream.take(1), Stream.runCollect)
        );
        expect(first.map((result) => AsyncResult.isSuccess(result))).toEqual([true]);
      })
    )
  );

  it.effect("subscribe and prefetch pin the read's windows; unsubscribe releases them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine } = yield* makeClient(false);
        const active = Effect.map(engine.activeSubscriptions, (subsets) => subsets.length);
        yield* client.subscribe(OpenTodos, { listId: "l1" });
        expect(yield* active).toBe(1);
        yield* client.unsubscribe(OpenTodos, { listId: "l1" }, { idleTimeToLive: 0 });
        expect(yield* active).toBe(0);
        // Prefetched windows are held for the idle time to live after the pin goes.
        yield* OpenTodos.prefetch({ listId: "l1" }).pipe(
          Effect.provideService(Client.Client, client)
        );
        expect(yield* active).toBe(1);
      })
    )
  );

  it.effect("a success Schema decodes the rows, and a mismatch is a QueryError", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* makeClient(false);
        yield* client.mutate(SetTodo.make({ id: "1", title: "ship", listId: "l1" }));
        expect(titles(yield* client.query(TodoTitles, {}))).toEqual(["ship"]);
        const failed = yield* Effect.flip(client.query(BadlyDecoded, {}));
        expect(failed._tag).toBe("QueryError");
      })
    )
  );

  it.effect("Client.observe takes the class and its args", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* makeClient(false);
        yield* client.mutate(SetTodo.make({ id: "1", title: "ship", listId: "l1" }));
        const rows = yield* client
          .observe(OpenTodos, { listId: "l1" })
          .pipe(Stream.take(1), Stream.runHead);
        expect(Option.isSome(rows) && titles(rows.value)).toEqual(["ship"]);
      })
    )
  );
});
