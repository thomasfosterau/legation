/**
 * Delta-maintained overlay benchmark: a burst of single-row mutates over a
 * large collection with a handful of live queries open. Each mutate patches the
 * cached overlay in place and publishes the exact ops it performed, so it costs
 * by rows touched, not by collection size or journal length
 * (`overlay-delta-scaling.test.ts` asserts that; this file is wall-clock only).
 */
import { layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { ClientTransport } from "../Transport.js";
import { awaitPromise } from "./await-promise.js";
import { burst, seededEngine, transportLayer } from "./bench-engine.js";

const ROWS = 10_000;
const MUTATIONS = 30;
const LIVE_QUERIES = 5;

const name = `${MUTATIONS} mutates over ${ROWS} rows with ${LIVE_QUERIES} live queries`;

// `excludeTestServices`: the bench measures wall-clock time, so the scenario runs on the live clock.
layer(transportLayer(), { excludeTestServices: true })("delta-maintained overlay", (it) => {
  it.effect(name, ({ bench }) =>
    Effect.gen(function* () {
      const run = Effect.runPromiseWith(yield* Effect.context<ClientTransport>());
      // Seeded once, outside the timed function: it costs far more than the burst.
      const engine = yield* seededEngine(ROWS, LIVE_QUERIES);
      yield* awaitPromise(() =>
        bench(name, () => run(burst(engine, MUTATIONS))).run({ iterations: 20, time: 0 })
      ).pipe(Effect.orDie);
    })
  );
});
