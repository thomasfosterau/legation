/**
 * Unit tests for `CollectionIndex.ts`: hash/ordered maintenance,
 * the And-conjunct planner, and the ClientEngine-level integration — declared
 * indexes, `autoIndex` discovery, the pending-journal fallback, Put/Del/
 * Clear consistency across a pull, a pull landing mid-build, and the
 * confirmed-row writers (`reset`, `hydrate`, `clearRows`).
 */
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as CollectionIndex from "../CollectionIndex.js";
import { StoreError } from "../Errors.js";
import * as Mutator from "../Mutator.js";
import * as Predicate from "../Predicate.js";
import type { PullResponse } from "../Protocol.js";
import * as Subset from "../Subset.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { defined } from "./defined.js";
import { booleanField } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

// ─── CollectionIndex (pure module) ───────────────────────────────────────────

const row = (id: string, value: unknown) => ({ id: RowId.make(id), value });

describe("CollectionIndex", () => {
  it("rebuild + upsertRow + deleteRow maintain hash buckets", () => {
    const index = CollectionIndex.empty(["done"]);
    CollectionIndex.rebuild(index, [
      row("a", { done: true }),
      row("b", { done: false }),
      row("c", { done: true }),
    ]);
    expect(
      CollectionIndex.evaluate(
        index,
        new Map([
          [RowId.make("a"), row("a", { done: true })],
          [RowId.make("b"), row("b", { done: false })],
          [RowId.make("c"), row("c", { done: true })],
        ]),
        Predicate.eq("done", true)
      )
        ?.map((result) => result.id)
        .toSorted()
    ).toEqual(["a", "c"]);

    CollectionIndex.upsertRow(index, RowId.make("b"), { done: true });
    const rowsById = new Map([
      [RowId.make("a"), row("a", { done: true })],
      [RowId.make("b"), row("b", { done: true })],
      [RowId.make("c"), row("c", { done: true })],
    ]);
    expect(
      CollectionIndex.evaluate(index, rowsById, Predicate.eq("done", true))
        ?.map((result) => result.id)
        .toSorted()
    ).toEqual(["a", "b", "c"]);

    CollectionIndex.deleteRow(index, RowId.make("c"));
    const afterDelete = new Map([
      [RowId.make("a"), row("a", { done: true })],
      [RowId.make("b"), row("b", { done: true })],
    ]);
    expect(
      CollectionIndex.evaluate(index, afterDelete, Predicate.eq("done", true))
        ?.map((result) => result.id)
        .toSorted()
    ).toEqual(["a", "b"]);
  });

  it("clear drops every indexed row", () => {
    const index = CollectionIndex.empty(["n"]);
    CollectionIndex.rebuild(index, [row("a", { n: 1 }), row("b", { n: 2 })]);
    CollectionIndex.clear(index);
    expect(CollectionIndex.evaluate(index, new Map(), Predicate.eq("n", 1))).toEqual([]);
  });

  it("range queries (gt/gte/lt/lte) match over a number field", () => {
    const index = CollectionIndex.empty(["n"]);
    const rows = [1, 2, 3, 4, 5].map((count) => row(`r${count}`, { n: count }));
    CollectionIndex.rebuild(index, rows);
    const rowsById = new Map(rows.map((result) => [result.id, result]));
    const idsFor = (where: Predicate.Predicate) =>
      CollectionIndex.evaluate(index, rowsById, where)
        ?.map((result) => result.id)
        .toSorted();
    expect(idsFor(Predicate.gt("n", 3))).toEqual(["r4", "r5"]);
    expect(idsFor(Predicate.gte("n", 3))).toEqual(["r3", "r4", "r5"]);
    expect(idsFor(Predicate.lt("n", 3))).toEqual(["r1", "r2"]);
    expect(idsFor(Predicate.lte("n", 3))).toEqual(["r1", "r2", "r3"]);
  });

  it("`In` unions hash buckets across values", () => {
    const index = CollectionIndex.empty(["tag"]);
    const rows = [row("a", { tag: "x" }), row("b", { tag: "y" }), row("c", { tag: "z" })];
    CollectionIndex.rebuild(index, rows);
    const rowsById = new Map(rows.map((result) => [result.id, result]));
    expect(
      CollectionIndex.evaluate(index, rowsById, Predicate.isIn("tag", ["x", "z"]))
        ?.map((result) => result.id)
        .toSorted()
    ).toEqual(["a", "c"]);
  });

  it("an absent field and an explicit null share the NULL bucket (ADR-0028)", () => {
    const index = CollectionIndex.empty(["a"]);
    const rows = [row("absent", {}), row("null", { a: null }), row("one", { a: 1 })];
    CollectionIndex.rebuild(index, rows);
    const rowsById = new Map(rows.map((result) => [result.id, result]));
    // ADR-0028 rule (b): absent ≡ NULL. This assertion used to expect only
    // `["null"]` when the two indexed in separate buckets; `eq("a", null)`
    // now desugars to `IsNull`, which reads the shared bucket.
    expect(
      CollectionIndex.evaluate(index, rowsById, Predicate.eq("a", null))?.map((result) => result.id)
    ).toEqual(["absent", "null"]);
    expect(
      CollectionIndex.evaluate(index, rowsById, Predicate.isNull("a"))?.map((result) => result.id)
    ).toEqual(["absent", "null"]);
    // `IS NOT NULL` is the complement of a bucket: not narrowing, residual.
    expect(CollectionIndex.plan(index, Predicate.isNotNull("a"))).toBeUndefined();
    // A wire `Compare` carrying `null` is unknown for every row (ADR-0028 §5).
    expect(CollectionIndex.evaluate(index, rowsById, Predicate.compare("eq", "a", null))).toEqual(
      []
    );
    // Range and membership lookups never return the NULL bucket.
    expect(
      CollectionIndex.evaluate(index, rowsById, Predicate.gte("a", 0))?.map((result) => result.id)
    ).toEqual(["one"]);
    expect(
      CollectionIndex.evaluate(index, rowsById, Predicate.isIn("a", [1, null]))?.map(
        (result) => result.id
      )
    ).toEqual(["one"]);
  });

  it("orders boolean ranges false < true and text by code point (ADR-0028)", () => {
    const index = CollectionIndex.empty(["b", "s"]);
    const rows = [
      row("t", { b: true, s: "😀" }),
      row("f", { b: false, s: "￿" }),
      row("n", { s: "a" }),
    ];
    CollectionIndex.rebuild(index, rows);
    const rowsById = new Map(rows.map((result) => [result.id, result]));
    const ids = (where: Predicate.Predicate) =>
      CollectionIndex.evaluate(index, rowsById, where)
        ?.map((result) => result.id)
        .toSorted();
    expect(ids(Predicate.gt("b", false))).toEqual(["t"]);
    expect(ids(Predicate.lte("b", false))).toEqual(["f"]);
    expect(ids(Predicate.gte("b", false))).toEqual(["f", "t"]);
    // U+FFFF sorts below U+1F600 by code point; JS `<` would say the reverse.
    expect(ids(Predicate.gt("s", "￿"))).toEqual(["t"]);
    expect(ids(Predicate.lt("s", "😀"))).toEqual(["f", "n"]);
  });

  it("plan returns undefined (full-scan fallback) when nothing is indexable", () => {
    const index = CollectionIndex.empty(["a"]);
    // `ne` never narrows, and the field isn't even indexed here.
    expect(CollectionIndex.plan(index, Predicate.ne("a", 1))).toBeUndefined();
    expect(CollectionIndex.plan(index, Predicate.eq("unindexed", 1))).toBeUndefined();
    expect(
      CollectionIndex.plan(index, Predicate.or(Predicate.eq("a", 1), Predicate.eq("a", 2)))
    ).toBeUndefined();
  });

  it("plan narrows on indexable conjuncts and pushes the rest to residual", () => {
    const index = CollectionIndex.empty(["a"]);
    CollectionIndex.rebuild(index, [row("x", { a: 1, b: true }), row("y", { a: 1, b: false })]);
    const found = CollectionIndex.plan(
      index,
      Predicate.and(Predicate.eq("a", 1), Predicate.eq("b", true))
    );
    expect(found).toBeDefined();
    expect([...defined(found).candidateIds].toSorted()).toEqual(["x", "y"]); // narrowed by `a` alone
    expect(defined(found).residual).toEqual(Predicate.eq("b", true)); // `b` isn't indexed here
  });

  it("plan merges same-field ranges into one bounded scan", () => {
    const index = CollectionIndex.empty(["qty"]);
    CollectionIndex.rebuild(
      index,
      globalThis.Array.from({ length: 20 }, (_, position) =>
        row(`r${String(position).padStart(2, "0")}`, { qty: position })
      )
    );
    const candidates = (where: Predicate.Predicate) =>
      [...defined(CollectionIndex.plan(index, where)).candidateIds].toSorted();
    // Only the rows inside both bounds are ever collected, not each half-open side.
    expect(
      candidates(
        Predicate.and(Predicate.gte("qty", 5), Predicate.lt("qty", 8), Predicate.gt("qty", 4))
      )
    ).toEqual(["r05", "r06", "r07"]);
    // On a tie the strict bound wins, whichever order the conjuncts come in.
    expect(
      candidates(
        Predicate.and(Predicate.lte("qty", 3), Predicate.lt("qty", 3), Predicate.gte("qty", 1))
      )
    ).toEqual(["r01", "r02"]);
    expect(
      candidates(
        Predicate.and(Predicate.gte("qty", 1), Predicate.gt("qty", 1), Predicate.lt("qty", 4))
      )
    ).toEqual(["r02", "r03"]);
    expect(
      candidates(
        Predicate.and(Predicate.lt("qty", 4), Predicate.lte("qty", 4), Predicate.gt("qty", 1))
      )
    ).toEqual(["r02", "r03"]);
    // Crossed bounds are empty.
    expect(candidates(Predicate.and(Predicate.gt("qty", 9), Predicate.lt("qty", 2)))).toEqual([]);
    // Beside an `eq`, the range only checks the literal: its bucket, or nothing.
    expect(candidates(Predicate.and(Predicate.eq("qty", 6), Predicate.gte("qty", 5)))).toEqual([
      "r06",
    ]);
    expect(candidates(Predicate.and(Predicate.eq("qty", 6), Predicate.gt("qty", 6)))).toEqual([]);
    expect(candidates(Predicate.and(Predicate.eq("qty", "6"), Predicate.gt("qty", 1)))).toEqual([]);
  });

  it("rebuild equals inserting the same rows one at a time, a repeated id keeping its last value", () => {
    const rows = [
      row("c", { n: 3, s: "b" }),
      row("a", { n: 1, s: "😀" }),
      row("b", { n: 1, s: "z" }),
      row("d", { s: null }),
      row("a", { n: 2, s: "a" }),
      row("e", { n: "1", s: 4 }),
    ];
    const rebuilt = CollectionIndex.empty(["n", "s"]);
    CollectionIndex.rebuild(rebuilt, rows);
    const incremental = CollectionIndex.empty(["n", "s"]);
    Array.forEach(rows, ({ id, value }) => CollectionIndex.upsertRow(incremental, id, value));
    expect(rebuilt).toEqual(incremental);
  });
});

