/**
 * Per-row store I/O benchmark: counts KeyValueStore `set` calls for a
 * patch-apply as a function of (collection size, patch size) over an in-memory
 * KVS. The point is the scaling law — a patch's *row-value* writes track the
 * patch size, never the collection it lands in — so the numbers are printed as
 * a table and also exercised as timed benches.
 *
 * Named `*.bench.ts` so `vitest run` (test mode) ignores it; run with
 * `bun run bench` (`vitest bench`). Kept off the coverage/test path.
 */
import { describe, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { KeyValueStore } from "effect/persistence";
import * as ClientStoreModule from "../ClientStore.js";
import { type PatchOp, RowId } from "../Protocol.js";
import { awaitPromise } from "./await-promise.js";

/** An in-memory KVS that counts `set` calls per key. */
const countingStore = () => {
  const data = new Map<string, string>();
  const sets = new Map<string, number>();
  const store = KeyValueStore.makeStringOnly({
    get: (key) => Effect.sync(() => data.get(key)),
    set: (key, value) =>
      Effect.sync(() => {
        sets.set(key, (sets.get(key) ?? 0) + 1);
        data.set(key, value);
      }),
    remove: (key) => Effect.sync(() => void data.delete(key)),
    clear: Effect.sync(() => data.clear()),
    size: Effect.sync(() => data.size),
    keys: Effect.sync(() => [...data.keys()]),
  });
  return { store, sets };
};

const putOps = (from: number, count: number): Array<PatchOp> =>
  Array.from({ length: count }, (_, index) => ({
    _tag: "Put" as const,
    collection: "todos",
    id: RowId.make(`r${from + index}`),
    version: 1,
    value: { i: from + index },
  }));

interface Counts {
  readonly collectionSize: number;
  readonly patchSize: number;
  readonly rowValueSets: number;
  readonly indexSets: number;
  readonly totalSets: number;
}

/** Seed `collectionSize` rows, then apply a `patchSize`-op patch, counting sets. */
const measure = (collectionSize: number, patchSize: number): Effect.Effect<Counts> =>
  Effect.gen(function* () {
    const { store, sets } = countingStore();
    yield* Effect.gen(function* () {
      const keyValue = yield* ClientStoreModule.makeKeyValue();
      yield* keyValue.applyRowOps(putOps(0, collectionSize));
      sets.clear();
      // Update the first `patchSize` existing rows.
      yield* keyValue.applyRowOps(putOps(0, patchSize));
    }).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store), Effect.orDie);

    const keys = [...sets.entries()];
    const rowValueSets = keys
      .filter(([key]) => key.startsWith("legation/row/todos/"))
      .reduce((total, [, code]) => total + code, 0);
    const indexSets = keys
      .filter(
        ([key]) => key === "legation/rowDir/todos" || key.startsWith("legation/rowBucket/todos/")
      )
      .reduce((total, [, code]) => total + code, 0);
    const totalSets = keys.reduce((total, [, code]) => total + code, 0);
    return { collectionSize, patchSize, rowValueSets, indexSets, totalSets };
  });

// The scaling table: hold the patch size fixed while the collection grows
// (row-value writes stay flat), then grow the patch (they track it). This is
// the acceptance evidence.
const scalingTable: ReadonlyArray<readonly [number, number]> = [
  [100, 10],
  [1_000, 10],
  [10_000, 10],
  [10_000, 1],
  [10_000, 50],
  [10_000, 200],
];

const patchOnLarge = putOps(0, 20);

describe("per-row store I/O scaling", () => {
  // Live clock: the bench measures wall-clock time.
  it.live("20-op patch over a 10k-row collection (value I/O ∝ patch size)", ({ bench }) =>
    Effect.gen(function* () {
      yield* Console.table(
        yield* Effect.forEach(
          scalingTable,
          ([collectionSize, patchSize]) => measure(collectionSize, patchSize),
          { concurrency: 1 }
        )
      );
      const runSync = Effect.runSyncWith(yield* Effect.context());
      yield* awaitPromise(() =>
        bench("20-op patch over a 10k-row collection (value I/O ∝ patch size)", () => {
          const { store } = countingStore();
          runSync(
            Effect.gen(function* () {
              const keyValue = yield* ClientStoreModule.makeKeyValue();
              yield* keyValue.applyRowOps(putOps(0, 10_000));
              yield* keyValue.applyRowOps(patchOnLarge);
            }).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
          );
        }).run({ time: 500 })
      ).pipe(Effect.orDie);
    })
  );
});
