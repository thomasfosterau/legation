/**
 * A nested `Exists` on a real SQLite engine: each level is read through its
 * own collection's mapping (read relation, tombstone), never through a
 * relation named after the collection (ADR-0028 §3).
 */
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { SqlClient } from "effect/sql/SqlClient";
import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  BackendError,
  Collection,
  Mutation,
  Predicate as RowPredicate,
} from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { ClientGroupId } from "../../Protocol.js";

const context = { clientGroupId: ClientGroupId.make("g") };

// No relation is named "orgs" or "projects": a level compiled against its
// collection name fails with "no such table".
const DDL: ReadonlyArray<string> = [
  `CREATE TABLE orgs_raw (id TEXT PRIMARY KEY, deleted INTEGER NOT NULL, active INTEGER NOT NULL)`,
  `CREATE VIEW orgs_live AS SELECT * FROM orgs_raw`,
  `CREATE TABLE projects_raw (id TEXT PRIMARY KEY, org_id TEXT)`,
  `CREATE TABLE todos (id TEXT PRIMARY KEY, project_id TEXT NOT NULL)`,
  // o1 is soft-deleted (and active), o2 is live and active, o3 live and inactive.
  `INSERT INTO orgs_raw (id, deleted, active) VALUES ('o1', 1, 1), ('o2', 0, 1), ('o3', 0, 0)`,
  `INSERT INTO projects_raw (id, org_id) VALUES ('p1', 'o1'), ('p2', 'o2'), ('p3', 'o3'), ('p4', NULL)`,
  `INSERT INTO todos (id, project_id) VALUES ('t1', 'p1'), ('t2', 'p2'), ('t3', 'p3'), ('t4', 'p4')`,
];

const executorOf = (sql: SqlClient): SqlBackend.SqlExecutor => ({
  query: (fragment) =>
    sql
      .unsafe<SqlBackend.SqlRow>(fragment.text, fragment.params)
      .pipe(Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))),
  run: (fragment) =>
    sql.unsafe(fragment.text, fragment.params).pipe(
      Effect.asVoid,
      Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))
    ),
  transaction: (effect) => effect,
});

/** An executor whose driver reads the `blocked` column as a `bigint`, which no predicate literal holds. */
const bigintBlocked = (sql: SqlClient): SqlBackend.SqlExecutor => {
  const inner = executorOf(sql);
  return {
    ...inner,
    query: (fragment) =>
      Effect.map(inner.query(fragment), (rows) =>
        rows.map((row) =>
          Predicate.isNumber(row["blocked"]) ? { ...row, blocked: BigInt(row["blocked"]) } : row
        )
      ),
  };
};

const withBackend = <A, E>(
  use: (backend: ReturnType<typeof SqlBackend.make>) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const built = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
      const sql = Context.get(built, SqlClient);
      yield* Effect.forEach(DDL, (statement) => sql.unsafe(statement).unprepared, {
        concurrency: 1,
        discard: true,
      });
      return yield* use(
        SqlBackend.make({
          executor: executorOf(sql),
          tables: {
            orgs: {
              table: "orgs_raw",
              readRelation: "orgs_live",
              tombstone: RowPredicate.eq("deleted", 1),
            },
            projects: { table: "projects_raw" },
            todos: { table: "todos" },
          },
          mutators: Mutation.registry([]).mutators,
          handlers: {},
        })
      );
    })
  ).pipe(Effect.orDie);

/** Todos whose project's org matches `orgWhere`. */
const todosByOrg =
  (projectWhere: (orgs: RowPredicate.Predicate) => RowPredicate.Predicate) =>
  (orgWhere: RowPredicate.Predicate): Subset.Subset =>
    Subset.make({
      collection: "todos",
      where: RowPredicate.exists({
        collection: "projects",
        localField: "project_id",
        foreignField: "id",
        where: projectWhere(
          RowPredicate.exists({
            collection: "orgs",
            localField: "org_id",
            foreignField: "id",
            where: orgWhere,
          })
        ),
      }),
    });

const byOrg = todosByOrg((orgs) => orgs);
const byOtherOrg = todosByOrg(RowPredicate.not);

const idsOf = (entries: ReadonlyArray<{ readonly id: string }>) => entries.map((entry) => entry.id);