// ─── ClientEngine integration ────────────────────────────────────────────────

interface Item {
  readonly id: string;
  readonly priority: number;
  readonly done: boolean;
}

const doneOf = booleanField("done");
const decodePriority = Schema.decodeUnknownSync(Schema.Struct({ priority: Schema.Finite }));

const setItem = Mutator.registry([
  {
    mutator: Mutator.make("item/set", Schema.Unknown),
    local: (args: Item, writer) => writer.put("items", RowId.make(args.id), args),
  },
]);

interface User {
  readonly id: string;
  readonly name: string;
}

const setItemAndUser = Mutator.registry([
  {
    mutator: Mutator.make("item/set", Schema.Unknown),
    local: (args: Item, writer) => writer.put("items", RowId.make(args.id), args),
  },
  {
    mutator: Mutator.make("user/set", Schema.Unknown),
    local: (args: User, writer) => writer.put("users", RowId.make(args.id), args),
  },
]);

const noopHandler: ServerHandler = {
  handlePush: () => Effect.succeed({ lastMutationIds: {} }),
  handlePull: () => Effect.succeed({ patch: [], cookie: "c", lastMutationIds: {} }),
  handleRead: () => Effect.succeed({ rows: [] }),
  pokes: () => Stream.empty,
};

const items = (count: number): ReadonlyArray<Item> =>
  globalThis.Array.from({ length: count }, (_, index) => ({
    id: `i${index}`,
    priority: index % 5,
    done: index % 2 === 0,
  }));

