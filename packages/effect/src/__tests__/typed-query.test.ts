/**
 * Typed-query surface:
 *
 * - Canonical arg keys: two structurally-equal args objects with different key
 *   order resolve to the same named-query subscription entry and the same Atom.
 * - `select` projection on `observe`: re-emits only when the projected value
 *   changes (a mutation to a field the projection ignores does not re-emit).
 * - Typed subset builder + trust-cast typed reads: the row type flows through
 *   `query`/`observe` without user casts (compile-time, plus a runtime smoke).
 * - Type-level rejections of unknown fields / mismatched literals, enforced by
 *   the typecheck gate via `@ts-expect-error`.
 */
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Collection from "../Collection.js";
import * as Cvr from "../Cvr.js";
import * as EngineAtoms from "../EngineAtoms.js";
import * as Hash from "../Hash.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Predicate from "../Predicate.js";
import type { PullRequest, PullResponse } from "../Protocol.js";
import * as Query from "../Query.js";
import * as Subset from "../Subset.js";
import * as SyncRoom from "../SyncRoom.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, layerInMemory, makeInMemory, type ServerHandler } from "../Transport.js";
import { idOf } from "./shapes.js";
import { eventually } from "./wait.js";
import { ClientGroupId, RowId } from "../Protocol.js";

interface Todo {
  readonly id: string;
  readonly title: string;
  readonly isDone: boolean;
}

