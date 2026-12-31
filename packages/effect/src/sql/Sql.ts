/**
 * Sql
 *
 * Translate a `Subset`'s predicate into a parameterised SQL `WHERE` clause.
 * The translation is pure and dialect-aware (placeholder, identifier quoting,
 * collation name, boolean encoding), and it is **exact**: every node compiles
 * to a SQL boolean expression whose three-valued result on a row equals
 * `Predicate.evaluate` on that row (ADR-0028 §6), so the `WHERE` returns
 * precisely the rows the JS evaluator returns `Some(true)` for — on Postgres
 * (normative) and on SQLite alike. The differential harness
 * (`__tests__/differential.test.ts`) proves it against a real
 * Postgres and SQLite over the generated corpus, set and per-row verdict
 * both. The `SqlBackend` still finalises order/limit/cursor locally with
 * `Subset.apply`; that is redundancy, not correction. A window it pushes
 * down (`compileSelect`'s `window`) runs `Subset.comparator`'s order in the
 * statement ({@link compileOrderBy}).
 *
 * Predicate → SQL:
 * - `True` → `1 = 1`
 * - `Compare` → `col <op> ?`; a `null` literal binds as `NULL`, so the
 *   comparison is unknown for every row — exactly `Predicate.evaluate`
 *   (ADR-0028 §5). `IS NULL` is the `IsNull` node, which
 *   `Predicate.eq(f, null)` desugars to.
 * - `In` → `col IN (?, ?, …)` (empty set → `1 = 0`)
 * - `NotIn` → `col NOT IN (?, ?, …)` (empty set → `1 = 1`)
 * - `IsNull` → `col IS NULL` / `col IS NOT NULL`
 * - `And` / `Or` → parenthesised joins (empty And → `1 = 1`, empty Or → `1 = 0`)
 * - `Not` → `NOT (…)`
 * - `Exists` → `localField IN (SELECT foreignField FROM collection WHERE
 *   foreignField IS NOT NULL AND …)`, with the collection name as the table.
 *   It honours no mapping (table, read relation, tombstone): `SqlBackend`
 *   resolves every `Exists`, nested ones included, through its mappings
 *   before compiling, so it never emits this arm.
 *
 * **Literal kinds (`kinds` option).** `compileWhere` and `compileSelect`
 * accept a field → `Predicate.LiteralKind` map (`text`, `integer`, `double`,
 * `boolean`, `instant`), the per-attribute declaration of ADR-0028 §4. It
 * drives two things:
 *
 * - **The collation clause.** A `Compare`, `In` or `NotIn` on a field
 *   declared `text` carries an explicit code-point collation on the column
 *   side — `"col" COLLATE "C"` on Postgres, `"col" COLLATE BINARY` on
 *   SQLite — so text orders by code point even where the column's own
 *   collation is not `"C"`. The clause is emitted for a declared `text`
 *   field only, never inferred from a string literal: a string may be bound
 *   against a `uuid`, `date`, enum or `timestamptz` column, none of which
 *   accepts a collation, and an `instant` compares chronologically without
 *   one. A field without a declaration compiles to a plain comparison and
 *   orders by the column's own collation — hence the schema rule, which
 *   stands regardless: filterable and sortable text columns are declared
 *   `COLLATE "C"` (Postgres) or left at `BINARY` (SQLite). Nothing checks
 *   DDL.
 * - **Typed binds (rule (d)).** A literal of the declared kind's JS type
 *   binds as that type: strings for `text` and `instant`, numbers for
 *   `integer` and `double` (SQLite stores an integral number as INTEGER and
 *   the rest as REAL; a Postgres driver sends text the server infers against
 *   the column), and booleans as the dialect stores them (Postgres
 *   `true`/`false`, SQLite `1`/`0`). A literal of another JS type is a
 *   cross-type comparison, which the grammar cannot express and the sync
 *   tier rejects; the compiler gives it `Predicate.evaluate`'s verdict —
 *   unknown — by binding `NULL` in its place, so SQLite's affinity coercion
 *   (`1 = '1'`) never sees the raw literal. In an `In`/`NotIn` list such
 *   literals are dropped (a mismatch can match nothing), and a non-empty
 *   list left with no literal binds one `NULL`, which is unknown.
 *
 * Without a declaration a literal binds as its JS type (booleans still per
 * dialect) and nothing collates. The inner `where` of an `Exists` names the
 * foreign collection's fields, so it takes that collection's entry in
 * `foreignKinds` (collection → kinds); `SqlBackend` passes every mapping's
 * kinds through.
 */

