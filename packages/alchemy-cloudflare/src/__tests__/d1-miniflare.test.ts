/**
 * D1Executor and SqlBackend against a real D1 engine: Miniflare runs workerd
 * locally, so a statement D1 refuses (a savepoint, a transaction) fails here
 * as it would in production, which the fake bindings elsewhere can't show.
 */
import { describe, expect, layer } from "@effect/vitest";
import { PreparedStatement, type QueryDatabaseClient } from "@alchemy.run/cloudflare/D1";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { type Backend, MutationRejected, Mutation, Predicate } from "@thomasfosterau/legation";
import { Protocol, Subset } from "@thomasfosterau/legation/internal";
import { Sql, SqlBackend } from "@thomasfosterau/legation/sql";
import * as D1Executor from "../D1Executor.js";
import { defined } from "./defined.js";
import { runtimeContext } from "./harness.js";
import { TestFailure } from "./test-failure.js";

/** The raw D1 binding Miniflare serves, as a Worker would see it. */
type D1Database = Awaited<ReturnType<Miniflare["getD1Database"]>>;

/** A Miniflare instance with one D1 database, disposed with the layer. */
class LocalD1 extends Context.Service<LocalD1, D1Database>()("test/LocalD1") {
  static readonly layer = Layer.effect(LocalD1)(
    Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          // Miniflare 5 takes a parsed Worker config; its converter accepts the
          // flat 4.x options, which are all a one-binding Worker needs.
          const mf = new Miniflare(
            convertV4MiniflareOptions({
              modules: true,
              script: "export default { fetch() { return new Response(null) } }",
              d1Databases: { DB: `legation-test-${crypto.randomUUID()}` },
            })
          );
          return { mf, db: await mf.getD1Database("DB") };
        },
        catch: (cause) => new TestFailure({ message: `Miniflare did not start: ${String(cause)}` }),
      }),
      ({ mf }) =>
        Effect.tryPromise({
          try: () => mf.dispose(),
          catch: (cause) =>
            new TestFailure({ message: `Miniflare did not stop: ${String(cause)}` }),
        }).pipe(Effect.ignore)
    ).pipe(
      Effect.map(({ db }) => db),
      Effect.orDie // a test-setup failure (no workerd) is a defect of the run
    )
  );
}

/** Alchemy's D1 client over a raw binding, as `Cloudflare.D1.QueryDatabase` binds one. */
const clientOver = (db: D1Database): QueryDatabaseClient => {
  const raw = Effect.succeed(db);
  return {
    raw,
    prepare: (query) => new PreparedStatement(query, [], raw),
    exec: () => Effect.die(new TestFailure({ message: "D1Executor never calls exec" })),
    batch: () => Effect.die(new TestFailure({ message: "D1Executor never calls batch" })),
  };
};

/** One statement straight on the binding, outside the executor. */
const runRaw = (db: D1Database, statement: string) =>
  Effect.tryPromise({
    try: () => db.prepare(statement).run(),
    catch: (cause) => new TestFailure({ message: `D1 refused: ${String(cause)}` }),
  });

const TodoArgs = Schema.Struct({ id: Schema.String, title: Schema.String });
const asArgs = Schema.decodeUnknownSync(TodoArgs);
const setTodo = Mutation.make("todo/set", TodoArgs);
const rejectTodo = Mutation.make("todo/reject", TodoArgs);

const DDL = [
  `CREATE TABLE IF NOT EXISTS todos (id TEXT PRIMARY KEY, title TEXT)`,
  `CREATE TABLE IF NOT EXISTS sync_mutations (client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL, rejections TEXT, owner TEXT, PRIMARY KEY (client_group_id, client_id))`,
];

const write: SqlBackend.SqlHandler = (raw, tx) => {
  const args = asArgs(raw);
  return tx
    .run({
      text: `INSERT OR REPLACE INTO todos (id, title) VALUES (?, ?)`,
      params: [args.id, args.title],
    })
    .pipe(Effect.as([{ collection: "todos", ids: [Protocol.RowId.make(args.id)] }]));
};