const seedEngine = (engine: ClientEngineModule.ClientEngine, rows: ReadonlyArray<Item>) =>
  engine.seed(
    rows.map((item) => ({ collection: "items", id: RowId.make(item.id), version: 1, value: item }))
  );

/** A parked `listRows` call: it reads its rows, then waits for `release`. */
interface Parked {
  readonly at: number;
  readonly reached: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

/** A memory store that counts `listRows` calls and can park one of them mid-read. */
interface ParkingStore {
  readonly store: ClientStoreModule.ClientStore;
  readonly calls: Ref.Ref<number>;
  readonly gate: Ref.Ref<Option.Option<Parked>>;
}

const parkingStore = Effect.fn("parkingStore")(function* () {
  const memory = yield* ClientStoreModule.makeMemory;
  const calls = yield* Ref.make(0);
  const gate = yield* Ref.make(Option.none<Parked>());

  const store = ClientStore.of({
    ...memory,
    listRows: (collection) =>
      Effect.gen(function* () {
        const call = yield* Ref.updateAndGet(calls, (count) => count + 1);
        const rows = yield* memory.listRows(collection);
        const parked = yield* Ref.modify(
          gate,
          (option): readonly [Option.Option<Parked>, Option.Option<Parked>] =>
            Option.exists(option, (armed) => armed.at === call)
              ? [option, Option.none()]
              : [Option.none(), option]
        );
        if (Option.isSome(parked)) {
          yield* Deferred.succeed(parked.value.reached, undefined);
          yield* Deferred.await(parked.value.release);
        }

        return rows;
      }),
  });
  return { store, calls, gate } satisfies ParkingStore;
});

/** Park the next `listRows` call. `callsBefore` lets a test assert the parked call is the next one. */
const armPark = (parking: ParkingStore) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const callsBefore = yield* Ref.get(parking.calls);
    yield* Ref.set(parking.gate, Option.some({ at: callsBefore + 1, reached, release }));

