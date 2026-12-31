/**
 * IndexedDB-native ClientStore probe: the measurements behind
 * `docs/indexeddb-native-store.md`. Four sections, each printed as a table
 * at load, plus a handful of timed benches:
 *
 * A. The KeyValueStore-backed `ClientStore` over a byte-counting in-memory
 *    KVS: cold load of a 50k-row collection, write amplification of a pull
 *    touching 1 / 100 / 1 000 rows (row values vs the per-collection id-index
 *    array), and the id-index rewrite cost at 10k / 50k / 200k rows.
 * B. `CollectionIndex`: rebuild time over 50k rows, and an indexed `evaluate`
 *    against a full `Predicate.test` scan for selective predicates.
 * C. `IndexedDbClientStore` (the shipped browser store) over fake-indexeddb:
 *    transaction counts and wall time for seed, cold load and pulls. Timing
 *    here is fake-indexeddb's in-memory scheduling cost, not disk I/O.
 * D. The proposed native schema over raw fake-indexeddb: one object store per
 *    collection, UTF-8 `ArrayBuffer` index keys, `IDBKeyRange` cursor scans,
 *    and one readwrite transaction per pull. Also verifies that bytewise key
 *    order equals code-point order (ADR-0028 rule c).
 *
 * Deterministic (mulberry32, fixed seed). Named `*.bench.ts` so `vitest run`
 * ignores it; run with `vp run bench`. Heap deltas are only meaningful when
 * node exposes `gc` (`NODE_OPTIONS=--expose-gc vp run bench …`).
 *
 * vitest 5 prints a "Benchmark Warning … accessed module export getters too
 * many times" for the `CollectionIndex` benches: the hot loop calls
 * `Predicate.test` / `isNullish` / `compareLiterals` through the module
 * runner's export getters (vitest resolves `@thomasfosterau/legation` to source), so
 * every call pays a getter. The overhead is the same for the scan and the
 * index, so the comparison stands; absolute numbers read slightly high. See
 * https://vitest.dev/guide/benchmarking#module-runner-overhead.
 */
import { describe, test } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type * as Ordering from "effect/Ordering";
import { KeyValueStore } from "effect/persistence";
import { IndexedDb } from "@effect/platform-browser";
import { ClientStore, Predicate as RowPredicate } from "@thomasfosterau/legation";
import { CollectionIndex, Subset, Defined } from "@thomasfosterau/legation/internal";
import { Protocol } from "@thomasfosterau/legation/internal";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as IndexedDbClientStore from "../IndexedDbClientStore.js";
import * as IndexedDbKeyValue from "../internal/IndexedDbKeyValue.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";
import { withLayer } from "./with-layer.js";
import { report } from "./bench-report.js";

// ─── Deterministic data ──────────────────────────────────────────────────────

const SEED = 158;
const ROWS = 50_000;
const COLLECTION = "items";

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let product = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product;
  return ((product ^ (product >>> 14)) >>> 0) / 4294967296;
};
type Rng = () => number;
const int = (rng: Rng, max: number) => Math.floor(rng() * max);
const pick = <A>(rng: Rng, xs: ReadonlyArray<A>): A => defined(xs[int(rng, xs.length)]);

// Mixed BMP and astral text, plus a private-use (U+E000) and a U+FFFD word:
// exactly the characters for which UTF-16 code-unit order and code-point
// order disagree (ADR-0028 rule c).
const WORDS = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "zulu",
  "Ångström",
  "éclair",
  "日本",
  "한글",
  "𝔘𝔫𝔦",
  "😀smile",
  "🚀rocket",
  "pua",
  "�rep",
];

interface Item {
  readonly id: string;
  readonly name: string;
  readonly qty: number;
  readonly note?: string | null;
  readonly done: boolean;
}

