/**
 * ADR-0009's law: every backend must pass `verifyBackendContract`. This runs
 * the executable contract suite against `SqlBackend` over a real SQLite
 * connection (`@effect/sql-sqlite-node`), not the in-memory query stub the
 * other `SqlBackend` tests use — several rules (the mutation-id ledger bump
 * atomic with effects, rollback on permanent rejection via SAVEPOINT) are
 * about transactional behaviour a stub cannot exhibit. Rule 6 carries the
 * differential harness's generated corpus, so this run also proves the
 * SQLite compiler exact against `Subset.apply` (ADR-0028) on a real engine.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { PgClient } from "@effect/sql-pg";
import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  Authorization,
  Backend,
  BackendError,
  ClientStore,
  MutationRejected,
  Mutation,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import {
  BackendContract,
  ClientEngine,
  Cvr,
  Defined,
  InvalidationBus,
  Paced,
  Subset,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import * as PgExecutor from "../../sql/PgExecutor.js";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { defined } from "../defined.js";
import * as Env from "../env.js";
import { booleanField } from "../shapes.js";
import { TestFailure } from "../test-failure.js";
import { ClientGroupId, MutationId, RowId } from "../../Protocol.js";

const asBackendError = (message: string) => (cause: unknown) =>
  new BackendError({ message, cause });

/** `SqlExecutor` over the Effect SQL sqlite client (fragments → unsafe statements). */
const makeExecutor = (sql: SqlClient): SqlBackend.SqlExecutor => {
  return {
    query: (fragment) =>
      sql
        .unsafe<SqlBackend.SqlRow>(fragment.text, fragment.params)
        .pipe(Effect.mapError(asBackendError(`query failed: ${fragment.text}`))),
    run: (fragment) =>
      sql
        .unsafe(fragment.text, fragment.params)
        .pipe(Effect.asVoid, Effect.mapError(asBackendError(`statement failed: ${fragment.text}`))),
    transaction: (effect) =>
      sql
        .withTransaction(effect)
        .pipe(
          Effect.catchTag("SqlError", (error) =>
            Effect.fail(new BackendError({ message: "transaction failed", cause: error }))
          )
        ),
  };
};

// The contract mutators' own args schemas: a handler decodes its args as the
// memory backend's validated handlers do.
const decodePutRow = Schema.decodeUnknownSync(BackendContract.putRow.args);
const decodeDelRow = Schema.decodeUnknownSync(BackendContract.delRow.args);
const decodeRejectAlways = Schema.decodeUnknownSync(BackendContract.rejectAlways.args);
const decodeWriteThenFail = Schema.decodeUnknownSync(BackendContract.writeThenFail.args);
const decodeCountUp = Schema.decodeUnknownSync(BackendContract.countUp.args);

/** A `putRow` value: the columns the contract tables hold, each bound as given. */
const decodeContractValue = Schema.decodeUnknownSync(
  Schema.NullishOr(
    Schema.Struct({
      n: Schema.optional(Schema.Unknown),
      rank: Schema.optional(Schema.Unknown),
      tag: Schema.optional(Schema.Unknown),
    })
  )
);

/** Contract collections live in their own two-column tables (id + n). */
const CONTRACT_DDL: ReadonlyArray<string> = [
  `CREATE TABLE __contract (id TEXT PRIMARY KEY, n INTEGER, rank INTEGER, tag TEXT)`,
  `CREATE TABLE __contract_eval (id TEXT PRIMARY KEY, n INTEGER, rank INTEGER, tag TEXT)`,
  `CREATE TABLE sync_mutations (
    client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
    rejections TEXT, owner TEXT,
    PRIMARY KEY (client_group_id, client_id)
  )`,
  `CREATE TABLE legation_change_log (collection TEXT PRIMARY KEY, version BIGINT NOT NULL)`,
];

interface TableNames {
  readonly [collection: string]: string;
}

const TABLES: TableNames = {
  __contract: "__contract",
  __contract_eval: "__contract_eval",
};

const tableFor = (collection: string): Effect.Effect<string, BackendError> => {
  const table = TABLES[collection];
  return table === undefined
    ? Effect.fail(new BackendError({ message: `unknown contract collection ${collection}` }))
    : Effect.succeed(table);
};

const contractMutators = new Map<string, Mutation.AnyMutator>([
  [BackendContract.putRow.name, BackendContract.putRow],
  [BackendContract.delRow.name, BackendContract.delRow],
  [BackendContract.failAlways.name, BackendContract.failAlways],
  [BackendContract.rejectAlways.name, BackendContract.rejectAlways],
  [BackendContract.writeThenFail.name, BackendContract.writeThenFail],
  [BackendContract.countUp.name, BackendContract.countUp],
]);