describe("SqlBackend nested Exists", () => {
  it.effect("reads the inner level through its mapping, so a tombstoned row never correlates", () =>
    withBackend((backend) =>
      Effect.gen(function* () {
        // o1 is the only deleted org and it is tombstoned: nothing matches.
        const deleted = yield* backend.evaluate(context, byOrg(RowPredicate.eq("deleted", 1)));
        expect(idsOf(deleted)).toEqual([]);
        // o1 is active too, but only the live o2 counts.
        const active = yield* backend.evaluate(context, byOrg(RowPredicate.eq("active", 1)));
        expect(idsOf(active)).toEqual(["t2"]);
        // At the top level too: the tombstone's column is read back beside
        // the foreign field, so o1 is dropped.
        const projects = yield* backend.evaluate(
          context,
          Subset.make({
            collection: "projects",
            where: RowPredicate.exists({
              collection: "orgs",
              localField: "org_id",
              foreignField: "id",
              where: RowPredicate.eq("active", 1),
            }),
          })
        );
        expect(idsOf(projects)).toEqual(["p2"]);
      })
    )
  );

  it.effect("applies NULL rules at the inner level: a NULL org_id is unknown under Not", () =>
    withBackend((backend) =>
      Effect.gen(function* () {
        // Projects whose org is not live and active: p1 (tombstoned org) and
        // p3; p4's NULL org_id is unknown, so t4 is left out.
        const others = yield* backend.evaluate(context, byOtherOrg(RowPredicate.eq("active", 1)));
        expect(idsOf(others).toSorted()).toEqual(["t1", "t3"]);
      })
    )
  );

  it.effect("evaluateMany resolves nested levels as evaluate does", () =>
    withBackend((backend) =>
      Effect.gen(function* () {
        const evaluateMany = backend.evaluateMany;
        expect(evaluateMany).toBeDefined();
        if (evaluateMany === undefined) return;
        const subsets = [
          byOrg(RowPredicate.eq("active", 1)),
          byOtherOrg(RowPredicate.eq("active", 1)),
        ];
        const many = yield* evaluateMany(context, subsets);
        const single = yield* Effect.forEach(
          subsets,
          (subset) => backend.evaluate(context, subset),
          { concurrency: 1 }
        );
        expect(many.map(idsOf)).toEqual(single.map(idsOf));
      })
    )
  );
});

describe("SqlBackend rows it reads back", () => {
  const setup = Effect.fnUntraced(function* (ddl: ReadonlyArray<string>) {
    const built = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
    const sql = Context.get(built, SqlClient);
    yield* Effect.forEach(ddl, (statement) => sql.unsafe(statement).unprepared, {
      concurrency: 1,
      discard: true,
    });

    return sql;
  });

  it.effect("a boolean tombstone hides its rows without a declared kind", () =>
    Effect.gen(function* () {
      const sql = yield* setup([
        `CREATE TABLE notes (id TEXT PRIMARY KEY, deleted INTEGER NOT NULL)`,
        `INSERT INTO notes (id, deleted) VALUES ('live', 0), ('gone', 1)`,
      ]);
      const backend = SqlBackend.make({
        executor: executorOf(sql),
        tables: { notes: { table: "notes", tombstone: RowPredicate.eq("deleted", true) } },
        mutators: Mutation.registry([]).mutators,
        handlers: {},
      });
      const ids = ["live", "gone"].map((id) => Collection.RowId.make(id));
      const rows = yield* backend.getRows(context, "notes", ids);
      expect(idsOf(rows)).toEqual(["live"]);
    }).pipe(Effect.scoped)
  );

  it.effect("a tombstone on a generated column hides its rows in a batched read", () =>
    Effect.gen(function* () {
      const sql = yield* setup([
        `CREATE TABLE notes (id TEXT PRIMARY KEY, deleted_at TEXT, deleted INTEGER GENERATED ALWAYS AS (deleted_at IS NOT NULL) VIRTUAL)`,
        `INSERT INTO notes (id, deleted_at) VALUES ('live', NULL), ('gone', '2026-01-01')`,
      ]);
      const backend = SqlBackend.make({
        executor: executorOf(sql),
        tables: { notes: { table: "notes", tombstone: RowPredicate.eq("deleted", 1) } },
        mutators: Mutation.registry([]).mutators,
        handlers: {},
      });
      const windows = ["live", "gone"].map((id) =>
        Subset.make({ collection: "notes", where: RowPredicate.eq("id", id) })
      );
      const batched = yield* Effect.fromNullishOr(backend.evaluateMany);
      expect((yield* batched(context, windows)).map(idsOf)).toEqual([["live"], []]);
    }).pipe(Effect.scoped)
  );

  it.effect("a negated Exists keeps the foreign values a literal cannot hold", () =>
    Effect.gen(function* () {
      const sql = yield* setup([
        `CREATE TABLE posts (id TEXT PRIMARY KEY, author INTEGER NOT NULL)`,
        `CREATE TABLE blocks (id TEXT PRIMARY KEY, blocked INTEGER)`,
        `INSERT INTO posts (id, author) VALUES ('p1', 1), ('p2', 2)`,
        `INSERT INTO blocks (id, blocked) VALUES ('b1', 1), ('b2', NULL)`,
      ]);
      const backend = SqlBackend.make({
        executor: bigintBlocked(sql),
        tables: { posts: { table: "posts" }, blocks: { table: "blocks" } },
        mutators: Mutation.registry([]).mutators,
        handlers: {},
      });
      const unblocked = Subset.make({
        collection: "posts",
        where: RowPredicate.not(
          RowPredicate.exists({
            collection: "blocks",
            localField: "author",
            foreignField: "blocked",
          })
        ),
      });
      expect(idsOf(yield* backend.evaluate(context, unblocked))).toEqual(["p2"]);
    }).pipe(Effect.scoped)
  );
});
