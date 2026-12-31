/**
 * SqlBackend tests over an in-memory executor: evaluate compiles the right
 * WHERE and finalizes order/limit with Subset.apply; getRows fetches by id;
 * applyMutations runs handlers transactionally with an idempotent, gap-checked
 * mutation-id ledger.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  Authorization,
  BackendError,
  Collection,
  MutationRejected,
  Mutation,
  Predicate,
  Server,
} from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import type { Backend } from "@thomasfosterau/legation";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { defined } from "../defined.js";
import { TestFailure } from "../test-failure.js";
import { idOf } from "../shapes.js";
import { ClientGroupId, MutationId, RowId } from "../../Protocol.js";

interface Mock {
  readonly executor: SqlBackend.SqlExecutor;
  readonly queries: ReadonlyArray<Sql.SqlFragment>;
  readonly seed: (table: string, rows: ReadonlyArray<SqlBackend.SqlRow>) => void;
  /** The ledger's watermark for a client (0 when it has no row). */
  readonly ledgerOf: (clientGroupId: string, clientId: string) => number;
}

const tableOf = (text: string): Option.Option<string> =>
  Option.fromUndefinedOr(text.match(/FROM "([^"]+)"/)?.[1]);
const isLedger = (text: string): boolean => text.includes(`"sync_mutations"`);
// The bump after a handler on an executor without transactions: an upsert to
// the larger of the stored and the new id (SqlBackend's `dialect.greatest`).
const MONOTONIC_BUMP =
  /DO UPDATE SET "last_mutation_id" = MAX\("sync_mutations"\."last_mutation_id", excluded\."last_mutation_id"\)$/;
const unmodelled = (fragment: Sql.SqlFragment): never => {
  throw new TestFailure({ message: `mock ledger: unmodelled statement: ${fragment.text}` });
};

/**
 * A read of the seeded rows: the column lookup `evaluateMany` makes on SQLite
 * (every key a seeded row of the relation carries), `evaluateMany`'s `UNION
 * ALL` (each arm's seeded rows, its columns by position as
 * `"__legation_row"."<name>" AS "c<k>"`, tagged with the arm's subset index),
 * or any other `SELECT` (the table's seeded rows, its WHERE ignored).
 */
const readSeeded = (
  tables: MutableHashMap.MutableHashMap<string, ReadonlyArray<SqlBackend.SqlRow>>,
  fragment: Sql.SqlFragment
): ReadonlyArray<SqlBackend.SqlRow> => {
  if (fragment.text.includes("pragma_table_xinfo")) {
    const rows = Option.getOrElse(MutableHashMap.get(tables, String(fragment.params[0])), () => []);
    return Array.dedupe(rows.flatMap((row) => Record.keys(row))).map((name) => ({ name }));
  }
  if (fragment.text.includes(`AS "subset"`)) {
    return fragment.text.split(" UNION ALL ").flatMap((arm) => {
      const subset = Number(arm.match(/^SELECT (\d+) AS "subset"/)?.[1]);
      const projected = [...arm.matchAll(/"__legation_row"\."([^"]+)" AS "(c\d+)"/g)];
      const table = Option.getOrElse(tableOf(arm.replace(/^.*? FROM /, "FROM ")), () => "");
      const rows = Option.getOrElse(MutableHashMap.get(tables, table), () => []);
      return rows.map((row) =>
        Record.fromEntries([
          ["subset", subset],
          ...projected.map(([, name = "", column = ""]) => [column, row[name]] as const),
        ])
      );
    });
  }
  return Option.match(tableOf(fragment.text), {
    onNone: () => [],
    onSome: (table) => Option.getOrElse(MutableHashMap.get(tables, table), () => []),
  });
};

// The params of each ledger statement the fake executor answers, by position.
const decodeCas = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.Finite, Schema.String, Schema.String, Schema.Finite])
);
const decodeBind = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.String, Schema.String, Schema.NullOr(Schema.String)])
);
const BIND_OWNER = /^INSERT INTO "sync_mutations" .* DO UPDATE SET "owner" = .* RETURNING "owner"$/;
const decodeRejectionsWrite = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.NullOr(Schema.String), Schema.String, Schema.String])
);
const decodeBump = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.String, Schema.String, Schema.Finite])
);

/**
 * An executor that returns ledger rows for `sync_mutations` and seeded rows for
 * any other table (ignoring its WHERE — the backend re-applies the predicate
 * via Subset.apply). Records every query for SQL assertions.
 *
 * The ledger models exactly the statements `SqlBackend` issues for one ordering
 * and throws on any other ledger SQL, so a regression to an unmodelled
 * statement (say, an unconditional bump after the handler on the claim-first
 * path) fails the tests instead of passing silently:
 * - `transactional` (the default; its transaction does not serialise): the
 *   reads, the owner's bind (which creates the row at 0), the conditional claim (`UPDATE ... RETURNING`)
 *   and the claim's release (a conditional `UPDATE`).
 * - `transactional: false` (D1's order): the reads, the same bind, and the bump
 *   after the handler (an upsert to the larger of the stored and the new id).
 */
