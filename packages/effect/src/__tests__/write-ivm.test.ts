/**
 * Write-path incremental view maintenance: a `mutate` and a push
 * acknowledgement carry the collections they touch, so an observer of a
 * different collection neither re-emits nor re-materializes. A shared overlay
 * cache means one change costs one replay, not one per observer. Plus the
 * LiveView id index (O(1) absent-id no-op, binary-search locate).
 *
 * Observer fibers drain the changes PubSub asynchronously, so these yield
 * until the observers report, as `incremental.test.ts` does: a later change
 * each observer must report is the sentinel for an earlier one it must not.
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
import * as LiveView from "../LiveView.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { eventually } from "./wait.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const put =
  (collection: string): MemoryBackend.BackendHandler =>
  (args, writer) =>
    Effect.asVoid(writer.put(collection, RowId.make(idOf(args)), args));

const backendHandlers = {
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
  const backend = yield* MemoryBackend.make(backendHandlers);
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

// A client whose `listRows` calls are counted, so a test can prove the overlay
// materializes once (one replay) rather than once per observer.
const makeClient = (handler: ServerHandler, group: string) =>
  Effect.gen(function* () {
    const base = yield* ClientStoreModule.makeMemory;
    const listRowsCount = yield* Ref.make(0);
    const store: ClientStore = {
      ...base,
      listRows: (collection) =>
        Ref.update(listRowsCount, (count) => count + 1).pipe(
          Effect.andThen(base.listRows(collection))
        ),
    };
    const transport = yield* makeInMemory(handler, ClientGroupId.make(group));
    const engine = yield* ClientEngineModule.make({
      clientId: group,
      clientGroupId: ClientGroupId.make(group),
      mutators,
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );

    return { engine, listRowsCount };
  });

const todos = Subset.make({ collection: "todos" });
const users = Subset.make({ collection: "users" });

// Record each emission as the ids the observer saw.
const observeInto = (
  engine: ClientEngineModule.ClientEngine,
  subset: Subset.Subset,
  seen: Ref.Ref<ReadonlyArray<ReadonlyArray<string>>>
) =>
  Effect.forkScoped(
    Stream.runForEach(engine.observe(subset), (rows) =>
      Ref.update(seen, (acc) => [...acc, rows.map((row) => row.id)])
    )
  );

const emissions = Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
const sawId = (id: string) => (seen: ReadonlyArray<ReadonlyArray<string>>) =>
  seen.some((ids) => ids.includes(id));

describe("write-path selective re-evaluation", () => {
  it.effect("a mutate does not re-emit an observer of an untouched collection", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeClient(yield* makeServer(), "w");
      const todosSeen = yield* emissions;
      const usersSeen = yield* emissions;
      yield* observeInto(engine, todos, todosSeen);
      yield* observeInto(engine, users, usersSeen);
      // The initial pages: both observers are subscribed.
      yield* eventually(Ref.get(todosSeen), (seen) => seen.length === 1);
      yield* eventually(Ref.get(usersSeen), (seen) => seen.length === 1);

      yield* engine.mutate("todo/set", { id: "t1", title: "x" });
      yield* eventually(Ref.get(todosSeen), sawId("t1")); // optimistic row appeared

      // The sentinel: a users change the users observer must report, after
      // anything the todos change made it emit.
      yield* engine.mutate("user/set", { id: "u1", name: "a" });
      yield* eventually(Ref.get(usersSeen), sawId("u1"));
      expect(yield* Ref.get(usersSeen)).toEqual([[], ["u1"]]); // no re-emit for todos
      expect(yield* Ref.get(todosSeen)).toEqual([[], ["t1"]]);
    })
  );

  it.effect("a push acknowledgement does not rebuild an observer of an untouched collection", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeClient(yield* makeServer(), "w");
      const todosSeen = yield* emissions;
      const usersSeen = yield* emissions;
      yield* observeInto(engine, todos, todosSeen);
      yield* observeInto(engine, users, usersSeen);
      yield* eventually(Ref.get(todosSeen), (seen) => seen.length === 1);
      yield* eventually(Ref.get(usersSeen), (seen) => seen.length === 1);

      yield* engine.mutate("todo/set", { id: "t1", title: "x" });
      yield* engine.push; // acknowledges + trims the todos mutation
      yield* eventually(Ref.get(todosSeen), sawId("t1")); // todos did move

      yield* engine.mutate("user/set", { id: "u1", name: "a" });
      yield* eventually(Ref.get(usersSeen), sawId("u1"));
      expect(yield* Ref.get(usersSeen)).toEqual([[], ["u1"]]); // untouched by mutate or ack
    })
  );

  it.effect("a mutate on a warm cache patches the overlay in place, with no replay", () =>
    Effect.gen(function* () {
      const { engine, listRowsCount } = yield* makeClient(yield* makeServer(), "w");
      const seen = yield* emissions;
      yield* Effect.forEach(Array.from({ length: 5 }), () => observeInto(engine, todos, seen), {
        concurrency: 1,
      });
      yield* eventually(Ref.get(seen), (all) => all.length === 5); // every initial page
      yield* Ref.set(listRowsCount, 0); // measure only the mutate-triggered work

      yield* engine.mutate("todo/set", { id: "t1", title: "x" });
      yield* eventually(
        Ref.get(seen),
        (all) => all.filter((ids) => ids.includes("t1")).length === 5
      );
      // The tracked writer mutates the already-cached overlay in place
      // instead of invalidating it, so a mutate costs zero further replays
      // regardless of how many observers are watching.
      expect(yield* Ref.get(listRowsCount)).toBe(0);
    })
  );

  it.effect("a mutate on a cold cache replays once, then patches in place after", () =>
    Effect.gen(function* () {
      const { engine, listRowsCount } = yield* makeClient(yield* makeServer(), "w");
      // No observer has materialized yet, so the cache starts cold.
      yield* engine.mutate("todo/set", { id: "t1", title: "x" });
      expect(yield* Ref.get(listRowsCount)).toBe(1); // one fallback replay fills the cache

      yield* Ref.set(listRowsCount, 0);
      yield* engine.mutate("todo/set", { id: "t2", title: "y" });
      expect(yield* Ref.get(listRowsCount)).toBe(0); // now warm: patched in place, no replay
    })
  );
});

const row = (id: string, rank: number): LiveView.Row => ({ id: RowId.make(id), value: { rank } });

const ids = (rows: ReadonlyArray<LiveView.Row>) => rows.map((result) => result.id);

describe("LiveView id index", () => {
  const ranked = Subset.make({
    collection: "items",
    orderBy: [{ field: "rank", direction: "asc" }],
  });

  it("locates and repositions rows via the id index (distinct sort keys)", () => {
    let view = LiveView.make(ranked, [row("a", 1), row("b", 2), row("c", 3)]);
    view = LiveView.put(view, row("b", 5)); // reposition b to the end
    expect(ids(LiveView.result(view))).toEqual(["a", "c", "b"]);
    view = LiveView.del(view, RowId.make("a"));
    expect(ids(LiveView.result(view))).toEqual(["c", "b"]);
    expect(LiveView.del(view, RowId.make("missing"))).toBe(view); // absent id: O(1) no-op, same ref
  });

  it("scans the equal-key run to locate an id on a shared sort key", () => {
    let view = LiveView.make(ranked, [row("a", 1), row("b", 1), row("c", 1)]);
    view = LiveView.del(view, RowId.make("b")); // b ties with a and c on rank 1
    expect(ids(LiveView.result(view)).toSorted()).toEqual(["a", "c"]);
    view = LiveView.put(view, row("a", 1)); // update within the tie run
    expect(ids(LiveView.result(view)).toSorted()).toEqual(["a", "c"]);
  });
});