const makeRows = (rng: Rng, count: number): Array<Item> =>
  globalThis.Array.from({ length: count }, (_, position) => {
    const words = 1 + int(rng, 3);
    const name = globalThis.Array.from({ length: words }, () => pick(rng, WORDS)).join(" ");
    const noteRoll = rng();
    const base: Item = { id: `r${position}`, name, qty: int(rng, 1000), done: rng() < 0.5 };
    if (noteRoll < 0.1) return base; // absent
    if (noteRoll < 0.4) return { ...base, note: null }; // explicit null
    return { ...base, note: `note ${pick(rng, WORDS)} ${int(rng, 100)}` };
  });

const rows = makeRows(mulberry32(SEED), ROWS);
const putOps = (items: ReadonlyArray<Item>): Array<Protocol.PatchOp> =>
  items.map((row) => ({
    _tag: "Put" as const,
    collection: COLLECTION,
    id: Protocol.RowId.make(row.id),
    version: 1,
    value: row,
  }));

// ─── Helpers ─────────────────────────────────────────────────────────────────

const encoder = new TextEncoder();
const utf8 = (text: string) => encoder.encode(text);
/**
 * A UTF-8 `ArrayBuffer` key in this realm's `ArrayBuffer`. Under the jsdom
 * vitest project `TextEncoder` is jsdom's, and its buffer fails
 * fake-indexeddb's `instanceof ArrayBuffer` key check; copying through
 * `Uint8Array` lands the bytes in the realm fake-indexeddb sees.
 */
const keyBytes = (text: string): ArrayBuffer => new Uint8Array(utf8(text)).buffer;
const kb = (bytes: number) => Math.round(bytes / 102.4) / 10;
const ms = (time: number) => Math.round(time * 100) / 100;
const gc = () => globalThis.gc?.();
const gcExposed = Predicate.isFunction(globalThis.gc);
const heap = () => process.memoryUsage().heapUsed;
const timed = async <A>(transform: () => Promise<A> | A): Promise<[A, number]> => {
  const t0 = performance.now();
  const result = await transform();
  return [result, performance.now() - t0];
};
const median = (xs: ReadonlyArray<number>) =>
  defined(xs.toSorted((left, right) => left - right)[xs.length >> 1]);

const codePoints = (text: string): ReadonlyArray<number> =>
  Array.map(Array.fromIterable(text), (character) => defined(character.codePointAt(0)));
const byCodePoints = Order.Array(Order.Number);
/** UTF-8 byte order is code-point order; JS `<` is UTF-16 code-unit order. */
const compareCodePoints = (left: string, right: string): Ordering.Ordering =>
  byCodePoints(codePoints(left), codePoints(right));

/** An in-memory KVS that counts `set` calls and UTF-8 bytes written per key. */
const countingStore = () => {
  const data = new Map<string, string>();
  const sets = new Map<string, number>();
  const bytes = new Map<string, number>();
  const store = KeyValueStore.makeStringOnly({
    get: (key) => Effect.sync(() => data.get(key)),
    set: (key, value) =>
      Effect.sync(() => {
        sets.set(key, (sets.get(key) ?? 0) + 1);
        bytes.set(key, (bytes.get(key) ?? 0) + utf8(value).byteLength);
        data.set(key, value);
      }),
    remove: (key) => Effect.sync(() => void data.delete(key)),
    clear: Effect.sync(() => data.clear()),
    size: Effect.sync(() => data.size),
    keys: Effect.sync(() => [...data.keys()]),
  });
  const reset = () => {
    sets.clear();
    bytes.clear();
  };
  const summarise = () => {
    let rowSets = 0;
    let rowBytes = 0;
    let otherSets = 0;
    let otherBytes = 0;
    Array.forEach(sets, ([key, count]) => {
      const bound = bytes.get(key) ?? 0;
      if (key.startsWith("legation/row/")) {
        rowSets += count;
        rowBytes += bound;
      } else {
        otherSets += count;
        otherBytes += bound;
      }
    });
    // The layout-3 row index: the bucket directory and every id bucket.
    const indexBytes = Array.reduce(sets, 0, (sum, [key]) =>
      key === `legation/rowDir/${COLLECTION}` || key.startsWith(`legation/rowBucket/${COLLECTION}/`)
        ? sum + (bytes.get(key) ?? 0)
        : sum
    );
    return { rowSets, rowBytes, otherSets, otherBytes, indexBytes };
  };
  return { store, data, reset, summarise };
};

