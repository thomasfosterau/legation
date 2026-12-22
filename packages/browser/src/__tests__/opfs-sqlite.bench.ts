/**
 * The OPFS SQLite store (ADR-0042) against the IndexedDB store, in real Chromium on the probe page:
 * a seed pull of every row, a cold start and full read, pulls of 1 / 100 / 1 000 rows, and point
 * reads (medians). The numbers behind ADR-0042's measurements, printed as tables. Run with
 * `vp run bench` (Chromium as for the browser tests). It writes to stdout directly, since the bench
 * runner drops `console` output.
 */
import { describe, test } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { ProbePage, probe } from "./browser/harness.js";
import { report } from "./bench-report.js";

const Table = Schema.Array(
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite]))
);

const runtime = ManagedRuntime.make(Layer.fresh(ProbePage.layer));

await runtime.runPromise(
  Effect.forEach(
    [10_000, 50_000],
    (rows) =>
      Effect.map(probe(`legation.measure(${rows})`, Table), (table) =>
        report(`OPFS SQLite vs IndexedDB, ${rows} rows (Chromium, ms)`, table)
      ),
    { concurrency: 1, discard: true }
  )
);
await runtime.dispose();

describe("OPFS SQLite vs IndexedDB", () => {
  test("printed above", async ({ bench }) => {
    await bench("noop", () => undefined).run({ iterations: 1 });
  });
});
