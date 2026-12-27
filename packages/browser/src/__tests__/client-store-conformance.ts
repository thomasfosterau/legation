import { ClientStore, Identity, type StoreError } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import * as Effect from "effect/Effect";
import * as Eq from "effect/Equal";
import * as Formatter from "effect/Formatter";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestFailure } from "./test-failure.js";
import { withLayer } from "./with-layer.js";

/**
 * One case of the shared `ClientStore` conformance suite. `open` builds a store over one backing
 * store that outlives it, so building it a second time is a reopen: whatever the first build
 * committed must be there. A case fails with a `TestFailure` rather than through Vitest's `expect`,
 * so the same cases run in a browser page (`browser/page.ts`).
 */
export interface ConformanceCase {
  readonly name: string;
  readonly run: <E>(
    open: Layer.Layer<ClientStore.ClientStore, E>
  ) => Effect.Effect<void, E | StoreError | TestFailure>;
}

const store = ClientStore.ClientStore;

/** Fail unless `actual` structurally equals `expected`. */
const same = <A>(what: string, actual: A, expected: A): Effect.Effect<void, TestFailure> =>
  Eq.equals(actual, expected)
    ? Effect.void
    : Effect.fail(
        new TestFailure({
          message: `${what}: expected ${Formatter.format(expected)}, got ${Formatter.format(actual)}`,
        })
      );

const RowId = (id: string) => Protocol.RowId.make(id);

const draft = (n: number) => ({
  clientId: "c1",
  mutator: "setTodo",
  args: { id: `t${n}`, done: n % 2 === 0 },
  createdAt: n,
});

const ALICE = "sha256:alice";
const BOB = "sha256:bob";

const note = (id: string, body: string): ClientStore.LocalOp => ({
  _tag: "Put",
  collection: "drafts",
  id: RowId(id),
  version: 0,
  value: { body },
});

const drafts = (s: ClientStore.ClientStore) =>
  Effect.map(s.listLocalRows("drafts"), (rows) =>
    rows.map((row) => `${row.id}: ${Formatter.format(row.value)}`).toSorted()
  );