/**
 * The SQL-backend expression of the four contract mutators (mirrors
 * `BackendContract.memoryHandlers` for `MemoryBackend`): each handler runs its
 * own SQL directly against the transactional `tx`, and reports its own
 * `ChangeHint`s since (unlike `MemoryBackend`) there is no shared writer to
 * derive them from. The `countUp` handler parks at `gates`, the ones the
 * contract opens.
 */
const contractHandlers = (gates: BackendContract.ParkGates) =>
  ({
    [BackendContract.putRow.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodePutRow(raw);
        const value = decodeContractValue(args.value);
        const table = yield* tableFor(args.collection);
        yield* tx.run({
          text: `INSERT OR REPLACE INTO ${table} (id, n, rank, tag) VALUES (?, ?, ?, ?)`,
          params: [args.id, value?.n ?? null, value?.rank ?? null, value?.tag ?? null],
        });

        return [{ collection: args.collection, ids: [args.id] }];
      }),
    [BackendContract.delRow.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeDelRow(raw);
        const table = yield* tableFor(args.collection);
        yield* tx.run({ text: `DELETE FROM ${table} WHERE id = ?`, params: [args.id] });

        return [{ collection: args.collection, ids: [args.id] }];
      }),
    [BackendContract.failAlways.name]: () =>
      Effect.fail(new BackendError({ message: "contract/fail always fails" })),
    [BackendContract.writeThenFail.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeWriteThenFail(raw);
        const table = yield* tableFor(args.collection);
        // Overwrite a live row, then fail transiently. The transaction rolls the
        // write back, so the suite sees the row unchanged (rule 10).
        yield* tx.run({
          text: `INSERT OR REPLACE INTO ${table} (id, n) VALUES (?, 99)`,
          params: [args.id],
        });
        return yield* new BackendError({ message: "contract/write-then-fail fails after writing" });
      }),
    [BackendContract.countUp.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeCountUp(raw);
        const table = yield* tableFor(args.collection);
        // Read the counter, park between the read and the write (rule 11), then
        // write the increment. The write is a plain UPDATE: the isolation under
        // test is the executor's, not the statement's.
        const rows = yield* tx.query({
          text: `SELECT n FROM ${table} WHERE id = ?`,
          params: [args.id],
        });
        yield* gates.park(args.gate);
        yield* tx.run({
          text: `UPDATE ${table} SET n = ? WHERE id = ?`,
          params: [Number(rows[0]?.n ?? 0) + 1, args.id],
        });

        return [{ collection: args.collection, ids: [args.id] }];
      }),
    [BackendContract.rejectAlways.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeRejectAlways(raw);
        const table = yield* tableFor(args.collection);
        // Stage a write, then reject — the suite asserts it rolled back (rule 9),
        // which only means something because `tx` is a real SAVEPOINT-backed
        // transaction here, not the query stub's no-op `transaction`.
        yield* tx.run({
          text: `INSERT OR REPLACE INTO ${table} (id, n) VALUES (?, -1)`,
          params: [args.id],
        });
        return yield* new MutationRejected({ reason: "contract/reject always rejects" });
      }),
  }) satisfies Record<string, SqlBackend.SqlHandler>;

/** A fresh SQLite database with the contract tables; needs a scope. */
const makeContractDatabase = Effect.fn("makeContractDatabase")(function* () {
  const context = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
  const sql = Context.get(context, SqlClient);
  yield* Effect.forEach(CONTRACT_DDL, (statement) => sql.unsafe(statement).unprepared, {
    concurrency: 1,
    discard: true,
  });

  return sql;
});

/** The contract SqlBackend over `executor`, with the contract mutators and handlers. */
const contractBackendOver = (executor: SqlBackend.SqlExecutor, gates: BackendContract.ParkGates) =>
  SqlBackend.make({
    executor,
    tables: {
      __contract: { table: "__contract" },
      __contract_eval: { table: "__contract_eval" },
    },
    mutators: contractMutators,
    handlers: contractHandlers(gates),
  });

/** The contract tables' kinds under which a window is ordered, limited and counted in SQL. */
const pushedKinds: Sql.Kinds = { id: "text", rank: "integer", tag: "text" };

/** A SqlBackend over a fresh SQLite database with the contract tables; needs a scope. */
const makeContractBackend = (
  registeredHandlers: Record<string, SqlBackend.SqlHandler>,
  registeredMutators: Map<string, Mutation.AnyMutator>,
  kinds?: Sql.Kinds
) =>
  Effect.gen(function* () {
    const sql = yield* makeContractDatabase();

    return SqlBackend.make({
      executor: makeExecutor(sql),
      tables: {
        __contract: { table: "__contract", ...Defined.fields({ kinds }) },
        __contract_eval: { table: "__contract_eval", ...Defined.fields({ kinds }) },
      },
      mutators: registeredMutators,
      handlers: registeredHandlers,
      changeLog: {},
    });
  });