    return { callsBefore, reached, release };
  });

/** An engine over `store` with `items` indexed on `priority`. */
const priorityEngine = (store: ClientStoreModule.ClientStore) =>
  Effect.gen(function* () {
    const transport = yield* makeInMemory(noopHandler, ClientGroupId.make("g"));
    return yield* ClientEngineModule.make({
      clientId: "c",
      clientGroupId: ClientGroupId.make("g"),
      mutators: setItem,
      indexes: { items: ["priority"] },
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );
  });

describe("ClientEngine + CollectionIndex", () => {
  it.effect("declared indexes: eq/In/range queries match an unindexed baseline", () =>
    Effect.gen(function* () {
      const store = yield* ClientStoreModule.makeMemory;
      const transport = yield* makeInMemory(noopHandler, ClientGroupId.make("g"));
      const engine = yield* ClientEngineModule.make({
        clientId: "c",
        clientGroupId: ClientGroupId.make("g"),
        mutators: setItem,
        indexes: { items: ["priority"] },
      }).pipe(
        Effect.provideService(ClientStore, store),
        Effect.provideService(ClientTransport, transport)
      );

      const rows = items(200);
      yield* seedEngine(engine, rows);

      const eq = yield* engine.query(
        Subset.make({ collection: "items", where: Predicate.eq("priority", 3) })
      );
      expect(eq.map((localRow) => localRow.id).toSorted()).toEqual(
        rows
          .filter((item) => item.priority === 3)
          .map((item) => item.id)
          .toSorted()
      );

      const inQuery = yield* engine.query(
        Subset.make({ collection: "items", where: Predicate.isIn("priority", [0, 4]) })
      );
      expect(inQuery.map((localRow) => localRow.id).toSorted()).toEqual(
        rows
          .filter((item) => item.priority === 0 || item.priority === 4)
          .map((item) => item.id)
          .toSorted()
      );

      const range = yield* engine.query(
        Subset.make({ collection: "items", where: Predicate.gte("priority", 3) })
      );
      expect(range.map((localRow) => localRow.id).toSorted()).toEqual(
        rows
          .filter((item) => item.priority >= 3)
          .map((item) => item.id)
          .toSorted()
      );
    })
  );

  it.effect(
    "autoIndex discovers a field from a queried predicate and stays correct as rows grow",
    () =>
      Effect.gen(function* () {
        const store = yield* ClientStoreModule.makeMemory;
        const transport = yield* makeInMemory(noopHandler, ClientGroupId.make("g"));
        const engine = yield* ClientEngineModule.make({
          clientId: "c",
          clientGroupId: ClientGroupId.make("g"),
          mutators: setItem,
          autoIndex: true,
        }).pipe(
          Effect.provideService(ClientStore, store),
          Effect.provideService(ClientTransport, transport)
        );

        yield* seedEngine(engine, items(50));
        const done = Predicate.eq("done", true);
        const first = yield* engine.query(Subset.make({ collection: "items", where: done }));
        expect(first.every((localRow) => doneOf(localRow.value))).toBe(true);

        // Widen the collection after the field was auto-indexed; the index must
        // rebuild to cover the new rows, not serve a stale snapshot.
        yield* seedEngine(engine, items(80).slice(50));
        const second = yield* engine.query(Subset.make({ collection: "items", where: done }));
        expect(second.map((localRow) => localRow.id).toSorted()).toEqual(
          items(80)
            .filter((item) => item.done)
            .map((item) => item.id)
            .toSorted()
        );
      })
  );

  it.effect(
    "a pending mutation on the collection falls back to a correct (overlay-aware) scan",
    () =>
      Effect.gen(function* () {
        const store = yield* ClientStoreModule.makeMemory;
        const transport = yield* makeInMemory(noopHandler, ClientGroupId.make("g"));
        const engine = yield* ClientEngineModule.make({
          clientId: "c",
          clientGroupId: ClientGroupId.make("g"),
          mutators: setItem,
          indexes: { items: ["done"] },
        }).pipe(
          Effect.provideService(ClientStore, store),
          Effect.provideService(ClientTransport, transport)
        );

        yield* seedEngine(engine, items(20)); // confirmed: even ids are done=true
        // Prime the index against the confirmed snapshot.
        yield* engine.query(
          Subset.make({ collection: "items", where: Predicate.eq("done", true) })
        );

        // Optimistically flip a `done: false` row to `done: true` — the index
        // (confirmed-only) doesn't know this yet; the journal is now non-empty.
        yield* engine.mutate("item/set", { id: "i1", priority: 1, done: true });

        const result = yield* engine.query(
          Subset.make({ collection: "items", where: Predicate.eq("done", true) })
        );
        expect(result.some((localRow) => localRow.id === "i1")).toBe(true); // reflects the optimistic overlay, not the stale index
      })
  );

  it.effect("a pending mutation on collection A doesn't disable collection B's index", () =>
    Effect.gen(function* () {
      const store = yield* ClientStoreModule.makeMemory;
      const transport = yield* makeInMemory(noopHandler, ClientGroupId.make("g"));
      const engine = yield* ClientEngineModule.make({
        clientId: "c",
        clientGroupId: ClientGroupId.make("g"),
        mutators: setItemAndUser,
        indexes: { items: ["done"] },
      }).pipe(
        Effect.provideService(ClientStore, store),
        Effect.provideService(ClientTransport, transport)
      );

      yield* seedEngine(engine, items(20));
      const doneQuery = () =>
        engine.query(Subset.make({ collection: "items", where: Predicate.eq("done", true) }));

      // Prime (and cache) the "items" index against the confirmed snapshot.
      yield* doneQuery();

      const evaluateSpy = vi.spyOn(CollectionIndex, "evaluate");
      evaluateSpy.mockClear();

      // A pending mutation on "users" — a different collection entirely —
      // must not disable "items"'s index: `evaluate` is still consulted.
      yield* engine.mutate("user/set", { id: "u1", name: "Ada" });
      const whileUserPending = yield* doneQuery();
      expect(evaluateSpy).toHaveBeenCalled();
      expect(whileUserPending.map((localRow) => localRow.id).toSorted()).toEqual(
        items(20)
          .filter((item) => item.done)
          .map((item) => item.id)
          .toSorted()
      );

      evaluateSpy.mockClear();

      // A pending mutation on "items" itself still falls back to a full
      // scan (the coarse behaviour, kept for the touched collection): `evaluate` is NOT consulted.
      yield* engine.mutate("item/set", { id: "i1", priority: 1, done: true });
      const whileItemsPending = yield* doneQuery();
      expect(evaluateSpy).not.toHaveBeenCalled();
      expect(whileItemsPending.some((localRow) => localRow.id === "i1")).toBe(true);

      evaluateSpy.mockRestore();
    })
  );

  it.effect("Put/Del/Clear via pull keep the index consistent", () =>
    Effect.gen(function* () {
      const store = yield* ClientStoreModule.makeMemory;
      const patches = yield* Ref.make<ReadonlyArray<PullResponse["patch"]>>([
        [
          {
            _tag: "Put",
            collection: "items",
            id: RowId.make("a"),
            version: 1,
            value: { id: "a", priority: 1 },
          },
        ],
        [{ _tag: "Del", collection: "items", id: RowId.make("a") }],
        [
          {
            _tag: "Put",
            collection: "items",
            id: RowId.make("b"),
            version: 1,
            value: { id: "b", priority: 1 },
          },
        ],
        [{ _tag: "Clear" }],
      ]);
      const handler: ServerHandler = {
        handlePush: () => Effect.succeed({ lastMutationIds: {} }),
        handlePull: () =>
          Ref.modify(patches, (queue) => [queue[0] ?? [], queue.slice(1)]).pipe(
            Effect.map((patch) => ({ patch, cookie: "c", lastMutationIds: {} }))
          ),
        handleRead: () => Effect.succeed({ rows: [] }),
        pokes: () => noopHandler.pokes(ClientGroupId.make("g")),
      };
      const transport = yield* makeInMemory(handler, ClientGroupId.make("g"));
      const engine = yield* ClientEngineModule.make({
        clientId: "c",
        clientGroupId: ClientGroupId.make("g"),
        mutators: setItem,
        indexes: { items: ["priority"] },
      }).pipe(
        Effect.provideService(ClientStore, store),
        Effect.provideService(ClientTransport, transport)
      );

      const byPriority1 = () =>
        engine.query(Subset.make({ collection: "items", where: Predicate.eq("priority", 1) }));

      yield* engine.pull; // Put a
      expect((yield* byPriority1()).map((localRow) => localRow.id)).toEqual(["a"]);

      yield* engine.pull; // Del a
      expect((yield* byPriority1()).map((localRow) => localRow.id)).toEqual([]);

      yield* engine.pull; // Put b
      expect((yield* byPriority1()).map((localRow) => localRow.id)).toEqual(["b"]);

      yield* engine.pull; // Clear
      expect((yield* byPriority1()).map((localRow) => localRow.id)).toEqual([]);
    })
  );

  it.effect(
    "a pull that lands while an index build is reading rows is reflected by later queries",
    () =>
      Effect.gen(function* () {
        // The build holds the pre-patch snapshot while the pull below writes and reveals.
        const parking = yield* parkingStore();
        // i1 is seeded at priority 1; the pull moves it to priority 3.
        const patches = yield* Ref.make<ReadonlyArray<PullResponse["patch"]>>([
          [
            {
              _tag: "Put",
              collection: "items",
              id: RowId.make("i1"),
              version: 2,
              value: { id: "i1", priority: 3, done: false },
            },
          ],
        ]);
        const handler: ServerHandler = {
          handlePush: () => Effect.succeed({ lastMutationIds: {} }),
          handlePull: () =>
            Ref.modify(patches, (queue) => [queue[0] ?? [], queue.slice(1)]).pipe(
              Effect.map((patch) => ({ patch, cookie: "c", lastMutationIds: {} }))
            ),
          handleRead: () => Effect.succeed({ rows: [] }),
          pokes: () => noopHandler.pokes(ClientGroupId.make("g")),
        };
        const transport = yield* makeInMemory(handler, ClientGroupId.make("g"));
        const engine = yield* ClientEngineModule.make({
          clientId: "c",
          clientGroupId: ClientGroupId.make("g"),
          mutators: setItem,
          autoIndex: true,
        }).pipe(
          Effect.provideService(ClientStore, parking.store),
          Effect.provideService(ClientTransport, transport)
        );

        yield* seedEngine(engine, items(200));
        // Warm the overlay view without declaring an index: `IS NOT NULL` never
        // narrows, so `priority` is not discovered and no build runs here.
        yield* engine.query(
          Subset.make({ collection: "items", where: Predicate.isNotNull("done") })
        );

        // The next query discovers `priority` and builds its index. The warm-up
        // above seeded the view, so the query's first `listRows` call is the build's.
        const parked = yield* armPark(parking);
        const byPriority3 = () =>
          engine.query(Subset.make({ collection: "items", where: Predicate.eq("priority", 3) }));
        const building = yield* Effect.forkChild(byPriority3());
        yield* Deferred.await(parked.reached);
        // The query has made exactly one `listRows` call so far, and it is the parked build.
        expect(yield* Ref.get(parking.calls)).toBe(parked.callsBefore + 1);

        // The pull lands mid-build: its patch writes and reveals while the build
        // holds the pre-patch rows.
        yield* engine.pull;
        yield* Deferred.succeed(parked.release, undefined);
        yield* Fiber.join(building);

        const expected = [
          ...items(200)
            .filter((item) => item.priority === 3)
            .map((item) => item.id),
          "i1",
        ].toSorted();
        expect((yield* byPriority3()).map((localRow) => localRow.id).toSorted()).toEqual(expected);
      })
  );

  it.effect("a hydrate racing an index build is not installed as a stale index", () =>
    Effect.gen(function* () {
      const parking = yield* parkingStore();
      const engine = yield* ClientEngineModule.make({
        clientId: "c",
        clientGroupId: ClientGroupId.make("g"),
        mutators: setItem,
        autoIndex: true,
      }).pipe(
        Effect.provideService(ClientStore, parking.store),
        Effect.provideService(
          ClientTransport,
          yield* makeInMemory(noopHandler, ClientGroupId.make("g"))
        )
      );
      yield* seedEngine(engine, [{ id: "i1", priority: 1, done: false }]);
      yield* engine.query(Subset.make({ collection: "items", where: Predicate.isNotNull("done") }));

      const parked = yield* armPark(parking);
      const at = (priority: number) =>
        engine.query(
          Subset.make({ collection: "items", where: Predicate.eq("priority", priority) })
        );
      const building = yield* Effect.forkChild(at(1));
      yield* Deferred.await(parked.reached);
      expect(yield* Ref.get(parking.calls)).toBe(parked.callsBefore + 1);

      const hydrating = yield* Effect.forkChild(
        engine.hydrate({
          rows: [
            {
              collection: "items",
              id: RowId.make("i1"),
              version: 2,
              value: { id: "i1", priority: 3, done: false },
            },
          ],
          journal: [],
        })
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(parked.release, undefined);
      yield* Fiber.join(building);
      yield* Fiber.join(hydrating);

      expect((yield* at(3)).map((localRow) => localRow.id)).toEqual(["i1"]);
      expect(yield* at(1)).toEqual([]);
    })
  );

  it.effect("reset leaves no built index entry for a row it dropped", () =>
    Effect.gen(function* () {
      const store = yield* ClientStoreModule.makeMemory;
      const engine = yield* priorityEngine(store);
      const where = Predicate.eq("priority", 3);
      yield* engine.reset("sha256:alice");
      yield* seedEngine(engine, [{ id: "i1", priority: 3, done: false }]);
      expect((yield* engine.query(Subset.make({ collection: "items", where }))).length).toBe(1);

      yield* engine.reset("sha256:bob");
      expect(yield* store.listRows("items")).toEqual([]);
      // Whatever index the next query consults must not name the dropped row.
      const consulted = vi.spyOn(CollectionIndex, "evaluate");
      expect(yield* engine.query(Subset.make({ collection: "items", where }))).toEqual([]);
      expect(consulted).toHaveBeenCalled();
      const candidates = consulted.mock.calls.flatMap(([index]) => [
        ...(CollectionIndex.plan(index, where)?.candidateIds ?? []),
      ]);
      consulted.mockRestore();
      expect(candidates).toEqual([]);
    })
  );

  it.effect("engine.clearRows empties the view and the built index together", () =>
    Effect.gen(function* () {
      const store = yield* ClientStoreModule.makeMemory;
      const engine = yield* priorityEngine(store);
      yield* seedEngine(engine, items(10));
      const where = Predicate.eq("priority", 3);
      expect(
        (yield* engine.query(Subset.make({ collection: "items", where }))).length
      ).toBeGreaterThan(0);

      yield* engine.clearRows;
      expect(yield* store.listRows("items")).toEqual([]);
      expect(yield* engine.query(Subset.make({ collection: "items" }))).toEqual([]);
      // The next indexed query must consult an index with no entry for a cleared row.
      const consulted = vi.spyOn(CollectionIndex, "evaluate");
      expect(yield* engine.query(Subset.make({ collection: "items", where }))).toEqual([]);
      expect(consulted).toHaveBeenCalled();
      const candidates = consulted.mock.calls.flatMap(([index]) => [
        ...(CollectionIndex.plan(index, where)?.candidateIds ?? []),
      ]);
      consulted.mockRestore();
      expect(candidates).toEqual([]);
    })
  );

  it.effect("ClientEngine.hydrate re-reads a decorated store's view and index", () =>
    Effect.gen(function* () {
      const memory = yield* ClientStoreModule.makeMemory;
      const store = ClientStore.of({ ...memory });
      const engine = yield* priorityEngine(store);
      yield* seedEngine(engine, [{ id: "i1", priority: 1, done: false }]);
      const at = (priority: number) =>
        engine.query(
          Subset.make({ collection: "items", where: Predicate.eq("priority", priority) })
        );
      // Warm the view and build the index on `priority`.
      expect((yield* at(1)).map((localRow) => localRow.id)).toEqual(["i1"]);

      // Another wrapper around the store cannot detach the write from its engine.
      const decorated = ClientStore.of({ ...store });
      yield* engine.hydrate({
        rows: [
          {
            collection: "items",
            id: RowId.make("i1"),
            version: 2,
            value: { id: "i1", priority: 3, done: false },
          },
        ],
        journal: [],
      });

      // The decorated store and both indexed answers see the same write.
      expect(
        (yield* decorated.listRows("items")).map((stored) => decodePriority(stored.value).priority)
      ).toEqual([3]);
      expect(yield* at(1)).toEqual([]);
      expect((yield* at(3)).map((localRow) => localRow.id)).toEqual(["i1"]);
      // The unindexed view agrees: the row it holds is the stored one.
      const all = yield* engine.query(Subset.make({ collection: "items" }));
      expect(all.map((localRow) => decodePriority(localRow.value).priority)).toEqual([3]);
    })
  );

  it.effect("ClientEngine.hydrate validates before writing and preserves the existing index", () =>
    Effect.gen(function* () {
      const memory = yield* ClientStoreModule.makeMemory;
      const writes = yield* Ref.make(0);
      const store = ClientStore.of({
        ...memory,
        putRow: (collection, stored) =>
          Ref.update(writes, (count) => count + 1).pipe(
            Effect.andThen(memory.putRow(collection, stored))
          ),
      });
      const engine = yield* priorityEngine(store);
      yield* seedEngine(engine, [{ id: "i1", priority: 1, done: false }]);
      const at = (priority: number) =>
        engine.query(
          Subset.make({ collection: "items", where: Predicate.eq("priority", priority) })
        );
      expect((yield* at(1)).map((localRow) => localRow.id)).toEqual(["i1"]);
      yield* Ref.set(writes, 0);

      const failure = yield* engine
        .hydrate({
          rows: [
            {
              collection: "items",
              id: RowId.make("i2"),
              version: 2,
              value: { id: "i2", priority: 3, done: false },
            },
          ],
          journal: [],
          counters: { c: -1 },
        })
        .pipe(Effect.flip);

      expect(failure._tag).toBe("StoreError");
      expect(yield* Ref.get(writes)).toBe(0);
      expect((yield* memory.listRows("items")).map((stored) => stored.id)).toEqual(["i1"]);
      expect((yield* at(1)).map((localRow) => localRow.id)).toEqual(["i1"]);
      expect(yield* at(3)).toEqual([]);
    })
  );

  it.effect("ClientEngine.hydrate serializes a local mutation behind its overlay lock", () =>
    Effect.gen(function* () {
      const memory = yield* ClientStoreModule.makeMemory;
      const armed = yield* Ref.make(false);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const appends = yield* Ref.make(0);
      const store = ClientStore.of({
        ...memory,
        putRow: (collection, stored) =>
          Effect.gen(function* () {
            if (stored.id === "snapshot" && (yield* Ref.getAndSet(armed, false))) {
              yield* Deferred.succeed(reached, undefined);
              yield* Deferred.await(release);
            }
            yield* memory.putRow(collection, stored);
          }),
        appendNext: (draft) =>
          Ref.update(appends, (count) => count + 1).pipe(Effect.andThen(memory.appendNext(draft))),
      });
      const engine = yield* priorityEngine(store);
      yield* seedEngine(engine, [{ id: "i1", priority: 1, done: false }]);
      yield* Ref.set(armed, true);

      const hydrating = yield* Effect.forkChild(
        engine.hydrate({
          rows: [
            {
              collection: "items",
              id: RowId.make("snapshot"),
              version: 2,
              value: { id: "snapshot", priority: 3, done: false },
            },
          ],
          journal: [],
        })
      );
      yield* Deferred.await(reached);
      const mutating = yield* Effect.forkChild(
        engine.mutate("item/set", { id: "local", priority: 4, done: false })
      );
      yield* Effect.forEach(globalThis.Array.from({ length: 300 }), () => Effect.yieldNow, {
        concurrency: 1,
        discard: true,
      });
      expect(yield* Ref.get(appends)).toBe(0);

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(hydrating);
      yield* Fiber.join(mutating);

      expect(yield* Ref.get(appends)).toBe(1);
      const rows = yield* engine.query(Subset.make({ collection: "items" }));
      expect(rows.map((localRow) => localRow.id).toSorted()).toEqual(["i1", "local", "snapshot"]);
    })
  );

  it.effect("a hydrate with a cookie and no rows leaves a running engine's rows in place", () =>
    Effect.gen(function* () {
      const store = yield* ClientStoreModule.makeMemory;
      const engine = yield* priorityEngine(store);
      yield* seedEngine(engine, [{ id: "i1", priority: 1, done: false }]);
      expect((yield* engine.query(Subset.make({ collection: "items" }))).length).toBe(1);

      yield* engine.hydrate({ rows: [], cookie: "c-1", journal: [] });
      expect(yield* store.getCookie).toBe("c-1");
      expect(
        (yield* engine.query(Subset.make({ collection: "items" }))).map((localRow) => localRow.id)
      ).toEqual(["i1"]);
    })
  );

  it.effect("a hydrate that fails partway still re-reads a running engine's index", () =>
    Effect.gen(function* () {
      const memory = yield* ClientStoreModule.makeMemory;
      // Refuses the write of i2 once armed, after i1 has been written.
      const armed = yield* Ref.make(false);
      const store = ClientStore.of({
        ...memory,
        putRow: (collection, stored) =>
          Effect.gen(function* () {
            if (stored.id === "i2" && (yield* Ref.get(armed))) {
              return yield* new StoreError({ message: "write refused" });
            }
            return yield* memory.putRow(collection, stored);
          }),
      });
      const engine = yield* priorityEngine(store);
      yield* seedEngine(engine, [
        { id: "i1", priority: 1, done: false },
        { id: "i2", priority: 2, done: false },
      ]);
      const at = (priority: number) =>
        engine.query(
          Subset.make({ collection: "items", where: Predicate.eq("priority", priority) })
        );
      // Build the index on `priority` while the rows are still the seeded ones.
      expect((yield* at(1)).map((localRow) => localRow.id)).toEqual(["i1"]);

      yield* Ref.set(armed, true);
      const failure = yield* engine
        .hydrate({
          rows: [
            {
              collection: "items",
              id: RowId.make("i1"),
              version: 2,
              value: { id: "i1", priority: 3, done: false },
            },
            {
              collection: "items",
              id: RowId.make("i2"),
              version: 2,
              value: { id: "i2", priority: 4, done: false },
            },
          ],
          journal: [],
        })
        .pipe(Effect.flip);
      expect(failure._tag).toBe("StoreError");
      // i1 was written before the refused write: the store holds it at priority 3.
      expect(
        (yield* memory.listRows("items")).find((result) => result.id === "i1")?.value
      ).toMatchObject({
        priority: 3,
      });

      // An unrelated write later on must not be the thing that repairs the index.
      yield* seedEngine(engine, [{ id: "i3", priority: 5, done: false }]);
      expect(yield* at(1)).toEqual([]);
      expect((yield* at(3)).map((localRow) => localRow.id)).toEqual(["i1"]);
    })
  );
});
