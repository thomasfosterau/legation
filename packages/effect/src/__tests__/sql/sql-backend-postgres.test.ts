/**
 * SqlBackend on a real PostgreSQL server: two overlapping calls applying one
 * mutation, and the lost update across client groups, run with
 * two real transactions. Each `applyMutations` transaction runs at SERIALIZABLE,
 * so an overlap that READ COMMITTED would let through is refused with a
 * serialization failure instead. SQLite serialises its transactions and PGlite
 * is one connection behind a mutex, so neither can interleave two calls; the
 * mock in `sql-backend.test.ts` models the interleaving but not PostgreSQL's row
 * locks. This file has none of those gaps.
 *
 * The suite needs `DATABASE_URL`, a PostgreSQL URL for a database this test may
 * reset: it drops and recreates `todos`, `effects` and `sync_mutations`.
 * Without it, the suite is skipped locally with a warning. In CI (`CI` set) a
 * missing `DATABASE_URL` fails the suite instead, so it cannot skip silently.
 * CI's `ci` job runs a PostgreSQL service container and set the variable (see `.github/workflows/ci.yml`).
 */
import { describe, expect, it } from "@effect/vitest";
import { PgClient } from "@effect/sql-pg";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import { Backend, BackendError, MutationRejected, Mutation } from "@thomasfosterau/legation";
import * as PgExecutor from "../../sql/PgExecutor.js";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import * as Env from "../env.js";
import { TestFailure } from "../test-failure.js";
import { ClientGroupId, MutationId, RowId } from "../../Protocol.js";

const databaseUrl = Env.databaseUrl;

const CLIENT_GROUP = ClientGroupId.make("g");
const CLIENT = "c1";
const context = { clientGroupId: CLIENT_GROUP };

/** Drops the test's tables. Run before the suite (a clean slate) and after it (the database is left as found). */
const DROP_TABLES = `DROP TABLE IF EXISTS todos, effects, sync_mutations`;

const DDL: ReadonlyArray<string> = [
  DROP_TABLES,
  `CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT NOT NULL)`,
  // One row per handler application, so a second application is visible.
  `CREATE TABLE effects (seq INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, id TEXT NOT NULL)`,
  // The ledger's default table and columns (`SqlBackendConfig.mutationsTable`),
  // with the `rejections` column a new install creates.
  `CREATE TABLE sync_mutations (
    client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
    rejections TEXT, owner TEXT,
    PRIMARY KEY (client_group_id, client_id)
  )`,
];

/** The older schema: the ledger has no `rejections` column. */
const DDL_WITHOUT_REJECTIONS: ReadonlyArray<string> = [
  DROP_TABLES,
  `CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT NOT NULL)`,
  `CREATE TABLE effects (seq INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, id TEXT NOT NULL)`,
  `CREATE TABLE sync_mutations (
    client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
    PRIMARY KEY (client_group_id, client_id)
  )`,
];

/** Run `use` on a pooled client against a freshly reset schema (default: `DDL`). */
const withDatabase = <A, E>(
  url: string,
  use: (sql: SqlClient) => Effect.Effect<A, E>,
  schema: ReadonlyArray<string> = DDL
): Effect.Effect<A> =>
  Effect.scoped(
    Effect.gen(function* () {
      // Four connections: the first call's transaction, the copy's, and the
      // lock-wait poll, with one spare.
      const built = yield* Layer.build(
        PgClient.layer({ url: Redacted.make(url), maxConnections: 4 })
      );
      const sql = Context.get(built, SqlClient);
      yield* Effect.forEach(schema, (statement) => sql.unsafe(statement).unprepared, {
        concurrency: 1,
        discard: true,
      });
      return yield* use(sql).pipe(
        Effect.ensuring(sql.unsafe(DROP_TABLES).unprepared.pipe(Effect.ignore))
      );
    })
  ).pipe(Effect.orDie);

