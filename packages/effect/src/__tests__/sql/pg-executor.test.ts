/**
 * `PgExecutor` on a real PostgreSQL server: the round-trip budget of a
 * read and a push through the shipped executor, counted at the executor seam.
 * Its conformance run is the PostgreSQL block of `backend-contract.test.ts`,
 * which builds its backend over the same `PgExecutor.make`.
 *
 * Needs `DATABASE_URL`, a PostgreSQL URL for a database this test may reset;
 * without it the suite skips locally. The CI guard that refuses to skip lives in
 * `sql-backend-postgres.test.ts` and `backend-contract.test.ts`, which share the
 * variable.
 */
import { describe, expect, it } from "@effect/vitest";
import { PgClient } from "@effect/sql-pg";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import { Mutation, Predicate } from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import * as PgExecutor from "../../sql/PgExecutor.js";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { defined } from "../defined.js";
import * as Env from "../env.js";
import { ClientGroupId, MutationId, RowId } from "../../Protocol.js";

const databaseUrl = Env.databaseUrl;
const context = { clientGroupId: ClientGroupId.make("g") };

const DROP_TABLES = `DROP TABLE IF EXISTS pgx_projects, pgx_todos, pgx_big, pgx_levels, pgx_events, pgx_sync_mutations`;

const DDL: ReadonlyArray<string> = [
  DROP_TABLES,
  `CREATE TABLE pgx_projects (id TEXT COLLATE "C" PRIMARY KEY, archived BOOLEAN NOT NULL)`,
  `CREATE TABLE pgx_todos (id TEXT COLLATE "C" PRIMARY KEY, project_id TEXT COLLATE "C" NOT NULL, done BOOLEAN NOT NULL)`,
  `CREATE TABLE pgx_sync_mutations (
    client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
    rejections TEXT, owner TEXT,
    PRIMARY KEY (client_group_id, client_id)
  )`,
  `INSERT INTO pgx_projects (id, archived) VALUES ('p1', false), ('p2', true)`,
  `CREATE TABLE pgx_levels (id TEXT COLLATE "C" PRIMARY KEY)`,
  `CREATE TABLE pgx_big (id BIGINT PRIMARY KEY, version BIGINT NOT NULL, rank BIGINT)`,
  `INSERT INTO pgx_big (id, version, rank) VALUES (1, 5, 9007199254740993), (9007199254740993, 9007199254740995, 2)`,
  `CREATE TABLE pgx_events (id TEXT COLLATE "C" PRIMARY KEY, at TIMESTAMPTZ NOT NULL)`,
  `INSERT INTO pgx_events (id, at) VALUES ('late', '2024-01-05T10:00:00Z'), ('early', '2024-01-02T10:00:00Z'), ('before', '2024-01-01T10:00:00Z')`,
  `INSERT INTO pgx_todos (id, project_id, done) VALUES ('t1', 'p1', false), ('t2', 'p1', true), ('t3', 'p2', false)`,
];

/** Statements and transactions an executor ran, counted at the seam: one entry per round trip. */
interface Counts {
  readonly statements: number;
  readonly transactions: number;
}

/** `executor`, with every `query`, `run` and `transaction` call counted into `counts`. */
const counting = (
  executor: SqlBackend.SqlExecutor,
  counts: Ref.Ref<Counts>
): SqlBackend.SqlExecutor => ({
  query: (fragment) =>
    Ref.update(counts, (current) => ({ ...current, statements: current.statements + 1 })).pipe(
      Effect.andThen(executor.query(fragment))
    ),
  run: (fragment) =>
    Ref.update(counts, (current) => ({ ...current, statements: current.statements + 1 })).pipe(
      Effect.andThen(executor.run(fragment))
    ),
  transaction: (effect) =>
    Ref.update(counts, (current) => ({ ...current, transactions: current.transactions + 1 })).pipe(
      Effect.andThen(executor.transaction(effect))
    ),
  serializableTransaction: (effect) =>
    Ref.update(counts, (current) => ({ ...current, transactions: current.transactions + 1 })).pipe(
      Effect.andThen(defined(executor.serializableTransaction)(effect))
    ),
});

const setDone = Mutation.make("todo/done", Schema.Struct({ id: Schema.String }));
// Records the isolation level its own transaction runs at, as a `pgx_levels` row.
const isolation = Mutation.make("isolation/record", Schema.Struct({}));

