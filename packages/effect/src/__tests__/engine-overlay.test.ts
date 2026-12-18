/**
 * Unit tests for the extracted overlay subsystem (`internal/engine/Overlay.ts`):
 * the materialized view cache, the unpulled tail, journal reading, mutation
 * application, and push acknowledgement — each over an in-memory `ClientStore`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ClientStoreModule from "../ClientStore.js";
import * as EngineOverlay from "../internal/engine/Overlay.js";
import * as Mutator from "../Mutator.js";
import { MutationId, RowId, type Mutation, type PushResponse } from "../Protocol.js";
import * as Subset from "../Subset.js";

const PutArgs = Schema.Struct({ id: Schema.String, value: Schema.Finite });
type PutArgs = typeof PutArgs.Type;

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/put", PutArgs),
    local: (args: PutArgs, writer) => writer.put("todos", RowId.make(args.id), args.value),
  },
  {
    mutator: Mutator.make("todo/del", Schema.Struct({ id: Schema.String })),
    local: (args: { id: string }, writer) => writer.del("todos", RowId.make(args.id)),
  },
]);

const mutation = (
  mutationId: number,
  mutator = "todo/put",
  args: Schema.Json = { id: "a", value: 1 }
): Mutation => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator,
  args,
  createdAt: 0,
});

/** Build an overlay over a fresh in-memory store with the given seed rows. */
const makeOverlay = (
  seedRows: ReadonlyArray<{
    readonly collection: string;
    readonly id: string;
    readonly value: unknown;
  }> = [],
  pending: ReadonlyArray<Mutation> = [],
  unpulled: ReadonlyArray<Mutation> = []
) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    yield* Effect.forEach(
      seedRows,
      (row) =>
        store.putRow(row.collection, {
          id: RowId.make(row.id),
          version: 1,
          value: row.value,
        }),
      { concurrency: 1, discard: true }
    );
    yield* Effect.forEach(pending, (m) => store.appendMutation(m), {
      concurrency: 1,
      discard: true,
    });
    if (Arr.isReadonlyArrayNonEmpty(unpulled)) {
      yield* store.parkUnpulled(unpulled);
    }
    const subscriptions = yield* Ref.make<ReadonlyArray<Subset.Subset>>([]);
    const namedSubs = yield* Ref.make<
      ReadonlyArray<{ readonly name: string; readonly argsEncoded: unknown; readonly key: string }>
    >([]);
    const overlay = yield* EngineOverlay.make({
      store,
      mutators,
      checkReplayable: false,
      subscriptions,
      namedSubs,
      resolveNamedSubset: () => () => Effect.succeedNone,
      sampleJournalDepth: Effect.void,
      settleOwnApplied: () => () => Effect.void,
      isCoveredBy: (lastMutationIds, m) =>
        Option.exists(
          Option.fromUndefinedOr(lastMutationIds[m.clientId]),
          (upTo) => m.mutationId <= upTo
        ),
    });
    return { store, overlay };
  });

