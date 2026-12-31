/**
 * Unit tests for the extracted indexes subsystem (`internal/engine/Indexes.ts`):
 * declared and auto-discovered field sets, the build cache, invalidation,
 * confirmed-row delta application, the build race guard, and the
 * pending-journal fallback — each over an in-memory `ClientStore`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as ClientStoreModule from "../ClientStore.js";
import type { ClientStore } from "../ClientStore.js";
import * as CollectionIndex from "../CollectionIndex.js";
import { StoreError } from "../Errors.js";
import * as EngineIndexes from "../internal/engine/Indexes.js";
import type { Indexes } from "../internal/engine/Indexes.js";
import * as Predicate from "../Predicate.js";
import { MutationId, RowId, type Mutation, type PatchOp } from "../Protocol.js";
import * as Subset from "../Subset.js";

/** A journaled mutation; only its presence in the journal matters to the indexes. */
const mutation = (mutationId: number): Mutation => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "todo/put",
  args: { id: "a", value: 1 },
  createdAt: 0,
});

/** A `ReadonlySet` for test deps, built without a native `new Set`. */
const readOnlySet = (values: ReadonlyArray<string>): ReadonlySet<string> =>
  CollectionIndex.fieldNames(CollectionIndex.empty(values));

/** The candidate row ids an `eq` predicate narrows to via the index (empty when unplanable). */
const candidatesOf = (
  index: CollectionIndex.CollectionIndex,
  field: string,
  value: string | number | boolean
) => {
  const plan = CollectionIndex.plan(index, Predicate.eq(field, value));
  return plan === undefined ? [] : [...plan.candidateIds];
};

/** Build an indexes subsystem over a fresh in-memory store with the given seed rows. */
const makeIndexes = (options: {
  readonly seedRows?: ReadonlyArray<{
    readonly collection: string;
    readonly id: string;
    readonly value: unknown;
  }>;
  readonly indexes?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly autoIndex?: boolean;
  readonly journal?: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  readonly touched?: Option.Option<ReadonlySet<string>>;
}) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    yield* Effect.forEach(
      options.seedRows ?? [],
      (row) =>
        store.putRow(row.collection, {
          id: RowId.make(row.id),
          version: 1,
          value: row.value,
        }),
      { concurrency: 1, discard: true }
    );
    const indexes = yield* EngineIndexes.make({
      store,
      indexes: options.indexes ?? {},
      autoIndex: options.autoIndex ?? false,
      journal: options.journal ?? Effect.succeed([]),
      collectionsTouchedByMutations: () => Effect.succeed(options.touched ?? Option.none()),
    });

    return { store, indexes };
  });