const makeMock = (options: { readonly transactional?: boolean } = {}): Mock => {
  const transactional = options.transactional ?? true;
  const tables = MutableHashMap.empty<string, ReadonlyArray<SqlBackend.SqlRow>>();
  const ledger = MutableHashMap.empty<string, number>(); // `${group}:${client}` → lastId
  // `${group}:${client}` → the `rejections` column's JSON text, or null.
  const rejections = MutableHashMap.empty<string, string | null>();
  const owners = MutableHashMap.empty<string, string | null>();
  const queries: Array<Sql.SqlFragment> = [];

  // The claim and its release: `UPDATE "sync_mutations"` with params
  // `[next, group, client, expected]`, moving the row only when it reads
  // `expected`, as the database's conditional UPDATE does.
  const casLedger = (fragment: Sql.SqlFragment): boolean => {
    const [next, group, client, expected] = decodeCas(fragment.params);
    const key = `${group}:${client}`;
    if (Option.getOrUndefined(MutableHashMap.get(ledger, key)) !== expected) return false;
    MutableHashMap.set(ledger, key, next);
    return true;
  };

  // The ledger writes each ordering issues, matched by statement text.
  const bindOwner = (fragment: Sql.SqlFragment): ReadonlyArray<SqlBackend.SqlRow> => {
    // The row at 0 when absent, and its owner when it has none.
    const [group, client, principal] = decodeBind(fragment.params);
    const key = `${group}:${client}`;
    if (!MutableHashMap.has(ledger, key)) MutableHashMap.set(ledger, key, 0);
    const owner = Option.getOrElse(MutableHashMap.get(owners, key), () => null) ?? principal;
    MutableHashMap.set(owners, key, owner);
    return [{ owner }];
  };
  const giveBackClaim = (fragment: Sql.SqlFragment): void => {
    // The release of a claim: a conditional UPDATE.
    casLedger(fragment);
  };
  const storeRejections = (fragment: Sql.SqlFragment): void => {
    // The rejection memory: `SET "rejections" = ?` for one client's row.
    const [json, group, client] = decodeRejectionsWrite(fragment.params);
    MutableHashMap.set(rejections, `${group}:${client}`, json);
  };
  const bumpMonotonic = (fragment: Sql.SqlFragment): void => {
    // The bump after the handler: the watermark only rises.
    const [group, client, id] = decodeBump(fragment.params);
    const key = `${group}:${client}`;
    MutableHashMap.set(
      ledger,
      key,
      Math.max(
        Option.getOrElse(MutableHashMap.get(ledger, key), () => 0),
        id
      )
    );
  };
  const rejectionWrite = /^UPDATE "sync_mutations" SET "rejections" = /;
  const ledgerWrites: ReadonlyArray<readonly [RegExp, (fragment: Sql.SqlFragment) => void]> =
    transactional
      ? [
          [/^UPDATE "sync_mutations" SET "last_mutation_id"/, giveBackClaim],
          [rejectionWrite, storeRejections],
        ]
      : [
          [MONOTONIC_BUMP, bumpMonotonic],
          [rejectionWrite, storeRejections],
        ];

  const executor: SqlBackend.SqlExecutor = {
    query: (fragment) =>
      Effect.sync(() => {
        queries.push(fragment);
        if (isLedger(fragment.text)) {
          if (BIND_OWNER.test(fragment.text)) return bindOwner(fragment);
          if (transactional && /^UPDATE "sync_mutations" .* RETURNING /.test(fragment.text)) {
            return casLedger(fragment) ? [{ last_mutation_id: fragment.params[0] }] : [];
          }
          if (/^SELECT .* FROM "sync_mutations" WHERE /.test(fragment.text)) {
            const group = String(fragment.params[0]);
            return [...ledger]
              .filter(([key]) => key.startsWith(`${group}:`))
              .map(([key, last]) => ({
                client_id: key.slice(group.length + 1),
                last_mutation_id: last,
                rejections: Option.getOrElse(MutableHashMap.get(rejections, key), () => null),
              }));
          }
          return unmodelled(fragment);
        }
        return readSeeded(tables, fragment);
      }),
    run: (fragment) =>
      Effect.sync(() => {
        if (!isLedger(fragment.text)) return;
        const statement = ledgerWrites.find(([pattern]) => pattern.test(fragment.text));
        if (statement === undefined) unmodelled(fragment);
        else statement[1](fragment);
      }),
    transaction: (effect) => effect,
    transactional,
  };

  return {
    executor,
    queries,
    seed: (table, rows) => MutableHashMap.set(tables, table, rows),
    ledgerOf: (group, client) =>
      Option.getOrElse(MutableHashMap.get(ledger, `${group}:${client}`), () => 0),
  };
};

const setTodo = Mutation.make("todo/set", Schema.Struct({ id: Schema.String }));
const tables = { todos: { table: "todos", versionColumn: "version" } };

const membership = (where: Predicate.Predicate) =>
  Predicate.exists({
    collection: "memberships",
    localField: "projectId",
    foreignField: "projectId",
    where,
  });