/**
 * The shipped PostgreSQL executor: transactions are real and do not serialise. Its
 * statements run unprepared, which this suite also relies on: a cached prepared statement is not
 * re-reported to `pg_stat_activity`, so the copy's lock wait would show a stale statement text
 * instead of the one it is waiting in.
 */
const executorOver = PgExecutor.make;

const TodoArgs = Schema.Struct({ id: Schema.String, title: Schema.String });
type Args = typeof TodoArgs.Type;
const asArgs = Schema.decodeUnknownSync(TodoArgs);
const setTodo = Mutation.make("todo/set", TodoArgs);
const parkTodo = Mutation.make("todo/park", TodoArgs);

const mutation = (mutationId: number, mutator: string) => ({
  clientId: CLIENT,
  mutationId: MutationId.make(mutationId),
  mutator,
  args: { id: String(mutationId), title: `t${mutationId}` },
  createdAt: 0,
});

/**
 * A handler's non-idempotent write: a todo row plus one effect-log row for this
 * application. Returns the change hint a real handler would emit.
 */
const applyWrite = (tx: SqlBackend.SqlExecutor, args: Args) =>
  tx
    .run({
      text: `INSERT INTO todos (id, title) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title`,
      params: [args.id, args.title],
    })
    .pipe(
      Effect.andThen(tx.run({ text: `INSERT INTO effects (id) VALUES ($1)`, params: [args.id] })),
      Effect.as<ReadonlyArray<Backend.ChangeHint>>([
        { collection: "todos", ids: [RowId.make(args.id)] },
      ])
    );

/** The ledger's watermark for the test client (0 when it has no row). */
const ledgerOf = (sql: SqlClient) =>
  sql
    .unsafe<{ last_mutation_id: number }>(
      `SELECT last_mutation_id FROM sync_mutations WHERE client_group_id = $1 AND client_id = $2`,
      [CLIENT_GROUP, CLIENT]
    )
    .pipe(
      Effect.map((rows) => rows[0]?.last_mutation_id ?? 0),
      Effect.orDie
    );

/** How many times the handler for mutation `id` wrote its effect row. */
const applicationsOf = (sql: SqlClient, id: string) =>
  sql.unsafe<{ n: number }>(`SELECT COUNT(*)::int AS n FROM effects WHERE id = $1`, [id]).pipe(
    Effect.map((rows) => rows[0]?.n ?? 0),
    Effect.orDie
  );

/**
 * How the copy of a mutation settled: it finished, or its backend is waiting on
 * a lock. `blockers` are the backends that hold that lock (`pg_blocking_pids`),
 * and `statement` is the statement it is waiting in.
 */
type CopySettled =
  | { readonly _tag: "Finished" }
  | {
      readonly _tag: "Blocked";
      readonly blockers: ReadonlyArray<number>;
      readonly statement: string;
    };

/**
 * A backend waiting on a lock, if any: its statement and the backends blocking
 * it. A lock-wait check on `pg_stat_activity`, not a sleep.
 *
 * One read can pair a backend's lock wait with the statement before the one
 * waiting: PostgreSQL copies each backend's `query` into a snapshot at the
 * first statistics access of the reading transaction, but reads `wait_event`
 * live from the backend's PGPROC (`pg_stat_get_activity`, pgstatfuncs.c). So
 * a backend that moves from one statement to the next during the read is seen
 * waiting in the old one. {@link awaitCopySettled} confirms a wait with a
 * second, fresh read, as below.
 */
const lockWaitOf = (sql: SqlClient) =>
  sql
    .unsafe<{ query: string; blockers: ReadonlyArray<number | string> }>(
      `SELECT query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity ` +
        `WHERE datname = current_database() AND pid <> pg_backend_pid() ` +
        `AND wait_event_type = 'Lock' ORDER BY pid LIMIT 1`
    )
    .pipe(
      Effect.map((rows) => {
        const row = rows[0];
        if (row === undefined) return undefined;
        return { statement: row.query, blockers: row.blockers.map(Number) };
      }),
      Effect.orDie
    );

