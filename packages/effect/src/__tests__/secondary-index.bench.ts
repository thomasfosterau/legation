/**
 * Secondary-index benchmark: a point-predicate `query` over a 50k-row
 * collection, indexed vs unindexed — the acceptance criterion is the indexed
 * path dropping from O(n) (`Subset.apply`'s full scan) to O(hits) (index
 * lookup + residual test over just the matches).
 *
 * Named `*.bench.ts` so `vitest run` (test mode) ignores it; run with
 * `bun run bench` (`vitest bench`). Kept out of the coverage/test path.
 *
 * vitest 5 prints a "Benchmark Warning … accessed module export getters too
 * many times" here: the residual test calls `Predicate.test` /
 * `Predicate.compareText` through the module runner's export getters (the
 * bench imports source, not a bundle), so every call pays a getter. Both
 * cases pay it, so the indexed-vs-unindexed comparison stands; absolute
 * numbers read slightly high. See
 * https://vitest.dev/guide/benchmarking#module-runner-overhead.
 */
import * as Predicate from "effect/Predicate";
import * as Defined from "../Defined.js";
import { describe, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ClientEngineModule from "../ClientEngine.js";
import { ClientStore, type StoredRow } from "../ClientStore.js";
import * as Mutator from "../Mutator.js";
import type { Mutation, PatchOp } from "../Protocol.js";
import * as RowPredicate from "../Predicate.js";
import * as Subset from "../Subset.js";
import { layerInMemory, ServerHandler } from "../Transport.js";
import { awaitPromise } from "./await-promise.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";

const ROWS = 50_000;

// `ClientStore.makeMemory`'s copy-on-write row map recreates the *whole*
// per-collection `Map` on every single `putRow`/`applyRowOps` entry (see its
// implementation) — O(collection size) per write, so bulk-loading 50k rows
// through it is O(n²) and swamps the benchmark with setup cost, not the
// query-path cost under test. A plain mutable store sidesteps that (a
// pre-existing `ClientStore.makeMemory` write-path cost, orthogonal to this
// issue) so the timed section only ever measures `query`.
const makeBulkSeededStore = (
  rows: ReadonlyArray<{ readonly id: string; readonly priority: number; readonly done: boolean }>
): Effect.Effect<ClientStore> =>
  Effect.sync(() => {
    const collections = new Map<string, Map<RowId, StoredRow>>([
      [
        "items",
        new Map(
          rows.map((row) => [
            RowId.make(row.id),
            { id: RowId.make(row.id), version: 1, value: row },
          ])
        ),
      ],
    ]);
    const collectionOf = (name: string) => {
      const existing = collections.get(name);
      if (existing !== undefined) return existing;
      const created = new Map<RowId, StoredRow>();
      collections.set(name, created);
      return created;
    };
    let journal: ReadonlyArray<Mutation> = [];
    let unpulled: ReadonlyArray<Mutation> = [];
    let cookie: string | undefined;
    let identity: string | undefined;
    const counters = new Map<string, number>();
    const quarantine = new Map<string, ReadonlyArray<Mutation>>();
    return ClientStore.of({
      getRow: (collection, id) => Effect.sync(() => collections.get(collection)?.get(id)),
      listRows: (collection) =>
        Effect.sync(() => [...(collections.get(collection)?.values() ?? [])]),
      listCollections: Effect.sync(() => [...collections.keys()]),
      getLocalRow: () => Effect.succeedNone,
      listLocalRows: () => Effect.succeed([]),
      listLocalCollections: Effect.succeed([]),
      applyLocalOps: () => Effect.void,
      clearLocalRows: Effect.void,
      putRow: (collection, row) =>
        Effect.sync(() => void collectionOf(collection).set(row.id, row)),
      delRow: (collection, id) => Effect.sync(() => void collections.get(collection)?.delete(id)),
      clearRows: Effect.sync(() => collections.clear()),
      applyRowOps: (ops: ReadonlyArray<PatchOp>) =>
        Effect.sync(() => {
          Array.forEach(ops, (op) => {
            if (Predicate.isTagged(op, "Put"))
              collectionOf(op.collection).set(op.id, {
                id: op.id,
                version: op.version,
                value: op.value,
              });
            else if (Predicate.isTagged(op, "Del")) collections.get(op.collection)?.delete(op.id);
            else collections.clear();
          });
        }),
      appendMutation: (mutation) => Effect.sync(() => void (journal = journal.concat(mutation))),
      pendingMutations: Effect.sync(() => journal),
      pendingCount: Effect.sync(() => journal.length),
      acknowledge: (clientId, upTo) =>
        Effect.sync(
          () =>
            void (journal = journal.filter(
              (match) => match.clientId !== clientId || match.mutationId > upTo
            ))
        ),
      // Paced compaction plays no part in a query-path benchmark.
      compactPending: () => Effect.succeed({ dropped: [], renumbered: [] }),
      markSent: () => Effect.void,
      appendNext: (draft) =>
        Effect.sync(() => {
          const mutationId = MutationId.make((counters.get(draft.clientId) ?? 0) + 1);
          counters.set(draft.clientId, mutationId);
          const mutation = { ...draft, mutationId };
          journal = journal.concat(mutation);
          return mutation;
        }),
      nextMutationId: (clientId) =>
        Effect.sync(() => {
          const next = MutationId.make((counters.get(clientId) ?? 0) + 1);
          counters.set(clientId, next);
          return next;
        }),
      mutationCounters: Effect.sync(() => Record.fromEntries(counters)),
      raiseMutationCounters: (raise) =>
        Effect.forEach(
          Record.toEntries(raise),
          ([clientId, id]) =>
            Effect.sync(() => {
              if ((counters.get(clientId) ?? 0) < id) counters.set(clientId, id);
            }),
          { concurrency: 1, discard: true }
        ),
      // Nothing parks here: no push is acknowledged in a query-path benchmark, so the tail stays
      // empty. The members below are a working contract for the store, not a fixture the bench reads.
      unpulled: Effect.sync(() => unpulled),
      parkUnpulled: (mutations) => Effect.sync(() => void (unpulled = unpulled.concat(mutations))),
      beginRelease: () => Effect.void,
      releaseUnpulled: (lastMutationIds) =>
        Effect.sync(
          () =>
            void (unpulled = unpulled.filter(
              (match) => !(match.mutationId <= (lastMutationIds[match.clientId] ?? 0))
            ))
        ),
      finishRelease: Effect.void,
      clearUnpulled: Effect.sync(() => void (unpulled = [])),
      getCookie: Effect.sync(() => cookie),
      setCookie: (value) => Effect.sync(() => void (cookie = value)),
      clearCookie: Effect.sync(() => void (cookie = undefined)),
      // The identity boundary plays no part in a query-path benchmark: this
      // store is never stamped and never quarantines.
      getIdentity: Effect.sync(() => identity),
      setIdentity: (fingerprint) => Effect.sync(() => void (identity = fingerprint)),
      quarantinePending: (fingerprint) =>
        Effect.sync(() => {
          const moved = journal;
          quarantine.set(fingerprint, [...(quarantine.get(fingerprint) ?? []), ...moved]);
          journal = [];
          return moved.length;
        }),
      quarantinedMutations: (fingerprint) => Effect.sync(() => quarantine.get(fingerprint) ?? []),
      quarantines: Effect.sync(() => [...quarantine.keys()]),
      releaseQuarantine: (fingerprint) =>
        Effect.sync(() => {
          const held = quarantine.get(fingerprint) ?? [];
          journal = journal.concat(held);
          quarantine.delete(fingerprint);
          return held.length;
        }),
      discardQuarantine: (fingerprint) => Effect.sync(() => void quarantine.delete(fingerprint)),
    });
  });

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("item/set", Schema.Unknown),
    local: (value: { id: string }, localWriter) =>
      localWriter.put("items", RowId.make(value.id), value),
  },
]);

