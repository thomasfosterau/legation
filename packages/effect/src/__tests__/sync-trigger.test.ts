/**
 * The `trigger` attribute on client pull and push spans: what the sync loop
 * or a caller started each one with (`Telemetry.Trigger`).
 */
import * as Defined from "../Defined.js";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, type Poke, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import * as Telemetry from "../Telemetry.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { idOf } from "./shapes.js";

const setTodo = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (todo: { readonly id: string }, writer) =>
      writer.put("todos", RowId.make(todo.id), todo),
  },
]);

const makeServer = Effect.fn("makeServer")(function* (): Effect.fn.Return<
  ServerHandler,
  never,
  Scope.Scope
> {
  const backend = yield* MemoryBackend.make({
    "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
  });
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

const makeClient = Effect.fn("makeClient")(function* (
  syncLoop?: ClientEngineModule.SyncLoopOptions,
  pokes?: Stream.Stream<Poke>
) {
  const handler = yield* makeServer();
  const store = yield* ClientStoreModule.makeMemory;
  const base = yield* makeInMemory(handler, ClientGroupId.make("group-trigger"));
  const transport: ClientTransport = { ...base, pokes: pokes ?? Stream.never };
  return yield* ClientEngineModule.make({
    clientId: "client-trigger",
    clientGroupId: ClientGroupId.make("group-trigger"),
    mutators: setTodo,
    ...Defined.fields({ syncLoop }),
  }).pipe(
    Effect.provideService(ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );
});

/** Run `body` under a tracer that records every span, handing it the spans so far. */
const traced = <A, E, R>(body: (spans: Array<Tracer.NativeSpan>) => Effect.Effect<A, E, R>) => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return body(spans).pipe(Effect.withTracer(tracer));
};

/** The `trigger` attribute of every span named `name`, in start order. */
const triggersOf = (spans: ReadonlyArray<Tracer.NativeSpan>, name: string) =>
  spans.filter((span) => span.name === name).map((span) => span.attributes.get("trigger"));

const pullTriggers = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
  triggersOf(spans, Telemetry.span.clientPull);

const pushTriggers = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
  triggersOf(spans, Telemetry.span.clientPush);

/** Yield to forked fibres without moving the clock. */
const yieldTurns = Effect.forEach(Array.from({ length: 20 }), () => TestClock.adjust(0), {
  concurrency: 1,
  discard: true,
});

const allTodos = Subset.make({ collection: "todos" });

describe("client pull and push span triggers", () => {
  it.effect("a pull or push an app calls is manual", () =>
    traced((spans) =>
      Effect.gen(function* () {
        const engine = yield* makeClient();
        yield* engine.subscribe(allTodos);
        yield* engine.mutate("todo/set", { id: "1" });
        yield* engine.push;
        yield* engine.pull;
        expect(pushTriggers(spans)).toEqual(["manual"]);
        expect(pullTriggers(spans)).toEqual(["manual"]);
      })
    )
  );

  it.effect("the reconnect leg's push and pull are reconnect", () =>
    traced((spans) =>
      Effect.gen(function* () {
        const engine = yield* makeClient();
        yield* engine.subscribe(allTodos);
        yield* engine.runSync;
        yield* yieldTurns;
        expect(pushTriggers(spans)).toEqual(["reconnect"]);
        expect(pullTriggers(spans)).toEqual(["reconnect"]);
      })
    )
  );

  it.effect("a poke's pull is poke, or what the poke's reason names", () =>
    traced((spans) =>
      Effect.gen(function* () {
        const pokes = yield* Queue.unbounded<Poke>();
        const engine = yield* makeClient(undefined, Stream.fromQueue(pokes));
        yield* engine.subscribe(allTodos);
        yield* engine.runSync;
        yield* yieldTurns;
        const before = pullTriggers(spans).length;
        yield* Queue.offer(pokes, {});
        yield* yieldTurns;
        yield* Queue.offer(pokes, { reason: "visibilitychange" });
        yield* yieldTurns;
        yield* Queue.offer(pokes, { reason: "online" });
        yield* yieldTurns;
        expect(pullTriggers(spans).slice(before)).toEqual(["poke", "visibility", "connectivity"]);
      })
    )
  );

  it.effect("the interval leg's pull is interval", () =>
    traced((spans) =>
      Effect.gen(function* () {
        const engine = yield* makeClient({ pullInterval: Duration.seconds(10) });
        yield* engine.subscribe(allTodos);
        yield* engine.runSync;
        yield* yieldTurns;
        const before = pullTriggers(spans);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* yieldTurns;
        expect(before).toContain("interval");
        expect(pullTriggers(spans).slice(before.length)).toEqual(["interval"]);
      })
    )
  );

  it.effect("a debounced auto-push is mutation", () =>
    traced((spans) =>
      Effect.gen(function* () {
        const engine = yield* makeClient({ pushDebounce: Duration.millis(30) });
        yield* engine.subscribe(allTodos);
        yield* engine.runSync;
        yield* yieldTurns;
        yield* engine.mutate("todo/set", { id: "1" });
        yield* TestClock.adjust(Duration.millis(30));
        yield* yieldTurns;
        expect(pushTriggers(spans)).toEqual(["reconnect", "mutation"]);
      })
    )
  );

  it.effect("ensureSubset's first pull is subscribe", () =>
    traced((spans) =>
      Effect.gen(function* () {
        const engine = yield* makeClient();
        yield* engine.ensureSubset(allTodos);
        expect(pullTriggers(spans)).toEqual(["subscribe"]);
      })
    )
  );

  it.effect("withTrigger names the trigger of a pull a caller runs", () =>
    traced((spans) =>
      Effect.gen(function* () {
        const engine = yield* makeClient();
        yield* engine.pull.pipe(Telemetry.withTrigger("visibility"));
        expect(pullTriggers(spans)).toEqual(["visibility"]);
      })
    )
  );
});