/**
 * Waits until the copy has either finished or is blocked on a lock, polling
 * every few milliseconds, and reports which. The polls are real I/O, so the
 * test runs with `it.live` (the real clock): under `it.effect`'s TestClock the
 * retry's delay would never elapse. Fails after twenty seconds with neither, so
 * a hang reads as a failure.
 */
const awaitCopySettled = (sql: SqlClient, copy: Fiber.Fiber<unknown, unknown>) =>
  Effect.gen(function* () {
    if (copy.pollUnsafe() !== undefined) return { _tag: "Finished" } satisfies CopySettled;
    if ((yield* lockWaitOf(sql)) === undefined) return yield* Effect.fail("pending" as const);
    // Read again: this read's snapshot is taken after the first saw the wait
    // begin, so it shows the statement that is waiting (see lockWaitOf).
    const wait = yield* lockWaitOf(sql);
    if (wait !== undefined) return { _tag: "Blocked", ...wait } satisfies CopySettled;
    return yield* Effect.fail("pending" as const);
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("5 millis"),
      while: (state) => state === "pending",
    }),
    Effect.timeout("20 seconds"),
    Effect.catchTag("TimeoutError", () =>
      Effect.die(
        new TestFailure({ message: "the copy neither blocked on a lock nor finished within 20s" })
      )
    )
  );

// Always runs, so a CI job without the service fails here instead of skipping
// the suite below in silence.
it("has DATABASE_URL in CI, so the PostgreSQL overlap test cannot skip silently", () => {
  const ciWithoutDatabase = Env.inCi && databaseUrl === undefined;
  expect(
    ciWithoutDatabase,
    "DATABASE_URL is not set in CI: the PostgreSQL overlap test needs the " +
      "PostgreSQL service container in .github/workflows/ci.yml"
  ).toBe(false);
});

if (databaseUrl === undefined && !Env.inCi) {
  process.stderr.write(
    "\n*** [sql-backend-postgres] SKIPPED: DATABASE_URL is not set, so the PostgreSQL " +
      "READ COMMITTED overlap test did not run. Point DATABASE_URL at a " +
      "scratch PostgreSQL database to run it. ***\n\n"
  );
}

const describePostgres = databaseUrl === undefined ? describe.skip : describe;