const backendOver = Effect.fn("backendOver")(function* (db: D1Database) {
  yield* Effect.forEach(DDL, (statement) => runRaw(db, statement), {
    concurrency: 1,
    discard: true,
  });
  const executor = yield* D1Executor.make(clientOver(db)).pipe(
    Effect.provideService(RuntimeContext, runtimeContext)
  );

  return SqlBackend.make({
    executor,
    dialect: Sql.d1,
    tables: { todos: { table: "todos" } },
    mutators: new Map<string, Mutation.AnyMutator>([
      [setTodo.name, setTodo],
      [rejectTodo.name, rejectTodo],
    ]),
    handlers: {
      "todo/set": write,
      // Rejects before it writes, as the D1Executor docs ask of a handler.
      "todo/reject": () => Effect.fail(new MutationRejected({ reason: "forbidden" })),
    },
  });
});

const context = { clientGroupId: Protocol.ClientGroupId.make("g") };

const mutation = (mutationId: number, mutator: string) => ({
  clientId: "c",
  mutationId: Protocol.MutationId.make(mutationId),
  mutator,
  args: { id: String(mutationId), title: `t${mutationId}` },
  createdAt: 0,
});

describe("D1Executor on Miniflare's D1", () => {
  layer(LocalD1.layer, { timeout: 60_000 })((it) => {
    it.effect("pushes, rejects and pulls through SqlBackend", () =>
      Effect.gen(function* () {
        const db = yield* LocalD1;
        const backend: Backend.Backend = yield* backendOver(db);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todo/set"),
          mutation(2, "todo/reject"),
          mutation(3, "todo/set"),
        ]);
        expect(result.lastMutationIds).toEqual({ c: 3 });
        expect(result.rejected).toEqual([
          { clientId: "c", mutationId: Protocol.MutationId.make(2), reason: "forbidden" },
        ]);

        expect(yield* backend.rejections(context)).toEqual([
          { clientId: "c", mutationId: Protocol.MutationId.make(2), reason: "forbidden" },
        ]);

        // A replay is skipped by the ledger rather than applied again.
        const replay = yield* backend.applyMutations(context, [mutation(3, "todo/set")]);
        expect(replay.hints).toEqual([]);
        expect(yield* backend.lastMutationIds(context)).toEqual({ c: 3 });
        const entries = yield* backend.evaluate(context, Subset.make({ collection: "todos" }));
        expect(entries.map((entry) => entry.id)).toEqual([
          Protocol.RowId.make("1"),
          Protocol.RowId.make("3"),
        ]);
      })
    );

    it.effect("reads more rows by id than a statement binds parameters", () =>
      Effect.gen(function* () {
        const db = yield* LocalD1;
        const backend = yield* backendOver(db);
        yield* runRaw(
          db,
          `INSERT INTO todos (id, title) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250) SELECT 'many-' || i, 'title' FROM n`
        );
        const ids = Array.makeBy(250, (index) => Protocol.RowId.make(`many-${index + 1}`));
        const rows = yield* backend.getRows(context, "todos", ids);
        expect(rows).toHaveLength(250);

        const listed = Subset.make({ collection: "todos", where: Predicate.isIn("id", ids) });
        const all = Subset.make({ collection: "todos", where: Predicate.eq("title", "title") });
        const [byId, byTitle] = yield* defined(backend.evaluateMany)(context, [listed, all]);
        expect(byId).toHaveLength(250);
        expect(byTitle).toEqual(byId);
      })
    );

    it.effect("D1 refuses a savepoint, which SqlBackend no longer sends it", () =>
      Effect.gen(function* () {
        const db = yield* LocalD1;
        const error = yield* Effect.flip(runRaw(db, "SAVEPOINT legation_probe"));
        expect(error.message).toContain("SAVEPOINT");
      })
    );
  });
});
