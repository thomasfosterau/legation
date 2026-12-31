/**
 * SqlBackend's change log (ADR-0040) on a real SQLite connection, created by `ledgerMigrations`:
 * a push bumps the collections its hints name, a rejected mutation bumps nothing, and a position
 * the log cannot vouch for (garbage, or from before the table was recreated) answers none.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import { Backend, BackendError, Mutation, MutationRejected } from "@thomasfosterau/legation";
import * as ChangeLog from "../../sql/changeLog.js";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { ClientGroupId, MutationId, RowId } from "../../Protocol.js";

const context = { clientGroupId: ClientGroupId.make("g") };

const Args = Schema.Struct({ collection: Schema.String, id: Schema.String });
const asArgs = Schema.decodeUnknownSync(Args);
const { mutators } = Mutation.registry([
  { mutator: Mutation.make("put", Args), local: () => Effect.void },
  { mutator: Mutation.make("refuse", Args), local: () => Effect.void },
]);

const executorOver = (sql: SqlClient, transactional = true): SqlBackend.SqlExecutor => ({
  query: (fragment) =>
    sql
      .unsafe<SqlBackend.SqlRow>(fragment.text, fragment.params)
      .pipe(Effect.mapError((cause) => new BackendError({ message: "query failed", cause }))),
  run: (fragment) =>
    sql.unsafe(fragment.text, fragment.params).pipe(
      Effect.asVoid,
      Effect.mapError((cause) => new BackendError({ message: "statement failed", cause }))
    ),
  transaction: (effect) =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.catchTag("SqlError", (cause) =>
          Effect.fail(new BackendError({ message: "transaction failed", cause }))
        )
      ),
  transactional,
});

const handlers = {
  put: (raw, tx) => {
    const args = asArgs(raw);
    return tx
      .run({ text: `INSERT OR REPLACE INTO ${args.collection} (id) VALUES (?)`, params: [args.id] })
      .pipe(Effect.as([{ collection: args.collection, ids: [RowId.make(args.id)] }]));
  },
  refuse: () => Effect.fail(new MutationRejected({ reason: "refused" })),
} satisfies Record<string, SqlBackend.SqlHandler>;

const withBackend = <A, E>(
  use: (backend: Backend.Backend, sql: SqlClient) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const built = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
      const sql = Context.get(built, SqlClient);
      yield* sql`CREATE TABLE a (id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE b (id TEXT PRIMARY KEY)`;
      yield* Migrator.make({})({
        loader: SqlBackend.ledgerMigrations({ changeLogTable: "legation_change_log" }),
        table: "legation_migrations",
      }).pipe(Effect.provideService(SqlClient, sql));
      const backend = SqlBackend.make({
        executor: executorOver(sql),
        tables: { a: { table: "a" }, b: { table: "b" } },
        mutators,
        handlers,
        changeLog: {},
      });
      return yield* use(backend, sql);
    })
  );

const push = (backend: Backend.Backend, id: number, mutator: string, collection: string) =>
  backend.applyMutations(context, [
    {
      clientId: "c",
      mutationId: MutationId.make(id),
      mutator,
      args: { collection, id: globalThis.String(id) },
      createdAt: 0,
    },
  ]);

const changed = (backend: Backend.Backend, position: string) =>
  Effect.flatMap(Effect.fromNullishOr(backend.changeLog), (log) =>
    Effect.map(
      log.changedSince(context, position),
      Option.map((set) => Array.sort(Array.fromIterable(set), String.Order))
    )
  );

const positionOf = (backend: Backend.Backend) =>
  Effect.flatMap(Effect.fromNullishOr(backend.changeLog), (log) => log.position(context));

describe("SqlBackend change log", () => {
  it.effect("reports the collections pushed since a position, and nothing a rejection wrote", () =>
    withBackend((backend) =>
      Effect.gen(function* () {
        const start = yield* positionOf(backend);
        yield* push(backend, 1, "put", "a");
        expect(yield* changed(backend, start)).toEqual(Option.some(["a"]));

        const afterA = yield* positionOf(backend);
        yield* push(backend, 2, "refuse", "b");
        expect(yield* changed(backend, afterA)).toEqual(Option.some([]));

        yield* push(backend, 3, "put", "b");
        expect(yield* changed(backend, afterA)).toEqual(Option.some(["b"]));
        expect(yield* changed(backend, start)).toEqual(Option.some(["a", "b"]));
      })
    )
  );

  it.effect("answers none for a position it did not issue or from before the table was reset", () =>
    withBackend((backend, sql) =>
      Effect.gen(function* () {
        expect(yield* changed(backend, "not a position")).toEqual(Option.none());
        expect(yield* changed(backend, "sql1:{not json")).toEqual(Option.none());

        yield* push(backend, 1, "put", "a");
        const before = yield* positionOf(backend);
        yield* sql`DELETE FROM legation_change_log`;
        yield* sql`INSERT INTO legation_change_log (collection, version) VALUES ('', 7)`;
        expect(yield* changed(backend, before)).toEqual(Option.none());
      })
    )
  );

  it.effect("refuses a change log on an executor without transactions", () =>
    withBackend((_backend, sql) =>
      Effect.sync(() =>
        expect(() =>
          SqlBackend.make({
            executor: executorOver(sql, false),
            tables: {},
            mutators,
            handlers,
            changeLog: {},
          })
        ).toThrow(/transactions/)
      )
    )
  );

  it.effect("spreads a collection's count over rows where pushes run at SERIALIZABLE", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const built = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
        const sql = Context.get(built, SqlClient);
        yield* sql`CREATE TABLE log (collection TEXT PRIMARY KEY, version INTEGER NOT NULL)`;
        // SQLite with PostgreSQL's one difference that matters to the log.
        const { record, changeLog } = ChangeLog.make({
          executor: executorOver(sql),
          dialect: { ...Sql.sqlite, serializable: "SERIALIZABLE" },
          table: "log",
        });
        // A count one server wrote before it was spread is part of the sum.
        yield* sql`INSERT INTO log (collection, version) VALUES ('a', 5)`;
        const before = yield* changeLog.position(context);
        yield* Effect.forEach(Array.range(1, 40), () => record(["a"]), {
          concurrency: 1,
          discard: true,
        });
        const position = yield* changeLog.position(context);
        expect(position).toBe('sql1:{"a":"45"}');
        expect((yield* sql`SELECT * FROM log`).length).toBeGreaterThan(2);

        const sorted = Option.map((set: Iterable<string>) => Array.sort(set, String.Order));
        expect(sorted(yield* changeLog.changedSince(context, before))).toEqual(Option.some(["a"]));
        yield* record(["b"]);
        expect(sorted(yield* changeLog.changedSince(context, position))).toEqual(
          Option.some(["b"])
        );
      })
    )
  );
});