describePostgres("SqlBackend on PostgreSQL: overlapping calls", () => {
  const url = databaseUrl ?? "";

  // `it.live`, not `it.effect`: the copy's lock wait is observed by polling a
  // real server, so the test runs on the real clock (docs/CONTRIBUTING.md).
  it.live(
    "a copy of a mutation in flight blocks on the first call's ledger row, is refused as a serialization failure, then skips on retry; the handler applies once",
    () =>
      withDatabase(url, (sql) =>
        Effect.gen(function* () {
          // The first call's handler writes, then parks inside its transaction
          // (holding its claim row) until the test releases it.
          const parked = yield* Ref.make(false);
          // Carries the parked call's backend pid: the copy's lock wait names it.
          const written = yield* Deferred.make<number>();
          const release = yield* Deferred.make<void>();
          const backend = SqlBackend.make({
            executor: executorOver(sql),
            tables: { todos: { table: "todos" } },
            mutators: new Map<string, Mutation.AnyMutator>([
              [setTodo.name, setTodo],
              [parkTodo.name, parkTodo],
            ]),
            handlers: {
              "todo/set": (raw, tx) => applyWrite(tx, asArgs(raw)),
              "todo/park": (raw, tx) =>
                Effect.gen(function* () {
                  const hints = yield* applyWrite(tx, asArgs(raw));
                  if (!(yield* Ref.getAndSet(parked, true))) {
                    // This handler runs on the first call's transaction connection.
                    const rows = yield* tx.query({
                      text: "SELECT pg_backend_pid() AS pid",
                      params: [],
                    });
                    yield* Deferred.succeed(written, Number(rows[0]?.pid));
                    yield* Deferred.await(release);
                  }

                  return hints;
                }),
            },
            dialect: Sql.postgres,
          });

          yield* backend.applyMutations(context, [mutation(1, "todo/set")]);

          const first = yield* Effect.forkChild(
            backend.applyMutations(context, [mutation(2, "todo/park")])
          );
          // Surfaces the first call's own failure instead of waiting for a
          // signal that would never come.
          const firstPid = yield* Effect.raceFirst(
            Deferred.await(written),
            Fiber.join(first).pipe(
              Effect.andThen(Effect.die("the first call finished before its handler parked"))
            )
          );

          // The copy of mutation 2 runs while the first call is parked after its
          // claim. The claim UPDATE has moved the client's ledger row to 2 inside
          // the first call's open transaction, so the copy's bindOwner upsert
          // waits on that uncommitted row.
          const copy = yield* Effect.forkChild(
            backend.applyMutations(context, [mutation(2, "todo/park")])
          );
          // Captured, not raised: the parked call must be released either way.
          const copySettled = yield* Effect.exit(awaitCopySettled(sql, copy));

          yield* Deferred.succeed(release, undefined);
          const applied = yield* Fiber.join(first);
          // Under SERIALIZABLE the copy's ledger write, once the first call
          // commits, is refused with SQLSTATE 40001 (its snapshot predates that
          // commit), so it fails as a transient BackendError rather than skipping.
          const refused = yield* Effect.flip(Fiber.join(copy));
          expect(refused).toMatchObject({
            _tag: "BackendError",
            cause: { reason: { _tag: "SerializationError" } },
          });
          // The client retries the batch. The ledger now covers mutation 2, so
          // the retry is a replay that skips it.
          const skipped = yield* backend.applyMutations(context, [mutation(2, "todo/park")]);

          // The handler applied mutation 2 exactly once, and the ledger stayed
          // at 2 (monotonic): the refused copy neither applied it nor moved it back.
          expect(yield* applicationsOf(sql, "2")).toBe(1);
          expect(yield* ledgerOf(sql)).toBe(2);
          expect(applied.lastMutationIds).toEqual({ [CLIENT]: 2 });
          expect(skipped.lastMutationIds).toEqual({ [CLIENT]: 2 });
          expect(skipped.hints).toEqual([]);

          // The ledger still advances after the overlap.
          const next = yield* backend.applyMutations(context, [mutation(3, "todo/set")]);
          expect(next.lastMutationIds).toEqual({ [CLIENT]: 3 });

          // The copy waited on the first call's uncommitted ledger row: the only
          // backend blocking it is the first call's, and the statement it waits in
          // is bindOwner's upsert, not a handler write. Asserted
          // last, so a failure above names the double application or the moved
          // watermark first.
          expect(copySettled).toEqual(
            Exit.succeed({
              _tag: "Blocked",
              blockers: [firstPid],
              statement: expect.stringMatching(
                /^INSERT INTO "sync_mutations" .* ON CONFLICT .* RETURNING "owner"$/
              ),
            })
          );
        })
      ),
    60_000
  );
});

// The `transactional: false` ordering (D1's) on PostgreSQL: each handler is
// followed by the bump, an upsert whose DO UPDATE names the row's column. The
// executor keeps its real transaction, because PostgreSQL's SAVEPOINT needs one;
// only the ordering is the non-transactional one.
describePostgres("SqlBackend on PostgreSQL: transactional: false bump", () => {
  const url = databaseUrl ?? "";

  it.live(
    "applies mutations on the bump-after ordering: the upsert to the larger id runs on PostgreSQL, twice for one client",
    () =>
      withDatabase(url, (sql) =>
        Effect.gen(function* () {
          const backend = SqlBackend.make({
            executor: { ...executorOver(sql), transactional: false },
            tables: { todos: { table: "todos" } },
            mutators: new Map<string, Mutation.AnyMutator>([[setTodo.name, setTodo]]),
            handlers: { "todo/set": (raw, tx) => applyWrite(tx, asArgs(raw)) },
            dialect: Sql.postgres,
          });

          // The first bump inserts the client's ledger row; the second conflicts
          // with it, so the upsert's larger-of-two runs against the stored row.
          const first = yield* backend.applyMutations(context, [mutation(1, "todo/set")]);
          const second = yield* backend.applyMutations(context, [mutation(2, "todo/set")]);

          expect(first.lastMutationIds).toEqual({ [CLIENT]: 1 });
          expect(second.lastMutationIds).toEqual({ [CLIENT]: 2 });
          expect(yield* ledgerOf(sql)).toBe(2);
          expect(yield* applicationsOf(sql, "1")).toBe(1);
          expect(yield* applicationsOf(sql, "2")).toBe(1);
        })
      ),
    60_000
  );
});

