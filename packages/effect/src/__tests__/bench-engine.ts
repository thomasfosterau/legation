import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, type PatchOp, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import { type ClientTransport, layerInMemory, ServerHandler } from "../Transport.js";

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (args: { id: string }, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);

/** The 20 lowest-ranked rows. */
export const top = Subset.make({
  collection: "todos",
  orderBy: [{ field: "rank", direction: "asc" }],
  limit: 20,
});

/** `count` patch puts, ranked by position. */
export const puts = (count: number, version = 1): ReadonlyArray<PatchOp> =>
  Array.makeBy(count, (rank) => ({
    _tag: "Put" as const,
    collection: "todos",
    id: RowId.make(`r${rank}`),
    version,
    value: { id: `r${rank}`, rank },
  }));

/**
 * The in-memory transport over a server that acknowledges nothing and answers
 * each pull with `nextPatch()`.
 */
export const transportLayer = (
  nextPatch: () => ReadonlyArray<PatchOp> = () => []
): Layer.Layer<ClientTransport> => {
  let pulls = 0;
  const handler: ServerHandler = {
    handlePush: () => Effect.succeed({ lastMutationIds: {} }),
    handlePull: () =>
      Effect.sync(() => ({ patch: nextPatch(), cookie: `c${++pulls}`, lastMutationIds: {} })),
    handleRead: () => Effect.succeed({ rows: [] }),
    pokes: () => Stream.empty,
  };
  return layerInMemory(ClientGroupId.make("bench")).pipe(
    Layer.provide(Layer.succeed(ServerHandler)(handler))
  );
};

/** An engine over an empty in-memory store, whose one mutator is `todo/set`. */
export const emptyEngine = Effect.fnUntraced(function* () {
  const store = yield* ClientStoreModule.makeMemory;
  return yield* ClientEngineModule.make({
    clientId: "bench",
    clientGroupId: ClientGroupId.make("bench"),
    mutators,
  }).pipe(Effect.provideService(ClientStore, store));
});

/** Set the first `count` rows, one mutation each. */
export const burst = (engine: ClientEngineModule.ClientEngine, count: number) =>
  Effect.forEach(
    Array.makeBy(count, (rank) => ({ id: `r${rank}`, rank })),
    (row) => engine.mutate("todo/set", row),
    { concurrency: 1, discard: true }
  );

/** An engine holding `rows` pending rows, with `observers` live queries over {@link top} running. */
export const seededEngine = Effect.fnUntraced(function* (rows: number, observers: number) {
  const engine = yield* emptyEngine();
  yield* burst(engine, rows);
  yield* Effect.replicateEffect(
    Effect.gen(function* () {
      const first = yield* Latch.make();
      yield* Effect.forkScoped(Stream.runForEach(engine.observe(top), () => first.open));
      yield* first.await;
    }),
    observers,
    { concurrency: 1, discard: true }
  );

  return engine;
});

/** The median time, in milliseconds, of `effect` over `samples` runs, each after an untimed `before`. */
export const medianMillis = Effect.fnUntraced(function* <A, E, R, B, E2, R2>(
  samples: number,
  before: Effect.Effect<B, E2, R2>,
  effect: Effect.Effect<A, E, R>
) {
  const times = yield* Effect.replicateEffect(
    Effect.gen(function* () {
      yield* before;
      const start = performance.now();
      yield* effect;

      return performance.now() - start;
    }),
    samples,
    { concurrency: 1 }
  );

  const middle = Array.get(Array.sort(times, Order.Number), Math.floor(samples / 2));
  return Number(Option.getOrElse(middle, () => Number.NaN).toFixed(2));
});