describe("Indexes", () => {
  it.effect("builds over declared fields from confirmed rows and caches the index", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [
          { collection: "todos", id: "a", value: { done: false } },
          { collection: "todos", id: "b", value: { done: true } },
        ],
        indexes: { todos: ["done"] },
      });
      const index = yield* indexes.indexForCollection("todos");
      expect(index).toBeDefined();
      if (index === undefined) return;
      expect([...CollectionIndex.fieldNames(index)]).toEqual(["done"]);
      expect(candidatesOf(index, "done", true)).toEqual([RowId.make("b")]);
      // Cached: the same instance is served until invalidated.
      expect(yield* indexes.indexForCollection("todos")).toBe(index);
    })
  );

  it.effect("returns undefined for a collection with no indexed fields", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({ indexes: { todos: ["done"] } });
      expect(yield* indexes.indexForCollection("other")).toBeUndefined();
    })
  );

  it.effect("reads the journal only for a collection with an indexed field", () =>
    Effect.gen(function* () {
      let reads = 0;
      const { indexes } = yield* makeIndexes({
        indexes: { todos: ["done"] },
        journal: Effect.sync(() => {
          reads += 1;
          return [];
        }),
      });
      yield* indexes.indexForCollection("other");
      expect(reads).toBe(0);
      yield* indexes.indexForCollection("todos");
      expect(reads).toBe(1);
    })
  );

  it.effect("autoIndex discovers fields from subset predicates", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [{ collection: "todos", id: "a", value: { done: true } }],
        autoIndex: true,
      });
      // No declared or discovered fields yet: nothing to build.
      expect(yield* indexes.indexForCollection("todos")).toBeUndefined();
      yield* indexes.noteAutoIndexFields(
        Subset.make({ collection: "todos", where: Predicate.eq("done", true) })
      );
      const index = yield* indexes.indexForCollection("todos");
      expect(index).toBeDefined();
      if (index === undefined) return;
      expect([...CollectionIndex.fieldNames(index)]).toEqual(["done"]);
      expect(candidatesOf(index, "done", true)).toEqual([RowId.make("a")]);
    })
  );

  it.effect("noteAutoIndexFields is a no-op when autoIndex is off", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [{ collection: "todos", id: "a", value: { done: true } }],
      });
      yield* indexes.noteAutoIndexFields(
        Subset.make({ collection: "todos", where: Predicate.eq("done", true) })
      );
      expect(yield* indexes.indexForCollection("todos")).toBeUndefined();
    })
  );

  it.effect("update applies Put and Del deltas to the built index in place", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [{ collection: "todos", id: "a", value: { done: false } }],
        indexes: { todos: ["done"] },
      });
      const index = yield* indexes.indexForCollection("todos");
      expect(index).toBeDefined();
      if (index === undefined) return;
      const put: PatchOp = {
        _tag: "Put",
        collection: "todos",
        id: RowId.make("b"),
        version: 1,
        value: { done: true },
      };
      yield* indexes.update([put]);
      // The same instance, mutated in place.
      expect(yield* indexes.indexForCollection("todos")).toBe(index);
      expect(candidatesOf(index, "done", true)).toEqual([RowId.make("b")]);
      const del: PatchOp = { _tag: "Del", collection: "todos", id: RowId.make("b") };
      yield* indexes.update([del]);
      expect(candidatesOf(index, "done", true)).toEqual([]);
    })
  );

  it.effect("a Clear has every index built again from the rows that stay", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [
          { collection: "todos", id: "a", value: { done: true } },
          { collection: "other", id: "x", value: { done: true } },
        ],
        indexes: { todos: ["done"], other: ["done"] },
      });
      const todos = yield* indexes.indexForCollection("todos");
      const other = yield* indexes.indexForCollection("other");
      expect(todos).toBeDefined();
      expect(other).toBeDefined();
      const clear: PatchOp = { _tag: "Clear" };
      yield* indexes.update([clear]);
      const rebuilt = yield* indexes.indexForCollection("todos");
      expect(rebuilt).toBeDefined();
      expect(rebuilt).not.toBe(todos);
      expect(yield* indexes.indexForCollection("other")).not.toBe(other);
    })
  );

  it.effect("invalidateAll forces a rebuild that sees newer store rows", () =>
    Effect.gen(function* () {
      const { store, indexes } = yield* makeIndexes({
        seedRows: [{ collection: "todos", id: "a", value: { done: false } }],
        indexes: { todos: ["done"] },
      });
      const first = yield* indexes.indexForCollection("todos");
      expect(first).toBeDefined();
      if (first === undefined) return;
      yield* store.putRow("todos", { id: RowId.make("b"), version: 1, value: { done: true } });
      yield* indexes.invalidateAll;
      const second = yield* indexes.indexForCollection("todos");
      expect(second).toBeDefined();
      if (second === undefined) return;
      expect(second).not.toBe(first);
      expect(candidatesOf(second, "done", true)).toEqual([RowId.make("b")]);
    })
  );

  it.effect("falls back to a full scan while a pending mutation touches the collection", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [{ collection: "todos", id: "a", value: { done: true } }],
        indexes: { todos: ["done"] },
        journal: Effect.succeed([mutation(1)]),
        touched: Option.some(readOnlySet(["todos"])),
      });
      expect(yield* indexes.indexForCollection("todos")).toBeUndefined();
    })
  );

  it.effect("keeps serving the index when the pending mutation touches another collection", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [{ collection: "todos", id: "a", value: { done: true } }],
        indexes: { todos: ["done"] },
        journal: Effect.succeed([mutation(1)]),
        touched: Option.some(readOnlySet(["other"])),
      });
      expect(yield* indexes.indexForCollection("todos")).toBeDefined();
    })
  );

  it.effect("falls back when the touched set is unknown", () =>
    Effect.gen(function* () {
      const { indexes } = yield* makeIndexes({
        seedRows: [{ collection: "todos", id: "a", value: { done: true } }],
        indexes: { todos: ["done"] },
        journal: Effect.succeed([mutation(1)]),
      });
      expect(yield* indexes.indexForCollection("todos")).toBeUndefined();
    })
  );

  it.effect(
    "a write racing the build discards the install and the build gives up after 3 attempts",
    () =>
      Effect.gen(function* () {
        const store = yield* ClientStoreModule.makeMemory;
        yield* store.putRow("todos", { id: RowId.make("a"), version: 1, value: { done: true } });
        const slot = yield* Ref.make<Option.Option<Indexes>>(Option.none());
        const racingStore: ClientStore = {
          ...store,
          listRows: (collection) =>
            Effect.flatMap(store.listRows(collection), (rows) =>
              Effect.flatMap(Ref.get(slot), (current) =>
                Option.match(current, {
                  onNone: () => Effect.succeed(rows),
                  onSome: (indexes) =>
                    Effect.as(
                      indexes.update([
                        {
                          _tag: "Put",
                          collection,
                          id: RowId.make("racer"),
                          version: 1,
                          value: { done: true },
                        },
                      ]),
                      rows
                    ),
                })
              )
            ),
        };
        const indexes = yield* EngineIndexes.make({
          store: racingStore,
          indexes: { todos: ["done"] },
          autoIndex: false,
          journal: Effect.succeed([]),
          collectionsTouchedByMutations: () => Effect.succeedNone,
        });
        yield* Ref.set(slot, Option.some(indexes));
        // Every build attempt loses its race to the write, so after the retry
        // budget the caller gets the full-scan cue.
        expect(yield* indexes.indexForCollection("todos")).toBeUndefined();
      })
  );
});
