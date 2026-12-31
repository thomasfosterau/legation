/**
 * Selective live-query re-evaluation: a change event names the collections it
 * touched, so an observer of one collection does not re-evaluate when a
 * different collection changes. A read-only client (empty journal) pulls
 * collection-scoped changes; we count emissions per query.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { idOf } from "./shapes.js";
import { eventually } from "./wait.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const put =
  (collection: string): MemoryBackend.BackendHandler =>
  (args, writer) =>
    Effect.asVoid(writer.put(collection, RowId.make(idOf(args)), args));

const handlers = {
  "todo/set": put("todos"),
  "user/set": put("users"),
} satisfies Record<string, MemoryBackend.BackendHandler>;
const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (value: { id: string }, localWriter) =>
      localWriter.put("todos", RowId.make(value.id), value),
  },
  {
    mutator: Mutator.make("user/set", Schema.Unknown),
    local: (value: { id: string }, localWriter) =>
      localWriter.put("users", RowId.make(value.id), value),
  },
]);

const makeServer = Effect.fn("makeServer")(function* () {
  const backend = yield* MemoryBackend.make(handlers);
  const cvrStore = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll, users: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvrStore),
    Effect.provideService(InvalidationBus.InvalidationBus, bus)
  );
});

const makeClient = (handler: ServerHandler, group: string) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    const transport = yield* makeInMemory(handler, ClientGroupId.make(group));
    return yield* ClientEngineModule.make({
      clientId: group,
      clientGroupId: ClientGroupId.make(group),
      mutators,
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );
  });

const todos = Subset.make({ collection: "todos" });
const users = Subset.make({ collection: "users" });

const page = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);

describe("selective live-query re-evaluation", () => {
  // Each observer's emissions are recorded as the ids it saw. An observer
  // handles changes in order, so once it reports a later change, any
  // emission an earlier change caused has already been recorded.
  it.effect(
    "re-evaluates a query only when its collection changes",
    () =>
      Effect.gen(function* () {
        const handler = yield* makeServer();
        const writer = yield* makeClient(handler, "writer");
        const reader = yield* makeClient(handler, "reader");

        yield* writer.mutate("user/set", { id: "u1", name: "a" });
        yield* writer.mutate("todo/set", { id: "t1", title: "x" });
        yield* writer.push;
        yield* reader.subscribe(todos);
        yield* reader.subscribe(users);
        yield* reader.pull;

        const todosSeen = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
        const usersSeen = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(reader.observe(todos), (rows) =>
            Ref.update(todosSeen, (acc) => [...acc, page(rows)])
          )
        );
        yield* Effect.forkScoped(
          Stream.runForEach(reader.observe(users), (rows) =>
            Ref.update(usersSeen, (acc) => [...acc, page(rows)])
          )
        );
        // The initial emissions: both observers are subscribed.
        yield* eventually(Ref.get(todosSeen), (seen) => seen.length === 1);
        yield* eventually(Ref.get(usersSeen), (seen) => seen.length === 1);

        // A todos-only change: the reader's pull patches only `todos`.
        yield* writer.mutate("todo/set", { id: "t2", title: "y" });
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(Ref.get(todosSeen), (seen) => seen.length === 2);

        // A users-only change re-evaluates the users query. It is also the
        // sentinel for the todos change: had that re-evaluated users, its
        // emission would come before this one.
        yield* writer.mutate("user/set", { id: "u2", name: "b" });
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(Ref.get(usersSeen), (seen) => seen.some((ids) => ids.includes("u2")));
        expect(yield* Ref.get(usersSeen)).toEqual([["u1"], ["u1", "u2"]]);

        // A last todos change is the sentinel for the users change.
        yield* writer.mutate("todo/set", { id: "t3", title: "z" });
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(Ref.get(todosSeen), (seen) => seen.some((ids) => ids.includes("t3")));
        expect(yield* Ref.get(todosSeen)).toEqual([["t1"], ["t1", "t2"], ["t1", "t2", "t3"]]);
      }),
    10000
  );

  it.effect(
    "maintains a paginated live query incrementally",
    () =>
      Effect.gen(function* () {
        const top2 = Subset.make({
          collection: "todos",
          orderBy: [{ field: "rank", direction: "asc" }],
          limit: 2,
        });

        const handler = yield* makeServer();
        const writer = yield* makeClient(handler, "writer");
        const reader = yield* makeClient(handler, "reader");

        yield* writer.mutate("todo/set", { id: "t1", rank: 1 });
        yield* writer.mutate("todo/set", { id: "t3", rank: 3 });
        yield* writer.push;
        yield* reader.subscribe(top2);
        yield* reader.pull;

        const pages = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(reader.observe(top2), (rows) =>
            Ref.update(pages, (acc) => [...acc, page(rows)])
          )
        );
        yield* eventually(Ref.get(pages), (seen) => seen.length === 1);

        // A row that sorts into the page pushes the last visible row out.
        yield* writer.mutate("todo/set", { id: "t2", rank: 2 });
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(Ref.get(pages), (seen) => seen.length === 2);

        // A row beyond the limit does not move the page → no re-emit. The
        // sentinel, a row at the head, must be the very next page.
        yield* writer.mutate("todo/set", { id: "t4", rank: 4 });
        yield* writer.push;
        yield* reader.pull;
        yield* writer.mutate("todo/set", { id: "t0", rank: 0 });
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(Ref.get(pages), (seen) => seen.length >= 3);

        expect(yield* Ref.get(pages)).toEqual([
          ["t1", "t3"],
          ["t1", "t2"],
          ["t0", "t1"],
        ]);
      }),
    10000
  );
});
