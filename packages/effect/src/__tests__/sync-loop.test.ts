/**
 * Sync-loop scheduling: push-on-mutate (per tick or debounced), interval pull as
 * the correctness backstop, and scoped interruption of the scheduling fibres.
 *
 * Every case runs under `it.effect`, so the debounce, the interval and the
 * retry schedules all sleep on the `TestClock` and only move when a test
 * advances it. Nothing here waits on wall-clock time, so a loaded machine
 * cannot make a case time out.
 */
import * as Defined from "../Defined.js";
import { describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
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
import type { Poke } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { TestFailure } from "./test-failure.js";
import { idOf, titleOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

interface Todo {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
}

const setTodo = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (todo: Todo, writer) => writer.put("todos", RowId.make(todo.id), todo),
  },
]);

const backendHandlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const authPolicy = Authorization.policy(
  { todos: Authorization.allowAll },
  { collections: Authorization.filtersUnchecked }
);

const makeServer = Effect.fn("makeServer")(function* (): Effect.fn.Return<
  ServerHandler,
  never,
  Scope.Scope
> {
  const backend = yield* MemoryBackend.make(backendHandlers);
  const cvrStore = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(Authorization.AuthPolicy, authPolicy),
    Effect.provideService(Cvr.CvrStore, cvrStore),
    Effect.provideService(InvalidationBus.InvalidationBus, bus)
  );
});

interface Counters {
  readonly push: Ref.Ref<number>;
  readonly pull: Ref.Ref<number>;
}

// Count only network legs the engine actually makes (push short-circuits an
// empty journal before reaching the transport), and count each one once it
// has completed, so a count the tests wait on means the leg's effects
// (a drained journal, rows in the store) are already visible.
const count = (counter?: Ref.Ref<number>) =>
  counter ? Ref.update(counter, (total) => total + 1) : Effect.void;

const makeClient = (
  handler: ServerHandler,
  name: string,
  syncLoop?: ClientEngineModule.SyncLoopOptions,
  opts?: {
    readonly pokes?: Stream.Stream<Poke>;
    readonly counters?: Counters;
    /** Runs before each push reaches the server, e.g. to hold one in flight. */
    readonly beforePush?: Effect.Effect<void>;
  }
) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    const base = yield* makeInMemory(handler, ClientGroupId.make(`group-${name}`));
    const transport: ClientTransport = {
      push: (request) =>
        (opts?.beforePush ?? Effect.void).pipe(
          Effect.andThen(base.push(request)),
          Effect.tap(() => count(opts?.counters?.push))
        ),
      pull: (request) => base.pull(request).pipe(Effect.tap(() => count(opts?.counters?.pull))),
      pokes: opts?.pokes ?? base.pokes,
      status: base.status,
      statusChanges: base.statusChanges,
    };
    const engine = yield* ClientEngineModule.make({
      clientId: `client-${name}`,
      clientGroupId: ClientGroupId.make(`group-${name}`),
      mutators: setTodo,
      ...Defined.fields({ syncLoop }),
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );

    return { engine, store };
  });

const allTodos = Subset.make({ collection: "todos" });

// Advance the TestClock in `step` increments until the condition holds. Each
// `TestClock.adjust` also yields to the engine's forked fibres, so this both
// lets in-flight work (the connect push+pull, a debounced push) finish and
// fires the timers due by then. Time is virtual: the bound is a number of
// steps, not a wall-clock budget, so machine load cannot exhaust it.
const advanceUntil = <E>(
  condition: Effect.Effect<boolean, E>,
  step: Duration.Input,
  maxSteps = 200
) => {
  const attempt = (taken: number): Effect.Effect<undefined, E> =>
    Effect.gen(function* () {
      if (yield* condition) return undefined;
      if (taken === maxSteps) {
        return yield* Effect.die(
          new TestFailure({ message: `advanceUntil: condition never held in ${maxSteps} steps` })
        );
      }
      yield* TestClock.adjust(step);
      return yield* attempt(taken + 1);
    });
  return attempt(0);
};

