/**
 * SqlBackend
 *
 * A reference implementation of the core `Backend` contract (ADR-0009) over a
 * SQL database, addressing the audit's "turnkey backend" gap with a
 * driver-agnostic adapter: the app provides a tiny `SqlExecutor` (wrapping
 * `better-sqlite3`, `effect/sql`, `pg`, …) and per-collection table
 * mappings, and this backend supplies subset evaluation, row fetching, and the
 * transactional mutation-id ledger.
 *
 * Reads go through the `Sql` translator (`Subset` predicate → `WHERE`, exact
 * under ADR-0028 on both dialects), then `Subset.apply` finalises
 * order/limit/cursor locally. A windowed subset whose order terms (the id
 * tie-break included) all have a declared kind other than `instant` is
 * ordered and limited in the statement instead, after its cursor row by a
 * keyset predicate, and its total is counted there (`COUNT(*)`, or
 * `COUNT(*) OVER ()` in `evaluateMany`'s arms), so a page never reads every
 * matching row; any other subset reads every matching row. What leaves the
 * server is a mapping's `columns` ({@link TableMapping.columns}): `getRows`
 * selects and returns only them, so a column the collection does not declare
 * never reaches a client. A table mapping may declare its columns'
 * literal kinds (`TableMapping.kinds`) so the compiler collates declared-text
 * columns and binds literals by kind (booleans per dialect); the row decoder
 * maps SQLite's `0`/`1` back to booleans for columns declared `boolean`, and
 * otherwise leaves rows as the driver returns them (values stay opaque,
 * ADR-0014). Writes run app-provided handlers inside one transaction (on an
 * executor that has transactions), and each mutation is first claimed in the
 * client's ledger row: a conditional UPDATE
 * from `id - 1` to `id` that runs before its handler. The database evaluates
 * that WHERE against the latest committed row, so of two calls racing for one
 * mutation only one claim matches and the other is a replay the ledger covers.
 * The watermark only ever moves from `id - 1` to `id`, so it cannot fall. This
 * gives the contract's exactly-once, in-order guarantee for one client group,
 * with the claim alone needing no stronger isolation than READ COMMITTED.
 * An executor without transactions (`transactional: false`) cannot commit a
 * claim together with its handler's writes, so it keeps the handler-then-bump
 * order instead (see D1 below).
 *
 * A permanent rejection is remembered in the client's ledger row, in the same
 * transaction as the claim, in a `rejections` column that holds a JSON
 * object of mutation id → reason. A replayed copy lists its mutation in
 * `rejected` with the stored reason, so every copy reports the committed outcome
 * (guarantee 1). A copy that a concurrent call committed first is dropped on
 * each dialect: on SQLite it lists its mutation in `rejected` directly; on
 * PostgreSQL it is refused with a transient `BackendError` (SQLSTATE 40001), and
 * its retry, a replay, lists it. A push forgets the rejections below its lowest
 * id per client. The memory is bounded per client: a client that never pushes
 * again keeps its last push's rejections. It assumes one journal per `clientId`,
 * which backend contiguity already requires.
 *
 * Mutations from different client groups are serialisable (guarantee 1),
 * per dialect:
 *
 * - SQLite serialises transactions on its one connection, and the client takes
 *   the write lock with `BEGIN IMMEDIATE`, so a handler's reads and its writes
 *   never interleave with another group's transaction. It conforms.
 * - PostgreSQL runs each `applyMutations` transaction at SERIALIZABLE:
 *   `PgExecutor` begins it with `BEGIN ISOLATION LEVEL SERIALIZABLE`
 *   (`SqlExecutor.serializableTransaction`); an executor without that runs the
 *   dialect's `serializable` statement (`SET TRANSACTION ISOLATION LEVEL
 *   SERIALIZABLE`) first, before any read. Either way the transaction must be
 *   top-level: a nested one (a savepoint) is refused, so `applyMutations` then
 *   fails with a `BackendError` rather than running at READ COMMITTED. A transaction that read a row another transaction changed
 *   and committed first is refused at its write with SQLSTATE 40001, and rolls
 *   back. The executor reports that as a
 *   `BackendError`, which the client treats as transient and retries, and the
 *   retry runs the handler on the committed state. A handler therefore never
 *   commits a write computed from a stale read. This is not retried inside the
 *   backend: the client already re-sends an unacknowledged batch, so the
 *   transient path covers it without a second retry policy. A PostgreSQL
 *   executor that sets `transactional: false` loses this guarantee, since the
 *   ordering then has no transaction to isolate.
 * - D1 is non-conforming. It has no interactive transactions, so its
 *   executor sets `transactional: false` and each statement commits on its own.
 *   `applyMutations` then keeps trunk's order: the handler runs, then the
 *   ledger is bumped to the larger of the stored and the new id, so an
 *   overlapping call that finishes late cannot move the watermark back. The
 *   handler's writes commit before the bump, so a pull between the two carries
 *   the effect without the watermark; a crash after the writes and before the
 *   bump makes the retry run the handler again; and a transient failure leaves
 *   the writes committed for the retry to repeat. No savepoint is sent, so a
 *   rejected mutation's writes stay committed: a handler should reject before it
 *   writes. A rejection recorded before a failed bump is forgotten when the
 *   retry applies the id. Nothing isolates a handler's reads from another group's writes, so a lost update is
 *   possible. The claim order is not used on D1 because a claim committed on its
 *   own would leave a crash between the claim and the handler's commit claimed
 *   and unapplied, so a retry would skip the mutation.
 *
 * An executor on another database must provide the same isolation, or the
 * handlers' reads must be version-checked, before it can claim guarantee 1.
 *
 * A mapping's reads run against `readRelation` when given: a
 * real app's current-state relation is often a view — one that resolves each
 * node's current version and joins the leaf at exactly that version — never
 * the table mutator handlers write through. A mapping's `tombstone`
 * predicate (the engine's own `Predicate` vocabulary, evaluated with
 * `Predicate.test`) marks a row a soft delete rather than a live one: such a
 * row is dropped from `evaluate`'s returned entries, so it simply isn't in
 * the next CVR view and `Cvr.diff` reports it as a delete for that id,
 * exactly as a row that vanished from the relation outright would (fail-open
 * would be a bug: a soft-deleted row must never keep syncing as a put).
 *
 * A pull's subsets are evaluated together by `evaluateMany`: one
 * `UNION ALL` statement whose arms each select their subset's index and their
 * row, plus one statement per `Exists` node, as in `evaluate`. On SQLite, whose
 * `UNION ALL` columns take any type per row, an arm carries the relation's own
 * columns by position, so each value reaches the backend exactly as `evaluate`
 * reads it. On PostgreSQL an arm carries its row as JSON (`row_to_json`): the
 * two agree wherever JSON carries a column's value as the driver does
 * (`BackendContract` rule 14 checks it over the generated corpus), the README
 * lists the column types it does not, and a pull whose rows hold a number
 * JSON cannot carry exactly (an integer beyond ±(2^53 − 1), a `numeric` with
 * more digits than a double, such a number inside a `jsonb` column) is
 * answered by `evaluate` per subset instead, with an {@link InexactJsonNumber}
 * problem naming the column. Integer, double and text values belong in typed
 * columns (`integer`, `double precision`, `text`) rather than in JSON. The rows read back are finished
 * by the same code as `evaluate`'s.
 *
 * Evaluating a subset reads only the columns the steps after the statement
 * need (the id, the version, the `where`, `orderBy` and tombstone fields) when
 * the mapping declares `columns` and every such field is among them; with a
 * `versionColumn` that is a few narrow columns per row. Otherwise it reads
 * every column, as a content hash over an undeclared row needs.
 */

import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Random from "effect/Random";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import {
  Backend,
  BackendError,
  Collection,
  MutationRejected,
  Predicate,
  Problems,
  type Mutation,
} from "../index.js";
import {
  Defined,
  Hash,
  InvalidArgs,
  Protocol,
  RejectionMemory,
  Subset,
  UnknownMutator,
} from "../internal.js";
import * as ChangeLogTable from "./changeLog.js";
import * as Sql from "./Sql.js";

// Decode pushed args against the mutator's schema (untrusted input).
const decodeArgs = (
  definition: Mutation.AnyMutator,
  args: unknown,
  name: string
): Effect.Effect<unknown, BackendError> =>
  Schema.decodeUnknownEffect(definition.args)(args).pipe(
    Effect.mapError((cause) => InvalidArgs.make(name, cause))
  );

/** One pushed mutation, as `applyMutations` receives it. */
type Mutation = Parameters<Backend.Backend["applyMutations"]>[1][number];

/**
 * A push's state: its context, the counter that names each handler run's
 * savepoint, and the clients whose ledger row this transaction has already
 * ensured (the row cannot disappear inside it, so one insert per client).
 */
interface SqlBatch {
  readonly context: Backend.SyncContext;
  readonly savepoints: { next: number };
  /**
   * The pushed clients' ledger rows, read once when the push begins and moved on
   * with each claim and rejection. In a transaction only this push can change
   * them: binding each client's owner locked its row. Unused without one.
   */
  readonly ledger: Map<string, HeldRow>;
  /** The clients whose rejections {@link ledger} holds unwritten, written once each at the end. */
  readonly unwritten: Set<string>;
}

/** A pushed client's ledger row as its push has moved it on. */
interface HeldRow {
  last: number;
  readonly rejections: Map<Protocol.MutationId, string>;
}

/**
 * One opened mutation: its context, its savepoint, and, without transactions,
 * whether the ledger remembers a rejection for its id that a failed bump left
 * behind.
 */
interface SqlUnit {
  readonly batch: SqlBatch;
  readonly context: Backend.SyncContext;
  readonly mutation: Mutation;
  readonly savepoint: string;
  readonly staleRejection: boolean;
}

/** The `rejections` column's JSON text: mutation id → reason. */
const RejectionsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

/** The `rejections` column's value: a JSON object of mutation id → reason, or `null` when none is remembered. */
const encodeRejections = (rejections: ReadonlyMap<number, string>): string | null =>
  rejections.size === 0
    ? null
    : Schema.encodeSync(RejectionsJson)(
        R.fromEntries(Arr.map([...rejections], ([id, reason]) => [String(id), reason] as const))
      );

/** Decode the `rejections` column (`null` and absent both mean none remembered). */
const decodeRejections = (
  text: unknown,
  mutationsTable: string
): Effect.Effect<ReadonlyMap<Protocol.MutationId, string>, BackendError> => {
  if (text === null || text === undefined) return Effect.succeed(new Map());
  return Schema.decodeUnknownEffect(RejectionsJson)(text).pipe(
    Effect.mapBoth({
      onFailure: (cause) =>
        new BackendError({
          message: `The "rejections" column of the mutation ledger "${mutationsTable}" holds a value that is not a rejection memory`,
          cause,
        }),
      onSuccess: (parsed) =>
        new Map(
          Arr.map(
            R.toEntries(parsed),
            ([id, reason]) => [Protocol.MutationId.make(Number(id)), reason] as const
          )
        ),
    })
  );
};

/** A row as returned by the driver: a column → value record. */
export type SqlRow = Record<string, unknown>;

/**
 * The minimal database surface the backend needs.
 *
 * **Isolation (guarantee 1):** `transaction` must run its effect as one
 * database transaction whose reads a concurrent transaction cannot change under
 * them before it commits, so a handler never writes from a stale read. That is
 * SERIALIZABLE isolation, or an equivalent check, and the reference executors
 * meet it: SQLite serialises writers (`BEGIN IMMEDIATE`), and on PostgreSQL
 * each push runs in `serializableTransaction`, or, for an executor without it,
 * the dialect's `serializable` statement sets SERIALIZABLE first. On
 * PostgreSQL that transaction must be top-level, not a nested one run as a
 * savepoint: it is refused there, and `applyMutations` fails with a
 * `BackendError`. An executor whose database cannot do this does not conform. A
 * serialization failure (PostgreSQL SQLSTATE 40001 or 40P01) must surface as a
 * `BackendError`, so the client retries the batch; the D1 executor does not meet
 * the requirement (`transactional: false`).
 */