const noopHandler: ServerHandler = {
  handlePush: () => Effect.succeed({ lastMutationIds: {} }),
  handlePull: () => Effect.succeed({ patch: [], cookie: "c", lastMutationIds: {} }),
  handleRead: () => Effect.succeed({ rows: [] }),
  pokes: () => Stream.empty,
};

const rows = globalThis.Array.from({ length: ROWS }, (_, index) => ({
  id: `r${index}`,
  priority: index % 100, // a selective point predicate matches ~1/100th of the collection
  done: index % 2 === 0,
}));

// Each engine is built inside the test, in the test's scope, so engine setup (seeding 50k rows)
// happens once and only the timed `query` call repeats per iteration.
const buildEngine = (indexed: boolean) =>
  Effect.gen(function* () {
    const store = yield* makeBulkSeededStore(rows);
    const transport = yield* Layer.build(
      layerInMemory(ClientGroupId.make(`bench-${indexed}`)).pipe(
        Layer.provide(Layer.succeed(ServerHandler)(noopHandler))
      )
    );
    const engine = yield* ClientEngineModule.make({
      clientId: "bench",
      clientGroupId: ClientGroupId.make(`bench-${indexed}`),
      mutators,
      ...Defined.fields({ indexes: indexed ? { items: ["priority"] } : undefined }),
    }).pipe(Effect.provideService(ClientStore, store), Effect.provideContext(transport));
    // Prime the index (or, for the unindexed engine, just the overlay cache)
    // once outside the timed loop, matching how a long-lived app's first
    // rebuild pays the one-time cost and steady-state rebuilds don't.
    yield* engine.query(
      Subset.make({ collection: "items", where: RowPredicate.eq("priority", 0) })
    );

    return engine;
  });

const pointPredicate = Subset.make({ collection: "items", where: RowPredicate.eq("priority", 42) });

describe(`point-predicate query over ${ROWS} rows`, () => {
  // One test, both cases: `bench.compare` runs them under the same budget and
  // prints them side by side, which is the point of this benchmark. Live
  // clock: the bench measures wall-clock time.
  it.live("unindexed (full scan) vs indexed (hash lookup)", ({ bench }) =>
    Effect.gen(function* () {
      const unindexedEngine = yield* buildEngine(false);
      const indexedEngine = yield* buildEngine(true);
      const run = Effect.runPromiseWith(yield* Effect.context());
      yield* awaitPromise(() =>
        bench.compare(
          bench("unindexed (full scan)", async () => {
            await run(unindexedEngine.query(pointPredicate));
          }),
          bench("indexed (hash lookup)", async () => {
            await run(indexedEngine.query(pointPredicate));
          }),
          { time: 1000 }
        )
      ).pipe(Effect.orDie);
    })
  );
});