layer(BackendContract.layerParkGates)("SqlBackend", (gated) => {
  gated.effect("passes verifyBackendContract over a real SQLite executor", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* makeContractBackend(
          contractHandlers(yield* BackendContract.ParkGates),
          contractMutators
        );
        yield* BackendContract.verifyBackendContract(backend);
        expect(true).toBe(true);
      })
    )
  );

  gated.effect("passes verifyBackendContract with its windows pushed down to SQLite", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* makeContractBackend(
          contractHandlers(yield* BackendContract.ParkGates),
          contractMutators,
          pushedKinds
        );
        yield* BackendContract.verifyBackendContract(backend);
        expect(true).toBe(true);
      })
    )
  );

  gated.effect("catches an unregistered write-then-fail mutator over a real SQLite executor", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Unregistered in both the handler and the mutator maps, as a backend that
        // never heard of the probe would be. The unknown-mutator BackendError must
        // not pass the write-then-fail rule.
        const name = BackendContract.writeThenFail.name;
        const backend = yield* makeContractBackend(
          Record.remove(contractHandlers(yield* BackendContract.ParkGates), name),
          new Map([...contractMutators].filter(([key]) => key !== name))
        );
        const failure = yield* Effect.flip(BackendContract.verifyBackendContract(backend));
        expect(failure.rule).toContain("discards");
        expect(failure.message).toContain("not registered");
      })
    )
  );
});

/** An executor over `sql` that records each statement and transaction under the acquisition that ran it. */
const recordingExecutor = (
  sql: SqlClient,
  acquisition: number,
  log: Ref.Ref<ReadonlyArray<readonly [number, string]>>
): SqlBackend.SqlExecutor => {
  const inner = makeExecutor(sql);
  const record = (what: string) => Ref.update(log, (all) => [...all, [acquisition, what] as const]);
  return {
    query: (fragment) => Effect.andThen(record(fragment.text), inner.query(fragment)),
    run: (fragment) => Effect.andThen(record(fragment.text), inner.run(fragment)),
    transaction: (effect) => Effect.andThen(record("transaction"), inner.transaction(effect)),
  };
};

/**
 * A per-request contract SqlBackend over one SQLite database: each acquisition builds
 * `SqlBackend.make` over its own recording executor, numbered from 1, and counts its release.
 */
const makePerRequestContractBackend = Effect.fn("makePerRequestContractBackend")(function* () {
  const sql = yield* makeContractDatabase();
  const gates = yield* BackendContract.ParkGates;
  const opened = yield* Ref.make(0);
  const released = yield* Ref.make(0);
  const log = yield* Ref.make<ReadonlyArray<readonly [number, string]>>([]);
  const backend = yield* Backend.perRequest(
    Effect.acquireRelease(
      Ref.updateAndGet(opened, (count) => count + 1).pipe(
        Effect.map((acquisition) =>
          contractBackendOver(recordingExecutor(sql, acquisition, log), gates)
        )
      ),
      () => Ref.update(released, (count) => count + 1)
    )
  );

  return { backend, opened, released, log };
});

/** Client c1's `mutationId`th mutation: a contract write of row `id`. */
const putContractRow = (mutationId: number, id: string) => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: BackendContract.putRow.name,
  args: { collection: "__contract", id, value: { n: mutationId } },
  createdAt: 0,
});