import type { Predicate as RowPredicate } from "../index.js";
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** A SQL fragment plus its ordered bind parameters. */
export interface SqlFragment {
  readonly text: string;
  readonly params: ReadonlyArray<unknown>;
}

/** Placeholder, identifier-quoting, collation and boolean rules for a SQL dialect. */
export interface Dialect {
  /** Bind placeholder for the 1-based parameter index. */
  readonly placeholder: (index: number) => string;
  /** Quote a column/table identifier. */
  readonly quote: (identifier: string) => string;
  /** The code-point collation name, emitted as `COLLATE <name>` after a declared-text operand. */
  readonly textCollation: string;
  /** How a boolean literal binds (Postgres has booleans; SQLite stores `0`/`1`). */
  readonly boolean: (value: boolean) => boolean | number;
  /** The larger of two SQL expressions: `MAX` on SQLite, `GREATEST` on PostgreSQL. */
  readonly greatest: (left: string, right: string) => string;
  /**
   * The statement that makes the transaction it runs in SERIALIZABLE, run first
   * in each `applyMutations` transaction. Its presence asks for SERIALIZABLE: an
   * executor with `serializableTransaction` (`PgExecutor`) starts the transaction
   * at that level instead and does not run it. It must be the transaction's first
   * statement in a top-level transaction: a nested one refuses it, and the batch
   * then fails. Absent on a dialect whose writers already serialise (SQLite takes
   * its write lock with `BEGIN IMMEDIATE`); a hand-written dialect without it gets
   * no isolation statement, so its executor must provide the isolation itself.
   */
  readonly serializable?: string | undefined;
  /**
   * How each arm of `SqlBackend.evaluateMany`'s one `UNION ALL` statement
   * carries its row, since mappings' columns differ per collection.
   * Absent on a hand-written dialect, `evaluateMany` is too, and a pull
   * evaluates its subsets one statement each. See {@link UnionRows}.
   */
  readonly unionRows?: UnionRows | undefined;
  /**
   * Whether the dialect takes `NULLS FIRST` / `NULLS LAST`, `IS NOT TRUE` and
   * `COUNT(*) OVER ()`, so `SqlBackend` can run a windowed subset's order,
   * limit and total in the statement rather than reading every matching row.
   * Absent on a hand-written dialect, every subset is read whole and windowed
   * in memory.
   */
  readonly pushesWindow?: boolean;
  /**
   * The most bind parameters one statement may carry. `SqlBackend` splits a
   * pull's `UNION ALL` into as many statements as this needs, and keeps a
   * resolved `Exists` whose matching values would take more than a quarter of
   * it as a subquery instead of a list of literals. Absent, a statement binds
   * any number.
   */
  readonly maxParams?: number | undefined;
  /**
   * The most `SELECT`s one compound statement (`UNION ALL`) may join.
   * `SqlBackend` splits a pull's statement to stay within it. Absent, any
   * number.
   */
  readonly maxCompoundTerms?: number | undefined;
  /**
   * How to bind a long `In` / `NotIn` list as one parameter. A list's length can
   * be other users' doing (the ids of the rows a view shows), so on a dialect
   * with a low `maxParams` a list bound value by value would fail the pull of
   * whoever reads them. Absent, every value is a parameter.
   */
  readonly jsonList?: JsonList | undefined;
}

/** A dialect's list bound as one JSON array (`Dialect.jsonList`). */
export interface JsonList {
  /** The longest list still bound value by value. */
  readonly over: number;
  /** The subquery that yields the values of the JSON array bound at `placeholder`. */
  readonly values: (placeholder: string) => string;
}

/**
 * Where an `Exists` kept as a subquery reads its collection: the relation
 * mapped for it and the tombstone that hides a soft-deleted row
 * ({@link CompileOptions.relations}).
 */