describe("SqlBackend evaluate / getRows", () => {
  it.effect("compiles the WHERE and finalizes order + limit locally", () => {
    const mock = makeMock();
    mock.seed("todos", [
      { id: "1", status: "open", rank: 2, version: "a" },
      { id: "2", status: "open", rank: 1, version: "b" },
      { id: "3", status: "done", rank: 0, version: "c" },
    ]);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables,
      mutators: new Map(),
      handlers: {},
    });
    const subset = Subset.make({
      collection: "todos",
      where: Predicate.eq("status", "open"),
      orderBy: [{ field: "rank", direction: "asc" }],
      limit: 1,
    });

    return Effect.gen(function* () {
      const entries = yield* backend.evaluate({ clientGroupId: ClientGroupId.make("g") }, subset);
      // SQL pushed the predicate; Subset.apply ordered by rank + limited to 1.
      expect(entries).toEqual([{ id: "2", version: "b" }]);
      const select = defined(mock.queries.at(-1));
      // No kinds are declared, so nothing collates.
      expect(select.text).toBe(`SELECT * FROM "todos" WHERE "status" = ?`);
      expect(select.params).toEqual(["open"]);
    });
  });

  it.effect("passes the mapping's kinds to the compiler and decodes 0/1 booleans", () => {
    const mock = makeMock();
    // SQLite returns booleans as 0/1; `done` is declared boolean, `flags` is
    // not (and stays as the driver returned it, ADR-0014).
    mock.seed("todos", [
      { id: "1", done: 1, flags: 1, createdAt: "2020-02-29T12:34:56.789Z", version: "a" },
      { id: "2", done: 0, flags: 0, createdAt: "2024-01-01T00:00:00.000Z", version: "b" },
    ]);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables: {
        todos: {
          table: "todos",
          versionColumn: "version",
          kinds: { done: "boolean", createdAt: "instant", status: "text" },
        },
      },
      mutators: new Map(),
      handlers: {},
    });
    const subset = Subset.make({
      collection: "todos",
      where: Predicate.and(
        Predicate.eq("done", false),
        Predicate.gt("createdAt", "2000-01-01T00:00:00.000Z")
      ),
    });

    return Effect.gen(function* () {
      const entries = yield* backend.evaluate({ clientGroupId: ClientGroupId.make("g") }, subset);
      // The boolean literal was bound as 0, the instant got no collation
      // clause, and the decoded row (done: false) survived Subset.apply's
      // re-evaluation against the boolean literal.
      expect(entries).toEqual([{ id: "2", version: "b" }]);
      const select = defined(mock.queries.at(-1));
      expect(select.text).toBe(`SELECT * FROM "todos" WHERE "done" = ? AND "createdAt" > ?`);
      expect(select.params).toEqual([0, "2000-01-01T00:00:00.000Z"]);

      const rows = yield* backend.getRows({ clientGroupId: ClientGroupId.make("g") }, "todos", [
        RowId.make("1"),
      ]);
      expect(defined(rows[0]).value).toEqual({
        id: "1",
        done: true,
        flags: 1,
        createdAt: "2020-02-29T12:34:56.789Z",
        version: "a",
      });
    });
  });

  it.effect("resolves a correlated Exists via a DISTINCT subquery", () => {
    const mock = makeMock();
    mock.seed("issues", [
      { id: "i1", projectId: "p1", version: "a" },
      { id: "i2", projectId: "p2", version: "b" },
      { id: "i3", projectId: "p1", version: "c" },
    ]);
    // The membership table returns alice's allowed project for the subquery.
    mock.seed("memberships", [{ projectId: "p1" }]);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables: {
        issues: { table: "issues", versionColumn: "version" },
        memberships: { table: "memberships" },
      },
      mutators: new Map(),
      handlers: {},
    });
    const visible = Subset.make({
      collection: "issues",
      where: Predicate.exists({
        collection: "memberships",
        localField: "projectId",
        foreignField: "projectId",
        where: Predicate.eq("userId", "alice"),
      }),
    });

    return Effect.gen(function* () {
      const entries = yield* backend.evaluate({ clientGroupId: ClientGroupId.make("g") }, visible);
      expect(entries.map((entry) => entry.id)).toEqual(["i1", "i3"]);
      // The correlated subquery was issued with the inner predicate's params.
      expect(mock.queries[0]).toEqual({
        text: `SELECT DISTINCT "projectId" FROM "memberships" WHERE "userId" = ?`,
        params: ["alice"],
      });
    });
  });

  it.effect("resolves Exists like MemoryBackend: NULL foreign values out, kinds decoded", () => {
    const mock = makeMock();
    mock.seed("issues", [
      { id: "i1", projectId: "p1", flagged: 1, version: "a" },
      { id: "i2", projectId: "p2", flagged: 0, version: "b" },
    ]);
    // A membership row without a project (NULL) and one flagged as active
    // (SQLite's 1 for a boolean column).
    mock.seed("memberships", [{ projectId: null }, { projectId: "p1" }, { active: 1 }]);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables: {
        issues: { table: "issues", versionColumn: "version", kinds: { flagged: "boolean" } },
        memberships: { table: "memberships", kinds: { userId: "text", active: "boolean" } },
      },
      mutators: new Map(),
      handlers: {},
    });

    return Effect.gen(function* () {
      // NULL equals nothing: `Not(Exists)` keeps i2 (as `Predicate.existsValues`
      // does for MemoryBackend) instead of going unknown on the NULL.
      const hidden = yield* backend.evaluate(
        { clientGroupId: ClientGroupId.make("g") },
        Subset.make({ collection: "issues", where: Predicate.not(membership(Predicate.always)) })
      );
      expect(hidden.map((subsetEntry) => subsetEntry.id)).toEqual(["i2"]);
      // The subquery took the foreign table's kinds: its text field collates.
      const subquery = defined(
        mock.queries.find((query) => query.text.startsWith("SELECT DISTINCT"))
      );
      expect(subquery.text).toBe(`SELECT DISTINCT "projectId" FROM "memberships" WHERE 1 = 1`);
      const named = yield* backend.evaluate(
        { clientGroupId: ClientGroupId.make("g") },
        Subset.make({ collection: "issues", where: membership(Predicate.eq("userId", "alice")) })
      );
      expect(named.map((subsetEntry) => subsetEntry.id)).toEqual(["i1"]);
      expect(defined(mock.queries.at(-2)).text).toBe(
        `SELECT DISTINCT "projectId" FROM "memberships" WHERE "userId" COLLATE BINARY = ?`
      );
      // A boolean foreign field yields true/false, not 1/0, so the resolved
      // `In` matches the decoded local column.
      const flagged = yield* backend.evaluate(
        { clientGroupId: ClientGroupId.make("g") },
        Subset.make({
          collection: "issues",
          where: Predicate.exists({
            collection: "memberships",
            localField: "flagged",
            foreignField: "active",
            where: Predicate.always,
          }),
        })
      );
      expect(flagged.map((subsetEntry) => subsetEntry.id)).toEqual(["i1"]);
    });
  });

  it.effect("fetches explicit rows by id", () => {
    const mock = makeMock();
    mock.seed("todos", [{ id: "1", version: "a", title: "x" }]);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables,
      mutators: new Map(),
      handlers: {},
    });
    return Effect.gen(function* () {
      const rows = yield* backend.getRows({ clientGroupId: ClientGroupId.make("g") }, "todos", [
        RowId.make("1"),
      ]);
      expect(rows).toEqual([
        { id: "1", version: "a", value: { id: "1", version: "a", title: "x" } },
      ]);
      // The id column has no declared kind (it may well be a uuid or serial
      // on Postgres), so the by-id lookup is a plain `IN`.
      expect(defined(mock.queries.at(-1)).text).toBe(`SELECT * FROM "todos" WHERE "id" IN (?)`);
    });
  });
});