layer(BackendContract.layerParkGates)("Backend.perRequest over SqlBackend", (gated) => {
  gated.effect("passes verifyBackendContract over a real SQLite executor", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, opened, released } = yield* makePerRequestContractBackend();
        yield* BackendContract.verifyBackendContract(backend);
        expect(yield* Ref.get(released)).toBe(yield* Ref.get(opened));
      })
    )
  );

  gated.effect("runs one push's transaction and every statement in it on one acquisition", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, opened, released, log } = yield* makePerRequestContractBackend();
        const server = yield* Server.make({
          backend,
          auth: {
            policy: Authorization.policy(
              { __contract: Authorization.allowAll },
              { collections: Authorization.filtersUnchecked }
            ),
          },
        });
        const pushed = yield* server.handler.handlePush({
          clientGroupId: ClientGroupId.make("g"),
          mutations: [putContractRow(1, "a"), putContractRow(2, "b"), putContractRow(3, "c")],
        });
        expect(pushed.lastMutationIds).toEqual({ c1: 3 });
        expect([yield* Ref.get(opened), yield* Ref.get(released)]).toEqual([1, 1]);
        const pushLog = yield* Ref.get(log);
        // The push is one transaction, and its claims, writes and reads all ran on
        // the acquisition that opened it.
        expect(pushLog.filter(([, what]) => what === "transaction")).toEqual([[1, "transaction"]]);
        expect(pushLog.length).toBeGreaterThan(3);
        expect(pushLog.every(([acquisition]) => acquisition === 1)).toBe(true);

        const pulled = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          subscriptions: [Subset.make({ collection: "__contract" })],
        });
        expect(pulled.patch).toHaveLength(3);
        expect([yield* Ref.get(opened), yield* Ref.get(released)]).toEqual([2, 2]);
        const pullLog = (yield* Ref.get(log)).slice(pushLog.length);
        expect(pullLog.every(([acquisition]) => acquisition === 2)).toBe(true);
      })
    )
  );
});

// A counter bump on the contract table: applying it twice would read `n: 2`.
const formBump = Mutation.make("form/bump", Schema.Struct({ id: Schema.String }));

layer(BackendContract.layerParkGates)("Server.mutate over SqlBackend", (gated) => {
  const makeServer = Effect.fn("makeServer")(function* () {
    const backend = yield* makeContractBackend(
      {
        ...contractHandlers(yield* BackendContract.ParkGates),
        [formBump.name]: (raw, tx) =>
          Effect.gen(function* () {
            const { id } = yield* Schema.decodeUnknownEffect(formBump.args)(raw).pipe(
              Effect.mapError((cause) => new BackendError({ message: "form/bump args", cause }))
            );
            yield* tx.run({
              text: `INSERT INTO __contract (id, n) VALUES (?, 1) ON CONFLICT(id) DO UPDATE SET n = n + 1`,
              params: [id],
            });

            return [{ collection: "__contract", ids: [RowId.make(id)] }];
          }),
      },
      new Map([...contractMutators, [formBump.name, formBump]])
    );
    const server = yield* Server.make({
      backend,
      auth: {
        policy: Authorization.policy(
          { __contract: Authorization.allowAll },
          { collections: Authorization.filtersUnchecked }
        ),
      },
    });

    return { backend, server };
  });

  gated.effect("the same form submitted twice applies once, and both answer one receipt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, server } = yield* makeServer();
        const submission = {
          clientGroupId: ClientGroupId.make("group-1"),
          clientId: "form-a",
          mutationId: MutationId.make(1),
          mutation: formBump,
          args: { id: "c1" },
        } as const;
        const first = yield* server.mutate(submission);
        const second = yield* server.mutate(submission);
        expect(first).toEqual({
          clientId: "form-a",
          mutationId: MutationId.make(1),
          phase: "acknowledged",
        });
        expect(second).toEqual(first);
        const rows = yield* backend
          .getRows({ clientGroupId: ClientGroupId.make("group-1") }, "__contract", [
            RowId.make("c1"),
          ])
          .pipe(Effect.orDie);
        expect(rows).toEqual([
          expect.objectContaining({ value: expect.objectContaining({ n: 1 }) }),
        ]);
        const pull = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("group-1"),
          subscriptions: [Subset.make({ collection: "__contract" })],
        });
        expect(pull.lastMutationIds["form-a"]).toBe(1);
      })
    )
  );

  gated.effect(
    "a permanent rejection answers its reason, bumped without effects, on replay too",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { backend, server } = yield* makeServer();
          const submission = {
            clientGroupId: ClientGroupId.make("group-1"),
            clientId: "form-b",
            mutationId: MutationId.make(1),
            mutation: BackendContract.rejectAlways,
            args: { collection: "__contract", id: RowId.make("c2") },
          } as const;
          const receipt = yield* server.mutate(submission);
          expect(receipt).toEqual({
            clientId: "form-b",
            mutationId: MutationId.make(1),
            phase: "rejected",
            reason: "contract/reject always rejects",
          });
          expect(
            yield* backend
              .getRows({ clientGroupId: ClientGroupId.make("group-1") }, "__contract", [
                RowId.make("c2"),
              ])
              .pipe(Effect.orDie)
          ).toEqual([]);
          const ledger = yield* backend
            .lastMutationIds({ clientGroupId: ClientGroupId.make("group-1") })
            .pipe(Effect.orDie);
          expect(ledger["form-b"]).toBe(1);
          expect(yield* server.mutate(submission)).toEqual(receipt);
        })
      )
  );
});

interface Todo {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
}