export interface ExistsRelation {
  readonly table: string;
  readonly tombstone?: RowPredicate.Predicate | undefined;
}

/**
 * How a `UNION ALL` arm carries a row whose columns differ from the other
 * arms' (`Dialect.unionRows`):
 *
 * - `Columns`: the relation's own columns by position, padded with `NULL` to
 *   the widest arm. Only for a database whose `UNION ALL` columns take any
 *   type per row (SQLite): each value then reaches the driver as `SELECT *`
 *   would give it. `columnsOf` lists a relation's columns, one row per column
 *   with its name in a `name` column.
 * - `Json`: one column of JSON text, `rowJson(alias)` for the row aliased
 *   `alias` (PostgreSQL's `row_to_json`). JSON carries text, booleans, `NULL`
 *   and numbers that fit a double as the driver does; other column types reach
 *   the backend as JSON gives them. `columnsJson(alias, columns)`, when given,
 *   is the same object with only the named columns (PostgreSQL's
 *   `json_build_object`), for an arm that needs no others.
 */
export type UnionRows =
  | {
      readonly _tag: "Columns";
      readonly columnsOf: (relation: string) => SqlFragment;
    }
  | {
      readonly _tag: "Json";
      readonly rowJson: (alias: string) => string;
      readonly columnsJson?:
        | ((alias: string, columns: ReadonlyArray<string>) => string)
        | undefined;
    };

/** Field → literal kind, for the collation clause and typed binds. */
export type Kinds = Readonly<Record<string, RowPredicate.LiteralKind>>;

/** Options shared by {@link compileWhere} and {@link compileSelect}. */
export interface CompileOptions {
  /** Declared literal kinds of the predicate's own fields (see the module doc). */
  readonly kinds?: Kinds | undefined;
  /** Declared kinds of other collections' fields, keyed by collection, for the inner `where` of an `Exists`. */
  readonly foreignKinds?: Readonly<Record<string, Kinds>> | undefined;
  /**
   * The relation and tombstone of each collection an `Exists` subquery reads,
   * keyed by collection. A collection without an entry is read from the table
   * named after it, with no tombstone.
   */
  readonly relations?: Readonly<Record<string, ExistsRelation>> | undefined;
}