const makeBackend = (mock: Mock, ran: Ref.Ref<number>) =>
  SqlBackend.make({
    executor: mock.executor,
    tables,
    mutators: new Map([[setTodo.name, setTodo]]),
    handlers: {
      "todo/set": () =>
        Ref.update(ran, (count) => count + 1).pipe(
          Effect.as<ReadonlyArray<Backend.ChangeHint>>([
            { collection: "todos", ids: [RowId.make("1")] },
          ])
        ),
    },
  });

const mutation = (mutationId: number) => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "todo/set",
  args: { id: "1" },
  createdAt: 0,
});

const at = (id: number, mutator: string, args: unknown) => ({
  clientId: "c1",
  mutationId: MutationId.make(id),
  mutator,
  args,
  createdAt: 0,
});

// Trunk's behaviour, under both orderings: claim-first (transactions) and
// handler-then-bump (no transactions, D1). The claim-specific READ COMMITTED
// tests below stay on the transactional ordering.
describe.each([true, false])("SqlBackend applyMutations (transactional: %s)", (transactional) => {
  it.effect("applies in order, bumps the ledger, and skips replays", () => {
    const mock = makeMock({ transactional });
    return Effect.gen(function* () {
      const ran = yield* Ref.make(0);
      const backend = makeBackend(mock, ran);

      const first = yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [
        mutation(1),
      ]);
      expect(first.lastMutationIds).toEqual({ c1: 1 });
      // The hint carries the PUT's current row values (best-effort); the mock
      // executor stores nothing, so the enrichment read finds no row.
      expect(first.hints).toEqual([{ collection: "todos", ids: ["1"], values: [] }]);

      // Replaying id 1 is an idempotent no-op (handler does not run again).
      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [mutation(1)]);
      expect(yield* Ref.get(ran)).toBe(1);

      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [mutation(2)]);
      expect(yield* Ref.get(ran)).toBe(2);
      expect(yield* backend.lastMutationIds({ clientGroupId: ClientGroupId.make("g") })).toEqual({
        c1: 2,
      });
    });
  });

  it.effect("enriches hints with the PUT's current row values", () => {
    const mock = makeMock({ transactional });
    // A row the enrichment read finds for the hinted id.
    mock.seed("todos", [{ id: "1", version: "a", title: "x" }]);
    return Effect.gen(function* () {
      const ran = yield* Ref.make(0);
      const backend = makeBackend(mock, ran);
      const result = yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [
        mutation(1),
      ]);
      // The hint carries the current row value for predicate-level fan-out.
      expect(result.hints).toEqual([
        {
          collection: "todos",
          ids: ["1"],
          values: [{ id: "1", value: { id: "1", version: "a", title: "x" } }],
        },
      ]);
    });
  });

  it.effect("rejects a mutation-id gap", () => {
    const mock = makeMock({ transactional });
    return Effect.gen(function* () {
      const ran = yield* Ref.make(0);
      const backend = makeBackend(mock, ran);
      const error = yield* backend
        .applyMutations({ clientGroupId: ClientGroupId.make("g") }, [mutation(3)])
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(BackendError);
    });
  });

  it.effect(
    transactional
      ? "rolls a permanently rejected mutation back to a savepoint but still takes its id"
      : "sends no savepoint statement without transactions but still takes a rejected id",
    () => {
      const mock = makeMock({ transactional });
      // Record every statement so we can assert the savepoint dance.
      const runs: Array<string> = [];
      const executor: SqlBackend.SqlExecutor = {
        ...mock.executor,
        run: (fragment) => {
          runs.push(fragment.text);
          return mock.executor.run(fragment);
        },
      };
      const rejectTodo = Mutation.make("todo/reject", Schema.Struct({ id: Schema.String }));
      const backend = SqlBackend.make({
        executor,
        tables,
        mutators: new Map<string, Mutation.AnyMutator>([
          [setTodo.name, setTodo],
          [rejectTodo.name, rejectTodo],
        ]),
        handlers: {
          "todo/set": () =>
            Effect.succeed<ReadonlyArray<Backend.ChangeHint>>([
              { collection: "todos", ids: [RowId.make("2")] },
            ]),
          // Write, then reject permanently.
          "todo/reject": (_args, tx) =>
            tx
              .run({ text: `INSERT INTO "todos" VALUES (?)`, params: ["poison"] })
              .pipe(Effect.andThen(Effect.fail(new MutationRejected({ reason: "forbidden" })))),
        },
      });

      return Effect.gen(function* () {
        const result = yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [
          at(1, "todo/reject", { id: "poison" }),
          at(2, "todo/set", { id: "2" }),
        ]);
        // The rejected mutation and the one behind it are both acknowledged.
        expect(result.lastMutationIds).toEqual({ c1: 2 });
        expect(result.rejected).toEqual([
          { clientId: "c1", mutationId: MutationId.make(1), reason: "forbidden" },
        ]);
        // Only the applied mutation contributes a hint (values enriched
        // best-effort; the mock executor stores no row to read back).
        expect(result.hints).toEqual([{ collection: "todos", ids: ["2"], values: [] }]);
        // With transactions the rejection rolls its write back to a savepoint.
        // Without them (D1) a savepoint would open a transaction the backend
        // doesn't control, so none is sent and the write stays.
        const savepoints = runs
          .filter((text) => /^(SAVEPOINT|ROLLBACK TO|RELEASE) /.test(text))
          .map((text) => text.replace(/ "legation_sp_\d+"$/, ""));
        expect(savepoints).toEqual(
          transactional
            ? [
                "SAVEPOINT",
                "ROLLBACK TO SAVEPOINT",
                "RELEASE SAVEPOINT",
                "SAVEPOINT",
                "RELEASE SAVEPOINT",
              ]
            : []
        );
        expect(runs).toContain(`INSERT INTO "todos" VALUES (?)`);
      });
    }
  );
});