// Serialisable isolation across client groups: group X's handler reads a
// counter, parks, and group Y commits an increment before X writes. The rows are
// the same, so X's write must be refused rather than lost.
const GROUP_X = ClientGroupId.make("gx");
const GROUP_Y = ClientGroupId.make("gy");

const incrementArgs = Schema.Struct({ id: Schema.String });
const incrementCounter = Mutation.make("counter/increment", incrementArgs);

/** One increment of the `counter` row by one client of one group; `id` names its effect row. */
const incrementMutation = (clientId: string, id: string) => ({
  clientId,
  mutationId: MutationId.make(1),
  mutator: incrementCounter.name,
  args: { id },
  createdAt: 0,
});

/** The `counter` row's value: its title holds the count. */
const counterOf = (sql: SqlClient) =>
  sql.unsafe<{ title: string }>(`SELECT title FROM todos WHERE id = $1`, ["counter"]).pipe(
    Effect.map((rows) => Number(rows[0]?.title)),
    Effect.orDie
  );

describePostgres("SqlBackend on PostgreSQL: serialisable isolation across client groups", () => {
  const url = databaseUrl ?? "";

  // `it.live`, like the suites above: the server runs on the real clock. The
  // race itself is staged with Deferreds and explicit joins, not by timing.
  it.live(
    "does not lose group X's increment when group Y commits between X's read and its write",
    () =>
      withDatabase(url, (sql) =>
        Effect.gen(function* () {
          yield* sql.unsafe(`INSERT INTO todos (id, title) VALUES ('counter', '0')`).unprepared;

          // X's first run parks after its read, reporting the value it read.
          const read = yield* Deferred.make<number>();
          const release = yield* Deferred.make<void>();
          const parked = yield* Ref.make(false);
          const backend = SqlBackend.make({
            executor: executorOver(sql),
            tables: { todos: { table: "todos" } },
            mutators: new Map<string, Mutation.AnyMutator>([
              [incrementCounter.name, incrementCounter],
            ]),
            handlers: {
              "counter/increment": (raw, tx, callContext) =>
                Effect.gen(function* () {
                  const { id } = yield* Schema.decodeUnknownEffect(incrementArgs)(raw).pipe(
                    Effect.orDie
                  );
                  const rows = yield* tx.query({
                    text: `SELECT title FROM todos WHERE id = $1`,
                    params: ["counter"],
                  });
                  const value = Number(rows[0]?.title);
                  if (
                    callContext.clientGroupId === GROUP_X &&
                    !(yield* Ref.getAndSet(parked, true))
                  ) {
                    yield* Deferred.succeed(read, value);
                    yield* Deferred.await(release);
                  }
                  yield* tx.run({
                    text: `UPDATE todos SET title = $1 WHERE id = $2`,
                    params: [String(value + 1), "counter"],
                  });
                  yield* tx.run({ text: `INSERT INTO effects (id) VALUES ($1)`, params: [id] });

                  return [];
                }),
            },
            dialect: Sql.postgres,
          });

          const firstX = yield* Effect.forkChild(
            backend.applyMutations({ clientGroupId: ClientGroupId.make(GROUP_X) }, [
              incrementMutation("x1", "x1"),
            ])
          );
          expect(yield* Deferred.await(read)).toBe(0);

          // Group Y increments and commits while X is parked after its read. Its
          // transaction touches nothing X has written, so it does not wait.
          yield* backend.applyMutations({ clientGroupId: ClientGroupId.make(GROUP_Y) }, [
            incrementMutation("y1", "y1"),
          ]);

          yield* Deferred.succeed(release, undefined);
          // Under SERIALIZABLE, X's write to the row Y changed is refused with
          // SQLSTATE 40001, which the executor reports as a transient BackendError.
          const refused = yield* Effect.flip(Fiber.join(firstX));
          expect(refused).toMatchObject({
            _tag: "BackendError",
            cause: { reason: { _tag: "SerializationError" } },
          });

          // The client retries the batch. Its read now sees Y's value, so X
          // writes 2, and its refused first attempt left no effect behind.
          yield* backend.applyMutations({ clientGroupId: ClientGroupId.make(GROUP_X) }, [
            incrementMutation("x1", "x1"),
          ]);

          expect(yield* counterOf(sql)).toBe(2);
          expect(yield* applicationsOf(sql, "x1")).toBe(1);
          expect(yield* applicationsOf(sql, "y1")).toBe(1);
        })
      ),
    60_000
  );
});

