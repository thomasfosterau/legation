/**
 * ReplicaReactivity: the replica's revealed changes reach `effect/reactivity`,
 * so a query keyed on a row re-runs when a mutation or a pull changes it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import * as ReplicaReactivity from "../ReplicaReactivity.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory } from "../Transport.js";
import { idOf } from "./shapes.js";

const setTodo = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (todo: { readonly id: string }, writer) =>
      writer.put("todos", RowId.make(todo.id), todo),
  },
]);

const setup = Effect.fn("setup")(function* () {
  const backend = yield* MemoryBackend.make({
    "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
  });
  const handler = yield* SyncServer.make.pipe(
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

  const client = (name: string) =>
    Effect.gen(function* () {
      const store = yield* ClientStoreModule.makeMemory;
      const transport = yield* makeInMemory(handler, ClientGroupId.make(`group-${name}`));
      return yield* ClientEngineModule.make({
        clientId: `client-${name}`,
        clientGroupId: ClientGroupId.make(`group-${name}`),
        mutators: setTodo,
      }).pipe(
        Effect.provideService(ClientStore, store),
        Effect.provideService(ClientTransport, transport)
      );
    });
  return { backend, client };
});

/** Yield to forked fibres without moving the clock. */
const yieldTurns = Effect.forEach(Array.from({ length: 10 }), () => TestClock.adjust(0), {
  concurrency: 1,
  discard: true,
});

/** A query keyed on `keys` that counts its runs; the first run happens at once. */
const counted = (keys: Record<string, ReadonlyArray<string>>) =>
  Effect.gen(function* () {
    const runs = yield* Ref.make(0);
    const results = yield* Reactivity.query(
      Ref.updateAndGet(runs, (count) => count + 1),
      keys
    );
    yield* Queue.take(results);

    return runs;
  });

const allTodos = Subset.make({ collection: "todos" });

describe("ReplicaReactivity", () => {
  it.effect("a mutation re-runs a query keyed on its row", () =>
    Effect.gen(function* () {
      const { client } = yield* setup();
      const engine = yield* client("a");
      yield* engine.subscribe(allTodos);
      yield* ReplicaReactivity.publish(engine);
      const row = yield* counted({ todos: ["1"] });
      const other = yield* counted({ notes: ["1"] });
      yield* engine.mutate("todo/set", { id: "1" });
      yield* yieldTurns;
      expect(yield* Ref.get(row)).toBe(2);
      expect(yield* Ref.get(other)).toBe(1);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make))
  );

  it.effect("a pull that changes a row re-runs a query keyed on it", () =>
    Effect.gen(function* () {
      const { client } = yield* setup();
      const writer = yield* client("writer");
      const reader = yield* client("reader");
      yield* writer.subscribe(allTodos);
      yield* reader.subscribe(allTodos);
      yield* reader.pull;
      yield* ReplicaReactivity.publish(reader);
      const row = yield* counted({ todos: ["1"] });
      yield* writer.mutate("todo/set", { id: "1" });
      yield* writer.push;
      yield* reader.pull;
      yield* yieldTurns;
      expect(yield* Ref.get(row)).toBe(2);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make))
  );

  it.effect("a pull touching many rows publishes once", () =>
    Effect.gen(function* () {
      const { client } = yield* setup();
      const writer = yield* client("writer");
      const reader = yield* client("reader");
      yield* writer.subscribe(allTodos);
      yield* reader.subscribe(allTodos);
      yield* reader.pull;
      const published = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const reactivity = yield* Reactivity.make;
      const recording: Reactivity.Reactivity = {
        ...reactivity,
        invalidate: (keys) =>
          Ref.update(published, (all) => [...all, keys]).pipe(
            Effect.andThen(reactivity.invalidate(keys))
          ),
      };
      yield* ReplicaReactivity.publish(reader).pipe(
        Effect.provideService(Reactivity.Reactivity, recording)
      );
      yield* Effect.forEach(["1", "2", "3", "4", "5"], (id) => writer.mutate("todo/set", { id }), {
        concurrency: 1,
        discard: true,
      });
      yield* writer.push;
      yield* reader.pull;
      yield* yieldTurns;
      const all = yield* Ref.get(published);
      expect(all).toHaveLength(1);
      expect(all[0]).toEqual({ todos: ["1", "2", "3", "4", "5"] });
    })
  );

  it.effect("the layer publishes the context engine's changes", () =>
    Effect.gen(function* () {
      const { client } = yield* setup();
      const engine = yield* client("a");
      yield* engine.subscribe(allTodos);
      const context = yield* Layer.build(
        ReplicaReactivity.layer.pipe(
          Layer.provideMerge(Reactivity.layer),
          Layer.provide(Layer.succeed(ClientEngineModule.ClientEngine, engine))
        )
      );
      yield* Effect.gen(function* () {
        const row = yield* counted({ todos: ["1"] });
        yield* engine.mutate("todo/set", { id: "1" });
        yield* yieldTurns;
        expect(yield* Ref.get(row)).toBe(2);
      }).pipe(Effect.provideContext(context));
    })
  );

  it("keysOf keys rows by collection and names a rebuilt collection with no ids", () => {
    expect(
      ReplicaReactivity.keysOf({
        collections: ["todos", "notes"],
        rows: [{ collection: "todos", id: RowId.make("1") }],
      })
    ).toEqual({ todos: ["1"], notes: [] });
    expect(ReplicaReactivity.keysOf({ rows: [] }, ["todos"])).toEqual({ todos: [] });
  });
});
