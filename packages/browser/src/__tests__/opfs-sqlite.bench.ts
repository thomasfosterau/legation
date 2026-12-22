/**
 * The OPFS SQLite store (ADR-0042) against the IndexedDB store, in real Chromium on the probe page:
 * a seed pull of every row, a cold start and full read, pulls of 1 / 100 / 1 000 rows, and point
 * reads (medians). The numbers behind ADR-0042's measurements, printed as tables. Run with
 * `vp run bench` (Chromium as for the browser tests). It writes to stdout directly, since the bench
 * runner drops `console` output.
 */
import { describe, test } from "vite-plus/test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as R from "effect/Record";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { ProbePage, probe } from "./browser/harness.js";

const Table = Schema.Array(
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite]))
);

const line = (cells: ReadonlyArray<string>) => `| ${cells.join(" | ")} |`;

/** The table as Markdown, ready to paste into the ADR. */
const markdown = (table: typeof Table.Type) => {
  const columns = Arr.dedupe(Arr.flatMap(table, (row) => R.keys(row)));
  return Arr.join(
    [
      line(columns),
      line(Arr.map(columns, () => "---")),
      ...Arr.map(table, (row) => line(Arr.map(columns, (column) => String(row[column] ?? "")))),
    ],
    "\n"
  );
};

const runtime = ManagedRuntime.make(Layer.fresh(ProbePage.layer));

await runtime.runPromise(
  Effect.forEach(
    [10_000, 50_000],
    (rows) =>
      Effect.map(probe(`legation.measure(${rows})`, Table), (table) =>
        process.stdout.write(
          `\nOPFS SQLite vs IndexedDB, ${rows} rows (Chromium, ms)\n${markdown(table)}\n`
        )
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