// The script's own runtime, made once at module load: every section's effects run on it.
const runtime = ManagedRuntime.make(Layer.empty);

const withCounting = <A, E>(
  counting: ReturnType<typeof countingStore>,
  effect: Effect.Effect<A, E, KeyValueStore.KeyValueStore>
) =>
  runtime.runPromise(
    effect.pipe(Effect.provideService(KeyValueStore.KeyValueStore, counting.store))
  );

/** Run `f` over `items` one at a time, in order: timed runs must never overlap. */
const sequential = <A, B>(
  items: Iterable<A>,
  transform: (item: A, index: number) => Promise<B>
): Promise<Array<B>> =>
  runtime.runPromise(
    Effect.forEach(
      items,
      (item, index) =>
        Effect.tryPromise({
          try: () => transform(item, index),
          catch: (cause) =>
            cause instanceof TestFailure
              ? cause
              : new TestFailure({
                  message: Predicate.isError(cause) ? cause.message : "bench step rejected",
                }),
        }),
      { concurrency: 1 }
    )
  );

// ─── A. KV ClientStore: cold load, write amplification, id-index growth ──────

const sectionA = async () => {
  const counting = countingStore();
  const kv = await withCounting(counting, ClientStore.makeKeyValue());

  const [, seedMs] = await timed(() => withCounting(counting, kv.applyRowOps(putOps(rows))));
  const seeded = counting.summarise();

  // Cold load: every row through the store (Schema-validated envelope), vs a
  // raw JSON.parse over the same strings, so the decode cost is visible.
  gc();
  const h0 = heap();
  const [loaded, loadMs] = await timed(() => withCounting(counting, kv.listRows(COLLECTION)));
  gc();
  const h1 = heap();
  const raw = [...counting.data.entries()].filter(([key]) => key.startsWith("legation/row/"));
  const [parsed, parseMs] = await timed(() =>
    raw.map(
      ([, value]) =>
        // SAFETY: widening `JSON.parse`'s `any` to `unknown` only drops type information.
        JSON.parse(value) as unknown
    )
  );

  const coldLoad = [
    {
      what: `seed ${ROWS} rows (applyRowOps)`,
      ms: ms(seedMs),
      "row KB": kb(seeded.rowBytes),
      "id-index KB": kb(seeded.indexBytes),
      sets: seeded.rowSets + seeded.otherSets,
    },
    {
      what: `listRows (${loaded.length} rows, Schema envelope)`,
      ms: ms(loadMs),
      "heap delta MB": Math.round(((h1 - h0) / 1048576) * 10) / 10,
      "gc exposed": gcExposed,
    },
    { what: `JSON.parse only (${parsed.length} rows)`, ms: ms(parseMs) },
  ];
  report("A1. KV ClientStore cold load (in-memory KVS)", coldLoad);

  // Write amplification: a pull touching K existing rows.
  const amplification = await sequential(
    [1, 100, 1000],
    async (position): Promise<Record<string, number | string>> => {
      const ops = putOps(rows.slice(0, position));
      counting.reset();
      const [, pullMs] = await timed(() => withCounting(counting, kv.applyRowOps(ops)));
      const summariseResult = counting.summarise();
      const total = summariseResult.rowBytes + summariseResult.otherBytes;
      return {
        "ops in pull": position,
        "row KB": kb(summariseResult.rowBytes),
        "id-index KB": kb(summariseResult.indexBytes),
        "total KB": kb(total),
        "amplification ×": Math.round((total / summariseResult.rowBytes) * 10) / 10,
        sets: summariseResult.rowSets + summariseResult.otherSets,
        ms: ms(pullMs),
      };
    }
  );
  report(`A2. Write amplification per pull over a ${ROWS}-row collection`, amplification);

  // Id-index growth: the index's whole size, and what one 1-op pull writes.
  const growth = await sequential(
    [10_000, 50_000, 200_000],
    async (count): Promise<Record<string, number | string>> => {
      const countingStoreResult = countingStore();
      const clientStore = await withCounting(countingStoreResult, ClientStore.makeKeyValue());
      await withCounting(
        countingStoreResult,
        clientStore.applyRowOps(putOps(makeRows(mulberry32(SEED + count), count)))
      );
      const indexKb = kb(
        Array.reduce([...countingStoreResult.data], 0, (sum, [key, value]) =>
          key.startsWith(`legation/rowBucket/${COLLECTION}/`) ? sum + utf8(value).byteLength : sum
        )
      );
      // A 1-op pull of each kind: an update of an existing row, a new row, a deleted row.
      const pullOf = async (ops: ReadonlyArray<Protocol.PatchOp>) => {
        countingStoreResult.reset();
        const [, time] = await timed(() =>
          withCounting(countingStoreResult, clientStore.applyRowOps(ops))
        );
        const sum = countingStoreResult.summarise();
        return { kb: sum.rowBytes + sum.otherBytes, ms: time };
      };
      const updated = await pullOf(putOps(rows.slice(0, 1)));
      const inserts = await sequential(Array.range(1, 7), (position) =>
        pullOf(putOps([{ ...defined(rows[0]), id: `new${position}` }]))
      );
      const deleted = await pullOf([
        { _tag: "Del", collection: COLLECTION, id: Protocol.RowId.make(`r${count - 1}`) },
      ]);
      return {
        rows: count,
        "id-index KB (all buckets)": indexKb,
        "update 1 row KB": kb(updated.kb),
        "insert 1 row KB": kb(defined(inserts[0]).kb),
        "delete 1 row KB": kb(deleted.kb),
        "insert ms (median of 7)": ms(median(inserts.map((insert) => insert.ms))),
      };
    }
  );
  report("A3. The row index as the collection grows (1-op pulls)", growth);
  return { kv, counting };
};