const backendOver = (executor: SqlBackend.SqlExecutor) =>
  SqlBackend.make({
    executor,
    dialect: Sql.postgres,
    tables: {
      projects: { table: "pgx_projects", kinds: { archived: "boolean" } },
      todos: { table: "pgx_todos", kinds: { project_id: "text", done: "boolean" } },
      big: { table: "pgx_big", versionColumn: "version", kinds: { rank: "integer" } },
      levels: { table: "pgx_levels" },
      events: { table: "pgx_events", kinds: { id: "text", at: "instant" } },
    },
    mutators: Mutation.registry([
      { mutator: setDone, local: () => Effect.void },
      { mutator: isolation, local: () => Effect.void },
    ]).mutators,
    handlers: {
      [setDone.name]: (raw, tx) =>
        Effect.gen(function* () {
          const { id } = yield* Schema.decodeUnknownEffect(setDone.args)(raw).pipe(Effect.orDie);
          yield* tx.run({ text: `UPDATE pgx_todos SET done = true WHERE id = $1`, params: [id] });

          return [{ collection: "todos", ids: [RowId.make(id)] }];
        }),
      [isolation.name]: (_raw, tx) =>
        tx
          .run({
            text: `INSERT INTO pgx_levels (id) VALUES (current_setting('transaction_isolation'))`,
            params: [],
          })
          .pipe(Effect.as([])),
    },
    mutationsTable: "pgx_sync_mutations",
  });

/** Run `use` over a counted `PgExecutor` against a freshly reset schema. */
const withCounted = <A, E>(
  url: string,
  use: (backend: ReturnType<typeof backendOver>, counts: Ref.Ref<Counts>) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const built = yield* Layer.build(
        PgClient.layer({ url: Redacted.make(url), maxConnections: 2 })
      );
      const sql = Context.get(built, SqlClient);
      yield* Effect.forEach(DDL, (statement) => sql.unsafe(statement).unprepared, {
        concurrency: 1,
        discard: true,
      });
      const counts = yield* Ref.make<Counts>({ statements: 0, transactions: 0 });
      return yield* use(backendOver(counting(PgExecutor.make(sql), counts)), counts).pipe(
        Effect.ensuring(sql.unsafe(DROP_TABLES).unprepared.pipe(Effect.ignore))
      );
    })
  ).pipe(Effect.orDie);

const describePostgres = databaseUrl === undefined ? describe.skip : describe;

const idsOf = (entries: ReadonlyArray<{ readonly id: string }>) => entries.map((entry) => entry.id);

describePostgres("SqlBackend over a timestamptz instant on PostgreSQL", () => {
  const window = Subset.make({
    collection: "events",
    where: Predicate.gte("at", "2024-01-02T10:00:00.000Z"),
    orderBy: [{ field: "at", direction: "asc" }],
    limit: 2,
  });

  it.live("evaluate and evaluateMany keep the WHERE's rows, in chronological order", () =>
    withCounted(databaseUrl ?? "", (backend) =>
      Effect.gen(function* () {
        expect(idsOf(yield* backend.evaluate(context, window))).toEqual(["early", "late"]);
        const exact = Subset.make({
          collection: "events",
          where: Predicate.eq("at", "2024-01-05T10:00:00.000Z"),
        });
        const many = yield* defined(backend.evaluateMany)(context, [window, exact]);
        expect(many.map(idsOf)).toEqual([["early", "late"], ["late"]]);
        const [row] = yield* backend.getRows(context, "events", [RowId.make("late")]);
        expect(row?.value).toEqual({ id: "late", at: "2024-01-05T10:00:00.000Z" });
      })
    )
  );
});