// A nested transaction cannot set SERIALIZABLE: PostgreSQL refuses SET
// TRANSACTION inside a subtransaction, which the executor's nested `transaction`
// runs as a savepoint. The batch must then fail rather than run at READ COMMITTED.
describePostgres("SqlBackend on PostgreSQL: a nested transaction", () => {
  const url = databaseUrl ?? "";

  it.live(
    "fails applyMutations run inside an outer transaction with a BackendError, writes nothing, and leaves the outer transaction usable",
    () =>
      withDatabase(url, (sql) =>
        Effect.gen(function* () {
          const backend = SqlBackend.make({
            executor: executorOver(sql),
            tables: { todos: { table: "todos" } },
            mutators: new Map<string, Mutation.AnyMutator>([[setTodo.name, setTodo]]),
            handlers: { "todo/set": (raw, tx) => applyWrite(tx, asArgs(raw)) },
            dialect: Sql.postgres,
          });

          // The outer transaction makes its own write, then calls the backend,
          // whose SERIALIZABLE statement is refused inside the nested savepoint.
          yield* executorOver(sql).transaction(
            Effect.gen(function* () {
              // Flipped so the failure is the success value; a success would die here.
              const failure = yield* Effect.flip(
                backend.applyMutations(context, [mutation(1, "todo/set")])
              ).pipe(Effect.orDie);
              expect(failure).toMatchObject({
                _tag: "BackendError",
                message: expect.stringContaining("SERIALIZABLE isolation could not be set"),
              });
              // The outer transaction is still usable after the nested failure.
              yield* executorOver(sql).run({
                text: `INSERT INTO todos (id, title) VALUES ($1, $2)`,
                params: ["outer", "outer"],
              });
            })
          );

          // Only the outer write committed: the batch wrote nothing and the ledger
          // did not move.
          expect(yield* applicationsOf(sql, "1")).toBe(0);
          expect(yield* ledgerOf(sql)).toBe(0);
          const outer = yield* sql.unsafe<{ title: string }>(
            `SELECT title FROM todos WHERE id = 'outer'`
          ).unprepared;
          expect(outer).toEqual([{ title: "outer" }]);
        })
      ),
    60_000
  );
});

// Rejection memory on PostgreSQL. The first copy of a rejected mutation
// parks inside its transaction, so the copy that is dropped has a real lock
// wait behind it. The rejection is committed with the claim, so the copy sees
// the committed outcome once it can read again.
const rejectionOf = (mutationId: number) => ({
  clientId: CLIENT,
  mutationId: MutationId.make(mutationId),
  reason: `forbidden ${mutationId}`,
});