// ─── B. CollectionIndex: rebuild and indexed evaluate vs full scan ───────────

const storedRows = rows.map((row) => ({ id: Protocol.RowId.make(row.id), value: row }));
const rowsById = new Map(storedRows.map((storedRow) => [storedRow.id, storedRow]));
const index = CollectionIndex.empty(["qty", "name", "note"]);

const fullScan = (where: RowPredicate.Predicate) => {
  const out: Array<{ id: string; value: unknown }> = [];
  Array.forEach(rowsById.values(), (row) => {
    if (RowPredicate.test(where, row.value)) out.push(row);
  });
  return out;
};

const predicates = {
  "eq qty=42 (~1/1000)": RowPredicate.eq("qty", 42),
  "qty in [990,995) (~1/200)": RowPredicate.and(
    RowPredicate.gte("qty", 990),
    RowPredicate.lt("qty", 995)
  ),
  "name < 'b' (text range)": RowPredicate.lt("name", "b"),
  "eq qty=42 and done (residual)": RowPredicate.and(
    RowPredicate.eq("qty", 42),
    RowPredicate.eq("done", true)
  ),
} as const;

const sectionB = async () => {
  const tenK = CollectionIndex.empty(["qty", "name", "note"]);
  const [, rebuild10kMs] = await timed(() =>
    CollectionIndex.rebuild(tenK, storedRows.slice(0, 10_000))
  );
  const [, rebuildMs] = await timed(() => CollectionIndex.rebuild(index, storedRows));
  gc();
  const h0 = heap();
  const shadow = CollectionIndex.empty(["qty", "name", "note"]);
  CollectionIndex.rebuild(shadow, storedRows);
  gc();
  const h1 = heap();
  const table: Array<Record<string, number | string>> = [
    { what: "rebuild (3 fields, 10000 rows)", ms: ms(rebuild10kMs) },
    {
      what: `rebuild (3 fields, ${ROWS} rows)`,
      ms: ms(rebuildMs),
      "heap delta MB": Math.round(((h1 - h0) / 1048576) * 10) / 10,
    },
  ];
  const evaluated = await sequential(Record.toEntries(predicates), async ([label, where]) => {
    const runs = await sequential(Array.range(1, 9), async () => {
      const [left, ta] = await timed(() => fullScan(where));
      const [right, tb] = await timed(() => CollectionIndex.evaluate(index, rowsById, where));
      if (right === undefined || left.length !== right.length)
        throw new TestFailure({ message: `mismatch for ${label}` });
      return { hits: left.length, scan: ta, indexed: tb };
    });
    return {
      what: label,
      hits: runs.at(-1)?.hits ?? 0,
      "full scan ms": ms(median(runs.map((run) => run.scan))),
      "indexed ms": ms(median(runs.map((run) => run.indexed))),
    };
  });
  table.push(...evaluated);
  // Sort cost in memory, the fallback when orderBy is not one indexed field.
  const [, sortMs] = await timed(() =>
    storedRows.toSorted((storedRow, right) =>
      compareCodePoints(storedRow.value.name, right.value.name)
    )
  );
  table.push({ what: `in-memory sort by name, code-point order (${ROWS})`, ms: ms(sortMs) });
  void Object(shadow);
  report("B. CollectionIndex over 50k rows (medians of 9)", table);
};