/** The behaviour every durable `ClientStore` shares, whatever it persists to. */
export const cases: ReadonlyArray<ConformanceCase> = [
  {
    name: "rows persist across a reopen",
    run: (open) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const s = yield* store;
          yield* s.putRow("todo", { id: RowId("1"), version: "1", value: { title: "one" } });
          yield* s.putRow("todo", { id: RowId("2"), version: 2, value: { title: "two" } });
          yield* s.putRow("note", { id: RowId("n"), version: "1", value: { body: "ünïcödé ✓" } });
          yield* s.delRow("todo", RowId("1"));
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const s = yield* store;
          yield* same("getRow('todo', RowId('1'))", yield* s.getRow("todo", RowId("1")), undefined);
          yield* same("getRow('todo', RowId('2'))", yield* s.getRow("todo", RowId("2")), {
            id: RowId("2"),
            version: 2,
            value: { title: "two" },
          });
          yield* same("listRows('note')", yield* s.listRows("note"), [
            { id: RowId("n"), version: "1", value: { body: "ünïcödé ✓" } },
          ]);
          yield* same(
            "[...(listCollections)].toSorted()",
            [...(yield* s.listCollections)].toSorted(),
            ["note", "todo"]
          );
        }).pipe(withLayer(open));
      }),
  },
  {
    name: "a batch of row ops commits as one, in order",
    run: (open) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const s = yield* store;
          yield* s.putRow("todo", { id: RowId("old"), version: "1", value: {} });
          yield* s.applyRowOps([
            { _tag: "Clear" },
            { _tag: "Put", collection: "todo", id: RowId("a"), version: "2", value: { n: 1 } },
            { _tag: "Put", collection: "todo", id: RowId("b"), version: "2", value: { n: 2 } },
            { _tag: "Del", collection: "todo", id: RowId("a") },
            { _tag: "Put", collection: "todo", id: RowId("c"), version: "2", value: { n: 3 } },
            { _tag: "Del", collection: "todo", id: RowId("c") },
            { _tag: "Put", collection: "todo", id: RowId("c"), version: "3", value: { n: 4 } },
            { _tag: "Put", collection: "todo", id: RowId("c"), version: "4", value: { n: 5 } },
          ]);
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const rows = yield* (yield* store).listRows("todo");
          yield* same("rows", rows, [
            { id: RowId("b"), version: "2", value: { n: 2 } },
            { id: RowId("c"), version: "4", value: { n: 5 } },
          ]);
        }).pipe(withLayer(open));
      }),
  },
  {
    name: "the journal numbers, acknowledges and persists mutations",
    run: (open) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const s = yield* store;
          const appended = yield* Effect.forEach([1, 2, 3], (n) => s.appendNext(draft(n)), {
            concurrency: 1,
          });
          yield* same(
            "appended.map((m) => m.mutationId)",
            appended.map((m) => m.mutationId),
            [1, 2, 3]
          );
          yield* s.acknowledge("c1", 1);
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const s = yield* store;
          yield* same(
            "(pendingMutations).map((m) => m.mutation",
            (yield* s.pendingMutations).map((m) => m.mutationId),
            [2, 3]
          );
          yield* same("pendingCount", yield* s.pendingCount, 2);
          const next = yield* s.appendNext(draft(4));
          yield* same("next.mutationId", next.mutationId, 4);
          yield* same("next.args", next.args, { id: "t4", done: true });
        }).pipe(withLayer(open));
      }),
  },
  {
    name: "the cookie persists and clears",
    run: (open) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const s = yield* store;
          yield* same("getCookie", yield* s.getCookie, undefined);
          yield* s.setCookie("cookie-1");
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const s = yield* store;
          yield* same("getCookie", yield* s.getCookie, "cookie-1");
          yield* s.clearCookie;
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          yield* same("getCookie", yield* (yield* store).getCookie, undefined);
        }).pipe(withLayer(open));
      }),
  },
  {
    name: "local rows are set aside with the journal, and come back with their owner",
    run: (open) =>
      Effect.gen(function* () {
        const hers = [note("1", "hers"), note("2", "hers too")];
        const before = yield* Effect.gen(function* () {
          const s = yield* store;
          yield* s.applyLocalOps(hers);
          yield* s.appendNext(draft(1));
          const rows = yield* drafts(s);
          yield* same("mutations set aside", yield* s.quarantinePending(ALICE), 1);
          yield* s.applyLocalOps([note("1", "his")]);
          return rows;
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const s = yield* store;
          yield* same("his row alone", (yield* s.listLocalRows("drafts")).length, 1);
          yield* same("quarantines", yield* s.quarantines, [ALICE]);
          // His row has the id of one of hers: neither may replace the other.
          yield* same("his mutations", yield* s.quarantinePending(BOB), 0);
          yield* same("nothing in place", yield* drafts(s), []);
          yield* same("released", yield* s.releaseQuarantine(ALICE), 1);
          yield* same("her rows", yield* drafts(s), before);
          yield* same("quarantines", yield* s.quarantines, [BOB]);
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          yield* same("her rows, reopened", yield* drafts(yield* store), before);
        }).pipe(withLayer(open));
      }),
  },
  {
    name: "rows set aside twice for one user are kept together, the newest of each",
    run: (open) =>
      Effect.gen(function* () {
        const s = yield* store;
        yield* s.applyLocalOps([note("1", "old"), note("2", "kept")]);
        yield* s.quarantinePending(ALICE);
        yield* s.applyLocalOps([note("1", "new")]);
        yield* s.quarantinePending(ALICE);
        yield* s.releaseQuarantine(ALICE);
        const row = yield* s.getLocalRow("drafts", RowId("1"));
        yield* same("the newest", Option.getOrUndefined(row)?.value, { body: "new" });
        yield* same("both rows", (yield* s.listLocalRows("drafts")).length, 2);
      }).pipe(withLayer(open)),
  },
  {
    name: "a release keeps the signed-out row it takes the place of",
    run: (open) =>
      Effect.gen(function* () {
        const s = yield* store;
        yield* s.applyLocalOps([note("1", "hers")]);
        yield* s.quarantinePending(ALICE);
        yield* s.applyLocalOps([note("1", "signed out"), note("2", "signed out")]);
        yield* s.releaseQuarantine(ALICE);
        const row = yield* s.getLocalRow("drafts", RowId("1"));
        yield* same("her row", Option.getOrUndefined(row)?.value, { body: "hers" });
        yield* same("both ids", (yield* s.listLocalRows("drafts")).length, 2);
        yield* same("set aside", yield* s.quarantines, [Identity.anonymous]);
        yield* s.quarantinePending(ALICE);
        yield* s.releaseQuarantine(Identity.anonymous);
        const signedOut = yield* s.getLocalRow("drafts", RowId("1"));
        yield* same("the signed-out row", Option.getOrUndefined(signedOut)?.value, {
          body: "signed out",
        });
      }).pipe(withLayer(open)),
  },
  {
    name: "a discard deletes the local rows set aside, and only those",
    run: (open) =>
      Effect.gen(function* () {
        const s = yield* store;
        yield* s.applyLocalOps([note("1", "hers")]);
        yield* s.quarantinePending(ALICE);
        yield* s.applyLocalOps([note("2", "his")]);
        yield* s.clearLocalRows;
        yield* same("still held", yield* s.quarantines, [ALICE]);
        yield* s.applyLocalOps([note("3", "his")]);
        yield* s.discardQuarantine(ALICE);
        yield* same("quarantines", yield* s.quarantines, []);
        yield* same("released", yield* s.releaseQuarantine(ALICE), 0);
        yield* same("in place", (yield* s.listLocalRows("drafts")).length, 1);
      }).pipe(withLayer(open)),
  },
];