const decodeTitled = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, title: Schema.String })
);
const doneOf = booleanField("done");

const todoSet = Mutation.make("todo/set", Schema.Unknown);
const todoMutators = Mutation.registry([
  {
    mutator: todoSet,
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);

const todoHandlers = {
  "todo/set": (raw, tx) =>
    Effect.gen(function* () {
      const args = decodeTitled(raw);
      yield* tx.run({
        text: `INSERT OR REPLACE INTO todos (id, title, done) VALUES (?, ?, ?)`,
        params: [args.id, args.title, doneOf(raw) ? 1 : 0],
      });

      return [{ collection: "todos", ids: [RowId.make(args.id)] }];
    }),
} satisfies Record<string, SqlBackend.SqlHandler>;

const allTodos = Subset.make({ collection: "todos" });

describe("paced compaction against SqlBackend", () => {
  it.effect("pushes a compacted journal through the SQL ledger and drains it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
        const sql = Context.get(context, SqlClient);
        yield* sql.unsafe(`CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, done INTEGER)`)
          .unprepared;
        yield* sql.unsafe(
          `CREATE TABLE sync_mutations (
            client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
            rejections TEXT, owner TEXT,
            PRIMARY KEY (client_group_id, client_id)
          )`
        ).unprepared;

        const backend = SqlBackend.make({
          executor: makeExecutor(sql),
          tables: { todos: { table: "todos" } },
          mutators: new Map([[todoSet.name, todoSet]]),
          handlers: todoHandlers,
        });
        const handler = yield* SyncServer.make.pipe(
          Effect.provideService(Backend.Backend, backend),
          Effect.provideService(
            Authorization.AuthPolicy,
            Authorization.policy(
              { todos: Authorization.allowAll },
              { collections: Authorization.filtersUnchecked }
            )
          ),
          Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
          Effect.provideService(
            InvalidationBus.InvalidationBus,
            yield* InvalidationBus.makeInProcess
          )
        );
        const transport = yield* Transport.makeInMemory(handler, ClientGroupId.make("group-sql"));
        const store = yield* ClientStore.makeMemory;
        const engine = yield* ClientEngine.make({
          clientId: "client-sql",
          clientGroupId: ClientGroupId.make("group-sql"),
          mutators: todoMutators,
        }).pipe(
          Effect.provideService(ClientStore.ClientStore, store),
          Effect.provideService(Transport.ClientTransport, transport)
        );
        yield* engine.subscribe(allTodos);

        const paced = yield* Paced.coalesce(engine, "todo/set");
        const edit = (count: number) =>
          paced.call("1", { id: "1", title: `e${count}`, done: false });
        yield* Effect.forEach(Array.range(1, 3), edit, { concurrency: 1, discard: true });
        yield* paced.call("2", { id: "2", title: "other", done: true });
        yield* Effect.forEach(Array.range(4, 5), edit, { concurrency: 1, discard: true });

        // Two survivors, contiguous from 1, in journal order (todo 2, then todo 1).
        const pending = yield* store.pendingMutations;
        expect(pending.map((match) => match.mutationId)).toEqual([1, 2]);

        const exit = yield* Effect.exit(engine.push);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(yield* store.pendingMutations).toEqual([]);

        const rows = yield* sql.unsafe<{ id: string; title: string }>(
          `SELECT id, title FROM todos ORDER BY id`
        );
        expect(rows).toEqual([
          { id: "1", title: "e5" },
          { id: "2", title: "other" },
        ]);
        expect(
          yield* backend.lastMutationIds({ clientGroupId: ClientGroupId.make("group-sql") })
        ).toEqual({
          "client-sql": 2,
        });
      })
    )
  );
});

// ─── PostgreSQL ──────────────────────────────────────────────────────────────

/**
 * The same contract over `SqlBackend` on a real PostgreSQL server (guarantee 1):
 * each `applyMutations` runs at SERIALIZABLE, so rule 11's peer and parked
 * calls run on two real transactions. Needs `DATABASE_URL` for a database this
 * test may reset. Its tables and ledger are its own, so it runs beside the
 * overlap suite (`sql-backend-postgres.test.ts`) on one database. Without the
 * variable the suite is skipped locally; in CI that file's guard fails instead.
 */
const databaseUrl = Env.databaseUrl;

const PG_TABLES = `DROP TABLE IF EXISTS __contract, __contract_eval, contract_sync_mutations, contract_change_log`;