export interface SqlExecutor {
  /** Run a query and return its rows. */
  readonly query: (fragment: Sql.SqlFragment) => Effect.Effect<ReadonlyArray<SqlRow>, BackendError>;
  /** Run a statement for its effect (insert/update/delete). */
  readonly run: (fragment: Sql.SqlFragment) => Effect.Effect<void, BackendError>;
  /**
   * Run an effect inside a transaction (atomic commit / rollback on error). On
   * PostgreSQL it must open a top-level transaction, not a savepoint nested in
   * another one, so SERIALIZABLE can be set first (see the `dialect` option of
   * `SqlBackendConfig`).
   */
  readonly transaction: <A, R>(
    effect: Effect.Effect<A, BackendError, R>
  ) => Effect.Effect<A, BackendError, R>;
  /**
   * Run an effect inside a top-level SERIALIZABLE transaction that the executor
   * starts at that level itself (PostgreSQL's `BEGIN ISOLATION LEVEL
   * SERIALIZABLE`), failing with a `BackendError` rather than nesting it in
   * another transaction. Optional: when the dialect has a `serializable`
   * statement, `applyMutations` uses this instead of `transaction` followed by
   * that statement, saving a round trip. A wrapper that overrides `transaction`
   * must override this too, or drop it.
   */
  readonly serializableTransaction?: <A, R>(
    effect: Effect.Effect<A, BackendError, R>
  ) => Effect.Effect<A, BackendError, R>;
  /**
   * Whether `transaction` commits and rolls back atomically; defaults to `true`.
   *
   * Set `false` on an executor without transactions (D1). `applyMutations` then
   * bumps each id after its handler instead of claiming it first, because a
   * claim committed on its own would be skipped by a retry after a crash.
   */
  readonly transactional?: boolean | undefined;
}

/** How a collection maps onto a table. */
export interface TableMapping {
  /** The write target: what mutator handlers address. Also the read default. */
  readonly table: string;
  /**
   * The relation reads evaluate against, when it differs from `table`
   * — typically a view joining a root version table to a leaf
   * at its current version. Read-only: `SqlBackend` never writes rows
   * itself, only the mutation-id ledger, so nothing here needs `table` to be
   * writable. Defaults to `table`.
   */
  readonly readRelation?: string;
  /**
   * The columns a row's value carries off the server: what `getRows` reads and
   * returns, so what a pull's patch and a `read` send to clients. The id,
   * version and tombstone columns are read beside them but kept out of the
   * value unless listed. {@link fromCollection} derives the list from the
   * collection's row schema, so a column the collection does not declare (a
   * password hash, an internal flag) never leaves the database.
   *
   * **Absent, every column of the read relation is sent to every reader of
   * the row**, as `SELECT *` gives it. Hand-written mappings over a table with
   * columns readers must not see should list their columns here, or read a
   * view (`readRelation`) that has only those.
   */
  readonly columns?: ReadonlyArray<string>;
  /** Primary-key column. Defaults to `"id"`. */
  readonly idColumn?: string;
  /**
   * Column holding the row version; if absent, a content hash of the row's
   * value is used, computed for every matching row on every pull. Name one
   * whenever the table has one.
   */
  readonly versionColumn?: string;
  /**
   * Declared literal kinds of the filterable columns (field → kind), passed
   * to the `Sql` compiler: a column declared `text` gets the code-point
   * collation clause (the clause needs the declaration; a string literal
   * alone never collates), `instant` columns do not, literals bind by the
   * declared kind, and `boolean` columns bind and decode as the dialect
   * stores them (`0`/`1` on SQLite). A column without a kind compiles to a
   * plain comparison with the literal bound as its JS type (see `Sql`). See
   * {@link fromCollection} to derive this instead of writing it by hand.
   */
  readonly kinds?: Sql.Kinds;
  /**
   * A row matching this predicate is a tombstone, not a live row:
   * `evaluate` drops it from the entries it returns, so it is simply
   * absent from the next CVR view and diffs as a delete, the same as a row
   * that vanished from the relation outright. Expressed in the engine's own
   * `Predicate` vocabulary (evaluated with `Predicate.test`) rather than a
   * bespoke shape, so it composes with everything else that already
   * understands a `Predicate` (the `Sql` compiler, the differential
   * harness). Typically an `IsNull`/`eq` test on a soft-delete column
   * (`Predicate.isNotNull("deletedAt")`'s negation, an `action` enum check).
   */
  readonly tombstone?: Predicate.Predicate;
}

/**
 * The row fields a predicate reads: an `Exists` reads its `localField` (its
 * `where` reads another collection).
 */
const rowFieldsOf: (predicate: Predicate.Predicate) => ReadonlyArray<string> =
  Match.type<Predicate.Predicate>().pipe(
    Match.tag("True", () => []),
    Match.tag("Compare", "In", "NotIn", "IsNull", "InSet", (node) => [node.field]),
    Match.tag("And", "Or", (node) => node.predicates.flatMap(rowFieldsOf)),
    Match.tag("Not", (node) => rowFieldsOf(node.predicate)),
    Match.tag("Exists", (node) => [node.localField]),
    Match.exhaustive
  );

/** The fields a predicate compares with a boolean, which SQLite reads back as `0` or `1`. */
const booleanFieldsOf: (predicate: Predicate.Predicate) => ReadonlyArray<string> =
  Match.type<Predicate.Predicate>().pipe(
    Match.tag("Compare", (node) => (P.isBoolean(node.value) ? [node.field] : [])),
    Match.tag("In", "NotIn", (node) => (node.values.some(P.isBoolean) ? [node.field] : [])),
    Match.tag("And", "Or", (node) => node.predicates.flatMap(booleanFieldsOf)),
    Match.tag("Not", (node) => booleanFieldsOf(node.predicate)),
    Match.tag("True", "IsNull", "InSet", "Exists", () => []),
    Match.exhaustive
  );

/** `row` with the `0` / `1` of `fields` as booleans; the row itself when there are none. */
const withBooleans = (row: SqlRow, fields: ReadonlyArray<string>): SqlRow => {
  let decoded: SqlRow | undefined;
  Arr.forEach(fields, (field) => {
    const value = row[field];
    if (value !== 0 && value !== 1) return;
    decoded ??= { ...row };
    decoded[field] = value === 1;
  });
  return decoded ?? row;
};

/**
 * Whether a kind's SQL order (a declared `text` column under the code-point
 * collation) is `Subset.comparator`'s, so a window over it can be ordered and
 * limited in the statement. An `instant` column may be a timestamp, which the
 * database orders by time and the comparator by its text.
 */
const orderedInSql: Readonly<Record<Predicate.LiteralKind, boolean>> = {
  text: true,
  integer: true,
  double: true,
  boolean: true,
  instant: false,
};

const literalValue = (row: SqlRow, field: string): Option.Option<Predicate.Literal> => {
  const value = row[field];
  if (Predicate.isNullish(value)) return Option.some(null);
  return P.isString(value) || P.isNumber(value) || P.isBoolean(value)
    ? Option.some(value)
    : Option.none();
};

/** A value as a literal of its declared kind: `None` for a value of another type. */
const literalOfKind = (
  kind: Predicate.LiteralKind,
  value: Predicate.Literal
): Option.Option<Predicate.Literal> => {
  if (value === null) return Option.some(null);
  const typed = Match.value(kind).pipe(
    Match.when("boolean", () => P.isBoolean(value)),
    Match.whenOr("integer", "double", () => P.isNumber(value)),
    Match.whenOr("text", "instant", () => P.isString(value)),
    Match.exhaustive
  );
  return typed ? Option.some(value) : Option.none();
};

/** One order term of a keyset, with the cursor row's value. */
type KeysetTerm = Sql.OrderTerm & { readonly value: Predicate.Literal };

/** A keyset term's column equals the cursor row's value. */
const keysetEqual = (term: KeysetTerm): Predicate.Predicate =>
  term.value === null ? Predicate.isNull(term.field) : Predicate.eq(term.field, term.value);

/** A keyset term's column orders after the cursor row's value. */
const keysetAfterTerm = (term: KeysetTerm): Predicate.Predicate => {
  if (term.direction === "asc")
    return term.value === null
      ? Predicate.or()
      : Predicate.or(Predicate.gt(term.field, term.value), Predicate.isNull(term.field));
  return term.value === null
    ? Predicate.isNotNull(term.field)
    : Predicate.lt(term.field, term.value);
};

/**
 * A window's order terms with the id that breaks ties, each with its place in a
 * cursor's values. A field already ordered by decides nothing the second time,
 * and nothing after the id does, so both are left out.
 */
const keysetTerms = (window: Sql.Window) => {
  const ordered = Arr.dedupeWith(
    [...window.orderBy, { field: window.id, direction: "asc" as const }].map((term, index) => ({
      term,
      index,
    })),
    (a, b) => a.term.field === b.term.field
  );
  return ordered.slice(0, ordered.findIndex(({ term }) => term.field === window.id) + 1);
};

/**
 * The rows strictly after `row` in a window's order, as a predicate: after on
 * the first term, or equal on it and after on the rest, nested so it grows with
 * the terms and not their square, with `Subset.comparator`'s NULLs (last
 * ascending, first descending). `None` when an order value is not a literal of
 * its column's declared kind.
 */
const keysetAfterValues = (
  kinds: Sql.Kinds,
  window: Sql.Window,
  values: ReadonlyArray<Predicate.Literal>
): Option.Option<Predicate.Predicate> => {
  const terms = Option.all(
    keysetTerms(window).map(({ term, index }) =>
      Option.flatMap(Option.fromUndefinedOr(values[index]), (value) =>
        Option.map(literalOfKind(kinds[term.field] ?? "instant", value), (literal) => ({
          ...term,
          value: literal,
        }))
      )
    )
  );
  return Option.map(terms, (list) =>
    Arr.reduceRight(list, Predicate.or(), (rest, term, index) =>
      index === list.length - 1
        ? keysetAfterTerm(term)
        : Predicate.or(keysetAfterTerm(term), Predicate.and(keysetEqual(term), rest))
    )
  );
};

const keysetAfter = (
  kinds: Sql.Kinds,
  window: Sql.Window,
  row: SqlRow
): Option.Option<Predicate.Predicate> => {
  const values = Option.all(
    [...window.orderBy, { field: window.id, direction: "asc" as const }].map((term) =>
      literalValue(row, term.field)
    )
  );
  return Option.flatMap(values, (literals) => keysetAfterValues(kinds, window, literals));
};

const keysetAfterKey = (
  kinds: Sql.Kinds,
  window: Sql.Window,
  after: Subset.After
): Option.Option<Predicate.Predicate> =>
  keysetAfterValues(kinds, window, [...after.values, after.id]);

/**
 * What `getRows` selects for a mapping: its `columns` with the id, version
 * and tombstone columns beside them, or every column when it lists none.
 */
const readColumnsOf = (mapping: TableMapping): Option.Option<ReadonlyArray<string>> =>
  Option.map(Option.fromUndefinedOr(mapping.columns), (columns) =>
    Arr.dedupe([
      ...columns,
      mapping.idColumn ?? "id",
      ...(mapping.versionColumn === undefined ? [] : [mapping.versionColumn]),
      ...(mapping.tombstone === undefined ? [] : rowFieldsOf(mapping.tombstone)),
    ])
  );

/**
 * The columns evaluating a subset reads: the id, the version (its column, or
 * the declared `columns` a content hash covers), the fields of `where` (with
 * its `Exists` nodes resolved), the `orderBy` fields and the tombstone's, which
 * are every field the in-memory steps after the statement read. `None`, to
 * read every column, unless the mapping declares `columns` and every one of
 * those fields is among what `getRows` reads (`readColumnsOf`), so each is
 * known to exist: a field missing from the projection would read as NULL.
 */
const evaluationColumnsOf = (
  mapping: TableMapping,
  where: Predicate.Predicate,
  orderBy: Subset.Subset["orderBy"]
): Option.Option<ReadonlyArray<string>> =>
  Option.flatMap(readColumnsOf(mapping), (readable) => {
    const needed = Arr.dedupe([
      mapping.idColumn ?? "id",
      ...(mapping.versionColumn === undefined ? (mapping.columns ?? []) : [mapping.versionColumn]),
      ...rowFieldsOf(where),
      ...orderBy.map((term) => term.field),
      ...(mapping.tombstone === undefined ? [] : rowFieldsOf(mapping.tombstone)),
    ]);
    return needed.every((column) => readable.includes(column))
      ? Option.some(needed)
      : Option.none();
  });