const quoteDouble = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`;

/**
 * SQLite: `?` placeholders, `COLLATE BINARY`, booleans as `0`/`1`, a `UNION
 * ALL` arm's row as its own columns by position (`pragma_table_xinfo`), and
 * SQLite's default limits: 32,766 bind parameters and 500 compound terms.
 */
export const sqlite: Dialect = {
  placeholder: () => "?",
  quote: quoteDouble,
  textCollation: "BINARY",
  boolean: (value) => (value ? 1 : 0),
  greatest: (left, right) => `MAX(${left}, ${right})`,
  pushesWindow: true,
  maxParams: 32_766,
  maxCompoundTerms: 500,
  unionRows: {
    _tag: "Columns",
    // `table_info` leaves generated columns out; `hidden = 1` is a virtual table's hidden column.
    columnsOf: (relation) => ({
      text: `SELECT name FROM pragma_table_xinfo(?) WHERE hidden <> 1`,
      params: [relation],
    }),
  },
};

const postgresRowJson = (alias: string): string => `row_to_json(${alias})::text`;

/**
 * PostgreSQL: `$1`, `$2`, … placeholders, `COLLATE "C"`, native booleans,
 * SERIALIZABLE transactions, a `UNION ALL` arm's row as JSON (`row_to_json`).
 */
export const postgres: Dialect = {
  placeholder: (index) => `$${index}`,
  quote: quoteDouble,
  textCollation: `"C"`,
  boolean: (value) => value,
  greatest: (left, right) => `GREATEST(${left}, ${right})`,
  serializable: "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
  pushesWindow: true,
  unionRows: {
    _tag: "Json",
    rowJson: postgresRowJson,
    // A function takes at most 100 arguments, so a wider row is read whole.
    columnsJson: (alias, columns) =>
      columns.length > 50
        ? postgresRowJson(alias)
        : `json_build_object(${columns
            .map((column) => `'${column.replace(/'/g, "''")}', ${alias}.${quoteDouble(column)}`)
            .join(", ")})::text`,
  },
  maxParams: 65_535,
};

/**
 * Cloudflare D1 and Durable Object SQLite storage: {@link sqlite} with their
 * limit of 100 bind parameters per statement, and so a list of more than 10
 * values bound as one JSON array.
 */
export const d1: Dialect = {
  ...sqlite,
  maxParams: 100,
  jsonList: {
    over: 10,
    values: (placeholder) => `SELECT value FROM json_each(${placeholder})`,
  },
};

const comparators: Record<RowPredicate.Comparison, string> = {
  eq: "=",
  ne: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};

/** Accumulates bind params so placeholders get the right 1-based index. */
class Params {
  readonly values: Array<unknown> = [];
  constructor(private readonly dialect: Dialect) {}
  bind(value: unknown): string {
    this.values.push(value);
    return this.dialect.placeholder(this.values.length);
  }
}

/** One compilation's context: the dialect, the bind accumulator and the declared kinds. */
interface Compilation {
  readonly dialect: Dialect;
  readonly params: Params;
  readonly kinds: Option.Option<Kinds>;
  readonly foreignKinds: Option.Option<Readonly<Record<string, Kinds>>>;
  readonly relations: Option.Option<Readonly<Record<string, ExistsRelation>>>;
}

/** The declared kind of `field` in this compilation, when it has one. */
const kindOf = (compilation: Compilation, field: string): Option.Option<RowPredicate.LiteralKind> =>
  Option.flatMapNullishOr(compilation.kinds, (kinds) => kinds[field]);

/** The JS type check a literal of each kind passes. */
const hasJsTypeOf: Record<RowPredicate.LiteralKind, (value: RowPredicate.Literal) => boolean> = {
  text: Predicate.isString,
  instant: Predicate.isString,
  integer: Predicate.isNumber,
  double: Predicate.isNumber,
  boolean: Predicate.isBoolean,
};

/** Whether a literal can bind as the declared kind: `null` always, else by JS type. */
const conforms = (
  kind: Option.Option<RowPredicate.LiteralKind>,
  value: RowPredicate.Literal
): boolean =>
  value === null ||
  Option.match(kind, { onNone: () => true, onSome: (declared) => hasJsTypeOf[declared](value) });

/** The column operand: quoted, with the collation clause when declared `text`. */
const operand = (compilation: Compilation, field: string): string => {
  const column = compilation.dialect.quote(field);
  return Option.contains(kindOf(compilation, field), "text")
    ? `${column} COLLATE ${compilation.dialect.textCollation}`
    : column;
};

/**
 * Bind one literal under the field's declared kind: a conforming literal as
 * itself (booleans as the dialect stores them), a cross-type literal as
 * `NULL` (unknown, rule (d)).
 */
const bindLiteral = (
  compilation: Compilation,
  field: string,
  value: RowPredicate.Literal
): string =>
  compilation.params.bind(
    conforms(kindOf(compilation, field), value) ? stored(compilation.dialect, value) : null
  );

/** A literal as the dialect stores it. */
const stored = (dialect: Dialect, value: RowPredicate.Literal) =>
  Predicate.isBoolean(value) ? dialect.boolean(value) : value;

const encodeList = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * The literals of an `In`/`NotIn` list that can bind under the declared
 * kind. A cross-type literal matches nothing, so it is dropped; a non-empty
 * list left with nothing binds one `NULL`, which makes the membership
 * unknown — `Predicate.evaluate`'s verdict when no listed literal has the
 * field's type.
 */
const bindableList = (
  compilation: Compilation,
  field: string,
  values: ReadonlyArray<RowPredicate.Literal>
): ReadonlyArray<RowPredicate.Literal> => {
  const kind = kindOf(compilation, field);
  const kept = values.filter((value) => conforms(kind, value));
  return Array.isReadonlyArrayEmpty(kept) ? [null] : kept;
};

type CompareNode = Extract<RowPredicate.Predicate, { readonly _tag: "Compare" }>;
type ListNode = Extract<RowPredicate.Predicate, { readonly _tag: "In" | "NotIn" }>;
type ExistsNode = Extract<RowPredicate.Predicate, { readonly _tag: "Exists" }>;

const compileCompare = (node: CompareNode, compilation: Compilation): string =>
  `${operand(compilation, node.field)} ${comparators[node.op]} ${bindLiteral(compilation, node.field, node.value)}`;

/** `In` / `NotIn`: an empty list is the constant `FALSE` / `TRUE` (ADR-0028 §3). */
const compileList = (node: ListNode, compilation: Compilation): string => {
  if (Array.isReadonlyArrayEmpty(node.values))
    return Predicate.isTagged(node, "In") ? "1 = 0" : "1 = 1";
  const { dialect, params } = compilation;
  const values = bindableList(compilation, node.field, node.values);
  const list = Option.match(
    Option.filter(
      Option.fromUndefinedOr(dialect.jsonList),
      (jsonList) => values.length > jsonList.over
    ),
    {
      onNone: () => values.map((value) => bindLiteral(compilation, node.field, value)).join(", "),
      onSome: (jsonList) =>
        jsonList.values(params.bind(encodeList(values.map((value) => stored(dialect, value))))),
    }
  );
  return `${operand(compilation, node.field)} ${Predicate.isTagged(node, "In") ? "IN" : "NOT IN"} (${list})`;
};

/**
 * Correlated set membership: `localField IN (SELECT foreignField FROM … WHERE …)`.
 * NULL foreign values are left out of the subquery, as `Predicate.existsValues`
 * leaves them out of an allow-set (ADR-0028 rule (b)): NULL equals nothing, so
 * it must not make `NOT (… IN …)` unknown. A row whose tombstone is true is
 * left out too, as `SqlBackend` leaves it out of a resolved allow-set.
 */
const compileExists = (node: ExistsNode, compilation: Compilation): string => {
  // The inner `where` names the foreign collection's fields: its kinds come
  // from `foreignKinds`, never from the outer collection's `kinds`.
  const kinds = Option.flatMapNullishOr(
    compilation.foreignKinds,
    (foreign) => foreign[node.collection]
  );
  const foreignCompilation = { ...compilation, kinds };
  const inner = compileNode(node.where, foreignCompilation);
  const relation = Option.flatMapNullishOr(
    compilation.relations,
    (relations) => relations[node.collection]
  );
  const table = Option.match(relation, {
    onNone: () => node.collection,
    onSome: (mapped) => mapped.table,
  });
  const live = Option.match(
    Option.flatMapNullishOr(relation, (mapped) => mapped.tombstone),
    {
      onNone: () => "",
      onSome: (tombstone) => ` AND (${compileNode(tombstone, foreignCompilation)}) IS NOT TRUE`,
    }
  );
  const { quote } = compilation.dialect;
  const foreign = quote(node.foreignField);
  return `${operand(compilation, node.localField)} IN (SELECT ${foreign} FROM ${quote(table)} WHERE ${foreign} IS NOT NULL AND ${inner}${live})`;
};

const compileNode: (predicate: RowPredicate.Predicate, compilation: Compilation) => string =
  Match.fn((predicate: RowPredicate.Predicate, _compilation: Compilation) => predicate).pipe(
    Match.withReturnType<string>(),
    Match.tag("True", () => "1 = 1"),
    Match.tag("Compare", (predicate, _, compilation) => compileCompare(predicate, compilation)),
    Match.tag("In", "NotIn", (predicate, _, compilation) => compileList(predicate, compilation)),
    Match.tag(
      "IsNull",
      (predicate, _, compilation) =>
        `${compilation.dialect.quote(predicate.field)} IS ${predicate.negated === true ? "NOT " : ""}NULL`
    ),
    Match.tag("And", (predicate, _, compilation) => {
      if (Array.isReadonlyArrayEmpty(predicate.predicates)) return "1 = 1";
      return predicate.predicates.map((inner) => compileNode(inner, compilation)).join(" AND ");
    }),
    Match.tag("Or", (predicate, _, compilation) => {
      if (Array.isReadonlyArrayEmpty(predicate.predicates)) return "1 = 0";
      return `(${predicate.predicates.map((inner) => compileNode(inner, compilation)).join(" OR ")})`;
    }),
    Match.tag(
      "Not",
      (predicate, _, compilation) => `NOT (${compileNode(predicate.predicate, compilation)})`
    ),
    Match.tag("Exists", (predicate, _, compilation) => compileExists(predicate, compilation)),
    // An unbound named set is the empty set: the sync server binds
    // every `InSet` before a subset reaches a backend, so this is the
    // fail-closed fallback, like `IN ()`.
    Match.tag("InSet", () => "1 = 0"),
    Match.exhaustive
  );

/**
 * Compile a predicate into a `WHERE`-ready fragment for a dialect. Pass
 * `options.kinds` (field → literal kind) so declared-text fields get their
 * collation clause and literals bind by the declared kind; without a
 * declaration nothing collates and a literal binds as its JS type (see the
 * module doc).
 */
export const compileWhere = (
  predicate: RowPredicate.Predicate,
  dialect: Dialect = sqlite,
  options: CompileOptions = {}
): SqlFragment => {
  const params = new Params(dialect);
  const text = compileNode(predicate, {
    dialect,
    params,
    kinds: Option.fromUndefinedOr(options.kinds),
    foreignKinds: Option.fromUndefinedOr(options.foreignKinds),
    relations: Option.fromUndefinedOr(options.relations),
  });
  return { text, params: params.values };
};

/** One term of a window's order: a column and its direction. */
export interface OrderTerm {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

/** The order of a subset's window, for {@link compileOrderBy}. */
export interface Window {
  readonly orderBy: ReadonlyArray<OrderTerm>;
  /** The id column, the order's last term (ascending), as `Subset.comparator` breaks ties. */
  readonly id: string;
}

/**
 * The `ORDER BY` list of a window in `Subset.comparator`'s order: each term
 * `NULLS LAST` ascending and `NULLS FIRST` descending, then the id column
 * ascending. A column declared `text` (the id among them) takes the
 * code-point collation, so the order is the comparator's only where every
 * term's kind is declared; `SqlBackend` pushes a window down only then.
 * `kinds` are the columns' declared kinds; `qualifier`, when given,
 * prefixes each column (an alias).
 */
export const compileOrderBy = (
  window: Window,
  dialect: Dialect = sqlite,
  kinds: Kinds = {},
  qualifier = ""
): string => {
  const compilation: Compilation = {
    dialect,
    params: new Params(dialect),
    kinds: Option.some(kinds),
    foreignKinds: Option.none(),
    relations: Option.none(),
  };
  const prefix = qualifier === "" ? "" : `${qualifier}.`;
  const term = ({ field, direction }: OrderTerm) =>
    `${prefix}${operand(compilation, field)} ${direction === "asc" ? "ASC NULLS LAST" : "DESC NULLS FIRST"}`;
  return [...window.orderBy, { field: window.id, direction: "asc" as const }].map(term).join(", ");
};

/**
 * Compile a `SELECT <columns> FROM <table> WHERE <predicate>` for a subset:
 * every column (`*`) unless `columns` names them. The `WHERE` is exact (see
 * the module doc). Order, limit and cursor are not part of it: `SqlBackend`
 * adds a pushed-down window's `ORDER BY` ({@link compileOrderBy}) and
 * `LIMIT` itself, beside its tombstone test.
 */
export const compileSelect = (
  options: {
    readonly table: string;
    readonly where: RowPredicate.Predicate;
    readonly dialect?: Dialect;
    readonly columns?: ReadonlyArray<string>;
  } & CompileOptions
): SqlFragment => {
  const dialect = options.dialect ?? sqlite;
  const { text, params } = compileWhere(options.where, dialect, {
    kinds: options.kinds,
    foreignKinds: options.foreignKinds,
    relations: options.relations,
  });
  const columns =
    options.columns === undefined
      ? "*"
      : options.columns.map((column) => dialect.quote(column)).join(", ");
  return {
    text: `SELECT ${columns} FROM ${dialect.quote(options.table)} WHERE ${text}`,
    params,
  };
};