describe("TableMapping.fromCollection", () => {
  it.effect("derives kinds from the collection's declared filterable set", () => {
    const todosCollection = Collection.make({
      name: "todos",
      schema: Schema.Unknown,
      id: (value) => RowId.make(idOf(value)),
      filterable: { done: { kind: "boolean", operators: ["eq"] } },
    });
    const mapping = SqlBackend.fromCollection(todosCollection, {
      table: "todos",
      versionColumn: "version",
    });
    // "id" is present from the key defaults every collection carries
    // (Collection.filterDeclarationOf), with no column list written by hand.
    expect(mapping).toEqual({
      table: "todos",
      versionColumn: "version",
      kinds: { id: "text", done: "boolean" },
    });

    const mock = makeMock();
    mock.seed("todos", [
      { id: "1", done: 1, version: "a" },
      { id: "2", done: 0, version: "b" },
    ]);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables: { todos: mapping },
      mutators: new Map(),
      handlers: {},
    });
    return Effect.gen(function* () {
      // The derived kinds drive the compiler exactly like a hand-written
      // mapping's: the boolean literal binds per dialect (0) and SQLite's
      // 0/1 decodes back to a boolean on the way out.
      const entries = yield* backend.evaluate(
        { clientGroupId: ClientGroupId.make("g") },
        Subset.make({ collection: "todos", where: Predicate.eq("done", false) })
      );
      expect(entries).toEqual([{ id: "2", version: "b" }]);
      expect(defined(mock.queries.at(-1)).text).toBe(`SELECT * FROM "todos" WHERE "done" = ?`);
      expect(defined(mock.queries.at(-1)).params).toEqual([0]);
    });
  });
});

describe("TableMapping.readRelation", () => {
  it.effect("evaluate and getRows read the relation, not the write target", () => {
    const mock = makeMock();
    // Only "todos_view" is seeded: a query against "todos" would find nothing.
    mock.seed("todos_view", [{ id: "1", version: "a" }]);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables: {
        todos: { table: "todos", readRelation: "todos_view", versionColumn: "version" },
      },
      mutators: new Map(),
      handlers: {},
    });
    return Effect.gen(function* () {
      const entries = yield* backend.evaluate(
        { clientGroupId: ClientGroupId.make("g") },
        Subset.make({ collection: "todos" })
      );
      expect(entries).toEqual([{ id: "1", version: "a" }]);
      expect(defined(mock.queries.at(-1)).text).toBe(`SELECT * FROM "todos_view" WHERE 1 = 1`);

      const rows = yield* backend.getRows({ clientGroupId: ClientGroupId.make("g") }, "todos", [
        RowId.make("1"),
      ]);
      expect(rows).toEqual([{ id: "1", version: "a", value: { id: "1", version: "a" } }]);
      expect(defined(mock.queries.at(-1)).text).toBe(
        `SELECT * FROM "todos_view" WHERE "id" IN (?)`
      );
    });
  });
});

describe("tombstones and fail-closed relations across a pull", () => {
  const allowTodos = Authorization.policy(
    { todos: Authorization.allowAll },
    { collections: Authorization.filtersUnchecked }
  );
  const allTodos = [Subset.make({ collection: "todos" })];

  it.effect("a row matching the tombstone predicate patches as a delete, not a put", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mock = makeMock();
        mock.seed("todos", [{ id: "1", version: "a", deletedAt: null }]);
        const backend = SqlBackend.make({
          executor: mock.executor,
          tables: {
            todos: {
              table: "todos",
              versionColumn: "version",
              // The engine's own predicate vocabulary, not a bespoke shape.
              tombstone: Predicate.isNotNull("deletedAt"),
            },
          },
          mutators: new Map(),
          handlers: {},
        });
        const server = yield* Server.make({ backend, auth: { policy: allowTodos } });

        const first = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          subscriptions: allTodos,
        });
        expect(first.patch).toEqual([
          {
            _tag: "Put",
            collection: "todos",
            id: "1",
            version: "a",
            value: { id: "1", version: "a", deletedAt: null },
          },
        ]);

        // Soft-deleted in place: the row still exists in "todos", but now
        // matches the tombstone predicate.
        mock.seed("todos", [{ id: "1", version: "b", deletedAt: "2024-01-01T00:00:00.000Z" }]);
        const second = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          cookie: first.cookie,
          subscriptions: allTodos,
        });
        expect(second.patch).toEqual([{ _tag: "Del", collection: "todos", id: "1" }]);
      })
    )
  );

  it.effect("a row that vanishes from the relation entirely also patches as a delete", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mock = makeMock();
        mock.seed("todos", [
          { id: "1", version: "a" },
          { id: "2", version: "b" },
        ]);
        const backend = SqlBackend.make({
          executor: mock.executor,
          tables: { todos: { table: "todos", versionColumn: "version" } },
          mutators: new Map(),
          handlers: {},
        });
        const server = yield* Server.make({ backend, auth: { policy: allowTodos } });

        const first = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          subscriptions: allTodos,
        });
        expect(first.patch).toEqual([
          {
            _tag: "Put",
            collection: "todos",
            id: "1",
            version: "a",
            value: { id: "1", version: "a" },
          },
          {
            _tag: "Put",
            collection: "todos",
            id: "2",
            version: "b",
            value: { id: "2", version: "b" },
          },
        ]);

        // "2" is hard-deleted from the relation with no tombstone marker at
        // all — no workaround, no auth-filter trick, just gone. This is the
        // fail-closed property the whole model rests on: `evaluate` is "the
        // set of (id, version) the relation currently returns", so a row
        // outside that set diffs as a delete exactly like a tombstoned one.
        mock.seed("todos", [{ id: "1", version: "a" }]);
        const second = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          cookie: first.cookie,
          subscriptions: allTodos,
        });
        expect(second.patch).toEqual([{ _tag: "Del", collection: "todos", id: "2" }]);
      })
    )
  );
});

