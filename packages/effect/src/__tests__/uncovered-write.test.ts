/**
 * The `UncoveredWrite` problem: a mutate whose handler puts a row no active
 * subscription admits, as it was or as written, is reported once per mutator
 * and collection. Deletes never report, and a window counts by its predicate.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Predicate from "../Predicate.js";
import * as Problems from "../Problems.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory } from "../Transport.js";
import { withProblems } from "./problems.js";
import { idOf } from "./shapes.js";

interface Todo {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
}

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
  {
    mutator: Mutator.make("todo/rename", Schema.Unknown),
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
  {
    mutator: Mutator.make("todo/remove", Schema.Unknown),
    local: (args: { readonly id: string }, writer) => writer.del("todos", RowId.make(args.id)),
  },
  {
    // Puts a row, then deletes it: the handler's last write is the delete.
    mutator: Mutator.make("todo/flash", Schema.Unknown),
    local: (args: Todo, writer) =>
      writer
        .put("todos", RowId.make(args.id), args)
        .pipe(Effect.andThen(writer.del("todos", RowId.make(args.id)))),
  },
  {
    mutator: Mutator.make("note/set", Schema.Unknown),
    local: (args: { readonly id: string }, writer) =>
      writer.put("notes", RowId.make(args.id), args),
  },
]);

const backendHandlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
  "todo/rename": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
  "todo/remove": (args, writer) => Effect.asVoid(writer.del("todos", RowId.make(idOf(args)))),
  "todo/flash": () => Effect.void,
  "note/set": (args, writer) => Effect.asVoid(writer.put("notes", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const makeEngine = Effect.fn("makeEngine")(function* (): Effect.fn.Return<
  ClientEngineModule.ClientEngine,
  never,
  Scope.Scope
> {
  const server = yield* SyncServer.make.pipe(
    Effect.provideService(Backend, yield* MemoryBackend.make(backendHandlers)),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll, notes: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
  return yield* ClientEngineModule.make({
    clientId: "client-a",
    clientGroupId: ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore, yield* ClientStoreModule.makeMemory),
    Effect.provideServiceEffect(
      ClientTransport,
      makeInMemory(server, ClientGroupId.make("group-a"))
    )
  );
});

const open = Subset.make({ collection: "todos", where: Predicate.eq("done", false) });

const uncovered = (problems: ReadonlyArray<Problems.Any>) =>
  problems.filter((problem) => problem instanceof Problems.UncoveredWrite);

describe("UncoveredWrite", () => {
  it.effect(
    "a put no subscription admits names the mutator, collection and row, not its value",
    () =>
      withProblems((problems) =>
        Effect.gen(function* () {
          const engine = yield* makeEngine();
          yield* engine.mutate("todo/set", { id: "a", title: "secret", done: false });

          const reported = uncovered(problems);
          expect(reported).toEqual([
            new Problems.UncoveredWrite({ mutator: "todo/set", collection: "todos", id: "a" }),
          ]);
          expect(reported[0]?.message).not.toContain("secret");
        }).pipe(Effect.scoped)
      )
  );

  it.effect("is reported once per mutator and collection", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.mutate("todo/set", { id: "a", title: "t", done: false });
        yield* engine.mutate("todo/set", { id: "b", title: "t", done: false });
        yield* engine.mutate("todo/rename", { id: "a", title: "u", done: false });
        yield* engine.mutate("note/set", { id: "n" });

        expect(
          uncovered(problems).map((problem) => [problem.mutator, problem.collection, problem.id])
        ).toEqual([
          ["todo/set", "todos", "a"],
          ["todo/rename", "todos", "a"],
          ["note/set", "notes", "n"],
        ]);
      }).pipe(Effect.scoped)
    )
  );

  it.effect("a subscription that admits the written row covers it", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(open);
        yield* engine.mutate("todo/set", { id: "a", title: "t", done: false });

        expect(uncovered(problems)).toEqual([]);
      }).pipe(Effect.scoped)
    )
  );

  it.effect(
    "a write that moves a row out of every subscription is covered by its prior value",
    () =>
      withProblems((problems) =>
        Effect.gen(function* () {
          const engine = yield* makeEngine();
          yield* engine.subscribe(open);
          yield* engine.mutate("todo/set", { id: "a", title: "t", done: false });
          // Completing the todo takes it out of the open filter: intended, not a vanishing write.
          yield* engine.mutate("todo/set", { id: "a", title: "t", done: true });

          expect(uncovered(problems)).toEqual([]);
        }).pipe(Effect.scoped)
      )
  );

  it.effect("a new row outside every subscription's predicate is reported", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(open);
        yield* engine.mutate("todo/set", { id: "a", title: "t", done: true });

        expect(uncovered(problems).map((problem) => problem.id)).toEqual(["a"]);
      }).pipe(Effect.scoped)
    )
  );

  it.effect("a subscription on another collection does not cover a write", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(Subset.make({ collection: "notes" }));
        yield* engine.mutate("todo/set", { id: "a", title: "t", done: false });

        expect(uncovered(problems).map((problem) => problem.collection)).toEqual(["todos"]);
      }).pipe(Effect.scoped)
    )
  );

  it.effect("deletes never report, nor does a row the handler's last write deleted", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.mutate("todo/remove", { id: "a" });
        yield* engine.mutate("todo/flash", { id: "b", title: "t", done: false });

        expect(uncovered(problems)).toEqual([]);
      }).pipe(Effect.scoped)
    )
  );

  it.effect("a window covers a row past its limit when its predicate admits it", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(
          Subset.make({
            collection: "todos",
            where: Predicate.eq("done", false),
            orderBy: [{ field: "title", direction: "asc" }],
            limit: 1,
          })
        );
        yield* engine.mutate("todo/set", { id: "a", title: "a", done: false });
        yield* engine.mutate("todo/set", { id: "z", title: "z", done: false });

        expect(uncovered(problems)).toEqual([]);
      }).pipe(Effect.scoped)
    )
  );
});