// ─── C. IndexedDbClientStore over fake-indexeddb (the shipped layout) ────────

// fake-indexeddb never prunes its per-connection transaction list and filters
// it on every scheduling pass (quadratic in transactions issued), and an
// overwriting `put` walks the whole index to drop the old entry
// (`RecordStore.deleteByValue`). Past ~10k rows the timings measure the fake,
// not IndexedDB, so sections C and D use 10k rows. The transaction counts and
// the correctness checks are exact regardless of size.
const IDB_ROWS = 10_000;
const idbRows = rows.slice(0, IDB_ROWS);

/** Wrap a fake IDBFactory so every transaction is counted. */
const countingFactory = () => {
  const factory = new IDBFactory();
  let transactions = 0;
  const open = factory.open.bind(factory);
  factory.open = (name: string, version?: number) => {
    const request = open(name, version);
    request.addEventListener("success", () => {
      const db = request.result;
      const transaction = db.transaction.bind(db);
      db.transaction = (...args: Parameters<typeof transaction>) => {
        transactions += 1;
        return transaction(...args);
      };
    });
    return request;
  };
  return { factory, count: () => transactions, reset: () => void (transactions = 0) };
};

const sectionC = async () => {
  const counted = countingFactory();
  const layer = IndexedDbClientStore.layer({ database: "kv-layout" }).pipe(
    Layer.provide(
      Layer.succeed(IndexedDb.IndexedDb)(
        IndexedDb.make({ indexedDB: counted.factory, IDBKeyRange })
      )
    )
  );
  const table: Array<Record<string, number | string>> = [];
  const row = (what: string, duration: Duration.Duration) =>
    table.push({ what, transactions: counted.count(), ms: ms(Duration.toMillis(duration)) });
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ClientStore.ClientStore;
      counted.reset();
      const [seedTime] = yield* Effect.timed(store.applyRowOps(putOps(idbRows)));
      row(`seed ${IDB_ROWS} rows`, seedTime);

      yield* Effect.forEach(
        [1, 100, 1000],
        (position) =>
          Effect.gen(function* () {
            counted.reset();
            const [pullTime] = yield* Effect.timed(
              store.applyRowOps(putOps(idbRows.slice(0, position)))
            );
            row(`pull touching ${position} rows`, pullTime);
          }),
        { concurrency: 1, discard: true }
      );
      // The three-step commit the engine performs today (`applyPull`).
      counted.reset();
      const [commitTime] = yield* Effect.timed(
        store
          .applyRowOps(putOps(idbRows.slice(0, 100)))
          .pipe(Effect.andThen(store.acknowledge("c1", 0)), Effect.andThen(store.setCookie("k")))
      );
      row("applyRowOps(100) + acknowledge + setCookie", commitTime);

      counted.reset();
      const [loadTime, loaded] = yield* Effect.timed(store.listRows(COLLECTION));
      row(`cold load listRows (${loaded.length} rows), one prefix read`, loadTime);
    }).pipe(withLayer(layer))
  );
  // The same load over the bare KeyValueStore, with no AtomicKeyValue and so no prefix read: one
  // transaction per row, as a third-party store reads it.
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ClientStore.ClientStore;
      counted.reset();
      const [loadTime, loaded] = yield* Effect.timed(store.listRows(COLLECTION));
      row(`cold load listRows (${loaded.length} rows), per key`, loadTime);
    }).pipe(
      withLayer(
        ClientStore.layerKeyValue().pipe(
          Layer.provide(IndexedDbKeyValue.keyValueLayer("kv-layout")),
          Layer.provide(
            Layer.succeed(IndexedDb.IndexedDb)(
              IndexedDb.make({ indexedDB: counted.factory, IDBKeyRange })
            )
          )
        )
      )
    )
  );
  report("C. IndexedDbClientStore (KV layout) over fake-indexeddb", table);
};