/**
 * The encoded field names of a collection's row schema, when it is a struct:
 * the columns its rows carry. `None` for a row schema of another shape.
 */
const rowColumnsOf = (
  collection: Collection.AnyCollection
): Option.Option<ReadonlyArray<string>> => {
  const ast = SchemaAST.toEncoded(collection.schema.ast);
  return SchemaAST.isObjects(ast)
    ? Option.some(
        ast.propertySignatures.flatMap((property) =>
          P.isString(property.name) ? [property.name] : []
        )
      )
    : Option.none();
};

/**
 * Derive a `TableMapping` from a `Collection`: column kinds come from its
 * declared filterable set (`Collection.filterDeclarationOf`), and the
 * columns a row's value carries ({@link TableMapping.columns}) from its row
 * schema's fields, instead of being restated by hand — the common case.
 * `table`, and optionally `readRelation` / `idColumn` / `versionColumn` /
 * `tombstone`, are still given explicitly; `columns` overrides the derived
 * list, which a row schema that is not a struct needs (without either, every
 * column is sent). The hand-written record shape (this function's return
 * type) remains the override path for a mapping derivation can't cover.
 *
 * Give a `versionColumn` whenever the table has one (an `updated_at` or a
 * revision counter bumped on every write): it cannot be derived, and without
 * it every pull hashes every matching row's value to version it.
 */
export const fromCollection = (
  collection: Collection.AnyCollection,
  options: {
    readonly table: string;
    readonly readRelation?: string;
    readonly columns?: ReadonlyArray<string>;
    readonly idColumn?: string;
    readonly versionColumn?: string;
    readonly tombstone?: Predicate.Predicate;
  }
): TableMapping => {
  const { filterable } = Collection.filterDeclarationOf(collection);
  const kinds: Sql.Kinds = R.fromEntries(
    R.toEntries(filterable).map(([field, declared]) => [field, declared.kind])
  );
  const columns = Option.orElse(Option.fromUndefinedOr(options.columns), () =>
    rowColumnsOf(collection)
  );
  return Option.match(columns, {
    onNone: () => ({ ...options, kinds }),
    onSome: (list) => ({ ...options, columns: list, kinds }),
  });
};

/**
 * An app-authored write, running its own SQL inside the push transaction. Fail
 * with `BackendError` for a transient error (aborts the whole push) or
 * `MutationRejected` for a permanent one (this mutation's writes are rolled back
 * to a savepoint, its id still bumped, the batch continues). Without
 * transactions (D1) there is no savepoint, so a rejected mutation's writes stay
 * committed: reject before writing.
 */
export type SqlHandler = (
  args: unknown,
  tx: SqlExecutor,
  context: Backend.SyncContext
) => Effect.Effect<ReadonlyArray<Backend.ChangeHint>, BackendError | MutationRejected>;

/** Configuration for {@link make}. */
export interface SqlBackendConfig {
  readonly executor: SqlExecutor;
  readonly tables: Readonly<Record<string, TableMapping>>;
  /** Mutator definitions, for decoding/validating pushed args. */
  readonly mutators: ReadonlyMap<string, Mutation.AnyMutator>;
  readonly handlers: Readonly<Record<string, SqlHandler>>;
  /**
   * The SQL dialect. Defaults to SQLite (`Sql.sqlite`). A PostgreSQL app must pass
   * `Sql.postgres`: that sets SERIALIZABLE on each transaction, and omitting it runs
   * the batches at READ COMMITTED with no error. A hand-written dialect without a
   * `serializable` statement gets no isolation statement, so its executor must
   * provide the isolation itself (see {@link SqlExecutor}).
   */
  readonly dialect?: Sql.Dialect | undefined;
  /**
   * Per-client mutation-id ledger table. Defaults to `"sync_mutations"`. It must
   * have the `rejections` column: an older table fails the push
   * with a `BackendError` naming the migration (see the sql README).
   */
  readonly mutationsTable?: string;
  /**
   * Keep a change log (ADR-0040), so a pull re-evaluates only the subscriptions over collections
   * written since the last one. Each push bumps a counter in `table` (default
   * `"legation_change_log"`, created by {@link ledgerMigrations} with `changeLogTable`) for every
   * collection its handlers' change hints name, in the push's own transaction. Opt in only when
   * every write to a mapped table goes through a handler that hints the collection it wrote: a
   * write made elsewhere (a script, a trigger, another service) is never reported, and pulls keep
   * serving the answer from before it. Needs an executor with transactions: `make` throws a
   * `BackendError` for one with `transactional: false` (D1), where the counter could commit
   * without the write or the write without the counter.
   */
  readonly changeLog?: { readonly table?: string };
}

/**
 * The alias each arm of `evaluateMany`'s statement gives its relation: a
 * `Json` dialect's `rowJson` names the row by it, so it must not be a column
 * of any mapping.
 */
const MANY_ROW_ALIAS = "__legation_row";

/**
 * The alias a windowed page's statement gives its `COUNT(*) OVER ()` total:
 * folded into the page statement so the total and the rows are one read. Must
 * not be a column of any mapping.
 */
const WINDOW_TOTAL_ALIAS = "__legation_total";

/**
 * A page row without the `COUNT(*) OVER ()` total column folded in beside its
 * own columns, so the row hashes and decodes exactly as a plain read.
 */
const stripWindowTotal = (row: SqlRow): SqlRow => {
  const { [WINDOW_TOTAL_ALIAS]: _total, ...rest } = row;
  return rest;
};

/**
 * A subset's `where` with its `Exists` nodes resolved: `sql` for its
 * statement, `memory` for windowing the rows the statement selected.
 */
interface Resolved {
  readonly sql: Predicate.Predicate;
  readonly memory: Predicate.Predicate;
}

/** One `UNION ALL` statement of a pull: its arms' SQL and their binds. */
interface ManyStatement {
  readonly texts: ReadonlyArray<string>;
  readonly params: ReadonlyArray<unknown>;
}

/** The subset index each row of `evaluateMany`'s statement carries. */
const ManyIndex = Schema.Struct({ subset: Schema.Int });

/** A row a `Json` dialect's arm carries: JSON text holding an object. */
const ManyJsonRow = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** A failure to decode a row of `evaluateMany`'s statement, as a `BackendError`. */
const undecodable = (cause: unknown) =>
  new BackendError({ message: "evaluateMany read a row it could not decode", cause });

/** The subset index of a row of `evaluateMany`'s statement. */
const decodeManyIndex = (row: SqlRow) =>
  Schema.decodeUnknownEffect(ManyIndex)(row).pipe(Effect.mapError(undecodable));

/** The row a `Json` dialect's arm carried, from its JSON text. */
const decodeManyJson = (text: string) =>
  Schema.decodeEffect(ManyJsonRow)(text).pipe(Effect.mapError(undecodable));

/**
 * Why a pull fell back from its batched statement to one `evaluate` per
 * subset: a number in a JSON row (PostgreSQL's `row_to_json`) that JSON
 * cannot carry exactly. `JSON.parse` reads every JSON number as a
 * double, so one with more significant digits than a double holds (a `bigint`
 * past ±(2^53 − 1), a `numeric` of high precision, such a number inside a
 * `json` / `jsonb` column) would read back as a different value than the
 * database holds, and an integer past ±(2^53 − 1) is read by the driver as
 * text, not a number. `evaluateMany` then answers the pull with `evaluate`
 * per subset, whose values are the driver's, and reports this once per
 * collection and column as a problem (`Problems`): declare the column
 * `integer`, `double precision` or `text` in the read relation (a view can
 * cast it) so the pull stays one statement.
 *
 * Reported, never raised: the pull still succeeds.
 */
export class InexactJsonNumber extends Schema.TaggedClass<
  InexactJsonNumber,
  { readonly brand: unique symbol }
>()("InexactJsonNumber", {
  /** The collection whose read relation holds the column. */
  collection: Schema.String,
  /** The read relation's column the number sits in (top-level key of the row's JSON). */
  column: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      `evaluateMany: column "${this.column}" of collection "${this.collection}" holds a number ` +
      "JSON cannot carry exactly, so the pull falls back to one evaluate per subset; declare it " +
      "integer, double precision or text in the read relation"
    );
  }
}

/**
 * A JSON number's decimal value, as `<sign><digits>e<scale>` with the digits'
 * leading and trailing zeros dropped (the value is `0.<digits> × 10^scale`),
 * so two spellings of one value (`1.50`, `15e-1`) give the same key.
 */