// Single mutations for the READ COMMITTED model below.
const setMutation = (mutationId: number) => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "todo/set",
  args: { id: "1" },
  createdAt: 0,
});
const parkMutation = (mutationId: number) => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "todo/park",
  args: { id: "1" },
  createdAt: 0,
});

// A mutator whose handler parks on its first call (see `makeParkable`).
const parkTodo = Mutation.make("todo/park", Schema.Struct({ id: Schema.String }));

/**
 * A backend whose `todo/park` handler counts, then parks on its first call
 * until `release` is succeeded; `written` is succeeded once the parked call has
 * written. A second application does not wait on the gate, so it fails on its
 * counts rather than hanging.
 */
const makeParkable = (mock: Mock) =>
  Effect.gen(function* () {
    const ran = yield* Ref.make(0);
    const parks = yield* Ref.make(0);
    const written = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const backend = SqlBackend.make({
      executor: mock.executor,
      tables,
      mutators: new Map<string, Mutation.AnyMutator>([
        [setTodo.name, setTodo],
        [parkTodo.name, parkTodo],
      ]),
      handlers: {
        "todo/set": () =>
          Ref.update(ran, (count) => count + 1).pipe(
            Effect.as<ReadonlyArray<Backend.ChangeHint>>([])
          ),
        "todo/park": () =>
          Effect.gen(function* () {
            yield* Ref.update(ran, (count) => count + 1);
            if ((yield* Ref.getAndUpdate(parks, (count) => count + 1)) === 0) {
              yield* Deferred.succeed(written, undefined);
              yield* Deferred.await(release);
            }

            return Array.empty<Backend.ChangeHint>();
          }),
      },
    });
    return { backend, ran, written, release };
  });

describe("SqlBackend overlapping calls (READ COMMITTED model)", () => {
  // The mock's transaction does not serialise, so two calls interleave the way
  // PostgreSQL READ COMMITTED lets them: a handler parked after its writes does
  // not hold a second call back. A parked call's claim is already in the
  // ledger, which is what the second call must see.
  it.effect("a copy of a mutation that is in flight is skipped, not applied again", () => {
    const mock = makeMock();
    return Effect.gen(function* () {
      const { backend, ran, written, release } = yield* makeParkable(mock);
      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [setMutation(1)]);

      const first = yield* Effect.forkChild(
        backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [parkMutation(2)])
      );
      yield* Deferred.await(written);

      // The copy runs while the first call is parked after its claim and writes.
      const copy = yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [
        parkMutation(2),
      ]);
      expect(copy.lastMutationIds).toEqual({ c1: 2 });

      yield* Deferred.succeed(release, undefined);
      const applied = yield* Fiber.join(first);
      expect(applied.lastMutationIds).toEqual({ c1: 2 });
      // set (1) and park (2) ran once each; the copy ran nothing.
      expect(yield* Ref.get(ran)).toBe(2);
      // The watermark after the parked call is 2, not a value the copy left behind.
      expect(yield* backend.lastMutationIds({ clientGroupId: ClientGroupId.make("g") })).toEqual({
        c1: 2,
      });
    });
  });

  it.effect(
    "a parked call that finishes after a later mutation never moves the watermark back",
    () => {
      const mock = makeMock();
      return Effect.gen(function* () {
        const { backend, written, release } = yield* makeParkable(mock);
        yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [setMutation(1)]);

        const parked = yield* Effect.forkChild(
          backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [parkMutation(2)])
        );
        yield* Deferred.await(written);

        // Mutations 2 (a copy) and 3 commit while mutation 2's first call is parked.
        yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [setMutation(2)]);
        const later = yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [
          setMutation(3),
        ]);
        expect(later.lastMutationIds).toEqual({ c1: 3 });

        yield* Deferred.succeed(release, undefined);
        const applied = yield* Fiber.join(parked);
        // A stale bump of 2 would move the watermark from 3 back to 2.
        expect(applied.lastMutationIds).toEqual({ c1: 3 });
        expect(yield* backend.lastMutationIds({ clientGroupId: ClientGroupId.make("g") })).toEqual({
          c1: 3,
        });
      });
    }
  );
});

// Runs one mutation whose handler records the watermark it sees, and returns
// that value with the call's result and the ledger after the call.
const observeOrder = (transactional: boolean) =>
  Effect.gen(function* () {
    const mock = makeMock({ transactional });
    const seen = yield* Ref.make(-1);
    const backend = SqlBackend.make({
      executor: mock.executor,
      tables,
      mutators: new Map<string, Mutation.AnyMutator>([[setTodo.name, setTodo]]),
      handlers: {
        "todo/set": () =>
          Effect.sync(() => mock.ledgerOf("g", "c1")).pipe(
            Effect.flatMap((last) => Ref.set(seen, last)),
            Effect.as<ReadonlyArray<Backend.ChangeHint>>([])
          ),
      },
    });
    const result = yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [
      setMutation(1),
    ]);

    return {
      seen: yield* Ref.get(seen),
      watermark: result.lastMutationIds,
      after: mock.ledgerOf("g", "c1"),
      claimIssued: mock.queries.some((fragment) => /^UPDATE .* RETURNING/.test(fragment.text)),
    };
  });

