/**
 * Tab-mirror backpressure: the mirror's change hub is bounded, so a
 * stalled tab observer cannot grow its queue without limit. On resume it
 * refreshes from the always-current `rows` Ref, so the newest rows are never
 * lost even when subset keys were dropped — and a forced refresh is counted in
 * `legation_mirror_refreshes_total`. Wiring mirrors `tab-mirror.test.ts`;
 * timing-sensitive assertions poll with real timers.
 */
import {
  Authorization,
  Backend,
  ClientStore,
  MemoryBackend,
  Mutation,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  EngineHost,
  InvalidationBus,
  MirrorChannel,
  Subset,
  SyncServer,
  Mirror,
  Telemetry,
  Protocol,
} from "@thomasfosterau/legation/internal";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestFailure } from "./test-failure.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const TodoArgs = Schema.Struct({ id: Schema.String, title: Schema.String });
const todoSet = Mutation.make("todo/set", TodoArgs);
const mutators = Mutation.registry([
  {
    mutator: todoSet,
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
]);

const allTodos = Subset.make({ collection: "todos" });

const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

const eventually = <A>(read: Effect.Effect<A>, until: (value: A) => boolean) => {
  const attempt = (count: number): Effect.Effect<A> =>
    count === 400
      ? Effect.die(new TestFailure({ message: "eventually: condition never held" }))
      : Effect.filterOrElse(read, until, () => Effect.andThen(sleepReal(5), attempt(count + 1)));
  return attempt(0);
};

const makeEngine = Effect.fn("makeEngine")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(todoSet, (args, writer) =>
        writer.put("todos", Protocol.RowId.make(args.id), args)
      ),
    ])
  );
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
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
  const store = yield* ClientStore.makeMemory;
  const transport = yield* Transport.makeInMemory(handler, Protocol.ClientGroupId.make("group-a"));
  const engine = yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: Protocol.ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );

  return engine;
});

describe("Mirror backpressure", () => {
  it.live("a stalled tab observer bounds its queue and refreshes to latest rows", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine();
      const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
      yield* EngineHost.run({ channel: host, engine });
      // Small bound → a burst of mirror updates overruns it, forcing drops.
      const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators, changeHubCapacity: 4 });
      yield* mirror.subscribe(allTodos);

      const observed = yield* Ref.make<Array<number>>([]);
      const seen = yield* Ref.make(0);
      const release = yield* Deferred.make<void>();
      yield* Effect.forkScoped(
        Stream.runForEach(mirror.observe(allTodos), (rows) =>
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(seen, (xValue) => xValue + 1);
            yield* Ref.update(observed, (amount) => [...amount, rows.length]);
            // Stall after the first live update, once subscribed to the hub.
            if (count === 2) yield* Deferred.await(release);
          })
        )
      );
      yield* eventually(Ref.get(seen), (count) => count >= 1); // initial page
      yield* sleepReal(30); // hub subscription established

      yield* engine.mutate("todo/set", { id: "m0", title: "m0" }); // first live update
      yield* eventually(Ref.get(seen), (count) => count === 2); // observer stalled

      const before = (yield* Metric.value(Telemetry.mirrorRefreshesTotal)).count;
      // Storm: far more updates than the bound of 4. Wait for them to propagate
      // through the host→tab pipeline into the (still-stalled) hub, so it
      // genuinely overflows and drops keys rather than the observer keeping pace.
      yield* Effect.forEach(
        globalThis.Array.from({ length: 30 }),
        (_, index) => engine.mutate("todo/set", { id: `s${index}`, title: `s${index}` }),
        { concurrency: 1 }
      );
      yield* eventually(mirror.query(allTodos), (rows) => rows.length === 31); // all in the Ref
      yield* sleepReal(50); // let the surplus keys hit the bounded hub and drop
      yield* Deferred.succeed(release, undefined);
      // Late updates after the drain reveal the seq gap → forced refresh. Spread
      // them so at least one lands after the observer has caught up on the four
      // buffered keys (the rest were dropped), exposing the jump in seq.
      yield* Effect.forEach(
        Array.range(0, 5),
        (index) =>
          Effect.andThen(
            sleepReal(25),
            engine.mutate("todo/set", { id: `final${index}`, title: `final${index}` })
          ),
        { concurrency: 1, discard: true }
      );

      // The mirror's Ref holds every row, so a resumed read converges to all 37
      // (m0 + 30 storm + 6 late).
      const latest = yield* eventually(mirror.query(allTodos), (rows) => rows.length === 37);
      expect(latest.length).toBe(37);
      // The observer eventually emits the full row set (lossless on resume).
      yield* eventually(Ref.get(observed), (all) => all.at(-1) === 37);
      const after = (yield* Metric.value(Telemetry.mirrorRefreshesTotal)).count;
      expect(after).toBeGreaterThan(before); // a dropped key forced a refresh
    })
  );
});