describe("Overlay", () => {
  it.effect("materialize replays confirmed rows + pending journal", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay(
        [{ collection: "todos", id: "a", value: 0 }],
        [mutation(1, "todo/put", { id: "b", value: 2 })]
      );
      const view = yield* overlay.materialize;
      expect(view.get("todos")?.get(RowId.make("a"))?.value).toBe(0);
      expect(view.get("todos")?.get(RowId.make("b"))?.value).toBe(2);
    })
  );

  it.effect("materialize caches: second call returns the same view instance", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay([{ collection: "todos", id: "a", value: 0 }]);
      const first = yield* overlay.materialize;
      const second = yield* overlay.materialize;
      expect(second).toBe(first);
    })
  );

  it.effect("invalidate drops the cache: next materialize recomputes", () =>
    Effect.gen(function* () {
      const { store, overlay } = yield* makeOverlay(
        [{ collection: "todos", id: "a", value: 0 }],
        [mutation(1, "todo/put", { id: "a", value: 1 })]
      );
      const first = yield* overlay.materialize;
      yield* overlay.invalidate;
      // Write a new confirmed row and a new pending mutation, then re-materialize.
      yield* store.putRow("todos", { id: RowId.make("b"), version: 1, value: 9 });
      yield* store.appendMutation(mutation(2, "todo/put", { id: "b", value: 10 }));
      const second = yield* overlay.materialize;
      expect(second).not.toBe(first);
      expect(second.get("todos")?.get(RowId.make("b"))?.value).toBe(10);
    })
  );

  it.effect("journal combines unpulled tail, forms, then pending", () =>
    Effect.gen(function* () {
      const tail = mutation(1);
      const pending = mutation(2);
      const { overlay } = yield* makeOverlay([], [pending], [tail]);
      const journal = yield* overlay.journal;
      expect(journal.map((m) => m.mutationId)).toEqual([1, 2]);
    })
  );

  it.effect("tail reads the unpulled copy; stale flag triggers a store re-read", () =>
    Effect.gen(function* () {
      const { store, overlay } = yield* makeOverlay([], [], [mutation(1)]);
      expect((yield* overlay.tail).map((m) => m.mutationId)).toEqual([1]);
      // Park another entry directly in the store, mark the copy stale, re-read.
      yield* store.parkUnpulled([mutation(2)]);
      yield* Ref.set(overlay.state.unpulledStale, true);
      expect((yield* overlay.tail).map((m) => m.mutationId)).toEqual([1, 2]);
    })
  );

  it.effect("applyMutationLocked patches the warm cache incrementally", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay([{ collection: "todos", id: "a", value: 0 }]);
      const before = yield* overlay.materialize;
      const change = yield* Semaphore.withPermit(
        overlay.state.lock,
        overlay.applyMutationLocked(
          "todo/put",
          { id: "b", value: 5 },
          { id: "b", value: 5 },
          { _tag: "Warm", view: before }
        )
      );
      expect(change._tag).toBe("Patch");
      const after = yield* overlay.materialize;
      // The warm cache was patched in place: same view instance, new row visible.
      expect(after).toBe(before);
      expect(after.get("todos")?.get(RowId.make("b"))?.value).toBe(5);
    })
  );

  it.effect("applyMutationLocked on a cold cache falls back to replay", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay([], [mutation(1, "todo/put", { id: "a", value: 1 })]);
      // Cache is cold; the caller replays the journal before applying the new mutation.
      const change = yield* Semaphore.withPermit(
        overlay.state.lock,
        Effect.gen(function* () {
          const base: EngineOverlay.OverlayBase = {
            _tag: "Cold",
            journalBefore: yield* overlay.journalLocked,
          };
          return yield* overlay.applyMutationLocked(
            "todo/put",
            { id: "b", value: 2 },
            { id: "b", value: 2 },
            base
          );
        })
      );
      expect(change._tag).toBe("Patch");
      const view = yield* overlay.materialize;
      expect(view.get("todos")?.get(RowId.make("a"))?.value).toBe(1);
      expect(view.get("todos")?.get(RowId.make("b"))?.value).toBe(2);
    })
  );

  it.effect("applyMutationLocked with an unknown mutator drops the cache and rebuilds", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay([{ collection: "todos", id: "a", value: 0 }]);
      const view = yield* overlay.materialize; // warm the cache
      const change = yield* Semaphore.withPermit(
        overlay.state.lock,
        overlay.applyMutationLocked("unknown/mutator", {}, {}, { _tag: "Warm", view })
      );
      expect(change).toEqual(EngineOverlay.REBUILD);
      expect(yield* Ref.get(overlay.state.cache)).toEqual(Option.none());
    })
  );

  it.effect("acknowledgePushed parks applied entries on the tail and trims the journal", () =>
    Effect.gen(function* () {
      const { store, overlay } = yield* makeOverlay([], [mutation(1), mutation(2)]);
      const response: PushResponse = {
        lastMutationIds: { c1: MutationId.make(2) },
        rejected: [],
      };
      const rejected = yield* overlay.acknowledgePushed(response);
      expect(rejected).toEqual([]);
      // Journal is trimmed, tail holds the applied entries.
      expect(yield* store.pendingMutations).toEqual([]);
      expect((yield* overlay.tail).map((m) => m.mutationId)).toEqual([1, 2]);
      // The cache was invalidated.
      expect(yield* Ref.get(overlay.state.cache)).toEqual(Option.none());
    })
  );

  it.effect("acknowledgePushed returns rejected entries without parking them", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay([], [mutation(1), mutation(2)]);
      const response: PushResponse = {
        lastMutationIds: { c1: MutationId.make(2) },
        rejected: [{ clientId: "c1", mutationId: MutationId.make(2), reason: "no" }],
      };
      const rejected = yield* overlay.acknowledgePushed(response);
      expect(rejected.map((m) => m.mutationId)).toEqual([2]);
      // Only the applied entry is parked on the tail.
      expect((yield* overlay.tail).map((m) => m.mutationId)).toEqual([1]);
    })
  );

  it.effect("collectionRows merges confirmed rows with the overlay", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay(
        [
          { collection: "todos", id: "a", value: 0 },
          { collection: "todos", id: "b", value: 1 },
        ],
        [
          mutation(1, "todo/put", { id: "b", value: 99 }),
          mutation(2, "todo/put", { id: "c", value: 3 }),
        ]
      );
      const rows = yield* overlay.collectionRows("todos");
      expect(rows.get(RowId.make("a"))?.value).toBe(0);
      expect(rows.get(RowId.make("b"))?.value).toBe(99); // overlaid
      expect(rows.get(RowId.make("c"))?.value).toBe(3); // overlay-only
    })
  );

  it.effect("collectionsTouchedByMutations unions the collections each mutation writes", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay();
      const touched = yield* overlay.collectionsTouchedByMutations([
        mutation(1, "todo/put", { id: "a", value: 1 }),
        mutation(2, "todo/del", { id: "b" }),
      ]);
      expect(Option.map(touched, (collections) => [...collections])).toEqual(
        Option.some(["todos"])
      );
    })
  );

  it.effect("collectionsTouchedByMutations returns none for an unknown mutator", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay();
      const touched = yield* overlay.collectionsTouchedByMutations([
        mutation(1, "unknown/mutator", {}),
      ]);
      expect(Option.isNone(touched)).toBe(true);
    })
  );

  it.effect("locked variants read the journal and tail under the permit", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay([], [mutation(1)]);
      const result = yield* Semaphore.withPermit(
        overlay.state.lock,
        Effect.gen(function* () {
          const journal = yield* overlay.journalLocked;
          const tail = yield* overlay.tailLocked;
          return {
            journalIds: journal.map((m) => m.mutationId),
            tailIds: tail.map((m) => m.mutationId),
          };
        })
      );
      expect(result.journalIds).toEqual([1]);
      expect(result.tailIds).toEqual([]);
    })
  );

  it.effect("clearTail drops the unpulled tail and in-flight forms", () =>
    Effect.gen(function* () {
      const { store, overlay } = yield* makeOverlay([], [], [mutation(1)]);
      yield* Ref.update(overlay.state.formsInFlight, (forms) => [...forms, mutation(2)]);
      yield* overlay.clearTail;
      expect(yield* store.unpulled).toEqual([]);
      expect(yield* Ref.get(overlay.state.unpulled)).toEqual([]);
      expect(yield* Ref.get(overlay.state.formsInFlight)).toEqual([]);
    })
  );

  it.effect("reloadTail re-reads the store's tail into the in-memory copy", () =>
    Effect.gen(function* () {
      const { store, overlay } = yield* makeOverlay([], [], [mutation(1)]);
      yield* store.parkUnpulled([mutation(2)]);
      yield* overlay.reloadTail;
      expect((yield* Ref.get(overlay.state.unpulled)).map((m) => m.mutationId)).toEqual([1, 2]);
      expect(yield* Ref.get(overlay.state.unpulledStale)).toBe(false);
    })
  );

  it.effect("writesOf tracks the rows a materialized view wrote", () =>
    Effect.gen(function* () {
      const { overlay } = yield* makeOverlay(
        [{ collection: "todos", id: "a", value: 0 }],
        [mutation(1, "todo/put", { id: "b", value: 2 })]
      );
      const view = yield* overlay.materialize;
      const writes = overlay.writesOf(view);
      // The replay wrote row "b" (the pending mutation's put).
      expect([...writes.values()].map((r) => r.id)).toEqual([RowId.make("b")]);
    })
  );
});