describe("SqlBackend ledger order follows the executor's transactions", () => {
  it.effect("with transactions the id is claimed before its handler runs", () =>
    observeOrder(true).pipe(
      Effect.map(({ seen, watermark, after }) => {
        expect(seen).toBe(1);
        expect(watermark).toEqual({ c1: 1 });
        expect(after).toBe(1);
      })
    )
  );

  it.effect("without transactions the handler runs first and the id is bumped after it", () =>
    observeOrder(false).pipe(
      Effect.map(({ seen, watermark, after, claimIssued }) => {
        // The watermark is still behind the id while the handler runs.
        expect(seen).toBe(0);
        expect(watermark).toEqual({ c1: 1 });
        expect(after).toBe(1);
        // Nothing was claimed, so nothing can be left claimed by a crash.
        expect(claimIssued).toBe(false);
      })
    )
  );
});

describe("SqlBackend watermark without transactions", () => {
  it.effect("a parked call that finishes after a later bump never moves the watermark back", () => {
    // D1's order: nothing is claimed, so a copy of mutation 2 runs while the
    // first call is parked (a double apply). The watermark is
    // still what the bump makes of it: the parked call's bump of 2 must not
    // undo the bump of 3.
    const mock = makeMock({ transactional: false });
    return Effect.gen(function* () {
      const { backend, written, release } = yield* makeParkable(mock);
      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [setMutation(1)]);

      const parked = yield* Effect.forkChild(
        backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [parkMutation(2)])
      );
      yield* Deferred.await(written);

      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [setMutation(2)]);
      const later = yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("g") }, [
        setMutation(3),
      ]);
      expect(later.lastMutationIds).toEqual({ c1: 3 });

      yield* Deferred.succeed(release, undefined);
      const applied = yield* Fiber.join(parked);
      // A plain upsert of 2 would move the watermark from 3 back to 2.
      expect(applied.lastMutationIds).toEqual({ c1: 3 });
      expect(mock.ledgerOf("g", "c1")).toBe(3);
    });
  });
});

// The isolation statement: a dialect that names one runs it first in each
// transaction, before any read or ledger write; SQLite, which serialises its own
// writers, names none; an executor without transactions runs no transaction.
// Runs one applyMutations call and returns the statements it ran, in order, from
// both `query` and `run`: an isolation statement after a read would not
// isolate that read, so the order is what the test pins.
const applyOnce = (
  dialect: Sql.Dialect,
  transactional: boolean,
  serializableTransaction?: SqlBackend.SqlExecutor["serializableTransaction"],
  count = 1
) => {
  const mock = makeMock({ transactional });
  const statements: Array<string> = [];
  const recording: SqlBackend.SqlExecutor = {
    ...mock.executor,
    query: (fragment) =>
      Effect.sync(() => {
        statements.push(fragment.text);
      }).pipe(Effect.andThen(mock.executor.query(fragment))),
    run: (fragment) =>
      Effect.sync(() => {
        statements.push(fragment.text);
      }).pipe(
        // The mock models SQLite's `MAX` bump, not PostgreSQL's `GREATEST`; the
        // bump's text is all this test reads, so it is recorded and not run.
        Effect.andThen(/GREATEST\(/.test(fragment.text) ? Effect.void : mock.executor.run(fragment))
      ),
  };
  const executor: SqlBackend.SqlExecutor =
    serializableTransaction === undefined ? recording : { ...recording, serializableTransaction };
  const backend = SqlBackend.make({
    executor,
    tables,
    mutators: new Map([[setTodo.name, setTodo]]),
    handlers: { "todo/set": () => Effect.succeed([]) },
    dialect,
  });
  return backend
    .applyMutations(
      { clientGroupId: ClientGroupId.make("g") },
      Array.makeBy(count, (index) => ({
        clientId: "c1",
        mutationId: MutationId.make(index + 1),
        mutator: "todo/set",
        args: { id: String(index + 1) },
        createdAt: 0,
      }))
    )
    .pipe(Effect.as(statements));
};

describe("SqlBackend ledger row", () => {
  it.effect("ensures a client's ledger row once per push, however many mutations it has", () =>
    Effect.gen(function* () {
      const statements = yield* applyOnce(Sql.sqlite, true, undefined, 3);
      expect(statements.filter((text) => BIND_OWNER.test(text))).toHaveLength(1);
      expect(statements.filter((text) => /^UPDATE .* RETURNING/.test(text))).toHaveLength(3);
    })
  );
});

describe("SqlBackend isolation statement", () => {
  it.effect(
    "runs the PostgreSQL SERIALIZABLE statement before the transaction's first read or ledger write",
    () =>
      Effect.gen(function* () {
        const statements = yield* applyOnce(Sql.postgres, true);
        expect(statements[0]).toBe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        expect(statements.length).toBeGreaterThan(1);
        expect(statements.filter((text) => text.startsWith("SET TRANSACTION"))).toHaveLength(1);
      })
  );

  it.effect(
    "begins the transaction at SERIALIZABLE through an executor that can, with no SET TRANSACTION",
    () =>
      Effect.gen(function* () {
        let begun = 0;
        const statements = yield* applyOnce(Sql.postgres, true, (effect) =>
          Effect.sync(() => {
            begun += 1;
          }).pipe(Effect.andThen(effect))
        );
        expect(begun).toBe(1);
        expect(statements.length).toBeGreaterThan(0);
        expect(statements.some((text) => /SET TRANSACTION|ISOLATION/.test(text))).toBe(false);
      })
  );

  it.effect("ignores serializableTransaction on SQLite, whose dialect asks for no isolation", () =>
    Effect.gen(function* () {
      let begun = 0;
      yield* applyOnce(Sql.sqlite, true, (effect) =>
        Effect.sync(() => {
          begun += 1;
        }).pipe(Effect.andThen(effect))
      );
      expect(begun).toBe(0);
    })
  );

  it.effect("runs no isolation statement on SQLite, which serialises its writers", () =>
    Effect.gen(function* () {
      const statements = yield* applyOnce(Sql.sqlite, true);
      expect(statements.some((text) => /SET TRANSACTION|ISOLATION/.test(text))).toBe(false);
    })
  );

  it.effect("runs no isolation statement on an executor without transactions", () =>
    Effect.gen(function* () {
      const statements = yield* applyOnce(Sql.postgres, false);
      expect(statements.some((text) => /SET TRANSACTION|ISOLATION/.test(text))).toBe(false);
    })
  );
});

const rejectedAt = (mutationId: number) => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "todo/reject",
  args: { id: String(mutationId) },
  createdAt: 0,
});
const setAt = (mutationId: number) => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "todo/set",
  args: { id: String(mutationId) },
  createdAt: 0,
});
const rejection = (mutationId: number) => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  reason: `forbidden ${mutationId}`,
});

