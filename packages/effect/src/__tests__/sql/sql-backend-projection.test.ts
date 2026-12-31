/**
 * `SqlBackend` evaluates subsets over only the columns the in-memory steps
 * read (`evaluationColumnsOf`) when its mapping declares `columns`. Over the
 * generated filter corpus, on SQLite and PostgreSQL (PGlite), a projected
 * backend answers every subset exactly as one that reads every column, and
 * the columns a subset never reads do not leave the database.
 */
import { PGlite } from "@electric-sql/pglite";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, expect, it } from "@effect/vitest";
import { BackendError, Predicate as RowPredicate } from "@thomasfosterau/legation";
import { FilterCorpus, Subset } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Defined from "../../Defined.js";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { awaitPromise, type PromiseRejected } from "../await-promise.js";
import { defined } from "../defined.js";
import { ClientGroupId } from "../../Protocol.js";

const context = { clientGroupId: ClientGroupId.make("g") };
const corpusColumns = FilterCorpus.corpusColumns;
const kinds: Sql.Kinds = Record.fromEntries(
  corpusColumns.map((column) => [column.name, column.kind])
);
const declared = ["id", ...corpusColumns.map((column) => column.name)];

const types: Record<"sqlite" | "postgres", Record<RowPredicate.LiteralKind, string>> = {
  sqlite: { text: "TEXT", integer: "INTEGER", double: "REAL", boolean: "INTEGER", instant: "TEXT" },
  postgres: {
    text: `TEXT COLLATE "C"`,
    integer: "INTEGER",
    double: "DOUBLE PRECISION",
    boolean: "BOOLEAN",
    instant: "TIMESTAMPTZ",
  },
};

/** The corpus table with an undeclared wide `body` and a `v` version column beside it. */
const createText = (dialect: Sql.Dialect, kind: "sqlite" | "postgres") =>
  `CREATE TABLE corpus (id ${types[kind].text} PRIMARY KEY, ${corpusColumns
    .map((column) => `${dialect.quote(column.name)} ${types[kind][column.kind]}`)
    .join(", ")}, body TEXT, v INTEGER NOT NULL)`;

/** How a test engine's driver can fail: SQLite's client, or a PGlite promise. */
type EngineFailure = SqlError | PromiseRejected;

interface Engine {
  readonly dialect: Sql.Dialect;
  readonly executor: SqlBackend.SqlExecutor;
  readonly log: Ref.Ref<ReadonlyArray<string>>;
}

const recorded = (
  log: Ref.Ref<ReadonlyArray<string>>,
  query: (
    text: string,
    params: ReadonlyArray<unknown>
  ) => Effect.Effect<ReadonlyArray<SqlBackend.SqlRow>, EngineFailure>
): SqlBackend.SqlExecutor => ({
  query: (fragment) =>
    Ref.update(log, (all) => [...all, fragment.text]).pipe(
      Effect.andThen(query(fragment.text, fragment.params)),
      Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))
    ),
  run: (fragment) =>
    query(fragment.text, fragment.params).pipe(
      Effect.asVoid,
      Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))
    ),
  transaction: (effect) => effect,
});

const sqliteEngine = Effect.fn("sqliteEngine")(function* (): Effect.fn.Return<
  Engine,
  EngineFailure,
  Scope.Scope
> {
  const built = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
  const sql = Context.get(built, SqlClient);
  yield* sql.unsafe(createText(Sql.sqlite, "sqlite")).unprepared;
  const log = yield* Ref.make<ReadonlyArray<string>>([]);

  const executor = recorded(log, (text, params) => sql.unsafe<SqlBackend.SqlRow>(text, params));
  return { dialect: Sql.sqlite, executor, log };
});

const postgresEngine = Effect.fn("postgresEngine")(function* (): Effect.fn.Return<
  Engine,
  EngineFailure,
  Scope.Scope
> {
  const db = yield* Effect.acquireRelease(
    awaitPromise(async () => {
      const instance = new PGlite();
      await instance.waitReady;
      return instance;
    }),
    (instance) => awaitPromise(() => instance.close()).pipe(Effect.orDie)
  );
  yield* awaitPromise(() => db.exec(createText(Sql.postgres, "postgres")));
  const log = yield* Ref.make<ReadonlyArray<string>>([]);

  const executor = recorded(log, (text, params) =>
    awaitPromise(() => db.query<SqlBackend.SqlRow>(text, [...params])).pipe(
      Effect.map((result) => result.rows)
    )
  );
  return { dialect: Sql.postgres, executor, log };
});

const load = (engine: Engine, rows: ReadonlyArray<FilterCorpus.CorpusRow>) =>
  Effect.forEach(
    rows,
    (row, index) => {
      const values = corpusColumns.map((column) => {
        const value = row.value[column.name];
        if (value === undefined) return null;
        return Predicate.isBoolean(value) && engine.dialect === Sql.sqlite
          ? value
            ? 1
            : 0
          : value;
      });
      const params = [row.id, ...values, `${"lorem ipsum ".repeat(40)}${index}`, index * 7];
      const placeholders = params.map((_, at) => engine.dialect.placeholder(at + 1)).join(", ");
      return engine.executor.run({
        text: `INSERT INTO corpus (${[...declared.map(engine.dialect.quote), "body", "v"].join(", ")}) VALUES (${placeholders})`,
        params,
      });
    },
    { concurrency: 1, discard: true }
  );