const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  isDone: Schema.Boolean,
});
const todos = Collection.make({
  name: "todos",
  schema: Todo,
  id: (result) => RowId.make(result.id),
});

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);
const backendHandlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const makeServer = Effect.fn("makeServer")(function* (): Effect.fn.Return<
  ServerHandler,
  never,
  Scope.Scope
> {
  const backend = yield* MemoryBackend.make(backendHandlers);
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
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

const makeEngine = Effect.fn("makeEngine")(function* () {
  const handler = yield* makeServer();
  const store = yield* ClientStoreModule.makeMemory;
  const transport = yield* makeInMemory(handler, ClientGroupId.make("group-a"));
  const engine = yield* ClientEngineModule.make({
    clientId: "client-a",
    clientGroupId: ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );

  return { engine, store };
});

// ─── A. Canonical arg keys ─────────────────────────────────────────────────────

describe("canonical arg keys", () => {
  it("canonicalJson is key-order-insensitive but value-sensitive", () => {
    expect(Hash.canonicalJson({ a: 1, b: 2 })).toBe(Hash.canonicalJson({ b: 2, a: 1 }));
    expect(Hash.canonicalJson({ a: { x: 1, y: 2 } })).toBe(
      Hash.canonicalJson({ a: { y: 2, x: 1 } })
    );
    expect(Hash.canonicalJson({ a: 1, b: 2 })).not.toBe(Hash.canonicalJson({ a: 1, b: 3 }));
  });

  it("EngineAtoms.namedQuery yields the same Atom whatever the args key order", () => {
    // The engine is never instantiated here — we only compare Atom identity,
    // which is decided by the canonical key before any mount.
    const engineLayer = ClientEngineModule.layer({
      clientId: "c1",
      clientGroupId: ClientGroupId.make("group-1"),
      mutators,
    }).pipe(
      Layer.provide(
        layerInMemory(ClientGroupId.make("group-1")).pipe(
          Layer.provide(
            SyncRoom.layer.pipe(
              Layer.provide(MemoryBackend.layer(backendHandlers)),
              Layer.provide(
                Layer.succeed(Authorization.AuthPolicy)(
                  Authorization.policy(
                    { todos: Authorization.allowAll },
                    { collections: Authorization.filtersUnchecked }
                  )
                )
              )
            )
          )
        )
      ),
      Layer.provide(ClientStoreModule.layerMemory)
    );
    const atoms = EngineAtoms.fromLayer(engineLayer);
    expect(atoms.namedQuery("q", { a: 1, b: 2 })).toBe(atoms.namedQuery("q", { b: 2, a: 1 }));
    expect(atoms.namedQuery("q", { a: 1 })).not.toBe(atoms.namedQuery("q", { a: 2 }));
  });

  it.effect("reordered named-subscription args collapse to one subscription entry", () =>
    Effect.gen(function* () {
      const QueryArgs = Schema.Struct({ isDone: Schema.Boolean, limit: Schema.Finite });
      const byDone = Query.make("todos/byDone", QueryArgs);
      const queries = Query.registry([
        {
          query: byDone,
          local: (args: typeof QueryArgs.Type) =>
            Subset.make({
              collection: "todos",
              where: Predicate.eq("isDone", args.isDone),
              limit: args.limit,
            }),
        },
      ]);

      const pulls: Array<PullRequest> = [];
      const recordingTransport: ClientTransport = {
        push: () => Effect.succeed({ lastMutationIds: {} }),
        pull: (request) =>
          Effect.sync(() => {
            pulls.push(request);
            return { cookie: "c1", patch: [], lastMutationIds: {} } satisfies PullResponse;
          }),
        pokes: Stream.empty,
        status: Effect.succeed("connected"),
        statusChanges: Stream.empty,
      };

      const store = yield* ClientStoreModule.makeMemory;
      const engine = yield* ClientEngineModule.make({
        clientId: "client-a",
        clientGroupId: ClientGroupId.make("group-a"),
        mutators,
        queries,
      }).pipe(
        Effect.provideService(ClientStore, store),
        Effect.provideService(ClientTransport, recordingTransport)
      );

      // Same logical subscription, args written in two key orders.
      yield* engine.subscribeQuery("todos/byDone", { isDone: false, limit: 10 });
      yield* engine.subscribeQuery("todos/byDone", { limit: 10, isDone: false });
      yield* engine.pull;

      const lastPull = pulls.at(-1);
      expect(lastPull?.namedSubscriptions).toHaveLength(1);
    })
  );
});

// ─── B/C. Typed builder + trust-cast reads ─────────────────────────────────────

describe("typed subset builder + reads", () => {
  it.effect("Subset.for(...).make flows the row type through query without casts", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeEngine();
      const openTodos = Subset.for(todos).make({
        where: (typed) => typed.eq("isDone", false),
        orderBy: [{ field: "title", direction: "asc" }],
      });
      yield* engine.subscribe(openTodos);

      yield* engine.mutate("todo/set", { id: "1", title: "typed", isDone: false });

      const rows = yield* engine.query(openTodos);
      // No cast: `value` is `Todo`, so `.title` / `.isDone` are typed access.
      expect(rows.map((row) => row.value.title)).toEqual(["typed"]);
      expect(rows[0]?.value.isDone).toBe(false);
    })
  );

  it("the builder erases to a plain Subset at runtime", () => {
    const built = Subset.for(todos).make({ where: (typed) => typed.eq("isDone", true), limit: 5 });
    expect(built).toEqual(
      Subset.make({ collection: "todos", where: Predicate.eq("isDone", true), limit: 5 })
    );
  });

  // Type-level: enforced by the typecheck gate. Each `@ts-expect-error` must
  // sit on a line that genuinely fails to compile, or the gate fails.
  it("rejects unknown fields and mismatched literals at compile time", () => {
    Subset.for(todos).make({
      // @ts-expect-error unknown field name is rejected
      where: (typed) => typed.eq("nope", false),
    });
    Subset.for(todos).make({
      // @ts-expect-error a boolean field rejects a string literal
      where: (typed) => typed.eq("isDone", "not-a-boolean"),
    });
    Subset.for(todos).make({
      // @ts-expect-error unknown orderBy field is rejected
      orderBy: [{ field: "nope", direction: "asc" }],
    });
    expect(true).toBe(true);
  });

  it("types predicates and rows by the stored row, and keeps rows apart", () => {
    // `due` decodes to a DateTime but is stored, filtered and read as its ISO string.
    const Task = Schema.Struct({
      id: Schema.String,
      due: Schema.DateTimeUtcFromString,
      tags: Schema.Array(Schema.String),
    });
    const tasks = Collection.make({
      name: "tasks",
      schema: Task,
      id: (result) => RowId.make(result.id),
    });
    type StoredTask = Collection.StoredOf<typeof tasks>;
    expectTypeOf<StoredTask["due"]>().toEqualTypeOf<string>();

    const dueBy = Subset.for(tasks).make({
      where: (typed) => typed.lte("due", "2027-01-01T00:00:00Z"),
    });
    expectTypeOf(dueBy).toEqualTypeOf<Subset.TypedSubset<StoredTask>>();
    Subset.for(tasks).make({
      // @ts-expect-error an array field is not a filterable literal
      where: (typed) => typed.eq("tags", "a"),
    });

    const onTodos = Predicate.on<Collection.StoredOf<typeof todos>>();
    const onTasks = Predicate.on<StoredTask>();
    // @ts-expect-error predicates over two rows do not compose
    onTodos.and(onTodos.eq("isDone", true), onTasks.eq("id", "t1"));
    // An untyped predicate still composes, as the escape hatch.
    const open = onTodos.and(onTodos.eq("isDone", false), Predicate.always);

    const todo = { id: "1", title: "a", isDone: false };
    expect(Predicate.test(open, todo)).toBe(true);
    // @ts-expect-error a typed predicate evaluates rows of its own type
    Predicate.test(open, { id: "t1", due: "2027-01-01T00:00:00Z", tags: [] });
    expectTypeOf(Predicate.fieldValue(todo, "isDone")).toEqualTypeOf<boolean>();
  });
});

// ─── D. select projection on observe ───────────────────────────────────────────

describe("observe select projection", () => {
  const allTodos = Subset.for(todos).make({ orderBy: [{ field: "id", direction: "asc" }] });

  it.effect("re-emits only when the projected value changes", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeEngine();
      yield* engine.subscribe(allTodos);

      const emissions = yield* Ref.make<ReadonlyArray<string>>([]);
      // Projection ignores `isDone`: it is the concatenation of the titles.
      const projected = engine.observe(allTodos, {
        select: (rows) => rows.map((row) => row.value.title).join("|"),
      });
      const fiber = yield* Effect.forkScoped(
        Stream.runForEach(projected, (value) =>
          Ref.update(emissions, (current) => [...current, value])
        ),
        { startImmediately: true }
      );

      yield* eventually(Ref.get(emissions), (seen) => seen.length === 1); // initial ""
      yield* engine.mutate("todo/set", { id: "1", title: "a", isDone: false });
      yield* eventually(Ref.get(emissions), (seen) => seen.length === 2);
      // Mutating a field the projection ignores must NOT re-emit.
      yield* engine.mutate("todo/set", { id: "1", title: "a", isDone: true });
      // Mutating a projected field must re-emit; it is also the sentinel that
      // any emission from the ignored change would have arrived before.
      yield* engine.mutate("todo/set", { id: "1", title: "b", isDone: true });
      yield* eventually(Ref.get(emissions), (seen) => seen.at(-1) === "b");

      yield* Fiber.interrupt(fiber);
      expect(yield* Ref.get(emissions)).toEqual(["", "a", "b"]);
    })
  );
});