describePostgres("SqlBackend on PostgreSQL: rejection memory", () => {
  const url = databaseUrl ?? "";

  it.live(
    "a copy of a rejected mutation dropped behind its first copy reports the committed rejection on retry",
    () =>
      withDatabase(url, (sql) =>
        Effect.gen(function* () {
          // The first copy writes, parks inside its transaction, then is rejected.
          const runs = yield* Ref.make(0);
          const written = yield* Deferred.make<number>();
          const release = yield* Deferred.make<void>();
          const backend = SqlBackend.make({
            executor: executorOver(sql),
            tables: { todos: { table: "todos" } },
            mutators: new Map<string, Mutation.AnyMutator>([
              [setTodo.name, setTodo],
              [parkTodo.name, parkTodo],
            ]),
            handlers: {
              "todo/set": (raw, tx) => applyWrite(tx, asArgs(raw)),
              "todo/park": (raw, tx) =>
                Effect.gen(function* () {
                  const args = asArgs(raw);
                  const run = yield* Ref.updateAndGet(runs, (count) => count + 1);
                  yield* applyWrite(tx, args);
                  if (run === 1) {
                    const rows = yield* tx.query({
                      text: "SELECT pg_backend_pid() AS pid",
                      params: [],
                    });
                    yield* Deferred.succeed(written, Number(rows[0]?.pid));
                    yield* Deferred.await(release);
                  }
                  return yield* new MutationRejected({ reason: `forbidden ${args.id}` });
                }),
            },
            dialect: Sql.postgres,
          });

          yield* backend.applyMutations(context, [mutation(1, "todo/set")]);

          const first = yield* Effect.forkChild(
            backend.applyMutations(context, [mutation(2, "todo/park")])
          );
          const firstPid = yield* Effect.raceFirst(
            Deferred.await(written),
            Fiber.join(first).pipe(
              Effect.andThen(Effect.die("the first call finished before its handler parked"))
            )
          );

          // The copy waits on the first call's uncommitted ledger row.
          const copy = yield* Effect.forkChild(
            backend.applyMutations(context, [mutation(2, "todo/park")])
          );
          const copySettled = yield* Effect.exit(awaitCopySettled(sql, copy));

          yield* Deferred.succeed(release, undefined);
          const applied = yield* Fiber.join(first);
          expect(applied.rejected).toEqual([rejectionOf(2)]);

          // Under SERIALIZABLE the copy is refused once the first call commits. The
          // client retries: the ledger covers 2, so the retry is a replay that
          // reports the committed rejection, and the handler does not run again.
          const refused = yield* Effect.flip(Fiber.join(copy));
          expect(refused).toMatchObject({
            _tag: "BackendError",
            cause: { reason: { _tag: "SerializationError" } },
          });
          const retried = yield* backend.applyMutations(context, [mutation(2, "todo/park")]);
          expect(retried.rejected).toEqual([rejectionOf(2)]);
          expect(retried.hints).toEqual([]);
          expect(yield* Ref.get(runs)).toBe(1);
          expect(yield* applicationsOf(sql, "2")).toBe(0);
          expect(yield* ledgerOf(sql)).toBe(2);

          // Asserted last, so a failure above names the double run first.
          expect(copySettled).toEqual(
            Exit.succeed({
              _tag: "Blocked",
              blockers: [firstPid],
              statement: expect.stringMatching(
                /^INSERT INTO "sync_mutations" .* ON CONFLICT .* RETURNING "owner"$/
              ),
            })
          );
        })
      ),
    60_000
  );

  it.live(
    "a rejection is forgotten once a push starts past it, and kept while a push still carries it",
    () =>
      withDatabase(url, (sql) =>
        Effect.gen(function* () {
          const backend = SqlBackend.make({
            executor: executorOver(sql),
            tables: { todos: { table: "todos" } },
            mutators: new Map<string, Mutation.AnyMutator>([
              [setTodo.name, setTodo],
              [parkTodo.name, parkTodo],
            ]),
            handlers: {
              "todo/set": (raw, tx) => applyWrite(tx, asArgs(raw)),
              "todo/park": (raw, tx) =>
                Effect.fail(new MutationRejected({ reason: `forbidden ${asArgs(raw).id}` })).pipe(
                  Effect.tap(() => applyWrite(tx, asArgs(raw)))
                ),
            },
            dialect: Sql.postgres,
          });

          const first = yield* backend.applyMutations(context, [mutation(1, "todo/park")]);
          expect(first.rejected).toEqual([rejectionOf(1)]);

          const kept = yield* backend.applyMutations(context, [
            mutation(1, "todo/park"),
            mutation(2, "todo/set"),
          ]);
          expect(kept.rejected).toEqual([rejectionOf(1)]);

          yield* backend.applyMutations(context, [mutation(3, "todo/set")]);
          const late = yield* backend.applyMutations(context, [mutation(1, "todo/park")]);
          expect(late.rejected).toBeUndefined();
          expect(late.lastMutationIds).toEqual({ [CLIENT]: 3 });
        })
      ),
    60_000
  );

  it.live(
    "a database without the rejections column fails clearly, naming the migration",
    () =>
      withDatabase(
        url,
        (sql) =>
          Effect.gen(function* () {
            const backend = SqlBackend.make({
              executor: executorOver(sql),
              tables: { todos: { table: "todos" } },
              mutators: new Map<string, Mutation.AnyMutator>([[setTodo.name, setTodo]]),
              handlers: { "todo/set": (raw, tx) => applyWrite(tx, asArgs(raw)) },
              dialect: Sql.postgres,
            });
            const error = yield* backend
              .applyMutations(context, [mutation(1, "todo/set")])
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(BackendError);
            expect(error.message).toContain(
              "ALTER TABLE sync_mutations ADD COLUMN rejections TEXT"
            );
            expect(error.message).toContain("Ledger without the `rejections` or `owner` column");
            expect(yield* applicationsOf(sql, "1")).toBe(0);
          }),
        DDL_WITHOUT_REJECTIONS
      ),
    60_000
  );
});

