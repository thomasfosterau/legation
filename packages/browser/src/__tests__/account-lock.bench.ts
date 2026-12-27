/**
 * Locking and unlocking an account over IndexedDB in real Chromium, keeping its unsent work alone or
 * its synced rows too (ADR-0050 decision 5). The numbers the README quotes. Run with `vp run bench`.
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
    [1000, 10_000, 50_000],
    (rows) =>
      Effect.map(probe(`legation.measureLock(${rows})`, Table), (table) =>
        report(`Locking an account, ${rows} rows (Chromium)`, table)
      ),
    { concurrency: 1, discard: true }
  )
);
await runtime.dispose();

describe("locking an account", () => {
  test("printed above", async ({ bench }) => {
    await bench("noop", () => undefined).run({ iterations: 1 });
  });
});
