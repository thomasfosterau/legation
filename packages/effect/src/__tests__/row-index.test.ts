/**
 * The chunked row id index (layout 3): a write rewrites only the index buckets it changes, so a
 * one-row pull writes the same bytes at any collection size; buckets split as a collection grows;
 * a layout-2 store migrates forward with its contents intact, also when the migration or a split
 * is interrupted part-way, and in one batch where an `AtomicKeyValue` is in context.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import { AtomicKeyValue, type KeyValueOp } from "../AtomicKeyValue.js";
import * as ClientStoreModule from "../ClientStore.js";
import * as Hash from "../Hash.js";
import * as Identity from "../Identity.js";
import * as Json from "../internal/Json.js";
import { defined } from "./defined.js";
import { MutationId, RowId, type Mutation, type PatchOp } from "../Protocol.js";

/** An in-memory KVS that counts bytes set per key and can fail every write after the next `n`. */
const faultyStore = () => {
  const data = new Map<string, string>();
  const bytes = new Map<string, number>();
  const state = { writesLeft: Number.POSITIVE_INFINITY };
  const write = (key: string, apply: () => void) =>
    Effect.suspend(() => {
      if (state.writesLeft <= 0) {
        return Effect.fail(
          new KeyValueStore.KeyValueStoreError({ method: "set", message: `write "${key}" failed` })
        );
      }
      state.writesLeft -= 1;
      return Effect.sync(apply);
    });
  const store = KeyValueStore.makeStringOnly({
    get: (key) => Effect.sync(() => data.get(key)),
    set: (key, value) =>
      write(key, () => {
        bytes.set(key, (bytes.get(key) ?? 0) + value.length);
        data.set(key, value);
      }),
    remove: (key) => write(key, () => void data.delete(key)),
    clear: Effect.sync(() => data.clear()),
    size: Effect.sync(() => data.size),
    keys: Effect.sync(() => [...data.keys()]),
  });
  /** Bytes set under keys starting with `prefix` since the last `bytes.clear()`. */
  const written = (prefix: string) =>
    Array.reduce([...bytes], 0, (sum, [key, count]) =>
      key.startsWith(prefix) ? sum + count : sum
    );
  return { store, data, bytes, state, written };
};
type Faulty = ReturnType<typeof faultyStore>;

const open = (kv: Faulty, options?: ClientStoreModule.KeyValueOptions) =>
  ClientStoreModule.makeKeyValue(options).pipe(
    Effect.provideService(KeyValueStore.KeyValueStore, kv.store)
  );

const ids = (from: number, count: number) =>
  Array.makeBy(count, (index) => RowId.make(`row-${String(from + index).padStart(6, "0")}`));
const puts = (rowIds: ReadonlyArray<RowId>, version = 1): Array<PatchOp> =>
  rowIds.map((id) => ({ _tag: "Put", collection: "todos", id, version, value: { id } }));

const mutation = (mutationId: number): Mutation => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "noop",
  args: { n: mutationId },
  createdAt: 0,
});

const listedIds = (store: ClientStoreModule.ClientStore) =>
  Effect.map(store.listRows("todos"), (rows) => rows.map((row) => row.id).toSorted());

/** The bucket keys a store holds for `todos`, and their id counts. */
const decodeDirectory = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ buckets: Schema.Int }))
);
const decodeIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const bucketSizes = (kv: Faulty) =>
  [...kv.data]
    .filter(([key]) => key.startsWith("legation/rowBucket/todos/"))
    .map(([, value]) => decodeIds(value).length);

// A layout-2 store, written key by key as the previous engine wrote it.
const QUARANTINED: Identity.Fingerprint = "user:old";
const seedLayout2 = (kv: Faulty, rowIds: ReadonlyArray<RowId>) => {
  const set = (key: string, value: unknown) =>
    kv.data.set(`legation/${key}`, Predicate.isString(value) ? value : Json.stringify(value));
  set("__layout", "2");
  set("collections", ["todos"]);
  Array.forEach(rowIds, (id) => set(`row/todos/${id}`, { id, version: 1, value: { id } }));
  set("rowIndex/todos", rowIds);
  set("journalIndex", [{ clientId: "c1", mutationId: 1 }]);
  set("journal/c1/1", mutation(1));
  set("unpulledIndex", [{ clientId: "c1", mutationId: 2 }]);
  set("unpulled/c1/2", mutation(2));
  set("counters", { c1: 3 });
  set("cookie", "cookie-2");
  set("quarantineIndex", [QUARANTINED]);
  set(`quarantine/${Identity.keySegment(QUARANTINED)}`, [mutation(9)]);
};

/** Everything a layout-2 seed holds, as the store reads it back. */
const readBack = Effect.fnUntraced(function* (store: ClientStoreModule.ClientStore) {
  const snapshot = yield* defined(store.snapshot);

  return {
    rows: snapshot.rows.map(({ row }) => row.id).toSorted(),
    cookie: snapshot.cookie,
    journal: snapshot.journal,
    unpulled: snapshot.unpulled,
    counters: snapshot.counters,
    quarantines: yield* store.quarantines,
    quarantined: yield* store.quarantinedMutations(QUARANTINED),
  };
});