const PG_DDL: ReadonlyArray<string> = [
  PG_TABLES,
  `CREATE TABLE __contract (id TEXT COLLATE "C" PRIMARY KEY, n INTEGER, rank INTEGER, tag TEXT COLLATE "C")`,
  `CREATE TABLE __contract_eval (id TEXT COLLATE "C" PRIMARY KEY, n INTEGER, rank INTEGER, tag TEXT COLLATE "C")`,
  `CREATE TABLE contract_sync_mutations (
    client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
    rejections TEXT, owner TEXT,
    PRIMARY KEY (client_group_id, client_id)
  )`,
  `CREATE TABLE contract_change_log (collection TEXT PRIMARY KEY, version BIGINT NOT NULL)`,
];

/** The shipped PostgreSQL executor: real transactions, unprepared statements. */
const pgExecutor = PgExecutor.make;

/**
 * The contract mutators, as PostgreSQL statements (`$n` placeholders, `ON CONFLICT` upserts),
 * with `countUp` parking at `gates`.
 */
const pgHandlers = (gates: BackendContract.ParkGates) =>
  ({
    [BackendContract.putRow.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodePutRow(raw);
        const value = decodeContractValue(args.value);
        const table = yield* tableFor(args.collection);
        yield* tx.run({
          text: `INSERT INTO ${table} (id, n, rank, tag) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET n = EXCLUDED.n, rank = EXCLUDED.rank, tag = EXCLUDED.tag`,
          params: [args.id, value?.n ?? null, value?.rank ?? null, value?.tag ?? null],
        });

        return [{ collection: args.collection, ids: [args.id] }];
      }),
    [BackendContract.delRow.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeDelRow(raw);
        const table = yield* tableFor(args.collection);
        yield* tx.run({ text: `DELETE FROM ${table} WHERE id = $1`, params: [args.id] });

        return [{ collection: args.collection, ids: [args.id] }];
      }),
    [BackendContract.failAlways.name]: () =>
      Effect.fail(new BackendError({ message: "contract/fail always fails" })),
    [BackendContract.countUp.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeCountUp(raw);
        const table = yield* tableFor(args.collection);
        const rows = yield* tx.query({
          text: `SELECT n FROM ${table} WHERE id = $1`,
          params: [args.id],
        });
        yield* gates.park(args.gate);
        yield* tx.run({
          text: `UPDATE ${table} SET n = $1 WHERE id = $2`,
          params: [Number(rows[0]?.n ?? 0) + 1, args.id],
        });

        return [{ collection: args.collection, ids: [args.id] }];
      }),
    [BackendContract.rejectAlways.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeRejectAlways(raw);
        const table = yield* tableFor(args.collection);
        yield* tx.run({
          text: `INSERT INTO ${table} (id, n) VALUES ($1, -1) ON CONFLICT (id) DO UPDATE SET n = EXCLUDED.n`,
          params: [args.id],
        });
        return yield* new MutationRejected({ reason: "contract/reject always rejects" });
      }),
    [BackendContract.writeThenFail.name]: (raw, tx) =>
      Effect.gen(function* () {
        const args = decodeWriteThenFail(raw);
        const table = yield* tableFor(args.collection);
        yield* tx.run({
          text: `INSERT INTO ${table} (id, n) VALUES ($1, 99) ON CONFLICT (id) DO UPDATE SET n = EXCLUDED.n`,
          params: [args.id],
        });
        return yield* new BackendError({ message: "contract/write-then-fail fails after writing" });
      }),
  }) satisfies Record<string, SqlBackend.SqlHandler>;

/** Runs `use` on a pooled PostgreSQL client against a freshly created contract schema. */
const withPgContract = <A, E>(
  url: string,
  use: (sql: SqlClient) => Effect.Effect<A, E, BackendContract.ParkGates>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      // Two concurrent transactions (the parked call and its peer) plus a spare.
      const built = yield* Layer.build(
        PgClient.layer({ url: Redacted.make(url), maxConnections: 4 })
      );
      const sql = Context.get(built, SqlClient);
      yield* Effect.forEach(PG_DDL, (statement) => sql.unsafe(statement).unprepared, {
        concurrency: 1,
        discard: true,
      });
      return yield* use(sql).pipe(
        Effect.ensuring(sql.unsafe(PG_TABLES).unprepared.pipe(Effect.ignore))
      );
    })
  ).pipe(
    Effect.provideServiceEffect(BackendContract.ParkGates, BackendContract.makeParkGates),
    Effect.orDie
  );

const describePostgres = databaseUrl === undefined ? describe.skip : describe;

// Always runs, so a CI job without the service fails here instead of skipping the
// suite below in silence (the same guard as sql-backend-postgres.test.ts).
it("has DATABASE_URL in CI, so the PostgreSQL contract run cannot skip silently", () => {
  const ciWithoutDatabase = Env.inCi && databaseUrl === undefined;
  expect(
    ciWithoutDatabase,
    "DATABASE_URL is not set in CI: the PostgreSQL contract run needs the PostgreSQL service container in .github/workflows/ci.yml"
  ).toBe(false);
});

