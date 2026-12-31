/**
 * `SqlBackend` on a real SQLite engine: what leaves the server is a mapping's
 * declared columns (`TableMapping.columns`, derived by `fromCollection`), and
 * a windowed subset is ordered, limited and counted in the statement, with
 * the same entries and total as the in-memory window over every row.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { BackendError, Collection, Predicate } from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { defined } from "../defined.js";
import { ClientGroupId, RowId } from "../../Protocol.js";

const context = { clientGroupId: ClientGroupId.make("g") };

const DDL: ReadonlyArray<string> = [
  `CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, rank INTEGER, password_hash TEXT, deleted INTEGER NOT NULL DEFAULT 0)`,
  `INSERT INTO users (id, name, rank, password_hash, deleted) VALUES
    ('u1', 'ada', 3, 'h1', 0), ('u2', 'bob', NULL, 'h2', 0), ('u3', 'cy', 1, 'h3', 0),
    ('u4', 'di', 3, 'h4', 0), ('u5', 'ed', NULL, 'h5', 0), ('u6', 'fay', 2, 'h6', 1),
    ('u7', 'gus', 2, 'h7', 0), ('u8', NULL, 3, 'h8', 0)`,
];

const Users = Collection.make({
  name: "users",
  schema: Schema.Struct({
    id: Schema.String,
    name: Schema.NullOr(Schema.String),
    rank: Schema.NullOr(Schema.Finite),
  }),
  id: (value) => RowId.make(value.id),
  filterable: {
    name: { kind: "text", operators: ["eq", "gt", "lt"] },
    rank: { kind: "integer", operators: ["eq", "gt", "lt"] },
  },
});

/** An executor over the sqlite client that records every statement's text. */
const recordingExecutor = (
  sql: SqlClient,
  log: Ref.Ref<ReadonlyArray<string>>
): SqlBackend.SqlExecutor => ({
  query: (fragment) =>
    Ref.update(log, (all) => [...all, fragment.text]).pipe(
      Effect.andThen(sql.unsafe<SqlBackend.SqlRow>(fragment.text, fragment.params)),
      Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))
    ),
  run: (fragment) =>
    sql.unsafe(fragment.text, fragment.params).pipe(
      Effect.asVoid,
      Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))
    ),
  transaction: (effect) => effect,
});

const backendOver = (executor: SqlBackend.SqlExecutor, mapping: SqlBackend.TableMapping) =>
  SqlBackend.make({ executor, tables: { users: mapping }, mutators: new Map(), handlers: {} });

/** The pushed-down backend and a reference that windows every row in memory, over one database. */
const withBackends = <A, E>(
  use: (backends: {
    readonly pushed: ReturnType<typeof SqlBackend.make>;
    readonly reference: ReturnType<typeof SqlBackend.make>;
    readonly log: Ref.Ref<ReadonlyArray<string>>;
  }) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const built = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
      const sql = Context.get(built, SqlClient);
      yield* Effect.forEach(DDL, (statement) => sql.unsafe(statement).unprepared, {
        concurrency: 1,
        discard: true,
      });
      const log = yield* Ref.make<ReadonlyArray<string>>([]);
      const mapping = SqlBackend.fromCollection(Users, {
        table: "users",
        tombstone: Predicate.eq("deleted", 1),
      });
      const pushed = backendOver(recordingExecutor(sql, log), mapping);
      // No dialect window support: every subset is read whole.
      const reference = SqlBackend.make({
        executor: recordingExecutor(sql, yield* Ref.make<ReadonlyArray<string>>([])),
        tables: { users: mapping },
        mutators: new Map(),
        handlers: {},
        dialect: { ...Sql.sqlite, pushesWindow: false },
      });
      return yield* use({ pushed, reference, log });
    })
  );