const backendOf = (engine: Engine, mapping: SqlBackend.TableMapping) =>
  SqlBackend.make({
    executor: engine.executor,
    tables: { corpus: mapping },
    mutators: new Map(),
    handlers: {},
    dialect: engine.dialect,
  });

const base: SqlBackend.TableMapping = {
  table: "corpus",
  kinds,
  versionColumn: "v",
  tombstone: RowPredicate.eq("i", 0),
};

/** Every generated predicate over an order, unwindowed, windowed and after a cursor. */
const subsetsOf = (corpus: FilterCorpus.Corpus): ReadonlyArray<Subset.Subset> =>
  corpus.predicates.flatMap((where, index) => {
    const orderBy = corpus.orderBys[index % corpus.orderBys.length] ?? [];
    const cursor = corpus.rows[(index * 5) % corpus.rows.length]?.id;
    return [
      Subset.make({ collection: "corpus", where }),
      Subset.make({ collection: "corpus", where, orderBy, limit: 1 + (index % 7) }),
      Subset.make({
        collection: "corpus",
        where,
        orderBy,
        limit: 4,
        ...Defined.fields({ cursor }),
      }),
    ];
  });

const exists: ReadonlyArray<Subset.Subset> = [
  Subset.make({
    collection: "corpus",
    where: RowPredicate.exists({
      collection: "corpus",
      localField: "s",
      foreignField: "s",
      where: RowPredicate.gt("d", 0),
    }),
    orderBy: [{ field: "i", direction: "desc" }],
    limit: 6,
  }),
  Subset.make({
    collection: "corpus",
    where: RowPredicate.not(
      RowPredicate.exists({ collection: "corpus", localField: "i", foreignField: "i" })
    ),
  }),
];

const engines = [
  ["SQLite", sqliteEngine],
  ["PostgreSQL (PGlite)", postgresEngine],
] as const;

describe("evaluation column projection", () => {
  Array.forEach(engines, ([name, makeEngine]) => {
    it.effect(
      `${name}: a projected backend answers every corpus subset as SELECT * does`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const corpus = yield* FilterCorpus.generateCorpus({
              seed: FilterCorpus.DEFAULT_SEED,
              predicates: 80,
              orderBys: 20,
            });
            const engine = yield* makeEngine();
            yield* load(engine, corpus.rows);
            const projected = backendOf(engine, { ...base, columns: declared });
            const reference = backendOf(engine, base);
            const subsets = [...subsetsOf(corpus), ...exists];

            const expected = yield* defined(reference.evaluateCounted)(context, subsets);
            yield* Ref.set(engine.log, []);
            expect(yield* defined(projected.evaluateCounted)(context, subsets)).toEqual(expected);
            const one = yield* Effect.forEach(
              subsets,
              (subset) => projected.evaluate(context, subset),
              { concurrency: 1 }
            );
            expect(one).toEqual(expected.map((answer) => answer.entries));

            // The undeclared body never leaves the database on an evaluate path.
            const statements = yield* Ref.get(engine.log);
            expect(statements.filter((text) => text.includes("body"))).toEqual([]);
            // PostgreSQL's arms carry the projected columns as JSON.
            expect(statements.some((text) => text.includes("json_build_object("))).toBe(
              engine.dialect === Sql.postgres
            );
            expect(statements.some((text) => text.includes("row_to_json("))).toBe(false);
            expect(statements.filter((text) => text.includes("SELECT *"))).toEqual(
              statements.filter((text) => text.startsWith("SELECT * FROM (SELECT"))
            );
          })
        ),
      { timeout: 60_000 }
    );

    it.effect(`${name}: a content-hash version agrees with getRows on the projected path`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const corpus = yield* FilterCorpus.generateCorpus({
            seed: FilterCorpus.DEFAULT_SEED,
            predicates: 10,
            orderBys: 5,
          });
          const engine = yield* makeEngine();
          yield* load(engine, corpus.rows);
          const { versionColumn: _, ...hashed } = base;
          const backend = backendOf(engine, { ...hashed, columns: declared });
          const answers = yield* defined(backend.evaluateMany)(context, subsetsOf(corpus));
          const entries = Array.dedupeWith(answers.flat(), (left, right) => left.id === right.id);
          const rows = yield* backend.getRows(
            context,
            "corpus",
            entries.map((entry) => entry.id)
          );
          const versions = Record.fromEntries(rows.map((row) => [row.id, row.version]));
          expect(entries.every((entry) => versions[entry.id] === entry.version)).toBe(true);
          expect(entries.length).toBeGreaterThan(0);
        })
      )
    );
  });

  it.effect("a field outside the declared columns reads every column", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* sqliteEngine();
        const backend = backendOf(engine, { ...base, columns: declared });
        yield* backend.evaluate(
          context,
          Subset.make({ collection: "corpus", orderBy: [{ field: "body", direction: "asc" }] })
        );
        expect((yield* Ref.get(engine.log)).at(-1)).toBe(`SELECT * FROM "corpus" WHERE 1 = 1`);
        yield* backend.evaluate(context, Subset.make({ collection: "corpus" }));
        expect((yield* Ref.get(engine.log)).at(-1)).toBe(
          `SELECT "id", "v", "i" FROM "corpus" WHERE 1 = 1`
        );
      })
    )
  );
});