/**
 * The rejection memory over the mock ledger, in both orders: a replayed
 * copy of a committed rejection reports its stored reason, and a push that
 * starts past it forgets it.
 */
describe("SqlBackend rejection memory over the mock ledger", () => {
  const rejectArgs = Schema.Struct({ id: Schema.String });
  const rejectMutator = Mutation.make("todo/reject", rejectArgs);
  const rejectingBackend = (mock: Mock) =>
    SqlBackend.make({
      executor: mock.executor,
      tables,
      mutators: new Map<string, Mutation.AnyMutator>([
        [setTodo.name, setTodo],
        [rejectMutator.name, rejectMutator],
      ]),
      handlers: {
        "todo/set": () => Effect.succeed([]),
        "todo/reject": (raw) =>
          Effect.fail(new MutationRejected({ reason: `forbidden ${idOf(raw)}` })),
      },
    });

  Array.forEach([true, false], (transactional) => {
    const order = transactional ? "with transactions" : "without transactions";

    it.effect(`a replayed copy of a committed rejection reports its reason, ${order}`, () => {
      const mock = makeMock({ transactional });
      const backend = rejectingBackend(mock);
      return Effect.gen(function* () {
        const group = { clientGroupId: ClientGroupId.make("g") };
        const first = yield* backend.applyMutations(group, [rejectedAt(1)]);
        expect(first.rejected).toEqual([rejection(1)]);

        const replay = yield* backend.applyMutations(group, [rejectedAt(1)]);
        expect(replay.rejected).toEqual([rejection(1)]);
        expect(replay.lastMutationIds).toEqual({ c1: 1 });
      });
    });

    it.effect(`a push that starts past a rejection forgets it, ${order}`, () => {
      const mock = makeMock({ transactional });
      const backend = rejectingBackend(mock);
      return Effect.gen(function* () {
        const group = { clientGroupId: ClientGroupId.make("g") };
        yield* backend.applyMutations(group, [rejectedAt(1)]);
        yield* backend.applyMutations(group, [setAt(2)]);

        const late = yield* backend.applyMutations(group, [rejectedAt(1)]);
        expect(late.rejected).toBeUndefined();
        expect(late.lastMutationIds).toEqual({ c1: 2 });
      });
    });
  });

  // D1's order: the rejection is recorded before the bump, so a
  // bump that fails leaves the rejection stored while the id stays unacknowledged.
  // The client retries, and the retry applies: the remembered rejection must go,
  // or every later replay reports a rejection for a mutation that was applied.
  it.effect(
    "a rejection left by a failed bump is forgotten once the retry applies, without transactions",
    () => {
      const mock = makeMock({ transactional: false });
      let rejecting = true;
      let failBump = true;
      const executor: SqlBackend.SqlExecutor = {
        ...mock.executor,
        run: (fragment) => {
          if (failBump && /DO UPDATE SET "last_mutation_id" = MAX/.test(fragment.text)) {
            failBump = false;
            return Effect.fail(new BackendError({ message: "transient: bump failed" }));
          }
          return mock.executor.run(fragment);
        },
      };
      const backend = SqlBackend.make({
        executor,
        tables,
        mutators: new Map<string, Mutation.AnyMutator>([
          [setTodo.name, setTodo],
          [rejectMutator.name, rejectMutator],
        ]),
        handlers: {
          "todo/set": () => Effect.succeed([]),
          "todo/reject": (raw) =>
            rejecting
              ? Effect.fail(new MutationRejected({ reason: `forbidden ${idOf(raw)}` }))
              : Effect.succeed<ReadonlyArray<Backend.ChangeHint>>([]),
        },
      });
      return Effect.gen(function* () {
        const group = { clientGroupId: ClientGroupId.make("g") };
        const failed = yield* backend.applyMutations(group, [rejectedAt(1)]).pipe(Effect.flip);
        expect(failed).toBeInstanceOf(BackendError);

        // The client retries. The handler now applies, so nothing is rejected.
        rejecting = false;
        const retry = yield* backend.applyMutations(group, [rejectedAt(1)]);
        expect(retry.rejected).toBeUndefined();
        expect(retry.lastMutationIds).toEqual({ c1: 1 });

        // A later replay reports the applied outcome, not the stale rejection.
        const replay = yield* backend.applyMutations(group, [rejectedAt(1)]);
        expect(replay.rejected).toBeUndefined();
        expect(replay.lastMutationIds).toEqual({ c1: 1 });
      });
    }
  );
});