describe("TableMapping.columns", () => {
  it("fromCollection derives the columns from the row schema", () => {
    expect(SqlBackend.fromCollection(Users, { table: "users" }).columns).toEqual([
      "id",
      "name",
      "rank",
    ]);
    expect(
      SqlBackend.fromCollection(Users, { table: "users", columns: ["id", "name"] }).columns
    ).toEqual(["id", "name"]);
  });

  it.effect("getRows reads and returns only the declared columns", () =>
    withBackends(({ pushed, log }) =>
      Effect.gen(function* () {
        const rows = yield* pushed.getRows(context, "users", [RowId.make("u1"), RowId.make("u6")]);
        // u6 is tombstoned, so it is absent like a missing id.
        expect(rows.map((row) => row.value)).toEqual([{ id: "u1", name: "ada", rank: 3 }]);
        const statement = (yield* Ref.get(log)).at(-1) ?? "";
        expect(statement).toBe(
          `SELECT "id", "name", "rank", "deleted" FROM "users" WHERE "id" COLLATE BINARY IN (?, ?)`
        );
        expect(statement).not.toContain("password_hash");
      })
    )
  );

  it.effect("a content-hash version covers the declared columns on both read paths", () =>
    withBackends(({ pushed }) =>
      Effect.gen(function* () {
        const [entry] = yield* pushed.evaluate(
          context,
          Subset.make({ collection: "users", where: Predicate.eq("id", "u1") })
        );
        const [row] = yield* pushed.getRows(context, "users", [RowId.make("u1")]);
        expect(entry?.version).toBe(row?.version);
        expect(row?.version).toBe(SqlBackend.versionOf({ id: "u1", name: "ada", rank: 3 }));
      })
    )
  );
});

const windows: ReadonlyArray<Subset.Subset> = [
  Subset.make({ collection: "users", limit: 3 }),
  Subset.make({ collection: "users", orderBy: [{ field: "rank", direction: "asc" }], limit: 4 }),
  Subset.make({ collection: "users", orderBy: [{ field: "rank", direction: "desc" }], limit: 4 }),
  Subset.make({
    collection: "users",
    orderBy: [
      { field: "rank", direction: "desc" },
      { field: "name", direction: "asc" },
    ],
    limit: 2,
    cursor: "u4",
  }),
  Subset.make({
    collection: "users",
    orderBy: [
      { field: "rank", direction: "desc" },
      { field: "name", direction: "asc" },
    ],
    limit: 2,
    after: { id: "u4", values: [3, "di"] },
  }),
  Subset.make({
    collection: "users",
    orderBy: [{ field: "rank", direction: "asc" }],
    limit: 2,
    cursor: "u7",
  }),
  Subset.make({
    collection: "users",
    orderBy: [{ field: "rank", direction: "asc" }],
    limit: 2,
    after: { id: "u7", values: [2] },
  }),
  Subset.make({
    collection: "users",
    orderBy: [{ field: "rank", direction: "asc" }],
    limit: 2,
    after: { id: "u6", values: [2] },
  }),
  Subset.make({
    collection: "users",
    orderBy: [
      { field: "rank", direction: "asc" },
      { field: "rank", direction: "desc" },
    ],
    limit: 10,
    after: { id: "u6", values: [2, 3] },
  }),
  // The cursor is a NULL rank: ascending, only other NULLs (by id) follow it.
  Subset.make({
    collection: "users",
    orderBy: [{ field: "rank", direction: "asc" }],
    limit: 5,
    cursor: "u2",
  }),
  Subset.make({
    collection: "users",
    orderBy: [{ field: "rank", direction: "asc" }],
    limit: 5,
    after: { id: "u2", values: [null] },
  }),
  // Descending, NULLs come first, so every ranked row follows a NULL cursor.
  Subset.make({
    collection: "users",
    orderBy: [{ field: "rank", direction: "desc" }],
    limit: 3,
    cursor: "u5",
  }),
  Subset.make({
    collection: "users",
    orderBy: [{ field: "rank", direction: "desc" }],
    limit: 3,
    after: { id: "u5", values: [null] },
  }),
  // A cursor naming no live row (u6 is tombstoned) gives an empty window.
  Subset.make({ collection: "users", limit: 2, cursor: "u6" }),
  Subset.make({
    collection: "users",
    where: Predicate.gt("rank", 1),
    orderBy: [{ field: "name", direction: "desc" }],
    limit: 2,
  }),
  Subset.make({ collection: "users", limit: 0 }),
];

const decodeUser = Schema.decodeUnknownSync(
  Schema.Struct({ rank: Schema.NullOr(Schema.Finite), name: Schema.NullOr(Schema.String) })
);