// ─── D. The proposed native schema over raw fake-indexeddb ───────────────────

interface NativeRecord {
  readonly id: string;
  readonly version: number;
  readonly value: Item;
  /** UTF-8 bytes of `value.name`, the index key (ADR-0028 rule c). */
  readonly k_name: ArrayBuffer;
  readonly k_qty: number;
  /** Present only when `note` is non-null: absent keys are excluded from the index. */
  readonly k_note?: ArrayBuffer;
}

const toRecord = (row: Item): NativeRecord => ({
  id: row.id,
  version: 1,
  value: row,
  k_name: keyBytes(row.name),
  k_qty: row.qty,
  ...Defined.fields({
    k_note: row.note === null || row.note === undefined ? undefined : keyBytes(row.note),
  }),
});

const request = <A>(idbRequest: IDBRequest<A>): Promise<A> =>
  new Promise((resolve, reject) => {
    idbRequest.addEventListener("success", () => resolve(idbRequest.result));
    idbRequest.addEventListener("error", () => reject(idbRequest.error));
  });
const complete = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.addEventListener("complete", () => resolve());
    tx.addEventListener("error", () => reject(tx.error));
    tx.addEventListener("abort", () => reject(tx.error));
  });
const walk = (
  source: IDBIndex | IDBObjectStore,
  range: IDBKeyRange | null,
  visit: (record: NativeRecord) => void
): Promise<void> =>
  new Promise((resolve, reject) => {
    const idbRequest = source.openCursor(range);
    idbRequest.addEventListener("success", () => {
      const cursor = idbRequest.result;
      if (cursor === null) {
        resolve();
        return;
      }
      // `value` is `any` in the DOM typings; this file writes only `toRecord`s
      // to the store `walk` reads, and decoding here would skew the timings.
      visit(cursor.value);
      cursor.continue();
    });
    idbRequest.addEventListener("error", () => reject(idbRequest.error));
  });

