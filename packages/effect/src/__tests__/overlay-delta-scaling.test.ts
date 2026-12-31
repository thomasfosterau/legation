/**
 * CI-checkable proof of the overlay benchmark claim ("per-
 * mutation cost proportional to rows touched, not collection size × journal
 * length"): a `store.listRows` call is the one operation whose cost scales
 * with collection size (`ClientStore.listRows` reads every row of a
 * collection), so counting calls to it is a deterministic proxy for "did a
 * full replay happen." `overlay-delta.bench.ts` has the matching wall-clock
 * benchmark (30-mutation burst, 10k-row collection, 5 live queries); this
 * file asserts the same scenario costs zero further collection scans once
 * warm, which `bun run test:run` (unlike `bun run bench`) actually checks.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Mutator from "../Mutator.js";
import * as Subset from "../Subset.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { ClientGroupId, type MutationId, type PatchOp, RowId } from "../Protocol.js";

const ROWS = 10_000;
const MUTATIONS = 30;
const LIVE_QUERIES = 5;

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (value: { id: string }, localWriter) =>
      localWriter.put("todos", RowId.make(value.id), value),
  },
]);

const top = Subset.make({
  collection: "todos",
  orderBy: [{ field: "rank", direction: "asc" }],
  limit: 20,
});

const noopHandler: ServerHandler = {
  handlePush: () => Effect.succeed({ lastMutationIds: {} }),
  handlePull: () => Effect.succeed({ patch: [], cookie: "c", lastMutationIds: {} }),
  handleRead: () => Effect.succeed({ rows: [] }),
  pokes: () => Stream.empty,
};

// A client whose `listRows` calls are counted, so a test can prove a burst of
// mutates never re-scans the collection (mirrors `write-ivm.test.ts`).
const makeCountedClient = (
  handler: ServerHandler = noopHandler,
  makeStore: Effect.Effect<ClientStore> = ClientStoreModule.makeMemory
) =>
  Effect.gen(function* () {
    const base = yield* makeStore;
    const listRowsCount = yield* Ref.make(0);
    const store: ClientStore = {
      ...base,
      listRows: (collection) =>
        Ref.update(listRowsCount, (count) => count + 1).pipe(
          Effect.andThen(base.listRows(collection))
        ),
    };
    const transport = yield* makeInMemory(handler, ClientGroupId.make("scaling"));
    const engine = yield* ClientEngineModule.make({
      clientId: "scaling",
      clientGroupId: ClientGroupId.make("scaling"),
      mutators,
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );

    return { engine, store: base, listRowsCount };
  });

const todo = (id: string, rank: number): PatchOp => ({
  _tag: "Put",
  collection: "todos",
  id: RowId.make(id),
  version: rank,
  value: { id, rank },
});

/** A server whose nth pull answers the nth patch, and which acknowledges every push. */
const scriptedHandler = Effect.fnUntraced(function* (
  patches: ReadonlyArray<ReadonlyArray<PatchOp>>
) {
  const pulls = yield* Ref.make(0);
  const lastMutationIds = yield* Ref.make<Readonly<Record<string, MutationId>>>({});

  const handler: ServerHandler = {
    ...noopHandler,
    handlePush: (request) =>
      Ref.updateAndGet(lastMutationIds, (ids) =>
        Array.reduce(request.mutations, ids, (next, { clientId, mutationId }) => ({
          ...next,
          [clientId]: mutationId,
        }))
      ).pipe(Effect.map((ids) => ({ lastMutationIds: ids }))),
    handlePull: () =>
      Effect.gen(function* () {
        const andUpdate = yield* Ref.getAndUpdate(pulls, (count) => count + 1);

        return {
          patch: patches[andUpdate] ?? [],
          cookie: `c${andUpdate}`,
          lastMutationIds: yield* Ref.get(lastMutationIds),
        };
      }),
  };
  return handler;
});

const ranks = (rows: ReadonlyArray<{ readonly id: string; readonly value: unknown }>) =>
  rows.map((row) => row.value);