const decimalKey = (token: string): string => {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (match === null) return token;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`;
  const significant = digits.replace(/^0+/, "");
  const trimmed = significant.replace(/0+$/, "");
  if (trimmed === "") return "0";
  const scale = whole.length - (digits.length - significant.length) + Number(exponent);
  return `${sign}${trimmed}e${scale}`;
};

/**
 * Whether `JSON.parse` reads a JSON number token as exactly the value it
 * spells, and as a number the driver would also give: its decimal value equals
 * the double it parses to, and that double is not an integer past
 * ±(2^53 − 1) (which the driver reads as text).
 */
const isExactJsonNumber = (token: string): boolean => {
  const value = Number(token);
  return (
    (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
    decimalKey(token) === decimalKey(String(value))
  );
};

/** JSON's tokens, for {@link inexactColumns}: strings, numbers and punctuation. */
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]/g;

/**
 * Whether a JSON number token may be one `JSON.parse` cannot carry exactly. A
 * token under 16 characters with no exponent has at most 15 significant
 * digits and a magnitude under 10^15, which a double always holds exactly, so
 * only a longer one or one with an exponent is checked.
 */
const isInexactNumberToken = (token: string): boolean =>
  (token.length >= 16 || token.includes("e") || token.includes("E")) && !isExactJsonNumber(token);

/** A JSON string token's value (a column name, escapes decoded). */
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

/**
 * The columns of a JSON row whose values hold a number JSON cannot carry
 * exactly (see {@link InexactJsonNumber}), nested values included: each
 * distinct top-level key such a number sits under, in order. One pass over
 * the tokens, run on every row of a pull, so it keeps no per-token state.
 */
const inexactColumns = (text: string): ReadonlyArray<string> => {
  // One pass over the tokens: depth, the last top-level key, and the columns
  // holding an inexact number, nested or not.
  const scan = Arr.reduce(
    text.matchAll(JSON_TOKEN),
    { depth: 0, key: "", previous: "", found: MutableHashSet.empty<string>() },
    (state, [token]) => {
      const first = token.charCodeAt(0);
      if (token === "{" || token === "[") state.depth += 1;
      else if (token === "}" || token === "]") state.depth -= 1;
      else if (token === ":") {
        if (state.depth === 1) {
          const previous = state.previous;
          state.key = Option.getOrElse(decodeJsonString(previous), () => previous);
        }
      } else if ((first === 45 || (first >= 48 && first <= 57)) && isInexactNumberToken(token)) {
        MutableHashSet.add(state.found, state.key);
      }
      state.previous = token;
      return state;
    }
  );
  return Arr.fromIterable(scan.found);
};

/** An instant already in the fixed `Date#toISOString` format. */
const CANONICAL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** ISO-8601 date-time text with an explicit zone, as `row_to_json` renders a `timestamptz`. */
const ZONED_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * A stored instant's value in the fixed `Date#toISOString` format, when it is
 * not in it already: a `Date` (a driver's `timestamptz`) or zoned ISO text
 * (`row_to_json`'s). `None` for a value already canonical, or one that names
 * no instant unambiguously (zone-less text, anything else), which is left as
 * stored. The fixed format holds milliseconds, so a finer stored precision is
 * truncated: store instants as `timestamptz(3)`.
 */
const instantText = (value: unknown): Option.Option<string> => {
  if (P.isDate(value)) return Option.map(DateTime.make(value), DateTime.formatIso);
  if (!P.isString(value) || CANONICAL_INSTANT.test(value) || !ZONED_INSTANT.test(value)) {
    return Option.none();
  }
  return Option.map(DateTime.make(value.replace(/([+-]\d{2})$/, "$1:00")), DateTime.formatIso);
};

/** Content-hash fallback version when no version column is mapped. */
export const versionOf = Hash.contentHash;

/** One client's ledger row: its watermark and the rejections it still remembers. */
interface LedgerRow {
  readonly last: number;
  readonly rejections: ReadonlyMap<Protocol.MutationId, string>;
}

// What a read queries: the mapping's `readRelation` when it names one
// (typically a view), else the write target `table`.
const readTableOf = (mapping: TableMapping) => mapping.readRelation ?? mapping.table;

/**
 * A {@link Backend.Backend} over a {@link SqlExecutor}: subset evaluation, row fetch and the
 * transactional, idempotent mutation-id ledger.
 */
export const make = (config: SqlBackendConfig): Backend.Backend => {
  const dialect = config.dialect ?? Sql.sqlite;
  const executor = config.executor;
  const transactional = executor.transactional ?? true;
  const mutationsTable = config.mutationsTable ?? "sync_mutations";
  const ph = (index: number) => dialect.placeholder(index);
  const q = (id: string) => dialect.quote(id);
  if (config.changeLog !== undefined && !transactional) {
    throw new BackendError({
      message:
        "SqlBackend: a change log needs an executor with transactions; this one sets transactional: false",
    });
  }
  const changeLog =
    config.changeLog === undefined
      ? undefined
      : ChangeLogTable.make({
          executor,
          dialect,
          table: config.changeLog.table ?? ChangeLogTable.defaultTable,
        });

  const idOf = (collection: string) => config.tables[collection]?.idColumn ?? "id";
  // The value a row carries off the server: its mapping's `columns` alone, or
  // the whole row when the mapping lists none.
  const projectRow = (collection: string, row: SqlRow): SqlRow => {
    const columns = config.tables[collection]?.columns;
    if (columns === undefined) return row;
    return R.fromEntries(
      columns.flatMap((column) => (Object.hasOwn(row, column) ? [[column, row[column]]] : []))
    );
  };
  // A content-hash version covers the value the row carries off the server,
  // so `evaluate` (which reads at least the declared columns, see
  // `evaluationColumnsOf`) and `getRows` agree on it.
  const versionFor = (collection: string, row: SqlRow): string | number => {
    const column = config.tables[collection]?.versionColumn;
    if (column === undefined) return versionOf(projectRow(collection, row));
    // A declared `versionColumn` is a text or numeric column; a driver may
    // read a `bigint` one as a `bigint`.
    const version = row[column];
    return P.isString(version) || P.isNumber(version)
      ? version
      : P.isBigInt(version)
        ? version.toString()
        : versionOf(projectRow(collection, row));
  };
  // Whether a decoded row is a live row, not a tombstone: no mapping or no
  // declared predicate means every row is live. A column the tombstone compares
  // with a boolean is read as one here, whether or not `kinds` declares it, as
  // the statement compares it.
  const tombstoneBooleans = R.map(config.tables, ({ tombstone }) =>
    tombstone === undefined ? [] : booleanFieldsOf(tombstone)
  );
  const isLive = (collection: string, value: SqlRow): boolean => {
    const tombstone = config.tables[collection]?.tombstone;
    return (
      tombstone === undefined ||
      !Predicate.test(tombstone, withBooleans(value, tombstoneBooleans[collection] ?? []))
    );
  };

  // Every mapping's declared kinds, keyed by collection, for the inner
  // `where` of an `Exists` (the compiler picks the foreign collection's).
  const foreignKinds: Record<string, Sql.Kinds> = R.fromEntries(
    R.toEntries(config.tables).flatMap(([collection, mapping]) =>
      mapping.kinds === undefined ? [] : [[collection, mapping.kinds] as const]
    )
  );
  // The columns declared `boolean` and `instant` per collection, fixed once
  // so decoding a row costs nothing for a collection with neither.
  const columnsOfKind = (kind: Predicate.LiteralKind): Record<string, ReadonlyArray<string>> =>
    R.fromEntries(
      R.toEntries(config.tables).map(([collection, mapping]) => [
        collection,
        R.toEntries(mapping.kinds ?? {})
          .filter(([, declared]) => declared === kind)
          .map(([field]) => field),
      ])
    );
  // Each mapped collection's relation and tombstone, for an `Exists` kept as
  // a subquery (see `resolveWhere`).
  const relations: Record<string, Sql.ExistsRelation> = R.map(config.tables, (mapping) => ({
    table: readTableOf(mapping),
    tombstone: mapping.tombstone,
  }));
  const compileOptions = (mapping: TableMapping): Sql.CompileOptions => ({
    kinds: mapping.kinds,
    foreignKinds,
    relations,
  });
  const booleanColumns = columnsOfKind("boolean");
  const instantColumns = columnsOfKind("instant");

  // Map a driver row back to the engine's values: a column declared
  // `boolean` comes back as `0`/`1` from SQLite and is decoded to a boolean;
  // a column declared `instant` comes back as a `Date` from a driver or as
  // offset text from `row_to_json` (a `timestamptz`) and is decoded to the
  // fixed `Date#toISOString` text ADR-0028 rule (e) compares; every other
  // column stays exactly as the driver returned it, and a row with nothing to
  // decode is returned as is (no copy).
  const decodeRow = (collection: string, row: SqlRow): SqlRow => {
    const booleans = withBooleans(row, booleanColumns[collection] ?? []);
    let decoded: SqlRow | undefined;
    Arr.forEach(instantColumns[collection] ?? [], (field) => {
      Option.map(instantText(row[field]), (text) => {
        decoded ??= { ...booleans };
        decoded[field] = text;
      });
    });
    return decoded ?? booleans;
  };

  // Resolve a correlated Exists to its allow-set via a DISTINCT subquery.
  // NULL foreign values are left out and the rest decoded by kind, exactly
  // as `Predicate.existsValues` does for MemoryBackend (ADR-0028 rule (b)):
  // NULL equals nothing, so it must not make `Not(Exists)` unknown. A
  // tombstoned foreign row is excluded the same way: a soft-deleted row
  // never satisfies a correlation. `Predicate.resolveExists` hands this a
  // node whose `where` is already resolved, so a nested `Exists` reads its
  // own mapping here too and never reaches `Sql.compileExists`. `None` when a
  // foreign value has no literal form (a driver's `bigint`): a list without it
  // would admit rows under a `Not`, so the node stays a subquery.
  const resolveExistsNode = (
    node: Predicate.ExistsNode
  ): Effect.Effect<Option.Option<ReadonlyArray<Predicate.Literal>>, BackendError> => {
    const mapping = config.tables[node.collection];
    if (mapping === undefined) return Effect.succeedSome([]);
    const where = Sql.compileWhere(node.where, dialect, compileOptions(mapping));
    // The tombstone is tested on the rows read back, so its columns are
    // selected beside the foreign field.
    const columns = Arr.dedupe([
      node.foreignField,
      ...(mapping.tombstone === undefined ? [] : rowFieldsOf(mapping.tombstone)),
    ]).map(q);
    return executor
      .query({
        text: `SELECT DISTINCT ${columns.join(", ")} FROM ${q(readTableOf(mapping))} WHERE ${where.text}`,
        params: where.params,
      })
      .pipe(
        Effect.map((rows) => {
          const values = rows
            .map((row) => decodeRow(node.collection, row))
            .filter((row) => isLive(node.collection, row))
            .map((row) => row[node.foreignField])
            .filter(P.isNotNullish);
          const literals = values.filter(Predicate.isLiteral);
          // Several tombstone columns can repeat a foreign value.
          return literals.length === values.length
            ? Option.some(Arr.dedupe(literals))
            : Option.none();
        })
      );
  };

  // The most values a resolved `Exists` binds as a list of literals: a
  // quarter of the dialect's parameter limit, so one subset's statement keeps
  // room for its other binds. A larger allow-set stays a subquery.
  const maxParams = dialect.maxParams ?? Number.POSITIVE_INFINITY;
  const maxCompoundTerms = dialect.maxCompoundTerms ?? Number.POSITIVE_INFINITY;
  const inlineCap =
    dialect.maxParams === undefined ? Number.POSITIVE_INFINITY : Math.floor(dialect.maxParams / 4);

  // A subset's `where` with its `Exists` nodes resolved, innermost first, as
  // `Predicate.resolveExists` resolves them: to an `In` over the values they
  // matched, or, past `inlineCap` or with a value no literal holds, kept as an `Exists` that `Sql.compileWhere`
  // writes as a subquery against the mapped relation. `memory` is the
  // predicate to window the selected rows by in memory: the same, or, when an
  // `Exists` was kept (which `Predicate.evaluate` cannot answer), `always`,
  // since the statement's `WHERE` is exact and already selected the rows.
  const resolveNode = (
    predicate: Predicate.Predicate
  ): Effect.Effect<{ readonly sql: Predicate.Predicate; readonly kept: boolean }, BackendError> =>
    Match.value(predicate).pipe(
      Match.tag("Exists", (node) =>
        Effect.gen(function* () {
          const inner = yield* resolveNode(node.where);
          const resolved = { ...node, where: inner.sql };
          const values = yield* resolveExistsNode(resolved);
          return Option.match(
            Option.filter(values, ({ length }) => length <= inlineCap),
            {
              onNone: () => ({ sql: resolved, kept: true }),
              onSome: (inline) => ({ sql: Predicate.isIn(node.localField, inline), kept: false }),
            }
          );
        })
      ),
      Match.tag("And", "Or", (node) =>
        Effect.forEach(node.predicates, resolveNode, { concurrency: 1 }).pipe(
          Effect.map((parts) => {
            const predicates = parts.map((part) => part.sql);
            return {
              sql: P.isTagged(node, "And")
                ? Predicate.and(...predicates)
                : Predicate.or(...predicates),
              kept: parts.some((part) => part.kept),
            };
          })
        )
      ),
      Match.tag("Not", (node) =>
        Effect.map(resolveNode(node.predicate), (inner) => ({
          sql: Predicate.not(inner.sql),
          kept: inner.kept,
        }))
      ),
      Match.tag("True", "Compare", "In", "NotIn", "IsNull", "InSet", (node) =>
        Effect.succeed({ sql: node, kept: false })
      ),
      Match.exhaustive
    );

  const resolveWhere = (predicate: Predicate.Predicate): Effect.Effect<Resolved, BackendError> =>
    Effect.map(resolveNode(predicate), ({ sql, kept }) => ({
      sql,
      memory: kept ? Predicate.always : sql,
    }));

  // A subset's live rows, decoded, as `(id, value)` pairs. A tombstoned row is
  // dropped here, before ordering/limit/cursor: it is not a live row to page
  // over, and its absence from the returned entries is exactly what makes
  // `Cvr.diff` report it as a delete — the same mechanism a row vanishing from
  // the relation outright already relies on.
  const liveRowsOf = (collection: string, rows: ReadonlyArray<SqlRow>) => {
    const idColumn = idOf(collection);
    return rows
      .map((row) => ({
        id: Protocol.RowId.make(String(row[idColumn])),
        value: decodeRow(collection, row),
      }))
      .filter((row) => isLive(collection, row.value));
  };

  const entriesOf = (
    collection: string,
    rows: ReadonlyArray<{ readonly id: Protocol.RowId; readonly value: SqlRow }>
  ) => rows.map((row) => ({ id: row.id, version: versionFor(collection, row.value) }));

  // A subset's entries and total from the rows its `WHERE` selected (`where`
  // is the subset's predicate with its `Exists` nodes resolved). The
  // statement selects every matching row and the window is cut here, so the
  // total is the live matching rows before the cut.
  const countedOf = (
    subset: Subset.Subset,
    where: Predicate.Predicate,
    rows: ReadonlyArray<SqlRow>
  ): Backend.CountedEntries => {
    const values = liveRowsOf(subset.collection, rows);
    const { rows: windowed, total } = Subset.seekCounted(values, { ...subset, where });
    return { entries: entriesOf(subset.collection, windowed), total };
  };

  // A windowed subset's entries from the rows its statement ordered and
  // limited (after its cursor, when it has one), with the total counted in the
  // database. The window is applied again in memory, which only re-sorts.
  const windowedOf = (
    subset: Subset.Subset,
    where: Predicate.Predicate,
    rows: ReadonlyArray<SqlRow>,
    total: number
  ): Backend.CountedEntries => {
    const values = liveRowsOf(subset.collection, rows);
    const windowed = Subset.apply(values, {
      ...subset,
      where,
      cursor: undefined,
      after: undefined,
    });
    return { entries: entriesOf(subset.collection, windowed), total };
  };

  const NO_ROWS: Backend.CountedEntries = { entries: [], total: 0 };

  // The dialect with its binds numbered on from `offset` earlier ones.
  const numberedFrom = (offset: number): Sql.Dialect =>
    offset === 0
      ? dialect
      : { ...dialect, placeholder: (bind) => dialect.placeholder(offset + bind) };

  // A mapping's `WHERE` with its tombstone test: rows `where` matches whose
  // tombstone predicate is not true, exactly the rows `isLive` keeps. Binds
  // are numbered on from `offset`.
  const liveWhere = (mapping: TableMapping, where: Predicate.Predicate, offset = 0) => {
    const options = compileOptions(mapping);
    const compiled = Sql.compileWhere(where, numberedFrom(offset), options);
    if (mapping.tombstone === undefined) return compiled;
    const tombstone = Sql.compileWhere(
      mapping.tombstone,
      numberedFrom(offset + compiled.params.length),
      options
    );
    return {
      text: `(${compiled.text}) AND (${tombstone.text}) IS NOT TRUE`,
      params: [...compiled.params, ...tombstone.params],
    };
  };

  // The window a subset's statement can order and limit itself: a limit, a
  // dialect that pushes windows, and every order term, the id tie-break
  // included, declared with a kind whose SQL order is `Subset.comparator`'s
  // (`instant`s are left to the comparator). Otherwise `None`, and the
  // statement reads every matching row.
  const windowOf = (
    mapping: TableMapping,
    subset: Subset.Subset
  ): Option.Option<Sql.Window & { readonly limit: number }> => {
    const { limit } = subset;
    const kinds = mapping.kinds ?? {};
    const id = mapping.idColumn ?? "id";
    const pushable =
      dialect.pushesWindow === true &&
      limit !== undefined &&
      Number.isSafeInteger(limit) &&
      limit >= 0 &&
      kinds[id] === "text" &&
      subset.orderBy.every((term) => orderedInSql[kinds[term.field] ?? "instant"]);
    return pushable ? Option.some({ orderBy: subset.orderBy, id, limit }) : Option.none();
  };

  // A windowed subset in its own statements. Without a cursor the total folds
  // into the page statement as `COUNT(*) OVER ()` (taken before the `LIMIT`,
  // so every row carries it; a limit ≥ 1 returning no row means a total of 0),
  // and only a limit < 1 still counts separately, its page returning no row to
  // carry the total on. With a cursor the cursor row is read first (a read the
  // keyset cursor of #967 removes), then the page and the count, which are
  // independent and run concurrently when the executor is not transactional
  // (D1: each statement commits on its own). `None` when the cursor row's
  // order values cannot be bound, for the caller to read every matching row.
  const evaluateWindowed = Effect.fnUntraced(function* (
    subset: Subset.Subset,
    mapping: TableMapping,
    where: Resolved,
    window: Sql.Window & { readonly limit: number }
  ): Effect.fn.Return<Option.Option<Backend.CountedEntries>, BackendError> {
    const relation = q(readTableOf(mapping));
    const selected = Option.match(evaluationColumnsOf(mapping, where.memory, subset.orderBy), {
      onNone: () => "*",
      onSome: (columns) => columns.map(q).join(", "),
    });
    const order = Sql.compileOrderBy(window, dialect, mapping.kinds);
    const counted = liveWhere(mapping, where.sql);
    const countStatement = {
      text: `SELECT COUNT(*) AS ${q("count")} FROM ${relation} WHERE ${counted.text}`,
      params: counted.params,
    };
    const concurrency = transactional ? 1 : 2;
    const pageAndCount = (page: ReturnType<typeof liveWhere>) =>
      Effect.gen(function* () {
        const [rows, [count]] = yield* Effect.all(
          [
            executor.query({
              text: `SELECT ${selected} FROM ${relation} WHERE ${page.text} ORDER BY ${order} LIMIT ${window.limit}`,
              params: page.params,
            }),
            executor.query(countStatement),
          ],
          { concurrency }
        );
        return windowedOf(subset, where.memory, rows, Number(count?.["count"] ?? 0));
      });
    const evaluateKeyed = () =>
      Effect.gen(function* () {
        const key = Subset.afterKey(subset);
        if (Option.isNone(key)) return Option.none();
        const after = keysetAfterKey(mapping.kinds ?? {}, window, key.value);
        if (Option.isNone(after)) return Option.none();
        const page = liveWhere(mapping, Predicate.and(where.sql, after.value));
        return Option.some(yield* pageAndCount(page));
      });

    // No cursor: the total folds into the page statement.
    if (subset.cursor === undefined && subset.after === undefined) {
      const page = liveWhere(mapping, where.sql);
      if (window.limit >= 1) {
        const rows = yield* executor.query({
          text: `SELECT * FROM (SELECT COUNT(*) OVER () AS ${q(WINDOW_TOTAL_ALIAS)}, ${selected} FROM ${relation} WHERE ${page.text} ORDER BY ${order} LIMIT ${window.limit}) AS ${q(MANY_ROW_ALIAS)}`,
          params: page.params,
        });
        const total = Option.match(Arr.head(rows), {
          onNone: () => 0,
          onSome: (row) => Number(row[WINDOW_TOTAL_ALIAS] ?? 0),
        });
        const stripped = rows.map(stripWindowTotal);
        return Option.some(windowedOf(subset, where.memory, stripped, total));
      }
      // A limit < 1 returns no row to carry the total, so the count stays a
      // separate statement, run alongside the page when it can be.
      return Option.some(yield* pageAndCount(page));
    }

    if (subset.after !== undefined) return yield* evaluateKeyed();

    // With a cursor: read the cursor row first, then the page and the count.
    // `None` when the cursor names no live matching row: its window is empty,
    // as `Subset.seekWindow`'s is.
    if (subset.cursor === undefined) return Option.none();
    const at = liveWhere(mapping, Predicate.and(where.sql, Predicate.eq(window.id, subset.cursor)));
    const [cursorRow] = yield* executor.query({
      text: `SELECT ${selected} FROM ${relation} WHERE ${at.text}`,
      params: at.params,
    });
    if (cursorRow === undefined) {
      const [count] = yield* executor.query(countStatement);
      return Option.some(windowedOf(subset, where.memory, [], Number(count?.["count"] ?? 0)));
    }
    const after = keysetAfter(mapping.kinds ?? {}, window, decodeRow(subset.collection, cursorRow));
    if (Option.isNone(after)) return Option.none();
    const page = liveWhere(mapping, Predicate.and(where.sql, after.value));
    return Option.some(yield* pageAndCount(page));
  });

  // A subset's answer once its `Exists` nodes are resolved: its window pushed
  // down when it can be, else every matching row windowed in memory.
  const evaluateResolved = Effect.fnUntraced(function* (
    subset: Subset.Subset,
    mapping: TableMapping,
    where: Resolved
  ): Effect.fn.Return<Backend.CountedEntries, BackendError> {
    const window = windowOf(mapping, subset);
    if (Option.isSome(window)) {
      const windowed = yield* evaluateWindowed(subset, mapping, where, window.value);
      if (Option.isSome(windowed)) return windowed.value;
    }
    const rows = yield* executor.query(
      Sql.compileSelect({
        table: readTableOf(mapping),
        where: where.sql,
        dialect,
        ...compileOptions(mapping),
        ...Option.match(evaluationColumnsOf(mapping, where.memory, subset.orderBy), {
          onNone: () => ({}),
          onSome: (columns) => ({ columns }),
        }),
      })
    );
    return countedOf(subset, where.memory, rows);
  });

  const evaluateOne = Effect.fnUntraced(function* (
    subset: Subset.Subset
  ): Effect.fn.Return<Backend.CountedEntries, BackendError> {
    const mapping = config.tables[subset.collection];
    if (mapping === undefined) return NO_ROWS;
    const where = yield* resolveWhere(subset.where);
    return yield* evaluateResolved(subset, mapping, where);
  });

  const evaluate: Backend.Backend["evaluate"] = (_context, subset) =>
    Effect.map(evaluateOne(subset), (answer) => answer.entries);

  // A read relation's column names, for a `Columns` dialect (SQLite).
  // Looked up once per relation and kept for the backend's life: a read
  // relation whose columns change needs a new backend. An empty answer (no
  // such relation yet) is not kept.
  const columnCache = MutableHashMap.empty<string, ReadonlyArray<string>>();
  const columnsOf = (
    union: Sql.UnionRows,
    relation: string
  ): Effect.Effect<ReadonlyArray<string>, BackendError> => {
    if (P.isTagged(union, "Json")) return Effect.succeed([]);
    return Option.match(MutableHashMap.get(columnCache, relation), {
      onSome: Effect.succeed,
      onNone: () =>
        executor.query(union.columnsOf(relation)).pipe(
          Effect.map((rows) => rows.map((row) => String(row["name"]))),
          Effect.tap((columns) =>
            Effect.sync(() => {
              if (Arr.isReadonlyArrayNonEmpty(columns)) {
                MutableHashMap.set(columnCache, relation, columns);
              }
            })
          )
        ),
    });
  };

  // One subset's arm of `evaluateMany`'s statement, before its binds are numbered.
  interface ManyArm {
    readonly index: number;
    readonly subset: Subset.Subset;
    readonly mapping: TableMapping;
    readonly where: Resolved;
    /**
     * The columns the arm carries, in order, for a `Columns` dialect (the
     * relation's, narrowed to `evaluationColumnsOf` when it has some); empty
     * for `Json`.
     */
    readonly columns: ReadonlyArray<string>;
    /** The columns a `Json` arm's row carries (`evaluationColumnsOf`), or `None` for all. */
    readonly projected: Option.Option<ReadonlyArray<string>>;
    /** The window the arm orders, limits and counts itself, when it can. */
    readonly window: Option.Option<Sql.Window & { readonly limit: number }>;
  }

  // One subset's arm, or none for a collection without a mapping (which
  // `evaluate` answers with no entries). Resolves the `Exists` nodes as
  // `evaluate` does.
  const manyArm =
    (union: Sql.UnionRows) =>
    (subset: Subset.Subset, index: number): Effect.Effect<Option.Option<ManyArm>, BackendError> => {
      const mapping = config.tables[subset.collection];
      if (mapping === undefined) return Effect.succeedNone;
      return Effect.all(
        {
          where: resolveWhere(subset.where),
          columns: columnsOf(union, readTableOf(mapping)),
        },
        { concurrency: 1 }
      ).pipe(
        Effect.map(({ where, columns }) => {
          const projected = evaluationColumnsOf(mapping, where.memory, subset.orderBy);
          return Option.some({
            index,
            subset,
            mapping,
            where,
            columns: Option.match(projected, {
              onNone: () => columns,
              onSome: (needed) => columns.filter((column) => needed.includes(column)),
            }),
            projected,
            window: windowOf(mapping, subset),
          });
        })
      );
    };

  // Whether an arm runs as its own statements (`evaluateWindowed`) rather than
  // in the `UNION ALL`: a cursor needs the cursor row read first, and a zero
  // limit returns no row to carry the total on.
  const isSolo = (arm: ManyArm): boolean =>
    Option.isSome(arm.window) &&
    (arm.subset.cursor !== undefined ||
      arm.subset.after !== undefined ||
      arm.window.value.limit < 1);

  // What an arm selects after its subset index: its row as JSON, or its own
  // columns by position (`c0`, `c1`, …) padded with NULL to `width`.
  const projection = (union: Sql.UnionRows, arm: ManyArm, width: number): string => {
    const alias = q(MANY_ROW_ALIAS);
    if (P.isTagged(union, "Json")) {
      const json = Option.match(arm.projected, {
        onNone: () => union.rowJson(alias),
        onSome: (columns) =>
          union.columnsJson === undefined
            ? union.rowJson(alias)
            : union.columnsJson(alias, columns),
      });
      return `${json} AS ${q("row")}`;
    }
    return Arr.makeBy(width, (position) => {
      const column = arm.columns[position];
      const value = column === undefined ? "NULL" : `${alias}.${q(column)}`;
      return `${value} AS ${q(`c${position}`)}`;
    }).join(", ");
  };

  // One arm's SQL, its binds numbered on from `offset`. A windowed arm orders,
  // limits and counts its rows in a subquery (`COUNT(*) OVER ()` is taken
  // before the `LIMIT`, so every row carries the total); the others select
  // every matching row, with no total.
  const armStatement = (
    union: Sql.UnionRows,
    arm: ManyArm,
    width: number,
    offset: number
  ): Sql.SqlFragment => {
    const alias = q(MANY_ROW_ALIAS);
    const relation = `${q(readTableOf(arm.mapping))} AS ${alias}`;
    const columns = projection(union, arm, width);
    return Option.match(arm.window, {
      onNone: () => {
        const compiled = Sql.compileWhere(
          arm.where.sql,
          numberedFrom(offset),
          compileOptions(arm.mapping)
        );
        return {
          text: `SELECT ${arm.index} AS ${q("subset")}, CAST(NULL AS INTEGER) AS ${q("total")}, ${columns} FROM ${relation} WHERE ${compiled.text}`,
          params: compiled.params,
        };
      },
      onSome: (window) => {
        const live = liveWhere(arm.mapping, arm.where.sql, offset);
        const order = Sql.compileOrderBy(window, dialect, arm.mapping.kinds, alias);
        return {
          text: `SELECT * FROM (SELECT ${arm.index} AS ${q("subset")}, COUNT(*) OVER () AS ${q("total")}, ${columns} FROM ${relation} WHERE ${live.text} ORDER BY ${order} LIMIT ${window.limit}) AS ${q(`${MANY_ROW_ALIAS}${arm.index}`)}`,
          params: live.params,
        };
      },
    });
  };

  // A statement row back as the subset index, the total a windowed arm
  // counted, and the row `SELECT *` would give.
  const readManyRow =
    (union: Sql.UnionRows, arms: ReadonlyArray<Option.Option<ManyArm>>) => (row: SqlRow) =>
      Effect.gen(function* () {
        const { subset } = yield* decodeManyIndex(row);
        const total = Predicate.isNullish(row["total"]) ? 0 : Number(row["total"]);
        if (P.isTagged(union, "Json")) {
          const text = String(row["row"]);
          return {
            subset,
            total,
            row: yield* decodeManyJson(text),
            inexact: inexactColumns(text),
          };
        }
        const columns = Option.match(arms[subset] ?? Option.none(), {
          onNone: () => [],
          onSome: (arm) => arm.columns,
        });
        return {
          subset,
          total,
          row: R.fromEntries(columns.map((name, position) => [name, row[`c${position}`]])),
          inexact: Arr.empty<string>(),
        };
      });

  // Report once per collection and column for the backend's life that a pull
  // fell back to `evaluate` for a number JSON cannot carry exactly.
  const warnedInexact = MutableHashSet.empty<string>();
  const warnInexact = ({
    collection,
    column,
  }: {
    readonly collection: string;
    readonly column: string;
  }) =>
    Effect.suspend(() => {
      const key = `${collection}\u0000${column}`;
      if (MutableHashSet.has(warnedInexact, key)) return Effect.void;
      MutableHashSet.add(warnedInexact, key);
      return Problems.report(new InexactJsonNumber({ collection, column }));
    });

  // An arm's answer from the statement's rows for it.
  const answerOf = (
    arm: ManyArm,
    rows: ReadonlyArray<{ readonly total: number; readonly row: SqlRow }>
  ): Backend.CountedEntries =>
    Option.isSome(arm.window)
      ? windowedOf(
          arm.subset,
          arm.where.memory,
          rows.map((row) => row.row),
          rows[0]?.total ?? 0
        )
      : countedOf(
          arm.subset,
          arm.where.memory,
          rows.map((row) => row.row)
        );

  // One `UNION ALL` statement for every subset: each arm selects its
  // subset's index, a windowed arm's total, and its row (`Dialect.unionRows`:
  // its own columns by position on SQLite, JSON on PostgreSQL), since
  // mappings' columns differ per collection. The arms' `WHERE`s are the ones
  // `evaluate` compiles, numbered on from the previous arm's binds, a window
  // `evaluate` pushes down is pushed down in its arm, and the rows are
  // finished per subset exactly as `evaluate` finishes them. The arms are
  // split across as many statements as `Dialect.maxParams` and
  // `maxCompoundTerms` need, and an arm that alone binds more than
  // `maxParams` runs as `evaluate` runs it. Round trips: one statement per
  // split, plus one per `Exists` node (resolved first, as in `evaluate`),
  // plus on SQLite one column lookup per read relation the first time it is
  // read, plus `evaluate`'s statements for each windowed subset with a cursor.
  const evaluateCounted = (union: Sql.UnionRows) =>
    ((_context, subsets) =>
      Effect.gen(function* () {
        const arms = yield* Effect.forEach(subsets, manyArm(union), { concurrency: 1 });
        const joined = Arr.getSomes(arms).filter((arm) => !isSolo(arm));
        const width = Math.max(0, ...joined.map((arm) => arm.columns.length));
        // An arm that alone binds more than a statement may runs in its own
        // statements, as `evaluate` runs it.
        const oversized = new Set(
          joined
            .filter((arm) => armStatement(union, arm, width, 0).params.length > maxParams)
            .map((arm) => arm.index)
        );
        const present = joined.filter((arm) => !oversized.has(arm.index));
        const statements = Arr.reduce(present, Arr.empty<ManyStatement>(), (done, arm) => {
          const last = Arr.last(done);
          const appended = Option.flatMap(last, (current) => {
            const statement = armStatement(union, arm, width, current.params.length);
            return current.texts.length < maxCompoundTerms &&
              current.params.length + statement.params.length <= maxParams
              ? Option.some<ManyStatement>({
                  texts: [...current.texts, statement.text],
                  params: [...current.params, ...statement.params],
                })
              : Option.none();
          });
          if (Option.isSome(appended)) return [...done.slice(0, -1), appended.value];
          const statement = armStatement(union, arm, width, 0);
          return [...done, { texts: [statement.text], params: statement.params }];
        });
        const rows = (yield* Effect.forEach(
          statements,
          ({ texts, params }) => executor.query({ text: texts.join(" UNION ALL "), params }),
          { concurrency: 1 }
        )).flat();
        const read = yield* Effect.forEach(rows, readManyRow(union, arms), {
          concurrency: 1,
        });
        // JSON carries a number with more digits than a double holds (a wide
        // `bigint` or `numeric`, also inside a `jsonb` column) as one
        // `JSON.parse` rounds, and an integer past ±(2^53 − 1) as a number where
        // the driver gives text, so such a row would read back differently from
        // `evaluate`'s. Such a pull is answered by `evaluate` per subset
        // instead, with a warning naming each such column. (A `Columns` arm
        // hands the driver its values as `evaluate`'s statement does.)
        const inexact = read.flatMap((row) =>
          row.inexact.map((column) => ({
            collection: subsets[row.subset]?.collection ?? "",
            column,
          }))
        );
        if (Arr.isReadonlyArrayNonEmpty(inexact)) {
          yield* Effect.forEach(inexact, warnInexact, { concurrency: 1, discard: true });
          return yield* Effect.forEach(subsets, evaluateOne, { concurrency: 1 });
        }
        const bySubset = Arr.groupBy(read, (row) => String(row.subset));
        return yield* Effect.forEach(
          arms,
          (arm) =>
            Option.match(arm, {
              onNone: () => Effect.succeed(NO_ROWS),
              onSome: (each) =>
                isSolo(each) || oversized.has(each.index)
                  ? evaluateResolved(each.subset, each.mapping, each.where)
                  : Effect.succeed(answerOf(each, bySubset[String(each.index)] ?? [])),
            }),
          { concurrency: 1 }
        );
      })) satisfies NonNullable<Backend.Backend["evaluateCounted"]>;

  // The same statement, entries only.
  const evaluateMany = (union: Sql.UnionRows): NonNullable<Backend.Backend["evaluateMany"]> => {
    const counted = evaluateCounted(union);
    return (context, subsets) =>
      Effect.map(counted(context, subsets), (answers) => answers.map((answer) => answer.entries));
  };

  // Fetch the rows for explicit ids (shared by getRows and hint enrichment),
  // `getRows` with its mapping's read columns, hint enrichment with every
  // column, since a subscription's predicate may read any. Reads see the push
  // transaction's own writes. A tombstoned row is omitted, exactly like an id
  // no longer in the relation.
  const queryRowsById = (
    collection: string,
    ids: ReadonlyArray<string>,
    projected: boolean
  ): Effect.Effect<ReadonlyArray<SqlRow>, BackendError> => {
    const mapping = config.tables[collection];
    if (mapping === undefined || Arr.isReadonlyArrayEmpty(ids)) return Effect.succeed([]);
    return executor
      .query(
        Sql.compileSelect({
          table: readTableOf(mapping),
          where: Predicate.isIn(idOf(collection), [...ids]),
          dialect,
          kinds: mapping.kinds,
          ...Option.match(projected ? readColumnsOf(mapping) : Option.none(), {
            onNone: () => ({}),
            onSome: (columns) => ({ columns }),
          }),
        })
      )
      .pipe(
        Effect.map((rows) =>
          rows.map((row) => decodeRow(collection, row)).filter((row) => isLive(collection, row))
        )
      );
  };

  const getRows: Backend.Backend["getRows"] = (_context, collection, ids) =>
    queryRowsById(collection, ids, true).pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          id: Protocol.RowId.make(String(row[idOf(collection)])),
          version: versionFor(collection, row),
          value: projectRow(collection, row),
        }))
      )
    );

  // Current (id, value) pairs for explicit ids, for hint enrichment: every
  // column, matched against subscriptions on the server and never sent.
  const rowValuesFor = (collection: string, ids: ReadonlyArray<string>) =>
    queryRowsById(collection, ids, false).pipe(
      Effect.map((rows) =>
        rows.map((row) => ({ id: Protocol.RowId.make(String(row[idOf(collection)])), value: row }))
      )
    );

  // Attach the current row values to a handler-emitted hint (best-effort, for
  // predicate-level fan-out). The rows still present are PUTs; ids the handler
  // named but that the read no longer returns were deleted (absent from
  // `values`). A collection without a table mapping keeps the hint value-less,
  // so the server falls back to a collection-level match.
  const enrichHint = (hint: Backend.ChangeHint): Effect.Effect<Backend.ChangeHint, BackendError> =>
    config.tables[hint.collection] === undefined
      ? Effect.succeed(hint)
      : rowValuesFor(hint.collection, hint.ids).pipe(Effect.map((values) => ({ ...hint, values })));

  const readLastIds = (
    clientGroupId: string
  ): Effect.Effect<Record<string, Protocol.MutationId>, BackendError> =>
    executor
      .query({
        text: `SELECT ${q("client_id")}, ${q("last_mutation_id")} FROM ${q(mutationsTable)} WHERE ${q("client_group_id")} = ${ph(1)}`,
        params: [clientGroupId],
      })
      .pipe(
        Effect.map((rows) =>
          R.fromEntries(
            rows.map(
              (row) =>
                [
                  String(row.client_id),
                  Protocol.MutationId.make(Number(row.last_mutation_id)),
                ] as const
            )
          )
        )
      );

  // A failure a retry can fix (a serialization conflict) is no missing column.
  const ledgerColumnsError = (cause: BackendError): BackendError =>
    isSqlError(cause.cause) && cause.cause.isRetryable
      ? cause
      : new BackendError({
          message:
            `The mutation ledger "${mutationsTable}" could not be used with its "rejections" and "owner" columns. ` +
            `If one is missing, run \`SqlBackend.ledgerMigrations\`, or \`ALTER TABLE ${mutationsTable} ADD COLUMN rejections TEXT\` ` +
            `or \`ALTER TABLE ${mutationsTable} ADD COLUMN owner TEXT\` for the one that is ` +
            `(the sql README's "Ledger without the \`rejections\` or \`owner\` column" section).`,
          cause,
        });

  // The group's ledger rows with their rejection memory. Every push reads
  // it, so a ledger without the `rejections` column fails here, on the first
  // push after an upgrade, naming the migration instead of failing silently.
  // With a `clientId`, only that client's row.
  const readLedger = (
    clientGroupId: string,
    clientId?: string
  ): Effect.Effect<ReadonlyMap<string, LedgerRow>, BackendError> =>
    executor
      .query({
        text:
          `SELECT ${q("client_id")}, ${q("last_mutation_id")}, ${q("rejections")} FROM ${q(mutationsTable)} WHERE ${q("client_group_id")} = ${ph(1)}` +
          (clientId === undefined ? "" : ` AND ${q("client_id")} = ${ph(2)}`),
        params: clientId === undefined ? [clientGroupId] : [clientGroupId, clientId],
      })
      .pipe(
        Effect.mapError(ledgerColumnsError),
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            (row) =>
              decodeRejections(row.rejections, mutationsTable).pipe(
                Effect.map(
                  (rejections) =>
                    [
                      String(row.client_id),
                      { last: Number(row.last_mutation_id), rejections },
                    ] as const
                )
              ),
            { concurrency: 1 }
          )
        ),
        Effect.map((entries) => new Map(entries))
      );

  // Replace one client's remembered rejections (`null` when the set is empty).
  const writeRejections = (
    clientGroupId: string,
    clientId: string,
    rejections: ReadonlyMap<Protocol.MutationId, string>
  ) =>
    executor.run({
      text: `UPDATE ${q(mutationsTable)} SET ${q("rejections")} = ${ph(1)} WHERE ${q("client_group_id")} = ${ph(2)} AND ${q("client_id")} = ${ph(3)}`,
      params: [encodeRejections(rejections), clientGroupId, clientId],
    });

  // A pushed client's row in the batch, added at 0 when the push read none.
  const heldRow = (batch: SqlBatch, clientId: string): HeldRow => {
    const held = batch.ledger.get(clientId);
    if (held !== undefined) return held;
    const fresh: HeldRow = { last: 0, rejections: new Map() };
    batch.ledger.set(clientId, fresh);
    return fresh;
  };

  // Remember a permanent rejection of a claimed mutation. In a transaction it is
  // held in the batch and written with the push's others at the end: the claim it
  // goes with commits no sooner. Without one it is written now, before the bump,
  // so a copy that sees the id as covered also sees its rejection.
  const recordRejection = Effect.fnUntraced(function* (
    batch: SqlBatch,
    clientId: string,
    mutationId: Protocol.MutationId,
    reason: string
  ) {
    const { clientGroupId } = batch.context;
    if (transactional) {
      heldRow(batch, clientId).rejections.set(mutationId, reason);
      batch.unwritten.add(clientId);
      return;
    }
    const row = (yield* readLedger(clientGroupId, clientId)).get(clientId);
    const rejections = new Map(row?.rejections ?? []);
    rejections.set(mutationId, reason);
    yield* writeRejections(clientGroupId, clientId, RejectionMemory.newest(rejections));
  });

  // Write the rejections a transaction's push recorded, one statement per client.
  const writeRecorded = (batch: SqlBatch) =>
    Effect.forEach(
      batch.unwritten,
      (clientId) =>
        writeRejections(
          batch.context.clientGroupId,
          clientId,
          RejectionMemory.newest(heldRow(batch, clientId).rejections)
        ),
      { concurrency: 1, discard: true }
    );

  // Start a push: read the ledger rows of the clients it names, and forget the
  // rejections it has moved past, those below each client's lowest id in the push
  // (as MemoryBackend).
  const beginBatch = Effect.fnUntraced(function* (
    context: Backend.SyncContext,
    floors: ReadonlyMap<string, number>
  ): Effect.fn.Return<SqlBatch, BackendError> {
    const batch: SqlBatch = {
      context,
      savepoints: { next: 0 },
      ledger: new Map(),
      unwritten: new Set(),
    };
    if (floors.size === 0) return batch;
    const stored = yield* readLedger(context.clientGroupId);
    yield* Effect.forEach(
      floors,
      ([clientId, floor]) =>
        Effect.gen(function* () {
          const row = stored.get(clientId);
          if (row === undefined) return;
          const kept = new Map([...row.rejections].filter(([mutationId]) => mutationId >= floor));
          batch.ledger.set(clientId, { last: row.last, rejections: kept });
          if (kept.size !== row.rejections.size) {
            yield* writeRejections(context.clientGroupId, clientId, kept);
          }
        }),
      { concurrency: 1, discard: true }
    );
    return batch;
  });

  // Create the client's ledger row at 0 when it has none, and record `principal`
  // as its owner unless it has one: one statement, so two principals racing for a
  // new client agree on the owner (on PostgreSQL the insert waits for the other
  // transaction to commit or roll back first). The claim below then finds
  // exactly one row.
  const bindOwner = (
    clientGroupId: string,
    clientId: string,
    principal: Option.Option<string>
  ): Effect.Effect<Option.Option<string>, BackendError> =>
    executor
      .query({
        text:
          `INSERT INTO ${q(mutationsTable)} (${q("client_group_id")}, ${q("client_id")}, ${q("last_mutation_id")}, ${q("owner")}) ` +
          `VALUES (${ph(1)}, ${ph(2)}, 0, ${ph(3)}) ` +
          `ON CONFLICT (${q("client_group_id")}, ${q("client_id")}) DO UPDATE SET ${q("owner")} = ` +
          `COALESCE(${q(mutationsTable)}.${q("owner")}, excluded.${q("owner")}) RETURNING ${q("owner")}`,
        params: [clientGroupId, clientId, Option.getOrNull(principal)],
      })
      .pipe(
        Effect.mapError(ledgerColumnsError),
        Effect.map((rows) => Option.filter(Option.fromNullishOr(rows[0]?.owner), P.isString))
      );

  // The claim: one conditional UPDATE from `mutationId - 1` to `mutationId`. The
  // database evaluates the WHERE against the latest committed row, so two calls
  // racing for one mutation cannot both match (READ COMMITTED re-checks the
  // WHERE once a concurrent writer commits). RETURNING says whether this call
  // moved the row. Only the claim decides; no read is trusted to decide it.
  const claimLedger = (
    clientGroupId: string,
    clientId: string,
    mutationId: number
  ): Effect.Effect<boolean, BackendError> =>
    executor
      .query({
        text:
          `UPDATE ${q(mutationsTable)} SET ${q("last_mutation_id")} = ${ph(1)} ` +
          `WHERE ${q("client_group_id")} = ${ph(2)} AND ${q("client_id")} = ${ph(3)} ` +
          `AND ${q("last_mutation_id")} = ${ph(4)} RETURNING ${q("last_mutation_id")}`,
        params: [mutationId, clientGroupId, clientId, mutationId - 1],
      })
      .pipe(Effect.map((rows) => Arr.isReadonlyArrayNonEmpty(rows)));

  // A unit for an opened mutation, with the next savepoint name of the push.
  const unitOf = (batch: SqlBatch, mutation: Mutation, staleRejection: boolean): SqlUnit => {
    const savepoint = q(`legation_sp_${batch.savepoints.next}`);
    batch.savepoints.next += 1;
    return { batch, context: batch.context, mutation, savepoint, staleRejection };
  };

  // Open `mutationId` claim-first: claim it before its handler runs. A won claim
  // opens the unit. A zero-row claim reports the client's watermark, which only
  // ever rises, with the rejection remembered for the id, if there is one:
  // `Backend.transaction` classifies it as a replay or a gap. Both come from the
  // batch, unless its row says the claim should have been won: then the ledger is
  // read again.
  const openClaimFirst = Effect.fnUntraced(function* (
    batch: SqlBatch,
    mutation: Mutation
  ): Effect.fn.Return<Backend.Opened<SqlUnit>, BackendError> {
    const { clientGroupId } = batch.context;
    const { clientId, mutationId } = mutation;
    if (yield* claimLedger(clientGroupId, clientId, mutationId)) {
      heldRow(batch, clientId).last = mutationId;
      return { _tag: "Opened", unit: unitOf(batch, mutation, false) };
    }
    const held = batch.ledger.get(clientId);
    const row =
      held === undefined || held.last === mutationId - 1
        ? (yield* readLedger(clientGroupId, clientId)).get(clientId)
        : held;
    return {
      _tag: "Watermark",
      lastMutationId: row?.last ?? 0,
      rejection: Option.fromUndefinedOr(row?.rejections.get(mutation.mutationId)),
    };
  });

  // Open `mutationId` handler-then-bump (executors without transactions, D1):
  // the ledger is read and nothing is claimed, so a crash cannot leave an id
  // claimed and unapplied. The bump comes at commit, after the handler.
  const openBumpAfter = (
    batch: SqlBatch,
    mutation: Mutation
  ): Effect.Effect<Backend.Opened<SqlUnit>, BackendError> =>
    readLedger(batch.context.clientGroupId, mutation.clientId).pipe(
      Effect.map((ledger): Backend.Opened<SqlUnit> => {
        const row = ledger.get(mutation.clientId);
        const last = row?.last ?? 0;
        return mutation.mutationId === last + 1
          ? {
              _tag: "Opened",
              unit: unitOf(batch, mutation, row?.rejections.has(mutation.mutationId) === true),
            }
          : {
              _tag: "Watermark",
              lastMutationId: last,
              rejection: Option.fromUndefinedOr(row?.rejections.get(mutation.mutationId)),
            };
      })
    );

  // The bump of the handler-then-bump order (executors without transactions).
  // It runs after the handler's writes, and it takes the larger of the stored and
  // the new id, so a call that parked before a later bump cannot move the
  // watermark back when it finishes. It is not atomic with those writes.
  const bumpLastId = (clientGroupId: string, clientId: string, mutationId: number) =>
    executor.run({
      text:
        `INSERT INTO ${q(mutationsTable)} (${q("client_group_id")}, ${q("client_id")}, ${q("last_mutation_id")}) ` +
        `VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}) ` +
        // `excluded.` instead of re-binding ph(3): with `?` placeholders a
        // reused index renders an extra placeholder with no matching param
        // (found by the commerce example's contract run over node:sqlite).
        // The stored row's column is qualified with the table name: PostgreSQL
        // reads an unqualified name here as ambiguous with `excluded`.
        `ON CONFLICT (${q("client_group_id")}, ${q("client_id")}) DO UPDATE SET ${q("last_mutation_id")} = ` +
        dialect.greatest(
          `${q(mutationsTable)}.${q("last_mutation_id")}`,
          `excluded.${q("last_mutation_id")}`
        ),
      params: [clientGroupId, clientId, mutationId],
    });

  // Give a claim back after its handler failed transiently. A transaction rolls
  // the claim back with the handler's effects. An executor without transactions
  // (D1, see D1Executor) keeps it, so this restores the id and the client's
  // retry applies the mutation again. Best effort: the handler's error is what
  // the caller sees, and inside a failed PostgreSQL transaction this statement
  // is refused and ignored, the rollback doing the work instead.
  const releaseClaim = (clientGroupId: string, clientId: string, mutationId: number) =>
    executor
      .run({
        text:
          `UPDATE ${q(mutationsTable)} SET ${q("last_mutation_id")} = ${ph(1)} ` +
          `WHERE ${q("client_group_id")} = ${ph(2)} AND ${q("client_id")} = ${ph(3)} ` +
          `AND ${q("last_mutation_id")} = ${ph(4)}`,
        params: [mutationId - 1, clientGroupId, clientId, mutationId],
      })
      .pipe(Effect.ignore);

  // A savepoint statement, sent only to an executor with transactions. Without
  // one (D1) there is no transaction to nest in: a bare SAVEPOINT would open one
  // the backend doesn't control, or be refused, so a rejected mutation's writes
  // stay committed instead.
  const savepointStatement = (text: string): Effect.Effect<void, BackendError> =>
    transactional ? executor.run({ text, params: [] }) : Effect.void;

  // Run one mutation's handler inside a savepoint (with transactions), so a
  // permanent rejection drops its writes (at commit) while the id's ledger write
  // (the claim, or the bump after it) stays. A transient BackendError propagates
  // and aborts the batch.
  const runHandler = Effect.fnUntraced(function* (
    unit: SqlUnit,
    handler: SqlHandler,
    mutation: Mutation
  ): Effect.fn.Return<ReadonlyArray<Backend.ChangeHint>, BackendError | MutationRejected> {
    const definition = config.mutators.get(mutation.mutator);
    if (definition === undefined) return yield* UnknownMutator.make(mutation.mutator);
    const args = yield* decodeArgs(definition, mutation.args, mutation.mutator);
    yield* savepointStatement(`SAVEPOINT ${unit.savepoint}`);
    return yield* handler(args, executor, unit.context);
  });

  // Commit one mutation's outcome with its ledger write. An applied mutation
  // keeps its savepoint's writes; a rejected one rolls them back (with
  // transactions; without them its writes stay), and its
  // rejection is remembered (`recordRejection`). Without transactions the bump comes last and takes
  // the larger id (`bumpLastId`); it is not atomic with the handler's writes.
  const commitOutcome = Effect.fnUntraced(function* (
    unit: SqlUnit,
    outcome: Backend.Outcome<ReadonlyArray<Backend.ChangeHint>>
  ): Effect.fn.Return<Backend.Commit, BackendError> {
    const { clientGroupId } = unit.context;
    const { clientId, mutationId } = unit.mutation;
    if (P.isTagged(outcome, "Rejected")) {
      yield* savepointStatement(`ROLLBACK TO SAVEPOINT ${unit.savepoint}`);
      yield* savepointStatement(`RELEASE SAVEPOINT ${unit.savepoint}`);
      yield* recordRejection(unit.batch, clientId, mutationId, outcome.reason);
    } else {
      yield* savepointStatement(`RELEASE SAVEPOINT ${unit.savepoint}`);
      if (!transactional && unit.staleRejection) {
        // An earlier copy was rejected and recorded it, but its bump failed, so
        // the id was never acknowledged and this copy applies it. The stale
        // rejection goes before the bump: a bump that then fails leaves the id
        // unacknowledged with no rejection to report, and a replay after the
        // bump must not report one for an applied mutation.
        const row = (yield* readLedger(clientGroupId, clientId)).get(clientId);
        const rejections = new Map(row?.rejections ?? []);
        rejections.delete(mutationId);
        yield* writeRejections(clientGroupId, clientId, rejections);
      }
    }
    if (!transactional) yield* bumpLastId(clientGroupId, clientId, mutationId);
    return { _tag: "Committed" } as const;
  });

  // The transaction's isolation, set before any read so every read in it sees
  // the snapshot SERIALIZABLE gives. An executor without transactions has
  // nothing to isolate, and SQLite has no such statement (its writers serialise).
  const serializable = transactional ? dialect.serializable : undefined;
  const serializableTransaction = executor.serializableTransaction;

  // The whole push is one executor transaction at SERIALIZABLE where the dialect
  // has it (and the executor has transactions): begun at that level by the
  // executor when it can, otherwise with the dialect's statement first.
  const atomically = <A>(
    _context: Backend.SyncContext,
    effect: Effect.Effect<A, BackendError>
  ): Effect.Effect<A, BackendError> => {
    if (serializable === undefined) return executor.transaction(effect);
    if (serializableTransaction !== undefined) return serializableTransaction(effect);
    return executor.transaction(
      executor.run({ text: serializable, params: [] }).pipe(
        // PostgreSQL refuses this statement inside a subtransaction (a nested
        // transaction, which the executor runs as a savepoint) or after another
        // statement. A refusal fails the batch: the batch must never run at READ
        // COMMITTED without saying so. The client retries it.
        Effect.mapError(
          (cause) =>
            new BackendError({
              message:
                "SERIALIZABLE isolation could not be set for this mutation batch. On PostgreSQL the " +
                "executor's transaction must be top-level, with this statement first: SET TRANSACTION " +
                "fails inside a nested transaction (a savepoint) or after another statement.",
              cause,
            })
        ),
        Effect.andThen(effect)
      )
    );
  };

  // `Backend.transaction` owns the ledger rules: order, replay and gap
  // classification, the bump with each outcome, and reporting. This store
  // supplies the claim (or the read, on D1), the savepoint, and the commit.
  const applyMutations = Backend.transaction<
    SqlHandler,
    SqlBatch,
    SqlUnit,
    ReadonlyArray<Backend.ChangeHint>
  >({
    handlers: config.handlers,
    // Always the executor's transaction: an executor without
    // transactions (D1) defines what its `transaction` does.
    atomically,
    // The database isolates a batch (or, on D1, nothing does): a commit never
    // reports a conflict, so a handler runs once per opened unit.
    maxAttempts: 1,
    bind: (context, clientId, principal) => bindOwner(context.clientGroupId, clientId, principal),
    // The rejections this push has moved past are forgotten first.
    begin: beginBatch,
    open: transactional ? openClaimFirst : openBumpAfter,
    run: runHandler,
    commit: commitOutcome,
    // A transaction rolls a claim back with the handler's effects; this gives it
    // back as well (best effort). Without transactions nothing was claimed.
    release: transactional
      ? (unit) =>
          releaseClaim(unit.context.clientGroupId, unit.mutation.clientId, unit.mutation.mutationId)
      : () => Effect.void,
    // Enrich once, after all writes, so the reads see the final tx state
    // (a row a later mutation deleted is correctly absent from `values`).
    finish: (batch, applied) =>
      Effect.all(
        {
          recorded: writeRecorded(batch),
          lastMutationIds: readLastIds(batch.context.clientGroupId),
          hints: Effect.forEach(applied.flat(), enrichHint, { concurrency: 1 }),
          logged:
            changeLog === undefined
              ? Effect.void
              : changeLog.record(Arr.map(applied.flat(), (hint) => hint.collection)),
        },
        { concurrency: 1 }
      ).pipe(Effect.map(({ lastMutationIds, hints }) => ({ lastMutationIds, hints }))),
  });

  // The group's remembered rejections, from every client's ledger row. A pull
  // reports the ones its watermark covers.
  // The group's watermark and remembered rejections, from one ledger read.
  const readGroupLedger = (clientGroupId: string): Effect.Effect<Backend.Ledger, BackendError> =>
    readLedger(clientGroupId).pipe(
      Effect.map((ledger) => ({
        lastMutationIds: R.fromEntries(
          [...ledger].map(
            ([clientId, row]) => [clientId, Protocol.MutationId.make(row.last)] as const
          )
        ),
        rejections: [...ledger].flatMap(([clientId, row]) =>
          [...row.rejections].map(([mutationId, reason]) => ({ clientId, mutationId, reason }))
        ),
      }))
    );

  return Backend.Backend.of({
    applyMutations,
    lastMutationIds: (context) => readLastIds(context.clientGroupId),
    rejections: (context) =>
      readGroupLedger(context.clientGroupId).pipe(Effect.map((ledger) => ledger.rejections)),
    // One ledger statement for both, so a pull's tail is one round trip.
    ledger: (context) => readGroupLedger(context.clientGroupId),
    evaluate,
    evaluateMany: dialect.unionRows === undefined ? undefined : evaluateMany(dialect.unionRows),
    // Without a batched statement, each subset is its own (as `evaluate`).
    evaluateCounted:
      dialect.unionRows === undefined
        ? (_context, subsets) => Effect.forEach(subsets, evaluateOne, { concurrency: 1 })
        : evaluateCounted(dialect.unionRows),
    getRows,
    ...Defined.fields({ changeLog: changeLog?.changeLog }),
  });
};