describePostgres("PgExecutor round trips", () => {
  // `it.live`: the PostgreSQL client and its pool run on real I/O (docs/CONTRIBUTING.md).
  it.live("evaluate costs one statement per subset, whatever its predicate", () =>
    withCounted(databaseUrl ?? "", (backend, counts) =>
      Effect.gen(function* () {
        const subsets = [
          Subset.make({ collection: "todos" }),
          Subset.make({ collection: "todos", where: Predicate.eq("done", false) }),
          Subset.make({
            collection: "todos",
            where: Predicate.and(Predicate.eq("project_id", "p1"), Predicate.eq("done", true)),
            orderBy: [{ field: "id", direction: "asc" }],
            limit: 1,
          }),
          Subset.make({ collection: "projects" }),
        ];
        const ids = yield* Effect.forEach(
          subsets,
          (subset) =>
            backend
              .evaluate(context, subset)
              .pipe(Effect.map((entries) => entries.map((entry) => entry.id))),
          { concurrency: 1 }
        );
        expect(ids.map((list) => list.toSorted())).toEqual([
          ["t1", "t2", "t3"],
          ["t1", "t3"],
          ["t2"],
          ["p1", "p2"],
        ]);
        expect(yield* Ref.get(counts)).toEqual({ statements: subsets.length, transactions: 0 });
      })
    )
  );

  it.live("an exists predicate costs one more statement per Exists node", () =>
    withCounted(databaseUrl ?? "", (backend, counts) =>
      Effect.gen(function* () {
        const live = Subset.make({
          collection: "todos",
          where: Predicate.exists({
            collection: "projects",
            localField: "project_id",
            foreignField: "id",
            where: Predicate.eq("archived", false),
          }),
        });
        const entries = yield* backend.evaluate(context, live);
        expect(entries.map((entry) => entry.id).toSorted()).toEqual(["t1", "t2"]);
        expect(yield* Ref.get(counts)).toEqual({ statements: 2, transactions: 0 });
      })
    )
  );

  it.live(
    "evaluateMany costs one statement for all of a pull's subsets, plus one per Exists node",
    () =>
      withCounted(databaseUrl ?? "", (backend, counts) =>
        Effect.gen(function* () {
          const evaluateMany = backend.evaluateMany;
          expect(evaluateMany).toBeDefined();
          if (evaluateMany === undefined) return;
          const plain = [
            Subset.make({ collection: "todos" }),
            Subset.make({ collection: "todos", where: Predicate.eq("done", false) }),
            Subset.make({
              collection: "todos",
              where: Predicate.and(Predicate.eq("project_id", "p1"), Predicate.eq("done", true)),
              orderBy: [{ field: "id", direction: "asc" }],
              limit: 1,
            }),
            Subset.make({ collection: "projects", where: Predicate.eq("archived", true) }),
          ];
          const live = Subset.make({
            collection: "todos",
            where: Predicate.exists({
              collection: "projects",
              localField: "project_id",
              foreignField: "id",
              where: Predicate.eq("archived", false),
            }),
          });
          const lists = yield* evaluateMany(context, [...plain, live]);
          expect(lists.map((entries) => entries.map((entry) => entry.id).toSorted())).toEqual([
            ["t1", "t2", "t3"],
            ["t1", "t3"],
            ["t2"],
            ["p2"],
            ["t1", "t2"],
          ]);
          // One statement for the five subsets, one for the Exists node.
          expect(yield* Ref.get(counts)).toEqual({ statements: 2, transactions: 0 });
          // And the same entries, versions included, as one evaluate per subset.
          const single = yield* Effect.forEach(
            [...plain, live],
            (subset) => backend.evaluate(context, subset),
            {
              concurrency: 1,
            }
          );
          expect(lists).toEqual(single);
        })
      )
  );

  it.live("evaluateMany gives evaluate's entries for bigint columns beyond 2^53", () =>
    withCounted(databaseUrl ?? "", (backend) =>
      Effect.gen(function* () {
        const evaluateMany = defined(backend.evaluateMany);
        const subsets = [
          Subset.make({ collection: "big" }),
          Subset.make({ collection: "big", orderBy: [{ field: "rank", direction: "desc" }] }),
          Subset.make({ collection: "todos" }),
        ];
        const single = yield* Effect.forEach(
          subsets,
          (subset) => backend.evaluate(context, subset),
          {
            concurrency: 1,
          }
        );
        expect(single[0]?.map((entry) => entry.id).toSorted()).toEqual(["1", "9007199254740993"]);
        // JSON would round 9007199254740993 to …992: the pull falls back to evaluate.
        expect(yield* evaluateMany(context, subsets)).toEqual(single);
      })
    )
  );

  it.live("a pushed batch runs in one transaction, however many mutations it holds", () =>
    withCounted(databaseUrl ?? "", (backend, counts) =>
      Effect.gen(function* () {
        const batch = ["t1", "t3"].map((id, index) => ({
          clientId: "c1",
          mutationId: MutationId.make(index + 1),
          mutator: setDone.name,
          args: { id },
          createdAt: 0,
        }));
        yield* backend.applyMutations(context, batch);
        // One transaction; its statements are the claims, the writes and the
        // bumps, with no `SET TRANSACTION`: SERIALIZABLE comes with its `BEGIN`.
        expect((yield* Ref.get(counts)).transactions).toBe(1);
        expect(yield* backend.lastMutationIds(context)).toEqual({ c1: 2 });
        const done = yield* backend.evaluate(
          context,
          Subset.make({ collection: "todos", where: Predicate.eq("done", true) })
        );
        expect(done.map((entry) => entry.id).toSorted()).toEqual(["t1", "t2", "t3"]);
      })
    )
  );

  it.live("a push's transaction runs at SERIALIZABLE, begun at that level", () =>
    withCounted(databaseUrl ?? "", (backend) =>
      Effect.gen(function* () {
        yield* backend.applyMutations(context, [
          {
            clientId: "c1",
            mutationId: MutationId.make(1),
            mutator: isolation.name,
            args: {},
            createdAt: 0,
          },
        ]);
        const rows = yield* backend.evaluate(context, Subset.make({ collection: "levels" }));
        expect(rows.map((entry) => entry.id)).toEqual(["serializable"]);
      })
    )
  );

  it.live(
    "serializableTransaction is SERIALIZABLE from its first statement, and refuses to nest",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const built = yield* Layer.build(
            PgClient.layer({ url: Redacted.make(databaseUrl ?? ""), maxConnections: 2 })
          );
          const executor = PgExecutor.make(Context.get(built, SqlClient));
          const serializable = defined(executor.serializableTransaction);
          const level = executor.query({
            text: `SELECT current_setting('transaction_isolation') AS level`,
            params: [],
          });
          expect(yield* serializable(level)).toEqual([{ level: "serializable" }]);
          // The client's own `BEGIN` again for a plain transaction.
          expect(yield* executor.transaction(level)).toEqual([{ level: "read committed" }]);
          const nested = yield* Effect.flip(executor.transaction(serializable(level)));
          expect(nested.message).toContain("SERIALIZABLE isolation could not be set");
        })
      ).pipe(Effect.orDie)
  );
});
