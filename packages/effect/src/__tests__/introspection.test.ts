/**
 * Introspection: `EngineIntrospection` reflects engine + store state
 * (subscriptions, journal, cookie, collections), the unified `engineEvents`
 * stream emits the sync lifecycle in order, `mutationEvents` stays a
 * subset of it, the server introspection lists active groups/subsets/CVR
 * sizes, and the new `legation_*` metrics move on a push/pull cycle.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Metric from "effect/Metric";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import type { EngineEvent } from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as Introspection from "../Introspection.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import * as Telemetry from "../Telemetry.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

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
]);

const backendHandlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const makeServerWithIntrospection = Effect.fn("makeServerWithIntrospection")(function* () {
  const backend = yield* MemoryBackend.make(backendHandlers);
  const cvrStore = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  return yield* SyncServer.makeWithIntrospection.pipe(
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

const makeServer: Effect.Effect<ServerHandler, never, Scope.Scope> =
  makeServerWithIntrospection().pipe(Effect.map((built) => built.handler));

const makeClient = (handler: ServerHandler, name: string) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    const transport = yield* makeInMemory(handler, ClientGroupId.make(`group-${name}`));
    const engine = yield* ClientEngineModule.make({
      clientId: `client-${name}`,
      clientGroupId: ClientGroupId.make(`group-${name}`),
      mutators,
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );

    return { engine, store };
  });

const allTodos = Subset.make({ collection: "todos" });

describe("EngineIntrospection", () => {
  it.effect("subscriptions/journal/cookie/collections reflect engine state", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer;
      const { engine, store } = yield* makeClient(handler, "a");
      const intro = Introspection.make(engine, store);

      yield* engine.subscribe(allTodos);
      expect((yield* intro.subscriptions).map((subscription) => subscription.collection)).toEqual([
        "todos",
      ]);

      yield* engine.mutate("todo/set", { id: "1", title: "write tests", done: false });
      expect((yield* intro.journal).map((match) => match.mutationId)).toEqual([1]);
      expect(yield* intro.cookie).toBeUndefined();

      yield* engine.push;
      yield* engine.pull;
      expect(yield* intro.journal).toEqual([]);
      expect(yield* intro.cookie).toBeDefined();
      expect(yield* intro.collections).toEqual(["todos"]);
    })
  );

  // Real clock: the collector subscribes to the events PubSub on a background
  // fibre, so give it a turn to establish before the cycle publishes.
  it.live("engineEvents emits the lifecycle in order for mutate → push → pull", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer;
      const { engine, store } = yield* makeClient(handler, "a");
      const intro = Introspection.make(engine, store);
      yield* engine.subscribe(allTodos);

      const collected = yield* Effect.forkChild(
        Stream.runCollect(intro.events.pipe(Stream.take(7)))
      );
      yield* Effect.sleep(Duration.millis(20));
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });
      yield* engine.push;
      yield* engine.pull;

      const events = yield* Fiber.join(collected).pipe(Effect.timeout(Duration.seconds(2)));
      // No `ViewRebuilt` after `MutationJournaled`: a mutate now
      // publishes a delta `Patch` onto the cached overlay rather than a
      // `Rebuild`, so it never emits `ViewRebuilt` at all.
      // The push ack reveals nothing: the applied mutation keeps its
      // overlay effects until the pull that reports it, which is the rebuild.
      expect(events.map((event: EngineEvent) => event._tag)).toEqual([
        "MutationJournaled",
        "PushStarted",
        // Every journaled mutation settles (not just `mutateWithAck` ones), so a plain `mutate` also reports `MutationAcknowledged`.
        "MutationAcknowledged",
        "PushCompleted",
        "PullStarted",
        "ViewRebuilt",
        "PullCompleted",
      ]);
    })
  );

  it.live("mutationEvents is a filtered projection of the one hub", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer;
      const { engine } = yield* makeClient(handler, "a");
      yield* engine.subscribe(allTodos);

      const collected = yield* Effect.forkChild(
        Stream.runCollect(engine.mutationEvents.pipe(Stream.take(1)))
      );
      yield* Effect.sleep(Duration.millis(20));
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });

      const events = yield* Fiber.join(collected).pipe(Effect.timeout(Duration.seconds(2)));
      expect(events.map((event) => event.phase)).toEqual(["journaled"]);
    })
  );
});

describe("ServerIntrospection", () => {
  it.effect("lists active groups, their subsets, and CVR sizes after a pull", () =>
    Effect.gen(function* () {
      const { handler, introspection } = yield* makeServerWithIntrospection();
      const { engine } = yield* makeClient(handler, "a");

      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "shared", done: false });
      yield* engine.push;
      yield* engine.pull;

      const groups = yield* introspection.groups;
      const group = groups.find((serverGroup) => serverGroup.clientGroupId === "group-a");
      expect(group).toBeDefined();
      expect(group?.subsets.map((subset) => subset.collection)).toEqual(["todos"]);
      expect(group?.cvrSize).toBe(1);
      expect(yield* introspection.pokesPublished).toBeGreaterThanOrEqual(0);
    })
  );
});

const metricSnapshot = Effect.all(
  {
    pushMutations: Metric.value(Telemetry.pushMutations),
    pullPatchOps: Metric.value(Telemetry.pullPatchOps),
    rebase: Metric.value(Telemetry.rebaseDurationMs),
  },
  { concurrency: 1 }
);

describe("Introspection metrics", () => {
  it.effect("the new legation_* metrics move on a push/pull cycle", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer;
      const { engine } = yield* makeClient(handler, "m");
      yield* engine.subscribe(allTodos);

      const before = yield* metricSnapshot;
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });
      // Journal depth is an absolute gauge: one pending mutation now.
      expect((yield* Metric.value(Telemetry.journalDepth)).value).toBe(1);
      yield* engine.query(allTodos); // forces a materialise → rebase timing
      yield* engine.push;
      yield* engine.pull;
      const after = yield* metricSnapshot;

      expect(after.pushMutations.count).toBe(before.pushMutations.count + 1);
      expect(after.pullPatchOps.count).toBe(before.pullPatchOps.count + 1);
      expect(after.rebase.count).toBeGreaterThan(before.rebase.count);
      // The journal drained, so the gauge is back to zero.
      expect((yield* Metric.value(Telemetry.journalDepth)).value).toBe(0);
    })
  );
});
