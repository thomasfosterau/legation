/**
 * The prefix read on the key-value seam: with an `AtomicKeyValue` that offers `readPrefix`, a
 * collection's rows, the journal's bodies and the unpulled tail's bodies are each one read, and every
 * result equals the per-key path's over the same entries.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { KeyValueStore } from "effect/persistence";
import { AtomicKeyValue } from "../AtomicKeyValue.js";
import { type ClientStore, makeKeyValue } from "../ClientStore.js";
import * as Json from "../internal/Json.js";
import type { PatchOp } from "../Protocol.js";
import { RowId } from "../Protocol.js";
import { defined } from "./defined.js";

/** An in-memory store that counts its single-key reads and its prefix reads. */
const countingStore = (seed: Iterable<readonly [string, string]> = []) => {
  const data = MutableHashMap.fromIterable(seed);
  const counts = { gets: 0, prefixReads: 0 };
  const kv = KeyValueStore.make({
    get: (key: string) =>
      Effect.sync(() => {
        counts.gets += 1;
        return Option.getOrUndefined(MutableHashMap.get(data, key));
      }),
    getUint8Array: () => Effect.undefined,
    set: (key: string, value: string | Uint8Array) =>
      Effect.sync(() => MutableHashMap.set(data, key, String(value))),
    remove: (key: string) => Effect.sync(() => MutableHashMap.remove(data, key)),
    clear: Effect.sync(() => MutableHashMap.clear(data)),
    size: Effect.sync(() => MutableHashMap.size(data)),
    keys: Effect.sync(() => [...MutableHashMap.keys(data)]),
  });
  const batch = AtomicKeyValue.of({
    apply: (ops) =>
      Effect.sync(() =>
        Array.forEach(ops, (op) => {
          if (Predicate.isTagged(op, "Set")) MutableHashMap.set(data, op.key, op.value);
          else MutableHashMap.remove(data, op.key);
        })
      ),
    readPrefix: (prefix) =>
      Effect.sync(() => {
        counts.prefixReads += 1;
        return [...data]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value }));
      }),
  });
  return { data, counts, kv, batch };
};

/** A store over `kv`, with `batch` in context when given. */
const openStore = (
  kv: KeyValueStore.KeyValueStore,
  batch?: AtomicKeyValue
): Effect.Effect<ClientStore> => {
  const open = makeKeyValue().pipe(Effect.provideService(KeyValueStore.KeyValueStore, kv));
  return batch === undefined ? open : open.pipe(Effect.provideService(AtomicKeyValue, batch));
};

const put = (collection: string, id: string, count: number): PatchOp => ({
  _tag: "Put",
  collection,
  id: RowId.make(id),
  version: 1,
  value: { id, n: count },
});

const append = (store: ClientStore) =>
  store.appendNext({ clientId: "c", mutator: "counter/inc", args: {}, createdAt: 0 });

describe("the prefix read on the key-value store", () => {
  it.effect("a collection's rows are one prefix read, equal to the per-key path's", () =>
    Effect.gen(function* () {
      const { data, counts, kv, batch } = countingStore();
      const store = yield* openStore(kv, batch);
      yield* store.applyRowOps([
        put("counters", "a", 1),
        put("counters", "b", 2),
        put("counters", "c", 3),
        // A collection whose keys share the prefix `row/counters/`.
        put("counters/x", "d", 4),
      ]);
      yield* store.applyRowOps([{ _tag: "Del", collection: "counters", id: RowId.make("b") }]);
      // A body the index does not list, as an interrupted write can leave.
      MutableHashMap.set(
        data,
        "legation/row/counters/zombie",
        Json.stringify({ id: "zombie", version: 1, value: {} })
      );

      const perKey = yield* openStore(kv);
      const expected = yield* perKey.listRows("counters");
      expect(expected.map((row) => row.id)).toEqual(["a", "c"]);

      counts.gets = 0;
      counts.prefixReads = 0;
      expect(yield* store.listRows("counters")).toEqual(expected);
      // The index's bucket directory, then one read of its buckets and one of every row body.
      expect(counts.gets).toBe(1);
      expect(counts.prefixReads).toBe(2);
      expect(yield* store.listRows("counters/x")).toEqual(yield* perKey.listRows("counters/x"));
    })
  );

  it.effect("an empty or absent collection takes no prefix read", () =>
    Effect.gen(function* () {
      const { counts, kv, batch } = countingStore();
      const store = yield* openStore(kv, batch);
      yield* store.applyRowOps([put("counters", "a", 1)]);
      yield* store.applyRowOps([{ _tag: "Del", collection: "counters", id: RowId.make("a") }]);
      counts.prefixReads = 0;
      expect(yield* store.listRows("counters")).toEqual([]);
      expect(yield* store.listRows("missing")).toEqual([]);
      expect(counts.prefixReads).toBe(0);
    })
  );

  it.effect("a legacy whole-collection blob still reads, without a prefix read", () =>
    Effect.gen(function* () {
      const legacy = { a: { id: "a", version: 1, value: { n: 1 } } };
      const seed = [
        // Stamped current, so the open leaves the blob for the read's fallback rather than migrating it.
        ["legation/__layout", "3"],
        ["legation/collections", Json.stringify(["counters"])],
        ["legation/rows/counters", Json.stringify(legacy)],
      ] as const;
      const withSeam = countingStore(seed);
      const without = countingStore(seed);
      const store = yield* openStore(withSeam.kv, withSeam.batch);
      const perKey = yield* openStore(without.kv);
      withSeam.counts.prefixReads = 0;
      const rows = yield* store.listRows("counters");
      expect(rows).toEqual(yield* perKey.listRows("counters"));
      expect(rows.map((row) => row.id)).toEqual(["a"]);
      expect(withSeam.counts.prefixReads).toBe(0);
    })
  );

  it.effect("the journal and the unpulled tail are one prefix read each", () =>
    Effect.gen(function* () {
      const { counts, kv, batch } = countingStore();
      const store = yield* openStore(kv, batch);
      const first = yield* append(store);
      yield* append(store);
      yield* append(store);
      yield* defined(store.commitAcknowledgement)([first], { c: first.mutationId });

      const perKey = yield* openStore(kv);
      counts.prefixReads = 0;
      const journal = yield* store.pendingMutations;
      const unpulled = yield* store.unpulled;
      expect(counts.prefixReads).toBe(2);
      expect(journal).toEqual(yield* perKey.pendingMutations);
      expect(unpulled).toEqual(yield* perKey.unpulled);
      expect(journal.map((match) => match.mutationId)).toEqual([2, 3]);
      expect(unpulled.map((match) => match.mutationId)).toEqual([1]);
    })
  );
});
