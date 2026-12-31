/**
 * Integration: a push to the SQL backend runs each command's effect-domain
 * transaction as a savepoint of the push's own, on the same SQLite
 * connection, so the aggregate's state, its outbox, the collections' rows
 * and the mutation-id ledger commit together or not at all.
 */
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { SqlOutbox, SqlRepository, SqlTransaction } from "@thomasfosterau/effect-domain";
import { BackendError, Client } from "@thomasfosterau/legation";
import { Sql, SqlBackend } from "@thomasfosterau/legation/sql";
import { DraftNote, Publish, Retitle, Works } from "./fixtures.js";
import { works } from "./harness.js";

const group = Client.ClientGroupId.make("group-sql");

const DDL = [
  `CREATE TABLE works (id TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL)`,
  `CREATE TABLE "Work" (id TEXT PRIMARY KEY, type TEXT, title TEXT, status TEXT, words REAL, author TEXT)`,
  `CREATE TABLE "Note" (id TEXT PRIMARY KEY, type TEXT, title TEXT, status TEXT, words REAL, author TEXT, about TEXT)`,
  `CREATE TABLE sync_mutations (
    client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
    rejections TEXT, owner TEXT,
    PRIMARY KEY (client_group_id, client_id)
  )`,
];

const asBackendError = (cause: SqlError) => new BackendError({ message: "sql failed", cause });

/** A `SqlExecutor` over the effect/sql client the domain services also use. */
const executorOf = (sql: SqlClient): SqlBackend.SqlExecutor => ({
  query: (fragment) =>
    sql
      .unsafe<SqlBackend.SqlRow>(fragment.text, fragment.params)
      .pipe(Effect.mapError(asBackendError)),
  run: (fragment) =>
    sql.unsafe(fragment.text, fragment.params).pipe(Effect.asVoid, Effect.mapError(asBackendError)),
  transaction: (effect) =>
    sql
      .withTransaction(effect)
      .pipe(Effect.catchTag("SqlError", (error) => Effect.fail(asBackendError(error)))),
});

const makeWorld = Effect.fn("makeWorld")(function* () {
  const context = yield* Layer.build(
    Layer.mergeAll(
      SqlTransaction.layer,
      SqlOutbox.layer(),
      SqlRepository.layer(Works, { table: "works" })
    ).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))
  );
  const sql = Context.get(context, SqlClient);
  yield* Effect.forEach(DDL, (statement) => sql.unsafe(statement).unprepared, {
    concurrency: 1,
    discard: true,
  });
  yield* SqlOutbox.createTable().pipe(Effect.provideService(SqlClient, sql));

  const backend = SqlBackend.make({
    executor: executorOf(sql),
    tables: { Work: { table: "Work" }, Note: { table: "Note" } },
    mutators: works.registry.mutators,
    handlers: works.sqlHandlers(() => context, { dialect: Sql.sqlite }),
  });
  let next = 0;
  const push = (...commands: ReadonlyArray<{ readonly name: string; readonly args: unknown }>) =>
    backend.applyMutations(
      { clientGroupId: group },
      commands.map((command) => {
        next += 1;
        return {
          clientId: "c",
          mutationId: Client.MutationId.make(next),
          mutator: command.name,
          args: command.args,
          createdAt: 0,
        };
      })
    );
  const count = (table: string) =>
    Effect.map(
      sql.unsafe<{ readonly n: number }>(`SELECT count(*) AS n FROM ${table}`),
      (rows) => rows[0]?.n
    );
  return { backend, sql, push, count };
});

const draft = new DraftNote({ title: "Engines", words: 900, author: "p-1", about: Option.none() });

describe("a command handled by the SQL backend", () => {
  it.effect("commits the domain write, its rows and the ledger together", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld();
        const result = yield* world.push(
          works.issue("n-1", draft),
          works.issue("n-1", new Retitle({ title: "Engines II" }))
        );

        expect(yield* world.sql.unsafe(`SELECT id, version FROM works`)).toEqual([
          { id: "n-1", version: 1 },
        ]);
        expect(yield* world.count("effect_domain_outbox")).toBe(1);
        expect(
          yield* world.sql.unsafe(`SELECT id, type, title, status, about FROM "Note"`)
        ).toEqual([{ id: "n-1", type: "Note", title: "Engines II", status: "draft", about: null }]);
        expect(yield* world.sql.unsafe(`SELECT id, title FROM "Work"`)).toEqual([
          { id: "n-1", title: "Engines II" },
        ]);
        expect(result.hints.map((hint) => hint.collection)).toEqual([
          "Work",
          "Note",
          "Work",
          "Note",
        ]);
        expect(yield* world.backend.lastMutationIds({ clientGroupId: group })).toEqual({ c: 2 });
      })
    )
  );

  it.effect("rolls a rejected command back to its savepoint and records the rejection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* world.push(works.issue("n-1", draft), works.issue("n-1", new Publish()));
        const result = yield* world.push(works.issue("n-1", new Retitle({ title: "Too late" })));

        expect(result.rejected?.map((rejection) => rejection.mutationId)).toEqual([3]);
        expect(yield* world.sql.unsafe(`SELECT title, status FROM "Note"`)).toEqual([
          { title: "Engines", status: "published" },
        ]);
        expect(yield* world.sql.unsafe(`SELECT version FROM works`)).toEqual([{ version: 1 }]);
        expect(yield* world.backend.lastMutationIds({ clientGroupId: group })).toEqual({ c: 3 });
      })
    )
  );

  it.effect("leaves nothing behind when a row write fails after the domain write", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* world.sql.unsafe(`DROP TABLE "Note"`).unprepared;
        const exit = yield* Effect.exit(world.push(works.issue("n-1", draft)));

        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* world.count("works")).toBe(0);
        expect(yield* world.count("effect_domain_outbox")).toBe(0);
        expect(yield* world.count(`"Work"`)).toBe(0);
        expect(yield* world.backend.lastMutationIds({ clientGroupId: group })).toEqual({});
      })
    )
  );

  it.effect("skips a replayed push, so the command runs exactly once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld();
        const mutation = {
          clientId: "c",
          mutationId: Client.MutationId.make(1),
          mutator: works.issue("n-1", draft).name,
          args: works.issue("n-1", draft).args,
          createdAt: 0,
        };
        yield* world.backend.applyMutations({ clientGroupId: group }, [mutation]);
        yield* world.backend.applyMutations({ clientGroupId: group }, [mutation]);

        expect(yield* world.sql.unsafe(`SELECT version FROM works`)).toEqual([{ version: 0 }]);
        expect(yield* world.count("effect_domain_outbox")).toBe(1);
      })
    )
  );
});