describe("confirmed rows across pulls", () => {
  it.effect("a mutate, a push and a query after a pull do not re-read the collection", () =>
    Effect.gen(function* () {
      const handler = yield* scriptedHandler([
        [todo("a", 1), todo("b", 2), todo("c", 3)],
        [todo("a", 10), { _tag: "Del", collection: "todos", id: RowId.make("b") }],
        [todo("c", 5)],
      ]);
      const { engine, listRowsCount } = yield* makeCountedClient(handler);
      yield* engine.pull;
      yield* engine.query(top);
      yield* Ref.set(listRowsCount, 0);

      yield* engine.pull;
      expect(ranks(yield* engine.query(top))).toEqual([
        { id: "c", rank: 3 },
        { id: "a", rank: 10 },
      ]);
      yield* engine.mutate("todo/set", { id: "c", rank: 4 });
      yield* engine.push;
      yield* engine.pull; // releases the mutation; the server's `c` wins
      expect(ranks(yield* engine.query(top))).toEqual([
        { id: "c", rank: 5 },
        { id: "a", rank: 10 },
      ]);
      expect(yield* Ref.get(listRowsCount)).toBe(0);
    })
  );

  it.effect("a reset patch leaves only the rows after its Clear", () =>
    Effect.gen(function* () {
      const handler = yield* scriptedHandler([
        [todo("a", 1), todo("b", 2)],
        [{ _tag: "Clear" }, todo("c", 3)],
      ]);
      const { engine } = yield* makeCountedClient(handler);
      yield* engine.pull;
      yield* engine.query(top);
      yield* engine.pull;
      expect(ranks(yield* engine.query(top))).toEqual([{ id: "c", rank: 3 }]);
    })
  );

  it.effect("rows read from a persisted replica before the first pull are not read again", () =>
    Effect.gen(function* () {
      const persisted = yield* ClientStoreModule.makeMemory;
      yield* persisted.applyRowOps([todo("a", 1)]);
      yield* persisted.setCookie("last-session");
      const handler = yield* scriptedHandler([[todo("b", 2)]]);
      const { engine, listRowsCount } = yield* makeCountedClient(
        handler,
        Effect.succeed(persisted)
      );
      yield* engine.query(top);
      yield* engine.pull;
      expect(ranks(yield* engine.query(top))).toEqual([
        { id: "a", rank: 1 },
        { id: "b", rank: 2 },
      ]);
      expect(yield* Ref.get(listRowsCount)).toBe(1);
    })
  );

  it.effect("rows another engine wrote to the store are re-read after the next pull", () =>
    Effect.gen(function* () {
      const handler = yield* scriptedHandler([[todo("a", 1)], [todo("c", 3)]]);
      const { engine, store } = yield* makeCountedClient(handler);
      yield* engine.pull;
      yield* engine.query(top);
      yield* store.applyRowOps([todo("b", 2)]);
      yield* store.setCookie("written-elsewhere");
      yield* engine.pull;
      expect(ranks(yield* engine.query(top))).toEqual([
        { id: "a", rank: 1 },
        { id: "b", rank: 2 },
        { id: "c", rank: 3 },
      ]);
    })
  );
});

describe("overlay delta-maintenance scaling", () => {
  it.live(
    `a ${MUTATIONS}-mutation burst over ${ROWS} rows with ${LIVE_QUERIES} live queries costs zero further collection scans once warm`,
    () =>
      Effect.gen(function* () {
        const { engine, listRowsCount } = yield* makeCountedClient();
        yield* Effect.forEach(
          globalThis.Array.from({ length: ROWS }, (_, index) => index),
          (index) => engine.mutate("todo/set", { id: `r${index}`, rank: index }),
          { concurrency: 1, discard: true }
        );
        // Each observer completes its latch on its first emission, which it
        // can only make once it has materialized; awaiting them all means the
        // warm-up scans are done before the count is reset.
        const materialized = yield* Effect.forEach(
          globalThis.Array.from({ length: LIVE_QUERIES }),
          () =>
            Effect.gen(function* () {
              const first = yield* Deferred.make<void>();
              yield* Effect.forkScoped(
                Stream.runForEach(engine.observe(top), () => Deferred.succeed(first, undefined))
              );

              return first;
            }),
          { concurrency: 1 }
        );
        yield* Effect.forEach(materialized, Deferred.await, { concurrency: 1, discard: true });

        yield* Ref.set(listRowsCount, 0); // measure only the burst below

        yield* Effect.forEach(
          globalThis.Array.from({ length: MUTATIONS }, (_, index) => index),
          (index) => engine.mutate("todo/set", { id: `r${index}`, rank: index }),
          { concurrency: 1, discard: true }
        );

        // Every mutate patched the already-warm cache in place: no
        // mutate re-scanned the 10k-row collection, regardless of the
        // growing journal or how many live queries were watching.
        expect(yield* Ref.get(listRowsCount)).toBe(0);
      }),
    // The seed is a fixed 10k mutates of CPU-bound work: about 2 s on the
    // 4-core host it was measured on, but 12-25 s with six busy loops added
    // to compete for the cores. The assertion counts scans, which
    // wall-clock time cannot change, so the timeout only has to bound a hang.
    60_000
  );
});
