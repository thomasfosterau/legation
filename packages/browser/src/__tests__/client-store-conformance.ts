import { ClientStore, Identity, type StoreError } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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
  Equal.equals(actual, expected)
    ? Effect.void
    : Effect.fail(
        new TestFailure({
          message: `${what}: expected ${Formatter.format(expected)}, got ${Formatter.format(actual)}`,
        })
      );

const RowId = (id: string) => Protocol.RowId.make(id);

const draft = (count: number) => ({
  clientId: "c1",
  mutator: "setTodo",
  args: { id: `t${count}`, done: count % 2 === 0 },
  createdAt: count,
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

const drafts = (clientStore: ClientStore.ClientStore) =>
  Effect.map(clientStore.listLocalRows("drafts"), (rows) =>
    rows.map((row) => `${row.id}: ${Formatter.format(row.value)}`).toSorted()
  );

/** The behaviour every durable `ClientStore` shares, whatever it persists to. */
export const cases: ReadonlyArray<ConformanceCase> = [
  {
    name: "rows persist across a reopen",
    run: (open) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const currentStore = yield* store;
          yield* currentStore.putRow("todo", {
            id: RowId("1"),
            version: "1",
            value: { title: "one" },
          });
          yield* currentStore.putRow("todo", {
            id: RowId("2"),
            version: 2,
            value: { title: "two" },
          });
          yield* currentStore.putRow("note", {
            id: RowId("n"),
            version: "1",
            value: { body: "ünïcödé ✓" },
          });
          yield* currentStore.delRow("todo", RowId("1"));
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const currentStore = yield* store;
          yield* same(
            "getRow('todo', RowId('1'))",
            yield* currentStore.getRow("todo", RowId("1")),
            undefined
          );
          yield* same(
            "getRow('todo', RowId('2'))",
            yield* currentStore.getRow("todo", RowId("2")),
            {
              id: RowId("2"),
              version: 2,
              value: { title: "two" },
            }
          );
          yield* same("listRows('note')", yield* currentStore.listRows("note"), [
            { id: RowId("n"), version: "1", value: { body: "ünïcödé ✓" } },
          ]);
          yield* same(
            "[...(listCollections)].toSorted()",
            [...(yield* currentStore.listCollections)].toSorted(),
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
          const currentStore = yield* store;
          yield* currentStore.putRow("todo", { id: RowId("old"), version: "1", value: {} });
          yield* currentStore.applyRowOps([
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
          const currentStore = yield* store;
          const appended = yield* Effect.forEach(
            [1, 2, 3],
            (count) => currentStore.appendNext(draft(count)),
            {
              concurrency: 1,
            }
          );
          yield* same(
            "appended.map((m) => m.mutationId)",
            appended.map((match) => match.mutationId),
            [1, 2, 3]
          );
          yield* currentStore.acknowledge("c1", 1);
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const currentStore = yield* store;
          yield* same(
            "(pendingMutations).map((m) => m.mutation",
            (yield* currentStore.pendingMutations).map(
              (pendingMutation) => pendingMutation.mutationId
            ),
            [2, 3]
          );
          yield* same("pendingCount", yield* currentStore.pendingCount, 2);
          const next = yield* currentStore.appendNext(draft(4));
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
          const currentStore = yield* store;
          yield* same("getCookie", yield* currentStore.getCookie, undefined);
          yield* currentStore.setCookie("cookie-1");
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const currentStore = yield* store;
          yield* same("getCookie", yield* currentStore.getCookie, "cookie-1");
          yield* currentStore.clearCookie;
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
          const currentStore = yield* store;
          yield* currentStore.applyLocalOps(hers);
          yield* currentStore.appendNext(draft(1));
          const rows = yield* drafts(currentStore);
          yield* same("mutations set aside", yield* currentStore.quarantinePending(ALICE), 1);
          yield* currentStore.applyLocalOps([note("1", "his")]);

          return rows;
        }).pipe(withLayer(open));
        yield* Effect.gen(function* () {
          const currentStore = yield* store;
          yield* same("his row alone", (yield* currentStore.listLocalRows("drafts")).length, 1);
          yield* same("quarantines", yield* currentStore.quarantines, [ALICE]);
          // His row has the id of one of hers: neither may replace the other.
          yield* same("his mutations", yield* currentStore.quarantinePending(BOB), 0);
          yield* same("nothing in place", yield* drafts(currentStore), []);
          yield* same("released", yield* currentStore.releaseQuarantine(ALICE), 1);
          yield* same("her rows", yield* drafts(currentStore), before);
          yield* same("quarantines", yield* currentStore.quarantines, [BOB]);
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
        const currentStore = yield* store;
        yield* currentStore.applyLocalOps([note("1", "old"), note("2", "kept")]);
        yield* currentStore.quarantinePending(ALICE);
        yield* currentStore.applyLocalOps([note("1", "new")]);
        yield* currentStore.quarantinePending(ALICE);
        yield* currentStore.releaseQuarantine(ALICE);
        const row = yield* currentStore.getLocalRow("drafts", RowId("1"));
        yield* same("the newest", Option.getOrUndefined(row)?.value, { body: "new" });
        yield* same("both rows", (yield* currentStore.listLocalRows("drafts")).length, 2);
      }).pipe(withLayer(open)),
  },
  {
    name: "a release keeps the signed-out row it takes the place of",
    run: (open) =>
      Effect.gen(function* () {
        const currentStore = yield* store;
        yield* currentStore.applyLocalOps([note("1", "hers")]);
        yield* currentStore.quarantinePending(ALICE);
        yield* currentStore.applyLocalOps([note("1", "signed out"), note("2", "signed out")]);
        yield* currentStore.releaseQuarantine(ALICE);
        const row = yield* currentStore.getLocalRow("drafts", RowId("1"));
        yield* same("her row", Option.getOrUndefined(row)?.value, { body: "hers" });
        yield* same("both ids", (yield* currentStore.listLocalRows("drafts")).length, 2);
        yield* same("set aside", yield* currentStore.quarantines, [Identity.anonymous]);
        yield* currentStore.quarantinePending(ALICE);
        yield* currentStore.releaseQuarantine(Identity.anonymous);
        const signedOut = yield* currentStore.getLocalRow("drafts", RowId("1"));
        yield* same("the signed-out row", Option.getOrUndefined(signedOut)?.value, {
          body: "signed out",
        });
      }).pipe(withLayer(open)),
  },
  {
    name: "a discard deletes the local rows set aside, and only those",
    run: (open) =>
      Effect.gen(function* () {
        const currentStore = yield* store;
        yield* currentStore.applyLocalOps([note("1", "hers")]);
        yield* currentStore.quarantinePending(ALICE);
        yield* currentStore.applyLocalOps([note("2", "his")]);
        yield* currentStore.clearLocalRows;
        yield* same("still held", yield* currentStore.quarantines, [ALICE]);
        yield* currentStore.applyLocalOps([note("3", "his")]);
        yield* currentStore.discardQuarantine(ALICE);
        yield* same("quarantines", yield* currentStore.quarantines, []);
        yield* same("released", yield* currentStore.releaseQuarantine(ALICE), 0);
        yield* same("in place", (yield* currentStore.listLocalRows("drafts")).length, 1);
      }).pipe(withLayer(open)),
  },
];