// Wait for a condition without moving the clock. Each step is a zero-length
// `TestClock.adjust`, which only yields to the forked fibres, so a leg that
// needs several scheduler turns to finish (its own yields, or forked children)
// is waited on for as long as it takes, while the virtual time stays put. The
// test then asserts the window's edge on the clock, so "not a millisecond
// later" is still checked: a push that starts late never satisfies the
// condition, and the bound fails.
const settle = <E>(condition: Effect.Effect<boolean, E>, maxSteps = 200) =>
  advanceUntil(condition, Duration.millis(0), maxSteps);

const atLeast = (counter: Ref.Ref<number>, total: number) =>
  Effect.map(Ref.get(counter), (current) => current >= total);

describe("sync-loop scheduling", () => {
  it.effect("auto-pushes a mutation with no app-level push call", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      const { engine, store } = yield* makeClient(
        handler,
        "a",
        { pushDebounce: Duration.millis(30) },
        { counters: { push, pull } }
      );
      yield* engine.subscribe(allTodos);
      yield* engine.runSync;
      // Let the initial connect-triggered push+pull (empty journal) settle.
      yield* advanceUntil(atLeast(pull, 1), Duration.millis(1));
      expect(yield* Ref.get(push)).toBe(0);

      yield* engine.mutate("todo/set", { id: "1", title: "auto", done: false });
      // Inside the debounce window nothing has been pushed yet.
      yield* TestClock.adjust(Duration.millis(29));
      expect(yield* Ref.get(push)).toBe(0);
      // The window closes on the next millisecond: the journal drains without
      // an app push, and not a millisecond later.
      yield* TestClock.adjust(Duration.millis(1));
      yield* settle(atLeast(push, 1));
      expect(yield* Ref.get(push)).toBe(1);
      expect(yield* store.pendingMutations).toEqual([]);
    })
  );

  // A mutation journaled at any point after `runSync` is auto-pushed.
  // The connect leg's push reads the journal once; the debounce fibre must
  // already be subscribed to the push trigger by the time a later mutation
  // signals it, or the trigger is lost and the mutation sits in the journal.
  // `Client.make` forks `runSync`, so each case runs both forked and awaited,
  // with the mutation journaled after every number of scheduler turns from
  // "before the loop's fibres have run" to "long after they settled". On the
  // TestClock the debounce only elapses when the case advances it, so a
  // missed trigger fails deterministically instead of after a live timeout.
  Array.forEach([true, false], (forked) => {
    Array.forEach(Array.range(0, 8), (turns) => {
      it.effect(
        `auto-pushes a mutation journaled ${turns} turn${turns === 1 ? "" : "s"} after ${forked ? "forking" : "running"} runSync`,
        () =>
          Effect.gen(function* () {
            const handler = yield* makeServer();
            const push = yield* Ref.make(0);
            const pull = yield* Ref.make(0);
            const { engine, store } = yield* makeClient(
              handler,
              "a",
              { pushDebounce: Duration.millis(30) },
              { counters: { push, pull } }
            );
            if (forked) yield* Effect.forkScoped(engine.runSync.pipe(Effect.orDie));
            else yield* engine.runSync;
            yield* Effect.replicateEffect(Effect.yieldNow, turns, { discard: true });

            yield* engine.mutate("todo/set", { id: "1", title: "late", done: false });
            // Whichever leg takes it (the connect push, or the debounced push
            // the mutation triggered), the journal drains once the window has
            // elapsed.
            yield* TestClock.adjust(Duration.millis(30));
            yield* settle(atLeast(push, 1));
            expect(yield* store.pendingMutations).toEqual([]);
            expect(yield* Ref.get(push)).toBe(1);
          })
      );
    });
  });

  it.effect("by default pushes a mutation at the end of its tick, without the clock moving", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      // No `syncLoop` options at all — the documented default.
      const { engine, store } = yield* makeClient(handler, "a", undefined, {
        counters: { push, pull },
      });
      yield* engine.subscribe(allTodos);
      yield* engine.runSync;
      yield* advanceUntil(atLeast(pull, 1), Duration.millis(1));
      expect(yield* Ref.get(push)).toBe(0);

      yield* engine.mutate("todo/set", { id: "1", title: "a", done: false });
      yield* settle(atLeast(push, 1));
      expect(yield* store.pendingMutations).toEqual([]);
      expect(yield* Ref.get(push)).toBe(1);
    })
  );

  it.effect("by default sends the mutations journaled in one tick as one push", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      const { engine, store } = yield* makeClient(handler, "a", undefined, {
        counters: { push, pull },
      });
      yield* engine.subscribe(allTodos);
      yield* engine.runSync;
      yield* advanceUntil(atLeast(pull, 1), Duration.millis(1));

      yield* Effect.forEach(
        ["1", "2", "3"],
        (id) => engine.mutate("todo/set", { id, title: id, done: false }),
        { concurrency: "unbounded", discard: true }
      );
      yield* settle(atLeast(push, 1));
      // A few more turns: a second push would have started by now.
      yield* Effect.replicateEffect(TestClock.adjust(Duration.zero), 20, { discard: true });
      expect(yield* Ref.get(push)).toBe(1);
      expect(yield* store.pendingMutations).toEqual([]);
    })
  );

  it.effect("by default batches what is journaled during a push into the next one", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      const started = yield* Ref.make(0);
      const release = yield* Deferred.make<void>();
      // The first push waits for `release`; later ones go straight through.
      const beforePush = Ref.getAndUpdate(started, (total) => total + 1).pipe(
        Effect.flatMap((total) => (total === 0 ? Deferred.await(release) : Effect.void))
      );
      const { engine, store } = yield* makeClient(handler, "a", undefined, {
        counters: { push, pull },
        beforePush,
      });
      yield* engine.subscribe(allTodos);
      yield* engine.runSync;
      yield* advanceUntil(atLeast(pull, 1), Duration.millis(1));

      yield* engine.mutate("todo/set", { id: "1", title: "first", done: false });
      yield* settle(atLeast(started, 1));
      // Journaled while the first push is in flight, across several ticks.
      yield* engine.mutate("todo/set", { id: "2", title: "b", done: false });
      yield* TestClock.adjust(Duration.zero);
      yield* engine.mutate("todo/set", { id: "3", title: "c", done: false });
      yield* TestClock.adjust(Duration.zero);
      expect(yield* Ref.get(started)).toBe(1);

      yield* Deferred.succeed(release, undefined);
      yield* settle(atLeast(push, 2));
      yield* Effect.replicateEffect(TestClock.adjust(Duration.zero), 20, { discard: true });
      expect(yield* Ref.get(push)).toBe(2);
      expect(yield* store.pendingMutations).toEqual([]);
    })
  );

  it.effect("never auto-pushes with `pushDebounce: false`", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      const { engine, store } = yield* makeClient(
        handler,
        "a",
        { pushDebounce: false },
        { counters: { push, pull } }
      );
      yield* engine.subscribe(allTodos);
      yield* engine.runSync;
      // Let the initial connect-triggered push+pull (empty journal) settle;
      // the transport is connected throughout (in-memory transport default).
      yield* advanceUntil(atLeast(pull, 1), Duration.millis(1));

      yield* engine.mutate("todo/set", { id: "1", title: "a", done: false });
      yield* engine.mutate("todo/set", { id: "2", title: "b", done: false });
      // Comfortably longer than any debounce window used elsewhere in this
      // suite (30-150ms): with auto-push off, nothing pushes.
      yield* TestClock.adjust(Duration.millis(1000));

      expect(yield* Ref.get(push)).toBe(0);
      expect(yield* store.pendingMutations).toHaveLength(2);
    })
  );

  it.effect("coalesces a burst of mutations into a single push", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      const { engine, store } = yield* makeClient(
        handler,
        "a",
        { pushDebounce: Duration.millis(150) },
        { counters: { push, pull } }
      );
      yield* engine.subscribe(allTodos);
      yield* engine.runSync;
      yield* advanceUntil(atLeast(pull, 1), Duration.millis(1));

      yield* engine.mutate("todo/set", { id: "1", title: "a", done: false });
      yield* engine.mutate("todo/set", { id: "2", title: "b", done: false });
      yield* engine.mutate("todo/set", { id: "3", title: "c", done: false });
      // Up to the last instant of the window nothing has been pushed yet.
      yield* TestClock.adjust(Duration.millis(149));
      expect(yield* Ref.get(push)).toBe(0);
      expect(yield* store.pendingMutations).toHaveLength(3);
      // The window closes on the next millisecond: exactly one push drains all
      // three, and not a millisecond later.
      yield* TestClock.adjust(Duration.millis(1));
      yield* settle(atLeast(push, 1));
      expect(yield* Ref.get(push)).toBe(1);
      expect(yield* store.pendingMutations).toEqual([]);
    })
  );

  it.effect("converges on remote changes over interval pull alone (no pokes)", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      const firstClient = yield* makeClient(handler, "a");
      const secondClient = yield* makeClient(
        handler,
        "b",
        { pullInterval: Duration.millis(25) },
        { pokes: Stream.empty, counters: { push, pull } }
      );
      yield* firstClient.engine.subscribe(allTodos);
      yield* secondClient.engine.subscribe(allTodos);
      yield* secondClient.engine.runSync;
      // The connect pull and the interval's first pull settle.
      yield* advanceUntil(atLeast(pull, 2), Duration.millis(1));

      // A commits a write; B receives no pokes, so only its interval pull can
      // converge it.
      yield* firstClient.engine.mutate("todo/set", { id: "x", title: "remote", done: false });
      yield* firstClient.engine.push;

      const titles = Effect.map(secondClient.engine.query(allTodos), (rows) =>
        rows.map((row) => titleOf(row.value))
      );
      yield* advanceUntil(
        Effect.map(titles, (seen) => Array.isReadonlyArrayNonEmpty(seen)),
        Duration.millis(25)
      );
      expect(yield* titles).toEqual(["remote"]);
    })
  );

  it.effect("interrupts scheduling fibres when the engine scope closes", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      const push = yield* Ref.make(0);
      const pull = yield* Ref.make(0);
      const scope = yield* Scope.make();
      const { engine } = yield* makeClient(
        handler,
        "a",
        { pullInterval: Duration.millis(20) },
        { counters: { push, pull } }
      );
      yield* engine.subscribe(allTodos);
      // Fork the loop into a scope we control, not the test's.
      yield* engine.runSync.pipe(Effect.provideService(Scope.Scope, scope));

      // The interval fires repeatedly: the connect pull plus at least three
      // interval pulls.
      yield* advanceUntil(atLeast(pull, 4), Duration.millis(20));

      yield* Scope.close(scope, Exit.void);
      // Read the count once the scope has closed, so a pull completing while
      // the fibres are being interrupted is already in it.
      const before = yield* Ref.get(pull);
      expect(before).toBeGreaterThanOrEqual(4);
      // Ten more intervals of virtual time: no further pulls after the scope
      // closed, because the fibre was interrupted.
      yield* Effect.replicateEffect(TestClock.adjust(Duration.millis(20)), 10, { discard: true });
      expect(yield* Ref.get(pull)).toBe(before);
    })
  );
});