/** Ledger migration 1: create the table, with the `rejections` column, unless it exists. */
const createLedger = Effect.fn("legation/SqlBackend.createLedger")(function* (name: string) {
  const sql = yield* SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS ${sql(name)} (
  client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
  rejections TEXT, owner TEXT,
  PRIMARY KEY (client_group_id, client_id)
)`;
});

/** Ledger migrations 2 and 4: add a nullable text column to a ledger created without it. */
const addColumn = Effect.fn("legation/SqlBackend.addColumn")(function* (
  name: string,
  column: "rejections" | "owner"
) {
  const sql = yield* SqlClient;
  const add = Effect.asVoid(sql`ALTER TABLE ${sql(name)} ADD COLUMN ${sql(column)} TEXT`);
  const whenMissing = (check: Effect.Effect<ReadonlyArray<unknown>, SqlError>) =>
    Effect.flatMap(check, (rows) => (Arr.isReadonlyArrayNonEmpty(rows) ? Effect.void : add));
  yield* sql.onDialectOrElse({
    pg: () =>
      Effect.asVoid(sql`ALTER TABLE ${sql(name)} ADD COLUMN IF NOT EXISTS ${sql(column)} TEXT`),
    sqlite: () => whenMissing(sql`SELECT 1 FROM pragma_table_info(${name}) WHERE name = ${column}`),
    orElse: () =>
      whenMissing(
        sql`SELECT 1 FROM information_schema.columns WHERE table_name = ${name} AND column_name = ${column}`
      ),
  });
});

/**
 * Change log migration: the table `SqlBackendConfig.changeLog` bumps, with its epoch row (a random
 * number, under the reserved collection `""`), so a recreated table answers no older position.
 */
const createChangeLog = Effect.fn("legation/SqlBackend.createChangeLog")(function* (name: string) {
  const sql = yield* SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS ${sql(name)} (
  collection TEXT NOT NULL PRIMARY KEY, version BIGINT NOT NULL
)`;
  const epoch = yield* Random.nextIntBetween(1, Number.MAX_SAFE_INTEGER);
  yield* sql`INSERT INTO ${sql(name)} (collection, version) VALUES (${ChangeLogTable.epochKey}, ${epoch}) ON CONFLICT (collection) DO NOTHING`;
});