/** A serialization refusal (SQLSTATE 40001): the transient `BackendError` the executor makes of a `SerializationError`. */
const isSerializationRefusal = (error: BackendError): boolean =>
  SqlError.isSqlError(error.cause) && error.cause.reason._tag === "SerializationError";

/** `executor` with each transaction it refuses as a serialization failure counted into `refusals`. */
const countingRefusals = (
  executor: SqlBackend.SqlExecutor,
  refusals: Ref.Ref<number>
): SqlBackend.SqlExecutor => {
  const counted = <A, R>(effect: Effect.Effect<A, BackendError, R>) =>
    effect.pipe(
      Effect.tapError((error) =>
        isSerializationRefusal(error) ? Ref.update(refusals, (count) => count + 1) : Effect.void
      )
    );
  // Over `PgExecutor`, which has it.
  const serializable = defined(executor.serializableTransaction);
  return {
    ...executor,
    transaction: (effect) => counted(executor.transaction(effect)),
    serializableTransaction: (effect) => counted(serializable(effect)),
  };
};

/**
 * Whether a contract statement is waiting on a lock: a `pg_stat_activity` check, not a sleep.
 * It matches only statements on the contract tables, since the overlap suite shares this database.
 */
const peerBlockedOnLock = (sql: SqlClient) =>
  sql
    .unsafe<{ waiting: number }>(
      `SELECT 1 AS waiting FROM pg_stat_activity WHERE datname = current_database() ` +
        `AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' ` +
        `AND strpos(query, '__contract') > 0 LIMIT 1`
    )
    .unprepared.pipe(
      Effect.map((rows) => Array.isReadonlyArrayNonEmpty(rows)),
      Effect.orDie
    );

/**
 * PostgreSQL's `awaitPeer`: the peer's statements are real I/O, so a turn
 * count cannot reach the overlap. Rule 11 holds the parked call until the peer has
 * finished, or is blocked on a lock (only the parked call can hold it). Both are
 * observed conditions, polled every few milliseconds, with no deadline of the
 * harness's own: a hang is the test's timeout. `onLockWait` runs only in the lock-wait
 * branch, just before `awaitPeer` returns there.
 */
const awaitPeerOn =
  (sql: SqlClient, onLockWait: Effect.Effect<void> = Effect.void): BackendContract.PeerSettle =>
  (peerSettled) =>
    Effect.gen(function* () {
      if (yield* peerSettled) return undefined;
      if (yield* peerBlockedOnLock(sql)) return yield* onLockWait;
      return yield* Effect.fail("pending" as const);
    }).pipe(
      Effect.retry({
        schedule: Schedule.spaced("5 millis"),
        while: (state) => state === "pending",
      }),
      Effect.orDie
    );

/**
 * The `countUp` handler for the lock-wait test. It takes the counter row's
 * lock before it parks (a no-op `SET n = n`), so the peer group blocks on that lock
 * instead of running to completion. It then reads, parks, and writes the increment
 * exactly as `pgHandlers`' `countUp` does, so rule 11 checks the same thing. It is
 * registered only in that test; the shared `countUp` above does not change.
 */
const lockingCountUp =
  (gates: BackendContract.ParkGates): SqlBackend.SqlHandler =>
  (raw, tx) =>
    Effect.gen(function* () {
      const args = decodeCountUp(raw);
      const table = yield* tableFor(args.collection);
      yield* tx.run({ text: `UPDATE ${table} SET n = n WHERE id = $1`, params: [args.id] });
      const rows = yield* tx.query({
        text: `SELECT n FROM ${table} WHERE id = $1`,
        params: [args.id],
      });
      yield* gates.park(args.gate);
      yield* tx.run({
        text: `UPDATE ${table} SET n = $1 WHERE id = $2`,
        params: [Number(rows[0]?.n ?? 0) + 1, args.id],
      });

      return [{ collection: args.collection, ids: [args.id] }];
    });

/** The PostgreSQL contract backend over `executor` and `dialect`, with `handlerMap`. */
const backendOver = (
  executor: SqlBackend.SqlExecutor,
  dialect: Sql.Dialect,
  handlerMap: Record<string, SqlBackend.SqlHandler>,
  kinds: Sql.Kinds = { rank: "integer", tag: "text" }
) =>
  SqlBackend.make({
    executor,
    tables: {
      __contract: { table: "__contract", kinds },
      __contract_eval: { table: "__contract_eval", kinds },
    },
    mutators: contractMutators,
    handlers: handlerMap,
    dialect,
    mutationsTable: "contract_sync_mutations",
    changeLog: { table: "contract_change_log" },
  });