// The reasons the installed `ErrorReporter` was handed, in order.
const reported: Array<string> = [];
const reporter = ErrorReporter.make(({ error }) => {
  reported.push(error.message);
});

layer(ErrorReporter.layer([reporter]))("sync-loop failure reporting", (reporting) => {
  reporting.effect("reports a sync-loop leg that dies, with its cause", () => {
    const lines: Array<{
      readonly level: string;
      readonly message: string;
      readonly cause: string;
    }> = [];
    const collector = Logger.make((options) => {
      lines.push({
        level: options.logLevel,
        message: String(options.message),
        cause: Cause.pretty(options.cause),
      });
    });
    return Effect.gen(function* () {
      const handler = yield* makeServer();
      const { engine } = yield* makeClient(handler, "a", undefined, {
        pokes: Stream.die(new TestFailure({ message: "the poke stream broke" })),
      });
      yield* engine.runSync;
      yield* settle(Effect.sync(() => Array.isReadonlyArrayNonEmpty(reported)));
      const stopped = lines.filter(
        (line) => line.level === "Error" && line.message.includes("poke leg stopped")
      );
      expect(stopped).toHaveLength(1);
      expect(stopped[0]?.cause).toContain("the poke stream broke");
      expect(reported).toEqual(["the poke stream broke"]);
    }).pipe(Effect.withLogger(collector));
  });
});