const openNative = (factory: IDBFactory): Promise<IDBDatabase> => {
  const idbOpenDBRequest = factory.open("native", 1);
  idbOpenDBRequest.addEventListener("upgradeneeded", () => {
    const db = idbOpenDBRequest.result;
    const items = db.createObjectStore(COLLECTION, { keyPath: "id" });
    items.createIndex("name", "k_name");
    items.createIndex("qty", "k_qty");
    items.createIndex("note", "k_note");
    db.createObjectStore("journal", { keyPath: ["clientId", "mutationId"] });
    db.createObjectStore("meta", { keyPath: "key" });
  });
  return request(idbOpenDBRequest);
};

const sectionD = async () => {
  const db = await openNative(new IDBFactory());
  const table: Array<Record<string, number | string | boolean>> = [];

  const [, seedMs] = await timed(async () => {
    const tx = db.transaction(COLLECTION, "readwrite");
    const store = tx.objectStore(COLLECTION);
    Array.forEach(idbRows, (row) => {
      store.put(toRecord(row));
    });
    await complete(tx);
  });
  table.push({ what: `seed ${IDB_ROWS} rows, one transaction`, ms: ms(seedMs) });

  const [all, getAllMs] = await timed(() =>
    request(db.transaction(COLLECTION, "readonly").objectStore(COLLECTION).getAll())
  );
  table.push({ what: `cold load getAll (${all.length} rows), one transaction`, ms: ms(getAllMs) });

  // Range scan via an index cursor vs a full object-store cursor with the
  // residual predicate — the evaluation model of the design note.
  const rangeWhere = predicates["qty in [990,995) (~1/200)"];
  const [viaIndex, indexMs] = await timed(async () => {
    const out: Array<NativeRecord> = [];
    const tx = db.transaction(COLLECTION, "readonly");
    await walk(
      tx.objectStore(COLLECTION).index("qty"),
      IDBKeyRange.bound(990, 995, false, true),
      (nativeRecord) => out.push(nativeRecord)
    );
    return out;
  });
  const [viaScan, scanMs] = await timed(async () => {
    const out: Array<NativeRecord> = [];
    const tx = db.transaction(COLLECTION, "readonly");
    await walk(tx.objectStore(COLLECTION), null, (nativeRecord) => {
      if (RowPredicate.test(rangeWhere, nativeRecord.value)) out.push(nativeRecord);
    });
    return out;
  });
  table.push({
    what: "qty in [990,995): index cursor vs full cursor scan",
    hits: viaIndex.length,
    "index ms": ms(indexMs),
    "scan ms": ms(scanMs),
    agree: viaIndex.length === viaScan.length,
  });

  // Text range with a UTF-8 key: bound = utf8("b"), exclusive upper.
  const textWhere = predicates["name < 'b' (text range)"];
  const expectedText = idbRows.filter((idbRow) => RowPredicate.test(textWhere, idbRow)).length;
  const [textHits, textMs] = await timed(async () => {
    let count = 0;
    const tx = db.transaction(COLLECTION, "readonly");
    await walk(
      tx.objectStore(COLLECTION).index("name"),
      IDBKeyRange.upperBound(keyBytes("b"), true),
      () => void (count += 1)
    );
    return count;
  });
  table.push({
    what: "name < 'b': UTF-8 key upperBound cursor",
    hits: textHits,
    "index ms": ms(textMs),
    agree: textHits === expectedText,
  });

  // Ordered walk of the whole text index: does bytewise key order equal
  // code-point order, and how far does UTF-16 order diverge?
  const [walked, walkMs] = await timed(async () => {
    const names: Array<string> = [];
    const tx = db.transaction(COLLECTION, "readonly");
    await walk(tx.objectStore(COLLECTION).index("name"), null, (nativeRecord) =>
      names.push(nativeRecord.value.name)
    );
    return names;
  });
  const byCodePoint = Array.sort(
    idbRows.map((idbRow) => idbRow.name),
    compareCodePoints
  );
  const byCodeUnit = Array.sort(
    idbRows.map((idbRow) => idbRow.name),
    Order.String
  );
  const cursorMatchesCodePoint = walked.every((name, position) => name === byCodePoint[position]);
  const divergent = Array.filter(
    byCodePoint,
    (name, position) => name !== byCodeUnit[position]
  ).length;
  table.push({
    what: `ordered walk of name index (${walked.length} rows)`,
    ms: ms(walkMs),
    "equals code-point order": cursorMatchesCodePoint,
    "positions where UTF-16 order differs": divergent,
  });
  const nullCount = idbRows.filter(
    (idbRow) => idbRow.note === null || idbRow.note === undefined
  ).length;
  const [noteIndexed] = await timed(() =>
    request(db.transaction(COLLECTION, "readonly").objectStore(COLLECTION).index("note").count())
  );
  table.push({
    what: "note index excludes null/absent rows",
    "rows with null/absent note": nullCount,
    "rows in note index": noteIndexed,
    agree: noteIndexed + nullCount === IDB_ROWS,
  });

  // A pull as one transaction across items + journal + meta.
  const pulls = await sequential([1, 100, 1000], async (position) => {
    const [, pullMs] = await timed(async () => {
      const tx = db.transaction([COLLECTION, "journal", "meta"], "readwrite");
      const items = tx.objectStore(COLLECTION);
      Array.forEach(idbRows.slice(0, position), (row) => {
        items.put(toRecord(row));
      });
      tx.objectStore("journal").delete(IDBKeyRange.bound(["c1", 0], ["c1", 5]));
      tx.objectStore("meta").put({ key: "cookie", value: `cookie-${position}` });
      await complete(tx);
    });
    return {
      what: `pull touching ${position} rows: rows + ack + cookie, one transaction`,
      ms: ms(pullMs),
    };
  });
  table.push(...pulls);
  report("D. Native schema over raw fake-indexeddb", table);
  db.close();
};