const expectedSeed = (rowIds: ReadonlyArray<RowId>) => ({
  rows: rowIds.toSorted(),
  cookie: "cookie-2",
  journal: [mutation(1)],
  unpulled: [mutation(2)],
  counters: { c1: 3 },
  quarantines: [QUARANTINED],
  quarantined: [mutation(9)],
});

describe("ClientStore chunked row index (layout 3)", () => {
  it.effect("a one-row pull writes the same index bytes whatever the collection size", () =>
    Effect.gen(function* () {
      const indexBytesAt = Effect.fnUntraced(function* (size: number) {
        const kv = faultyStore();
        const store = yield* open(kv);
        yield* store.applyRowOps(puts(ids(0, size)));
        // A new row: one bucket gains an id.
        kv.bytes.clear();
        yield* store.applyRowOps(puts(ids(size, 1)));
        const added = kv.written("legation/rowBucket/") + kv.written("legation/rowDir/");
        // An existing row's new version: no bucket changes membership, so no index write.
        kv.bytes.clear();
        yield* store.applyRowOps(puts(ids(0, 1), 2));

        const updated = kv.written("legation/rowBucket/") + kv.written("legation/rowDir/");
        expect(Array.every(bucketSizes(kv), (bucketSize) => bucketSize <= 1024)).toBe(true);
        return { added, updated };
      });
      const small = yield* indexBytesAt(2_000);
      const large = yield* indexBytesAt(40_000);
      expect(small.updated).toBe(0);
      expect(large.updated).toBe(0);
      // One bucket holds at most 1 024 ids of 13 characters: about 16 KB, never the 40k-id array
      // (about 640 KB) layout 2 rewrote.
      expect(small.added).toBeGreaterThan(0);
      expect(large.added).toBeLessThan(17 * 1024);
      expect(small.added).toBeLessThan(17 * 1024);
    })
  );

  it.effect("ids chosen to share a bucket do not double the index without end", () =>
    Effect.gen(function* () {
      const kv = faultyStore();
      const store = yield* open(kv);
      // FNV-1a folds a suffix into the hash alone, so ids that agree in the low bits are easy to find.
      const colliding = Array.makeBy(60_000, (index) => RowId.make(`x${index}`))
        .filter((id) => (Hash.fnv1a(id) & 15) === 0)
        .slice(0, 1_500);
      yield* Effect.forEach(
        Array.chunksOf(colliding, 100),
        (chunk) => store.applyRowOps(puts(chunk)),
        { concurrency: 1, discard: true }
      );
      const { buckets } = decodeDirectory(kv.data.get("legation/rowDir/todos"));
      expect(buckets).toBeLessThanOrEqual(16);
      expect(yield* listedIds(store)).toEqual(colliding.toSorted());
    })
  );

  it.effect("buckets split as the collection grows, and every read stays exact", () =>
    Effect.gen(function* () {
      const kv = faultyStore();
      const store = yield* open(kv);
      // One row at a time past several splits, as a stream of small pulls would grow it.
      const all = ids(0, 3_000);
      yield* Effect.forEach(Array.chunksOf(all, 100), (chunk) => store.applyRowOps(puts(chunk)), {
        concurrency: 1,
        discard: true,
      });
      // Split twice, from one bucket to four.
      const directory = Json.parse(kv.data.get("legation/rowDir/todos") ?? "null");
      expect(directory).toEqual({ buckets: 4 });
      expect(Array.every(bucketSizes(kv), (bucketSize) => bucketSize <= 1024)).toBe(true);
      expect(yield* listedIds(store)).toEqual(all);

      // Deletes through every path: a patch, `delRow`, and a clear.
      const deleted = all.filter((_, index) => index % 3 === 0);
      yield* store.applyRowOps(deleted.map((id) => ({ _tag: "Del", collection: "todos", id })));
      yield* store.delRow("todos", defined(all[1]));
      const kept = all.filter((_, index) => index % 3 !== 0 && index !== 1);
      expect(yield* listedIds(store)).toEqual(kept);
      // A reopened store reads the same.
      expect(yield* listedIds(yield* open(kv))).toEqual(kept);

      yield* store.clearRows;
      expect(yield* store.listRows("todos")).toEqual([]);
      expect(
        [...kv.data.keys()].filter((key) => key.startsWith("legation/row")).toSorted()
      ).toEqual([]);
    })
  );

  it.effect("a layout-2 store opens as layout 3 with identical contents", () =>
    Effect.gen(function* () {
      const kv = faultyStore();
      const rowIds = ids(0, 1_500);
      seedLayout2(kv, rowIds);
      const store = yield* open(kv);
      expect(yield* readBack(store)).toEqual(expectedSeed(rowIds));
      expect(kv.data.get("legation/__layout")).toBe("3");
      expect(kv.data.has("legation/rowIndex/todos")).toBe(false);
      expect(Json.parse(kv.data.get("legation/rowDir/todos") ?? "null")).toEqual({ buckets: 4 });
      expect(Array.reduce(bucketSizes(kv), 0, (total, bucketSize) => total + bucketSize)).toBe(
        1_500
      );
    })
  );

  it.effect("a migration interrupted after any write reads the same and finishes on reopen", () =>
    Effect.gen(function* () {
      const rowIds = ids(0, 1_500);
      // Four buckets, the directory, the layout-2 array's removal, and the stamp: crash after each.
      yield* Effect.forEach(
        Array.range(0, 8),
        (writes) =>
          Effect.gen(function* () {
            const kv = faultyStore();
            seedLayout2(kv, rowIds);
            kv.state.writesLeft = writes;
            const interrupted = yield* open(kv);
            kv.state.writesLeft = Number.POSITIVE_INFINITY;
            expect(yield* listedIds(interrupted)).toEqual(rowIds);
            const reopened = yield* open(kv);
            expect(yield* readBack(reopened)).toEqual(expectedSeed(rowIds));
            expect(kv.data.get("legation/__layout")).toBe("3");
            expect(kv.data.has("legation/rowIndex/todos")).toBe(false);
          }),
        { concurrency: 1, discard: true }
      );
    })
  );

  it.effect("a split interrupted after any write loses no id and lists none twice", () =>
    Effect.gen(function* () {
      // Grow one bucket to the split point, then add the row that splits it, crashing part-way.
      const before = ids(0, 1_024);
      const added = ids(1_024, 1);
      yield* Effect.forEach(
        Array.range(0, 6),
        (writes) =>
          Effect.gen(function* () {
            const kv = faultyStore();
            const store = yield* open(kv);
            // One row first, so the index has its one bucket before the rest fills it.
            yield* store.applyRowOps(puts(before.slice(0, 1)));
            yield* store.applyRowOps(puts(before.slice(1)));
            expect(bucketSizes(kv)).toEqual([1_024]);
            kv.state.writesLeft = writes;
            yield* Effect.exit(store.applyRowOps(puts(added)));
            kv.state.writesLeft = Number.POSITIVE_INFINITY;
            const listed = yield* listedIds(yield* open(kv));
            // The new row is listed once its bucket lands; every earlier row is listed exactly once.
            expect(listed.filter((id) => id !== added[0])).toEqual(before);
            // The next write heals whatever the crash left.
            const healed = yield* open(kv);
            yield* healed.applyRowOps(puts(added));
            expect(yield* listedIds(healed)).toEqual([...before, ...added].toSorted());
            expect(bucketSizes(kv).length).toBeGreaterThan(1);
          }),
        { concurrency: 1, discard: true }
      );
    })
  );

  it.effect("with an AtomicKeyValue the migration is one batch", () =>
    Effect.gen(function* () {
      const kv = faultyStore();
      const rowIds = ids(0, 1_500);
      seedLayout2(kv, rowIds);
      const batches: Array<ReadonlyArray<KeyValueOp>> = [];
      const atomic = AtomicKeyValue.of({
        apply: (ops) =>
          Effect.sync(() => {
            batches.push(ops);
            Array.forEach(ops, (op) => {
              if (Predicate.isTagged(op, "Set")) kv.data.set(op.key, op.value);
              else kv.data.delete(op.key);
            });
          }),
      });
      const store = yield* open(kv).pipe(Effect.provideService(AtomicKeyValue, atomic));
      expect(batches).toHaveLength(1);
      expect(
        defined(batches[0])
          .map((op) => op.key)
          .toSorted()
      ).toEqual(
        [
          "legation/rowIndex/todos",
          "legation/rowDir/todos",
          ...Array.makeBy(4, (index) => `legation/rowBucket/todos/${index}`),
        ].toSorted()
      );
      expect(yield* readBack(store)).toEqual(expectedSeed(rowIds));
    })
  );

  it.effect("a layout-2 array an older engine left beside the index is folded in on open", () =>
    Effect.gen(function* () {
      const kv = faultyStore();
      const store = yield* open(kv);
      yield* store.applyRowOps(puts(ids(0, 10)));
      // An older engine opened the store, re-stamped it and wrote one row its own way.
      const extra = defined(ids(10, 1)[0]);
      kv.data.set("legation/__layout", "2");
      kv.data.set(
        `legation/row/todos/${extra}`,
        Json.stringify({ id: extra, version: 1, value: {} })
      );
      kv.data.set("legation/rowIndex/todos", Json.stringify([extra]));
      const reopened = yield* open(kv);
      expect(yield* listedIds(reopened)).toEqual(ids(0, 11));
      expect(kv.data.has("legation/rowIndex/todos")).toBe(false);
      expect(kv.data.get("legation/__layout")).toBe("3");
    })
  );
});
