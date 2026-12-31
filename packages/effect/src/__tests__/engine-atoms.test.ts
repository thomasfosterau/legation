/**
 * The Atom surface against a real engine over an in-process server: the
 * engine outlives its atoms' mounts, overlapping mutations all complete, and
 * live queries follow local writes and pulls.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { AsyncResult, AtomRegistry, type Atom } from "effect/reactivity";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import { ClientEngine } from "../ClientEngine.js";
import { layerMemory } from "../ClientStore.js";
import * as EngineAtoms from "../EngineAtoms.js";
import { MutationRejected } from "../Errors.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Query from "../Query.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncRoom from "../SyncRoom.js";
import { layerInMemory } from "../Transport.js";
import { idOf, titleOf } from "./shapes.js";
import { TestFailure } from "./test-failure.js";

interface Todo {
  readonly id: string;
  readonly title: string;
}

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
  {
    mutator: Mutator.make("todo/reject", Schema.Unknown),
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);

const handlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
  "todo/reject": () => Effect.fail(new MutationRejected({ reason: "not allowed" })),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const allTodos = Subset.make({ collection: "todos" });

class SetTodo extends Mutator.Service<SetTodo>()("todo/set", {
  args: { id: Schema.String, title: Schema.String },
}) {}

class TodosTitled extends Query.Service<TodosTitled>()("todos/Titled", {
  args: { title: Schema.String },
  read: ({ title }) => ({ collection: "todos", where: { title } }),
}) {}

/** One in-process server; each call to `client` is another client group on it. */
const makeServer = Effect.fn("makeServer")(function* () {
  const handler = yield* Layer.build(
    SyncRoom.layer.pipe(
      Layer.provide(Layer.effect(Backend)(MemoryBackend.make(handlers))),
      Layer.provide(
        Layer.succeed(Authorization.AuthPolicy)(
          Authorization.policy(
            { todos: Authorization.allowAll },
            { collections: Authorization.filtersUnchecked }
          )
        )
      )
    )
  );

  const client = (id: string) =>
    ClientEngineModule.layer({
      clientId: id,
      clientGroupId: ClientGroupId.make(`group-${id}`),
      mutators,
    }).pipe(
      Layer.provide(layerInMemory(ClientGroupId.make(`group-${id}`))),
      Layer.provide(layerMemory),
      Layer.provide(Layer.succeedContext(handler))
    );
  return { client };
});

/** Count how often a layer is built and released. */
const counted = <A, E, R>(layer: Layer.Layer<A, E, R>) => {
  const counts = { builds: 0, releases: 0 };
  const counting = Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.sync(() => {
        counts.builds += 1;
      }),
      () =>
        Effect.sync(() => {
          counts.releases += 1;
        })
    )
  );
  return { counts, layer: Layer.merge(layer, counting) };
};

/** A registry disposed when the test's scope closes. */
const makeRegistry = Effect.acquireRelease(
  Effect.sync(() => AtomRegistry.make()),
  (registry) => Effect.sync(() => registry.dispose())
);

const mounted = (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) =>
  Effect.acquireRelease(
    Effect.sync(() => registry.mount(atom)),
    (unmount) => Effect.sync(unmount)
  );

/** Poll `read` on real timers until `until` holds. */
const eventually = <A>(read: () => A, until: (value: A) => boolean): Effect.Effect<A> => {
  const poll = (remaining: number): Effect.Effect<A> =>
    Effect.suspend(() => {
      const value = read();
      if (until(value)) return Effect.succeed(value);
      if (remaining <= 1) {
        return Effect.die(new TestFailure({ message: "eventually: condition never held" }));
      }
      return Effect.andThen(Effect.sleep("5 millis"), poll(remaining - 1));
    });
  return poll(200);
};

/** A stream atom stays `waiting` while its stream runs, so any success counts. */
const emitted = <A, E>(result: AsyncResult.AsyncResult<A, E>) => AsyncResult.isSuccess(result);

/** A function atom has settled once it is a success that is no longer waiting. */
const settled = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  AsyncResult.isSuccess(result) && !result.waiting;