// ─── Run the tables once at load, then register timed benches ────────────────

const { kv, counting } = await sectionA();
await sectionB();
await sectionC();
await sectionD();

const onePut = putOps(rows.slice(0, 1));
const hundredPuts = putOps(rows.slice(0, 100));
const pointWhere = predicates["eq qty=42 (~1/1000)"];

describe(`KV ClientStore over a ${ROWS}-row collection (in-memory KVS)`, () => {
  test("1-op pull (id-index rewrite dominates)", async ({ bench }) => {
    await bench("1-op pull (id-index rewrite dominates)", async () => {
      await withCounting(counting, kv.applyRowOps(onePut));
    }).run({ time: 500 });
  });
  test("100-op pull", async ({ bench }) => {
    await bench("100-op pull", async () => {
      await withCounting(counting, kv.applyRowOps(hundredPuts));
    }).run({ time: 500 });
  });
  test("cold load listRows", async ({ bench }) => {
    await bench("cold load listRows", async () => {
      await withCounting(counting, kv.listRows(COLLECTION));
    }).run({ time: 1000 });
  });
});

describe(`CollectionIndex over ${ROWS} rows: eq qty=42`, () => {
  // One test, both cases: `bench.compare` runs the scan and the index under
  // the same budget and prints them side by side.
  test("full scan (Predicate.test) vs indexed evaluate", async ({ bench }) => {
    await bench.compare(
      bench("full scan (Predicate.test)", () => void fullScan(pointWhere)),
      bench("indexed evaluate", () => void CollectionIndex.evaluate(index, rowsById, pointWhere)),
      { time: 500 }
    );
  });
  test("Subset.applyIndexed with orderBy name (in-memory sort of hits)", async ({ bench }) => {
    await bench("Subset.applyIndexed with orderBy name (in-memory sort of hits)", () =>
      void Subset.applyIndexed(
        rowsById,
        Subset.make({
          collection: COLLECTION,
          where: pointWhere,
          orderBy: [{ field: "name", direction: "asc" }],
        }),
        index
      )).run({ time: 500 });
  });
});