describe("windows pushed down", () => {
  it.effect("order, limit, cursor and total match the in-memory window", () =>
    withBackends(({ pushed, reference }) =>
      Effect.gen(function* () {
        const expected = yield* defined(reference.evaluateCounted)(context, windows);
        expect(yield* defined(pushed.evaluateCounted)(context, windows)).toEqual(expected);
        const one = yield* Effect.forEach(
          windows,
          (subset) => defined(pushed.evaluateCounted)(context, [subset]),
          { concurrency: 1 }
        );
        expect(one.flat()).toEqual(expected);
        // The tombstoned row is neither in a window nor counted.
        expect(expected[0]?.total).toBe(7);
      })
    )
  );

  it.effect("a cursor naming no live row gives an empty window, never the first page", () =>
    withBackends(({ pushed, reference }) =>
      Effect.gen(function* () {
        const gone = [
          Subset.make({ collection: "users", limit: 2, cursor: "u6" }),
          Subset.make({ collection: "users", limit: 2, cursor: "nope" }),
          // Not pushed down: no limit, so every matching row is read.
          Subset.make({ collection: "users", cursor: "nope" }),
        ];
        yield* Effect.forEach(
          [pushed, reference],
          (backend) =>
            Effect.gen(function* () {
              const counted = yield* defined(backend.evaluateCounted)(context, gone);
              expect(counted).toEqual([
                { entries: [], total: 7 },
                { entries: [], total: 7 },
                { entries: [], total: 7 },
              ]);
            }),
          { concurrency: 1, discard: true }
        );
      })
    )
  );

  it.effect("a keyset window needs no cursor-row read and uses page plus count statements", () =>
    withBackends(({ pushed, log }) =>
      Effect.gen(function* () {
        const [counted] = yield* defined(pushed.evaluateCounted)(context, [
          Subset.make({
            collection: "users",
            orderBy: [{ field: "rank", direction: "asc" }],
            limit: 2,
            after: { id: "u6", values: [2] },
          }),
        ]);
        expect(counted?.entries.map((entry) => entry.id)).toEqual(["u7", "u1"]);
        expect(counted?.total).toBe(7);
        const statements = (yield* Ref.get(log)).filter(
          (statement) => !statement.startsWith("SELECT name FROM pragma_table_xinfo")
        );
        expect(statements).toHaveLength(2);
        expect(
          statements.filter((statement) => statement.startsWith("SELECT COUNT(*)"))
        ).toHaveLength(1);
        const page = statements.find((statement) => statement.includes(" ORDER BY "));
        expect(page).toContain(`"rank" = ?`);
        expect(page).toContain(`"id" COLLATE BINARY > ?`);
        expect(
          statements.every((statement) => !statement.includes(`"id" COLLATE BINARY = ?`))
        ).toBe(true);
      })
    )
  );

  it.effect("a keyset over repeated fields and terms after the id matches the reference", () =>
    withBackends(({ pushed, reference }) =>
      Effect.gen(function* () {
        const orderBy = [
          { field: "rank", direction: "desc" },
          { field: "name", direction: "asc" },
          // Decides nothing the second time.
          { field: "rank", direction: "asc" },
          { field: "id", direction: "desc" },
          // Nor does anything after the id.
          { field: "name", direction: "desc" },
        ] as const;
        const everyone = defined(
          (yield* defined(reference.evaluateCounted)(context, [
            Subset.make({ collection: "users", orderBy }),
          ]))[0]
        ).entries;
        const rows = yield* reference.getRows(
          context,
          "users",
          everyone.map((entry) => entry.id)
        );
        const valueOf = (id: string) => decodeUser(rows.find((row) => row.id === id)?.value);
        const afterEach = everyone.map(({ id }) => {
          const { rank, name } = valueOf(id);
          return Subset.make({
            collection: "users",
            orderBy,
            limit: 3,
            after: { id, values: [rank, name, rank, id, name] },
          });
        });
        const windowed = yield* defined(pushed.evaluateCounted)(context, afterEach);
        expect(windowed.map(({ entries }) => entries.map((entry) => entry.id))).toEqual(
          everyone.map((_, index) => everyone.slice(index + 1, index + 4).map((entry) => entry.id))
        );
      })
    )
  );

  it.effect("a keyset's statement does not grow with the times a field is repeated", () =>
    withBackends(({ pushed, log }) =>
      Effect.gen(function* () {
        const lengthOf = Effect.fnUntraced(function* (repeats: number) {
          yield* Ref.set(log, []);
          yield* defined(pushed.evaluateCounted)(context, [
            Subset.make({
              collection: "users",
              orderBy: Array.makeBy(repeats, () => ({ field: "rank", direction: "asc" as const })),
              limit: 2,
              after: { id: "u6", values: Array.makeBy(repeats, () => 2) },
            }),
          ]);
          const statements = yield* Ref.get(log);

          const page = defined(statements.find((statement) => statement.includes(" ORDER BY ")));
          return page.slice(0, page.indexOf(" ORDER BY ")).length;
        });
        expect(yield* lengthOf(12)).toBe(yield* lengthOf(1));
      })
    )
  );

  it.effect("an inconsistent keyset fails closed on both SQL evaluation paths", () =>
    withBackends(({ pushed, reference }) =>
      Effect.gen(function* () {
        const invalid = Subset.make({
          collection: "users",
          orderBy: [{ field: "rank", direction: "asc" }],
          after: { id: "u6", values: [2] },
          limit: 2,
        });
        yield* Effect.forEach(
          [
            { ...invalid, cursor: "u7" },
            { ...invalid, after: { id: "u6", values: [] } },
          ],
          (subset) =>
            Effect.forEach(
              [pushed, reference],
              (backend) =>
                Effect.map(defined(backend.evaluateCounted)(context, [subset]), (counted) =>
                  expect(counted).toEqual([{ entries: [], total: 7 }])
                ),
              { concurrency: 1, discard: true }
            ),
          { concurrency: 1, discard: true }
        );
      })
    )
  );

  it.effect("a window is read with ORDER BY … LIMIT and counted, not read whole", () =>
    withBackends(({ pushed, log }) =>
      Effect.gen(function* () {
        const [counted] = yield* defined(pushed.evaluateCounted)(context, [
          Subset.make({
            collection: "users",
            orderBy: [{ field: "rank", direction: "desc" }],
            limit: 2,
          }),
        ]);
        expect(counted?.entries.map((entry) => entry.id)).toEqual(["u2", "u5"]);
        expect(counted?.total).toBe(7);
        const statements = yield* Ref.get(log);
        expect(statements.at(-1)).toContain(
          `ORDER BY "__legation_row"."rank" DESC NULLS FIRST, "__legation_row"."id" COLLATE BINARY ASC NULLS LAST LIMIT 2`
        );
        expect(statements.at(-1)).toContain(`COUNT(*) OVER ()`);
        expect(statements.at(-1)).toContain(`("deleted" = ?) IS NOT TRUE`);

        yield* Ref.set(log, []);
        yield* pushed.evaluate(
          context,
          Subset.make({ collection: "users", limit: 2, cursor: "u3" })
        );
        expect(yield* Ref.get(log)).toEqual([
          `SELECT "id", "name", "rank", "deleted" FROM "users" WHERE (1 = 1 AND "id" COLLATE BINARY = ?) AND ("deleted" = ?) IS NOT TRUE`,
          `SELECT "id", "name", "rank", "deleted" FROM "users" WHERE (1 = 1 AND ("id" COLLATE BINARY > ? OR "id" IS NULL)) AND ("deleted" = ?) IS NOT TRUE ORDER BY "id" COLLATE BINARY ASC NULLS LAST LIMIT 2`,
          `SELECT COUNT(*) AS "count" FROM "users" WHERE (1 = 1) AND ("deleted" = ?) IS NOT TRUE`,
        ]);
      })
    )
  );

  it.effect("a window without a cursor folds its count into the page statement", () =>
    withBackends(({ pushed, log }) =>
      Effect.gen(function* () {
        yield* Ref.set(log, []);
        const entries = yield* pushed.evaluate(
          context,
          Subset.make({
            collection: "users",
            orderBy: [{ field: "rank", direction: "desc" }],
            limit: 2,
          })
        );
        expect(entries.map((entry) => entry.id)).toEqual(["u2", "u5"]);
        const statements = yield* Ref.get(log);
        // One statement: the page and the total together, not two.
        expect(statements).toHaveLength(1);
        expect(statements[0]).toContain(`COUNT(*) OVER ()`);
        expect(statements[0]).toContain(`__legation_total`);
        expect(statements[0]).toContain(`LIMIT 2`);

        // A window over no matching rows reads one statement returning none.
        yield* Ref.set(log, []);
        const empty = yield* pushed.evaluate(
          context,
          Subset.make({
            collection: "users",
            where: Predicate.eq("name", "nobody"),
            limit: 2,
          })
        );
        expect(empty).toEqual([]);
        expect(yield* Ref.get(log)).toHaveLength(1);
      })
    )
  );

  it.effect("a window over a column with no declared kind is read whole", () =>
    withBackends(({ pushed, log }) =>
      Effect.gen(function* () {
        yield* pushed.evaluate(
          context,
          Subset.make({
            collection: "users",
            orderBy: [{ field: "password_hash", direction: "asc" }],
            limit: 2,
          })
        );
        expect((yield* Ref.get(log)).at(-1)).toBe(`SELECT * FROM "users" WHERE 1 = 1`);
      })
    )
  );
});
