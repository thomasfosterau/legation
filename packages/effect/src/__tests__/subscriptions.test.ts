/**
 * Subscriptions tests: reference-counted acquire/release with a TTL grace
 * period, and preload (pinned for the session). Time is driven by TestClock so
 * the grace expiry is deterministic; "dropped" is observed behaviorally — once
 * unsubscribed, the next pull removes the rows from the mirror.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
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
import * as Subscriptions from "../Subscriptions.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

interface Todo {
  readonly id: string;
  readonly title: string;
}

const setTodo = Mutator.make("todo/set", Schema.Unknown);
const mutators = Mutator.registry([
  {
    mutator: setTodo,
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);
const handlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const makeServer = Effect.fn("makeServer")(function* (): Effect.fn.Return<
  ServerHandler,
  never,
  import("effect").Scope.Scope
> {
  const backend = yield* MemoryBackend.make(handlers);
  const cvrStore = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvrStore),
    Effect.provideService(InvalidationBus.InvalidationBus, bus)
  );
});

const makeClient = (handler: ServerHandler) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    const transport = yield* makeInMemory(handler, ClientGroupId.make("group-1"));
    return yield* ClientEngineModule.make({
      clientId: "client-1",
      clientGroupId: ClientGroupId.make("group-1"),
      mutators,
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );
  });

const allTodos = Subset.make({ collection: "todos" });
const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);

const setup = Effect.fn("setup")(function* () {
  const engine = yield* makeClient(yield* makeServer());
  yield* engine.mutate("todo/set", { id: "1", title: "a" });
  yield* engine.push;
  const subs = yield* Subscriptions.make(engine, { ttl: Duration.minutes(5) });

  return { engine, subs };
});

describe("Subscriptions", () => {
  it.effect("drops a released subscription after the TTL grace", () =>
    Effect.gen(function* () {
      const { engine, subs } = yield* setup();
      // With nothing subscribed the engine would go on pulling for what it was last pulled for.
      yield* subs.acquire(
        Subset.make({ collection: "todos", where: Predicate.eq("title", "still read") })
      );

      const handle = yield* subs.acquire(allTodos);
      yield* engine.pull;
      expect(ids(yield* engine.query(allTodos))).toEqual(["1"]);

      yield* handle.release;
      yield* engine.pull;
      // Still within the grace window — rows retained.
      expect(ids(yield* engine.query(allTodos))).toEqual(["1"]);

      yield* TestClock.adjust(Duration.minutes(5));
      yield* engine.pull;
      // Grace elapsed: unsubscribed, so the next pull removed the rows.
      expect(ids(yield* engine.query(allTodos))).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.effect("re-acquiring within the grace window cancels the drop", () =>
    Effect.gen(function* () {
      const { engine, subs } = yield* setup();

      const first = yield* subs.acquire(allTodos);
      yield* engine.pull;
      yield* first.release;
      // Re-acquire before the grace elapses.
      yield* subs.acquire(allTodos);

      yield* TestClock.adjust(Duration.minutes(10));
      yield* engine.pull;
      expect(ids(yield* engine.query(allTodos))).toEqual(["1"]);
    }).pipe(Effect.scoped)
  );

  it.effect("preload pins a subscription for the session", () =>
    Effect.gen(function* () {
      const { engine, subs } = yield* setup();

      yield* subs.preload(allTodos);
      yield* engine.pull;
      yield* TestClock.adjust(Duration.minutes(30));
      yield* engine.pull;
      expect(ids(yield* engine.query(allTodos))).toEqual(["1"]);
    }).pipe(Effect.scoped)
  );
});

describe("Subscriptions.counted", () => {
  it.effect(
    "holds a window until its last registration releases; unknown windows pass through",
    () =>
      Effect.gen(function* () {
        const { engine } = yield* setup();
        const counted = Subscriptions.counted(engine);
        const hashes = () =>
          Effect.map(engine.activeSubscriptions, (subs) => subs.map(Subset.hash));

        // Two holds through the facade: the engine hears one subscribe.
        yield* counted.subscribe(allTodos);
        yield* counted.subscribe(allTodos);
        expect(yield* hashes()).toEqual([Subset.hash(allTodos)]);
        // The first release keeps it; the second drops it.
        yield* counted.unsubscribe(allTodos);
        expect(yield* hashes()).toEqual([Subset.hash(allTodos)]);
        yield* counted.unsubscribe(allTodos);
        expect(yield* hashes()).toEqual([]);

        // A window registered on the engine directly is released as before.
        yield* engine.subscribe(allTodos);
        yield* counted.unsubscribe(allTodos);
        expect(yield* hashes()).toEqual([]);

        // Counting a counted engine returns it: one voice per engine, however
        // many fronts wrap it.
        expect(Subscriptions.counted(counted)).toBe(counted);
      }).pipe(Effect.scoped)
  );
});
