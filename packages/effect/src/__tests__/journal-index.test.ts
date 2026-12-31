/**
 * The key-value store's journal index: past 128 entries the oldest are kept in buckets, so an append
 * rewrites a bucket's worth however long the journal is. Every operation leaves the journal the memory
 * store has, a write cut short leaves it as it was before or after, and a list an earlier engine wrote
 * is read and split at the next write.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import { AtomicKeyValue } from "../AtomicKeyValue.js";
import type { ClientStore } from "../ClientStore.js";
import * as ClientStoreModule from "../ClientStore.js";
import type { StoreError } from "../Errors.js";
import * as Json from "../internal/Json.js";
import { type Mutation, MutationId } from "../Protocol.js";

const HEAD = "legation/journalIndex";
const bucketsIn = (data: ReadonlyMap<string, string>) =>
  [...data.keys()].filter((key) => key.startsWith("legation/journalBucket/")).toSorted();

class Cut extends Schema.TaggedError<Cut, { readonly brand: unique symbol }>()("Cut", {}) {}

/** A key-value store over `data` that counts what is written, and stops for good after `writes`. */
const device = (data = new Map<string, string>(), writes = Infinity) => {
  const seen = { writes: 0, bytes: 0 };
  const change = (apply: () => void) =>
    Effect.suspend(() => {
      if (seen.writes >= writes) return Effect.die(new Cut());
      seen.writes += 1;
      apply();
      return Effect.void;
    });
  const kv = KeyValueStore.makeStringOnly({
    get: (key) => Effect.sync(() => data.get(key)),
    set: (key, value) =>
      change(() => {
        seen.bytes += value.length;
        data.set(key, value);
      }),
    remove: (key) => change(() => void data.delete(key)),
    clear: Effect.sync(() => data.clear()),
    size: Effect.sync(() => data.size),
    keys: Effect.sync(() => [...data.keys()]),
  });
  const atomic = AtomicKeyValue.of({
    apply: (ops) =>
      change(() =>
        Array.forEach(ops, (op) => {
          if (Predicate.isTagged(op, "Set")) data.set(op.key, op.value);
          else data.delete(op.key);
        })
      ),
  });
  const open = ClientStoreModule.makeKeyValue().pipe(
    Effect.provideService(KeyValueStore.KeyValueStore, kv)
  );
  return { data, seen, open, openAtomic: Effect.provideService(open, AtomicKeyValue, atomic) };
};

const entry = (mutationId: number, clientId = "c1"): Mutation => ({
  clientId,
  mutationId: MutationId.make(mutationId),
  mutator: "noop",
  args: { n: mutationId },
  createdAt: 0,
});
const next = (store: ClientStore, clientId = "c1") =>
  store.appendNext({ clientId, mutator: "noop", args: {}, createdAt: 0 });
const appendMany = (store: ClientStore, count: number, clientId = "c1") =>
  Effect.forEach(Array.range(1, count), () => next(store, clientId), {
    concurrency: 1,
    discard: true,
  });
/** A write in three from another client. */
const interleaved = (count: number) => (store: ClientStore) =>
  Effect.forEach(Array.range(1, count), (total) => next(store, total % 3 === 0 ? "c2" : "c1"), {
    concurrency: 1,
  });
const keysOf = (store: ClientStore) =>
  Effect.map(
    store.pendingMutations,
    Array.map(({ clientId, mutationId }) => `${clientId}#${mutationId}`)
  );
const range = (from: number, to: number) =>
  Array.map(Array.range(from, to), (count) => `c1#${count}`);

