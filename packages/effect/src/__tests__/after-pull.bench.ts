/**
 * What the first query and the first mutate cost after a pull that changed one
 * row, by collection size. The confirmed rows stay in memory across a pull, so
 * neither should read the collection again.
 */
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { PatchOp } from "../Protocol.js";
import { burst, emptyEngine, medianMillis, puts, top, transportLayer } from "./bench-engine.js";
import { report } from "./bench-report.js";

const SIZES = [1_000, 10_000, 50_000];
const SAMPLES = 9;

const timings = Effect.fnUntraced(function* (send: (patch: ReadonlyArray<PatchOp>) => void) {
  const engine = yield* emptyEngine();
  yield* engine.pull;
  yield* engine.query(top);
  let version = 1;
  const pullOneRow = Effect.sync(() => send(puts(1, ++version))).pipe(Effect.andThen(engine.pull));
  const query = yield* medianMillis(SAMPLES, pullOneRow, engine.query(top));
  const mutate = yield* medianMillis(SAMPLES, pullOneRow, burst(engine, 1));

  return { "query after pull (ms)": query, "mutate after pull (ms)": mutate };
});

const measure = Effect.fnUntraced(function* (rows: number) {
  let next: ReadonlyArray<PatchOp> = puts(rows);
  const transport = yield* Layer.build(transportLayer(() => next));
  const times = yield* timings((patch) => {
    next = patch;
  }).pipe(Effect.provideContext(transport));

  return { rows, ...times };
}, Effect.scoped);

describe("after a pull", () => {
  // Live clock: the bench measures wall-clock time.
  it.live("the first query and mutate by collection size", () =>
    Effect.gen(function* () {
      yield* measure(1_000); // compile the paths before timing them
      const table = yield* Effect.forEach(SIZES, measure, { concurrency: 1 });
      yield* Effect.sync(() => report("First query and mutate after a one-row pull", table));
    })
  );
});