/**
 * `awaitPeerOn`, setting `returnedOnLock` only when it returns through its lock-wait
 * branch. A return by the peer settling leaves the flag unset.
 */
const awaitPeerRecording = (
  sql: SqlClient,
  returnedOnLock: Ref.Ref<boolean>
): BackendContract.PeerSettle => awaitPeerOn(sql, Ref.set(returnedOnLock, true));

describePostgres("SqlBackend on PostgreSQL: verifyBackendContract", () => {
  // `it.live`: the PostgreSQL client and its pool run on real I/O (docs/CONTRIBUTING.md).
  it.live(
    "passes verifyBackendContract at SERIALIZABLE, rule 11 included, and sees the overlap refused with 40001",
    () =>
      withPgContract(databaseUrl ?? "", (sql) =>
        Effect.gen(function* () {
          const refusals = yield* Ref.make(0);
          const backend = backendOver(
            countingRefusals(pgExecutor(sql), refusals),
            Sql.postgres,
            pgHandlers(yield* BackendContract.ParkGates)
          );
          yield* BackendContract.verifyBackendContract(backend, { awaitPeer: awaitPeerOn(sql) });
          // Rule 11's parked call read before the peer committed, so its write is refused.
          expect(yield* Ref.get(refusals)).toBeGreaterThan(0);
        })
      ),
    60_000
  );

  it.live(
    "passes verifyBackendContract with its windows pushed down to PostgreSQL",
    () =>
      withPgContract(databaseUrl ?? "", (sql) =>
        Effect.gen(function* () {
          const backend = backendOver(
            pgExecutor(sql),
            Sql.postgres,
            pgHandlers(yield* BackendContract.ParkGates),
            pushedKinds
          );
          yield* BackendContract.verifyBackendContract(backend, { awaitPeer: awaitPeerOn(sql) });
        })
      ),
    60_000
  );

  // The READ COMMITTED mutant: the same backend without the SERIALIZABLE statement.
  // The peer commits while the parked call is held, and the call then writes its
  // stale count over the peer's increment. Rule 11 must fail on every run.
  it.live(
    "fails rule 11 for a READ COMMITTED executor on every run",
    () =>
      withPgContract(databaseUrl ?? "", (sql) =>
        Effect.gen(function* () {
          const backend = backendOver(
            pgExecutor(sql),
            { ...Sql.postgres, serializable: undefined },
            pgHandlers(yield* BackendContract.ParkGates)
          );
          const failure = yield* Effect.flip(
            BackendContract.verifyBackendContract(backend, { awaitPeer: awaitPeerOn(sql) })
          );
          expect(failure.rule).toContain("across client groups");
          expect(failure.message).toContain("got 1");
        })
      ),
    60_000
  );

  // The lock-wait branch of `awaitPeerOn`. The parked call locks the row
  // before it parks, so the peer blocks on that lock and cannot finish until the
  // parked call is released. `awaitPeer` must return on that observation (it is
  // recorded), and rule 11 must then reach a verdict. Removing the lock branch
  // leaves `awaitPeer` waiting on a peer that waits on the parked call: a hang that
  // the 20 s timeout reports, well inside the 60 s test backstop.
  it.live(
    "returns awaitPeer on the peer's lock wait and still reaches a verdict",
    () =>
      withPgContract(databaseUrl ?? "", (sql) =>
        Effect.gen(function* () {
          const refusals = yield* Ref.make(0);
          const returnedOnLock = yield* Ref.make(false);
          const gates = yield* BackendContract.ParkGates;
          const backend = backendOver(countingRefusals(pgExecutor(sql), refusals), Sql.postgres, {
            ...pgHandlers(gates),
            [BackendContract.countUp.name]: lockingCountUp(gates),
          });
          yield* BackendContract.verifyBackendContract(backend, {
            awaitPeer: awaitPeerRecording(sql, returnedOnLock),
          }).pipe(
            Effect.timeoutOrElse({
              duration: "20 seconds",
              orElse: () =>
                Effect.die(
                  new TestFailure({ message: "awaitPeer did not return on the peer's lock wait" })
                ),
            })
          );
          expect(
            yield* Ref.get(returnedOnLock),
            "awaitPeer returned while the peer was unsettled, so the lock-wait branch ran"
          ).toBe(true);
          // The peer blocked on the parked row, then failed to serialise when it committed.
          expect(yield* Ref.get(refusals)).toBeGreaterThan(0);
        })
      ),
    60_000
  );
});