const migrateLedger = (sql: SqlClient) =>
  Migrator.make({})({
    loader: SqlBackend.ledgerMigrations(),
    table: "legation_migrations",
  }).pipe(Effect.provideService(SqlClient, sql));
const ledgerColumns = (sql: SqlClient) =>
  sql<{ readonly column_name: string; readonly data_type: string }>`
    SELECT column_name, data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'sync_mutations'
    ORDER BY ordinal_position`;
const dropMigrations = (sql: SqlClient) =>
  sql.unsafe(`DROP TABLE IF EXISTS legation_migrations`).unprepared;

describePostgres("SqlBackend.ledgerMigrations on PostgreSQL", () => {
  const url = databaseUrl ?? "";
  const APP_TABLES = DDL.slice(0, 3);
  it.live.each([
    ["an empty database", APP_TABLES],
    ["a ledger created from the README", DDL],
    ["a README ledger without the rejections column", DDL_WITHOUT_REJECTIONS],
  ] as const)(
    "adopts %s and ends with the README's schema",
    ([, schema]) =>
      Effect.gen(function* () {
        const expected = yield* withDatabase(url, ledgerColumns);
        yield* withDatabase(
          url,
          (sql) =>
            Effect.gen(function* () {
              yield* dropMigrations(sql);
              yield* migrateLedger(sql);
              // A second run finds nothing to do.
              expect(yield* migrateLedger(sql)).toEqual([]);
              expect(yield* ledgerColumns(sql)).toEqual(expected);

              const backend = SqlBackend.make({
                executor: executorOver(sql),
                tables: { todos: { table: "todos" } },
                mutators: new Map<string, Mutation.AnyMutator>([[setTodo.name, setTodo]]),
                handlers: { "todo/set": (raw, tx) => applyWrite(tx, asArgs(raw)) },
                dialect: Sql.postgres,
              });
              const result = yield* backend.applyMutations(context, [mutation(1, "todo/set")]);
              expect(result.lastMutationIds).toEqual({ [CLIENT]: 1 });
            }).pipe(Effect.ensuring(dropMigrations(sql).pipe(Effect.ignore))),
          schema
        );
      }),
    60_000
  );
});