describe("the journal index", () => {
  it.effect("an append to a long journal writes no more than one to a short one", () =>
    Effect.gen(function* () {
      const { seen, open, data } = device();
      const store = yield* open;
      yield* appendMany(store, 1000);
      const before = seen.bytes;
      yield* appendMany(store, 128);
      expect((seen.bytes - before) / 128).toBeLessThan(6000);
      expect(bucketsIn(data)).toHaveLength(8);
      expect(yield* store.pendingCount).toBe(1128);
      expect(yield* keysOf(store)).toEqual(range(1, 1128));
    })
  );

  it.effect("up to 128 entries it is the array an earlier engine reads, and past that is not", () =>
    Effect.gen(function* () {
      const { data, open } = device();
      const store = yield* open;
      yield* appendMany(store, 128);
      expect(Json.parse(data.get(HEAD) ?? "")).toHaveLength(128);
      expect(bucketsIn(data)).toEqual([]);
      yield* next(store);
      expect(Json.parse(data.get(HEAD) ?? "")).not.toBeInstanceOf(globalThis.Array);
      // Short again, it goes back to the array, and leaves no bucket behind.
      yield* store.acknowledge("c1", 128);
      expect(Json.parse(data.get(HEAD) ?? "")).toEqual([{ clientId: "c1", mutationId: 129 }]);
      expect(bucketsIn(data)).toEqual([]);
    })
  );

  it.effect("a long array an earlier engine left is read, and split at the next write", () =>
    Effect.gen(function* () {
      const old = Array.makeBy(500, (index) => entry(index + 1));
      const { data, open } = device(
        new Map([
          ["legation/__layout", "3"],
          [HEAD, Json.stringify(old.map(({ clientId, mutationId }) => ({ clientId, mutationId })))],
          ...old.map(
            (match) => [`legation/journal/c1/${match.mutationId}`, Json.stringify(match)] as const
          ),
        ])
      );
      const store = yield* open;
      expect(yield* store.pendingCount).toBe(500);
      expect(yield* store.pendingMutations).toEqual(old);
      // The counter was never written, so the id comes from the list.
      expect((yield* next(store)).mutationId).toBe(501);
      expect(bucketsIn(data)).toHaveLength(3);
      expect(yield* keysOf(store)).toEqual(range(1, 501));
    })
  );

  it.effect("the next id follows entries that are in buckets, without their counter", () =>
    Effect.gen(function* () {
      const { data, open } = device();
      const store = yield* open;
      yield* Effect.forEach(Array.range(1, 128), (count) => store.appendMutation(entry(count)), {
        concurrency: 1,
        discard: true,
      });
      expect(data.has("legation/counters")).toBe(false);
      yield* appendMany(store, 1, "c2");
      expect(bucketsIn(data)).toHaveLength(1);
      expect((yield* next(store)).mutationId).toBe(129);
    })
  );

  it.effect("a missing bucket fails the read, and is not taken for an empty one", () =>
    Effect.gen(function* () {
      const { data, open } = device();
      const store = yield* open;
      yield* appendMany(store, 200);
      data.delete("legation/journalBucket/0");
      const failure = yield* Effect.flip(store.pendingMutations);
      expect(failure.message).toContain("journalBucket/0");
    })
  );

  it.effect.each(["key by key", "in batches"] as const)(
    "holds what the memory store does through every operation, written %s",
    (how) =>
      Effect.gen(function* () {
        const { data, open, openAtomic } = device();
        const store = yield* how === "in batches" ? openAtomic : open;
        const memory = yield* ClientStoreModule.makeMemory;
        const both = (run: (store: ClientStore) => Effect.Effect<unknown, StoreError>) =>
          Effect.gen(function* () {
            yield* run(memory);
            yield* run(store);
            expect(yield* store.pendingMutations).toEqual(yield* memory.pendingMutations);
            expect(yield* store.pendingCount).toBe(yield* memory.pendingCount);
          });
        yield* both(interleaved(600));
        // One client's leave holes in every bucket.
        yield* both((to) => to.acknowledge("c2", 150));
        yield* both(interleaved(100));
        yield* both((to) => to.compactPending("c1", [200, 201, 390, 460]));
        yield* both(interleaved(50));
        yield* both((to) =>
          to.commitAcknowledgement === undefined
            ? to.acknowledge("c1", 300)
            : to.commitAcknowledgement([], { c1: 300 })
        );
        yield* both((to) => to.quarantinePending("alice"));
        expect(bucketsIn(data)).toEqual([]);
        yield* both(interleaved(20));
        yield* both((to) => to.releaseQuarantine("alice"));
        yield* both(interleaved(200));
        yield* both((to) => to.acknowledge("c1", 10_000));
        yield* both((to) => to.acknowledge("c2", 10_000));
        expect(bucketsIn(data)).toEqual([]);
      })
  );

  it.effect.each([
    ["an append that fills the list", 128, (store: ClientStore) => Effect.asVoid(next(store))],
    ["an acknowledgement", 400, (store: ClientStore) => store.acknowledge("c1", 300)],
    ["a compaction", 400, (store: ClientStore) => Effect.asVoid(store.compactPending("c1", [130]))],
  ] as const)("%s cut short at any write is whole after the next start", ([, held, run]) =>
    Effect.gen(function* () {
      const seed = device();
      yield* appendMany(yield* seed.open, held);
      const full = device(new Map(seed.data));
      const store = yield* full.open;
      const before = yield* keysOf(store);
      const start = full.seen.writes;
      yield* run(store);
      const after = yield* keysOf(store);
      const steps = full.seen.writes - start;
      yield* Effect.forEach(
        Array.makeBy(steps, (index) => index),
        Effect.fnUntraced(function* (cut) {
          const opening = device(new Map(seed.data));
          yield* opening.open;
          const cutShort = device(new Map(seed.data), opening.seen.writes + cut);
          yield* Effect.exit(Effect.flatMap(cutShort.open, run));
          const reopened = yield* device(cutShort.data).open;
          const found = yield* keysOf(reopened);
          // An acknowledgement cut short may have dropped only some of what it was to drop.
          const kept = Array.intersection(before, after);
          expect(Array.intersection(found, kept)).toEqual(kept);
          expect(Array.difference(found, Array.union(before, after))).toEqual([]);
          expect(yield* reopened.pendingCount).toBe(found.length);
          const last = Number(found.at(-1)?.slice("c1#".length));
          expect((yield* next(reopened)).mutationId).toBe(last + 1);
          // No gap, which a server refuses to pass.
          const first = Number(found[0]?.slice("c1#".length));
          expect(found).toEqual(range(first, last));
        }),
        { concurrency: 1, discard: true }
      );
    })
  );
});