/**
 * The mutation ledger's schema as `effect/sql` migrations: a loader for
 * `Migrator.make`, run on the same database as the backend. Step 1 creates the
 * ledger (`CREATE TABLE IF NOT EXISTS`, with the `rejections` column) and step 2
 * adds `rejections` only when it is missing, so a ledger created by hand from
 * the sql README, with or without that column, adopts the migrations cleanly.
 * The client's own dialect quotes the table and picks the column check
 * (PostgreSQL's `ADD COLUMN IF NOT EXISTS`, SQLite's `pragma_table_info`,
 * `information_schema` elsewhere). Give the run its own migrations `table`, so
 * the ids don't collide with the app's:
 *
 * ```ts
 * yield* Migrator.make({})({
 *   loader: SqlBackend.ledgerMigrations(),
 *   table: "legation_migrations",
 * });
 * ```
 *
 * Step 4 adds the `owner` column the same way. With `changeLogTable`, steps 3 and 5 create the
 * change log `SqlBackendConfig.changeLog` keeps: both do the same, so a run that already passed
 * step 3 without it still creates it when you add the option.
 *
 * D1 has no transactions for the migrator to run in: create its ledger from the
 * README's DDL.
 */
export const ledgerMigrations = (
  options: {
    /** The ledger table; the backend's `mutationsTable`. Defaults to `"sync_mutations"`. */
    readonly mutationsTable?: string;
    /** The change log table, `SqlBackendConfig.changeLog`'s `table` (`"legation_change_log"` by default). Unset, no change log is created. */
    readonly changeLogTable?: string;
  } = {}
): Migrator.Loader => {
  const name = options.mutationsTable ?? "sync_mutations";
  const { changeLogTable } = options;
  const ledger = {
    "1_create_ledger": createLedger(name),
    "2_add_rejections": addColumn(name, "rejections"),
    "4_add_owner": addColumn(name, "owner"),
  };
  // The migrator skips every id below the last one it ran, so the change log comes again
  // after each later step.
  return Migrator.fromRecord(
    changeLogTable === undefined
      ? ledger
      : {
          ...ledger,
          "3_create_change_log": createChangeLog(changeLogTable),
          "5_create_change_log": createChangeLog(changeLogTable),
        }
  );
};