describe("EngineAtoms", () => {
  it.live("remounting reuses the engine; disposing the registry releases it", () =>
    Effect.gen(function* () {
      const { client } = yield* makeServer();
      const { counts, layer } = counted(client("a"));
      const atoms = EngineAtoms.fromLayer(layer);
      const registry = AtomRegistry.make();
      const live = atoms.liveQuery(allTodos);

      const unmount = registry.mount(live);
      yield* eventually(() => registry.get(live), emitted);
      unmount();
      // Let any teardown the unmount scheduled run before remounting.
      yield* Effect.sleep("20 millis");

      const remount = registry.mount(live);
      yield* eventually(() => registry.get(live), emitted);
      expect(counts).toEqual({ builds: 1, releases: 0 });

      remount();
      registry.dispose();
      yield* eventually(
        () => counts.releases,
        (releases) => releases > 0
      );
      expect(counts).toEqual({ builds: 1, releases: 1 });
    })
  );

  it.live("overlapping writes to the shared mutation atom all complete", () =>
    Effect.gen(function* () {
      const { client } = yield* makeServer();
      const calls = { started: 0, finished: 0, interrupted: 0 };
      // The real engine with a slow `mutate`, so the second write lands while
      // the first is still running.
      const slow = Layer.effect(ClientEngine)(
        Effect.map(ClientEngine, (engine) => ({
          ...engine,
          mutate: (mutator: string, args: unknown) =>
            Effect.sync(() => {
              calls.started += 1;
            }).pipe(
              Effect.andThen(Effect.sleep("20 millis")),
              Effect.andThen(engine.mutate(mutator, args)),
              Effect.tap(() =>
                Effect.sync(() => {
                  calls.finished += 1;
                })
              ),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  calls.interrupted += 1;
                })
              )
            ),
        }))
      ).pipe(Layer.provide(client("a")));
      const atoms = EngineAtoms.fromLayer(slow);
      const registry = yield* makeRegistry;
      yield* mounted(registry, atoms.mutation);
      const pending = atoms.mutationsFor("todo/set");
      yield* mounted(registry, pending);

      registry.set(atoms.mutation, { mutator: "todo/set", args: { id: "1", title: "one" } });
      registry.set(atoms.mutation, { mutator: "todo/set", args: { id: "2", title: "two" } });

      yield* eventually(() => registry.get(atoms.mutation), settled);
      expect(calls).toEqual({ started: 2, finished: 2, interrupted: 0 });
      const states = yield* eventually(
        () => registry.get(pending),
        (result) => AsyncResult.isSuccess(result) && result.value.length === 2
      );
      expect(AsyncResult.isSuccess(states)).toBe(true);
    })
  );

  it.live("each mutationWithAckFor caller gets its own outcome", () =>
    Effect.gen(function* () {
      const { client } = yield* makeServer();
      const atoms = EngineAtoms.fromLayer(client("a"));
      const registry = yield* makeRegistry;
      const first = atoms.mutationWithAckFor("first");
      const second = atoms.mutationWithAckFor("second");
      expect(atoms.mutationWithAckFor("first")).toBe(first);
      yield* mounted(registry, first);
      yield* mounted(registry, second);

      registry.set(first, { mutator: "todo/set", args: { id: "1", title: "ok" } });
      registry.set(second, { mutator: "todo/reject", args: { id: "2", title: "no" } });

      // The outcomes settle only once the journal is pushed.
      const engine = yield* AtomRegistry.getResult(registry, atoms.runtime.atom(ClientEngine));
      const journaled = atoms.mutationsFor("todo/reject");
      yield* mounted(registry, journaled);
      yield* eventually(
        () => registry.get(journaled),
        (result) => AsyncResult.isSuccess(result) && result.value.length === 1
      );
      yield* engine.push;

      const outcomes = yield* Effect.all(
        [
          AtomRegistry.getResult(registry, first, { suspendOnWaiting: true }),
          AtomRegistry.getResult(registry, second, { suspendOnWaiting: true }),
        ],
        { concurrency: "unbounded" }
      );
      expect(outcomes).toEqual([{ _tag: "applied" }, { _tag: "rejected", reason: "not allowed" }]);
    })
  );

  it.live("a live query follows a local write and a pull", () =>
    Effect.gen(function* () {
      const { client } = yield* makeServer();
      const atoms = EngineAtoms.fromLayer(client("a"));
      const other = EngineAtoms.fromLayer(client("b"));
      const registry = yield* makeRegistry;
      const live = atoms.liveQuery(allTodos);
      yield* mounted(registry, live);
      yield* mounted(registry, atoms.mutation);
      yield* mounted(registry, other.mutation);
      const titles = (count: number) =>
        Effect.map(
          eventually(
            () => registry.get(live),
            (result) => AsyncResult.isSuccess(result) && result.value.length === count
          ),
          (result) =>
            AsyncResult.isSuccess(result) ? result.value.map((row) => titleOf(row.value)) : []
        );

      const engine = yield* AtomRegistry.getResult(registry, atoms.runtime.atom(ClientEngine));
      yield* engine.subscribe(allTodos);
      yield* titles(0);

      registry.set(atoms.mutation, { mutator: "todo/set", args: { id: "1", title: "local" } });
      expect(yield* titles(1)).toEqual(["local"]);

      // Another client writes through the server; a pull brings it in.
      const otherEngine = yield* AtomRegistry.getResult(registry, other.runtime.atom(ClientEngine));
      registry.set(other.mutation, { mutator: "todo/set", args: { id: "2", title: "remote" } });
      yield* eventually(() => registry.get(other.mutation), settled);
      yield* otherEngine.push;
      yield* engine.pull;
      expect((yield* titles(2)).toSorted()).toEqual(["local", "remote"]);
    })
  );

  it.live("a read class's atom follows an issued mutation written to the mutation atom", () =>
    Effect.gen(function* () {
      const { client } = yield* makeServer();
      const atoms = EngineAtoms.fromLayer(client("classes"));
      const registry = AtomRegistry.make();
      const titled = atoms.query(TodosTitled, { title: "classy" });
      // The same class and args share one Atom.
      expect(atoms.query(TodosTitled, { title: "classy" })).toBe(titled);
      const unmount = registry.mount(titled);
      registry.set(atoms.mutation, SetTodo.make({ id: "1", title: "classy" }));
      const rows = yield* eventually(
        () => registry.get(titled),
        (result) => AsyncResult.isSuccess(result) && result.value.length === 1
      );
      expect(AsyncResult.isSuccess(rows) && rows.value.map((row) => row.id)).toEqual(["1"]);
      unmount();
      registry.dispose();
    })
  );
});
