/**
 * Subset
 *
 * A collection subset — `(collection, where, orderBy, limit, cursor)` — is
 * the subscription unit of the protocol (CONTEXT.md): the thing a client
 * registers with the server, the thing auth filters narrow, and the thing a
 * CVR tracks. Live queries reuse the same shape locally.
 *
 * This module is the plan-compiler's vocabulary — what a {@link Query}'s
 * read compiles to. Most callers should use {@link Query} instead; hand-built
 * subsets are for low-level protocol and backend work.
 */

import * as Defined from "./Defined.js";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { AnyCollection, RowId, RowOf } from "./Collection.js";
import * as Index from "./CollectionIndex.js";
import * as Json from "./internal/Json.js";
import * as Predicate from "./Predicate.js";

/** Sort direction. */
export type Direction = "asc" | "desc";

/** Wire codec for one sort term: a top-level row field plus direction. */
export const OrderBy = Schema.Struct({
  field: Schema.String,
  direction: Schema.Literals(["asc", "desc"]),
});

/** One sort term: a top-level row field plus direction. */
export type OrderBy = typeof OrderBy.Type;

/** Parse order tokens (`"name"`, `"-createdAt"`) into sort terms. */
export const parseOrder = (tokens: ReadonlyArray<string> | undefined): ReadonlyArray<OrderBy> =>
  (tokens ?? []).map((token) =>
    token.startsWith("-")
      ? { field: token.slice(1), direction: "desc" as const }
      : { field: token, direction: "asc" as const }
  );

export const After = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null])),
});

export type After = typeof After.Type;

const AfterToken = Schema.fromJsonString(After);
const AFTER_TOKEN_PREFIX = "~legation:after:v1:";

export const encodeAfter = (after: After): string =>
  AFTER_TOKEN_PREFIX + Schema.encodeSync(AfterToken)(after);

export const decodeAfter = (value: string): Result.Result<string | After, Schema.SchemaError> =>
  value.startsWith(AFTER_TOKEN_PREFIX)
    ? Schema.decodeResult(AfterToken)(value.slice(AFTER_TOKEN_PREFIX.length))
    : Result.succeed(value);

/**
 * Wire codec for {@link Subset}. The schema is the source of truth: the
 * `Subset` type is derived from it (`typeof Subset.Type`) so the two
 * cannot drift.
 */
export const Subset = Schema.Struct({
  collection: Schema.String,
  where: Predicate.PredicateSchema,
  orderBy: Schema.Array(OrderBy),
  /**
   * The window's row count: a non-negative integer, so every backend's
   * `slice` and the client's `LiveView` cut the same rows.
   */
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Opaque continuation: sync rows ordered after this cursor. */
  cursor: Schema.optional(Schema.String),
  after: Schema.optional(After),
});

/**
 * A collection subset. `limit` + `cursor` give cursor-based pagination:
 * "load more" widens the subset (re-register with a larger limit or a
 * cursor at the last row) rather than fetching detached pages.
 */
export type Subset = typeof Subset.Type;

/** Define a subset; `where` defaults to the whole collection. */
export const make = (options: {
  readonly collection: string;
  readonly where?: Predicate.Predicate;
  readonly orderBy?: ReadonlyArray<OrderBy>;
  readonly limit?: number;
  readonly cursor?: string;
  readonly after?: After;
}): Subset => ({
  collection: options.collection,
  where: options.where ?? Predicate.always,
  orderBy: options.orderBy ?? [],
  limit: options.limit,
  cursor: options.cursor ?? options.after?.id,
  after: options.after,
});

/** Stable identity for a subset (used as CVR / subscription map keys). */
export const hash = (subset: Subset): string => Json.stringify(subset);

// ─── Typed builder ─────────────────────────────────────────────────────────────
//
// A compile-time layer over the untyped `make`: field names and literal types
// are checked against a collection's row type, but the value erases to a plain
// `Subset` at runtime (the phantom `_row` is never present). The untyped
// surface stays the primitive — this is purely additive (ADR-0006).

/**
 * A {@link Subset} carrying its row type as a phantom. Erases to a plain
 * `Subset` at runtime; `_row` is never actually set. A `TypedSubset<A>` is a
 * `Subset` wherever one is expected, so it flows through the untyped protocol
 * surface unchanged while typed reads (`ClientEngine.query`/`observe`) refine
 * their result to `A`.
 */
export interface TypedSubset<A> extends Subset {
  readonly _row?: A;
}

/**
 * Field-checked predicate constructors for a row type `A`: each mirrors the
 * matching untyped constructor in {@link Predicate}, but the field must be a
 * key of `A` and the literal must match the field's type. Composition
 * (`and`/`or`/`not`) and `always` are passed through unchanged.
 */
export interface TypedPredicate<A> {
  eq<K extends keyof A & string>(field: K, value: A[K]): Predicate.Predicate;
  ne<K extends keyof A & string>(field: K, value: A[K]): Predicate.Predicate;
  gt<K extends keyof A & string>(field: K, value: A[K]): Predicate.Predicate;
  gte<K extends keyof A & string>(field: K, value: A[K]): Predicate.Predicate;
  lt<K extends keyof A & string>(field: K, value: A[K]): Predicate.Predicate;
  lte<K extends keyof A & string>(field: K, value: A[K]): Predicate.Predicate;
  in<K extends keyof A & string>(field: K, values: ReadonlyArray<A[K]>): Predicate.Predicate;
  notIn<K extends keyof A & string>(field: K, values: ReadonlyArray<A[K]>): Predicate.Predicate;
  isNull(field: keyof A & string): Predicate.Predicate;
  isNotNull(field: keyof A & string): Predicate.Predicate;
  and(...predicates: ReadonlyArray<Predicate.Predicate>): Predicate.Predicate;
  or(...predicates: ReadonlyArray<Predicate.Predicate>): Predicate.Predicate;
  not(predicate: Predicate.Predicate): Predicate.Predicate;
  readonly always: Predicate.Predicate;
}

/** One typed sort term: a field of the row type plus a direction. */
export interface TypedOrderBy<A> {
  readonly field: keyof A & string;
  readonly direction: Direction;
}

/** Options for {@link TypedSubsetBuilder.make}; mirrors the untyped `make`. */
export interface TypedSubsetOptions<A> {
  readonly where?: (p: TypedPredicate<A>) => Predicate.Predicate;
  readonly orderBy?: ReadonlyArray<TypedOrderBy<A>>;
  readonly limit?: number;
  readonly cursor?: string;
  readonly after?: After;
}

/** A subset builder bound to one collection's row type. */
export interface TypedSubsetBuilder<A> {
  readonly make: (options?: TypedSubsetOptions<A>) => TypedSubset<A>;
}

// The constructors are field-agnostic at runtime (the typing lives in the
// interface), so one shared implementation serves every row type.
// SAFETY: only the types change: `TypedPredicate<unknown>` erases the row type,
// and each value is passed on unchanged as the literal the typed interface
// checked against the row field's type.
const typedPredicate: TypedPredicate<unknown> = {
  eq: (field, value) => Predicate.eq(field, value as Predicate.Literal),
  ne: (field, value) => Predicate.ne(field, value as Predicate.Literal),
  gt: (field, value) => Predicate.gt(field, value as Predicate.Literal),
  gte: (field, value) => Predicate.gte(field, value as Predicate.Literal),
  lt: (field, value) => Predicate.lt(field, value as Predicate.Literal),
  lte: (field, value) => Predicate.lte(field, value as Predicate.Literal),
  in: (field, values) => Predicate.isIn(field, values as ReadonlyArray<Predicate.Literal>),
  notIn: (field, values) => Predicate.notIn(field, values as ReadonlyArray<Predicate.Literal>),
  isNull: (field) => Predicate.isNull(field),
  isNotNull: (field) => Predicate.isNotNull(field),
  and: (...predicates) => Predicate.and(...predicates),
  or: (...predicates) => Predicate.or(...predicates),
  not: (predicate) => Predicate.not(predicate),
  always: Predicate.always,
};

/**
 * Bind a subset builder to a collection: field names and literal types in
 * `where`/`orderBy` are then checked against the collection's row type. The
 * returned `make` just calls the untyped {@link make} and re-types the result
 * as a {@link TypedSubset}.
 *
 * `for` is a reserved word as a bare identifier, so the function is named
 * `forCollection` and re-exported as `for`; both are usable (`Subset.for` reads
 * best on the namespace import).
 */
export const forCollection = <C extends AnyCollection>(
  collection: C
): TypedSubsetBuilder<RowOf<C>> => ({
  make: (options) => {
    const where = options?.where?.(typedPredicate);
    return make({
      collection: collection.name,
      ...Defined.fields({
        where,
        orderBy: options?.orderBy,
        limit: options?.limit,
        cursor: options?.cursor,
        after: options?.after,
      }),
    });
  },
});

export { forCollection as for };

/** A `(id, value)` row — the unit subsets and live views operate over. */
export interface Row {
  readonly id: RowId;
  readonly value: unknown;
}

const fieldOf = Predicate.fieldValue;

/**
 * Compare two field values ascending, as Postgres orders a column (ADR-0028
 * section 4): NULL and absent are one value greater than every non-null one
 * (so they sort last ascending and first descending, Postgres's default);
 * same-typed values order numerically, by code point, or `false < true`.
 * Values of differing types never meet on a declared column (rule (d)); to
 * keep the comparator total anyway they order by type name, then by their
 * string form.
 */
const compareValues = (left: unknown, right: unknown): number => {
  const leftNull = Predicate.isNullish(left);
  const rightNull = Predicate.isNullish(right);
  if (leftNull || rightNull) return leftNull === rightNull ? 0 : leftNull ? 1 : -1;
  const ordered = Predicate.compareLiterals(left, right);
  if (ordered !== undefined) return ordered;
  const byType = Predicate.compareText(Predicate.typeName(left), Predicate.typeName(right));
  return byType !== 0 ? byType : Predicate.compareText(String(left), String(right));
};

/**
 * A total-order comparator over *rows* for an `orderBy`: `orderBy`'s fields
 * first, then row id ascending as a tie-break. The id tie-break is what
 * makes this a genuine total order even for an empty `orderBy` (every row
 * would otherwise tie) — `LiveView` relies on that to locate a delta's row
 * in O(log n) instead of scanning every same-key row. Stable
 * across the same `orderBy`, so it can both sort a set from scratch
 * (`sortFiltered`) and place one row incrementally (`LiveView`).
 *
 * This is also **the collation seam**. Its order is fixed by ADR-0028
 * section 4 to be Postgres's: text (the id tie-break included) compares by
 * code point, the order of `COLLATE "C"` and SQLite `BINARY`; NULL and
 * absent sort after every value ascending and before every value descending
 * (`NULLS LAST` / `NULLS FIRST`, Postgres's default); booleans order
 * `false < true`. The differential harness in `@thomasfosterau/legation/sql` proves this
 * comparator agrees with `ORDER BY … COLLATE "C"`. Every backend
 * (`MemoryBackend`, `@thomasfosterau/legation/sql`'s `SqlBackend`, `@thomasfosterau/legation-jsonapi`'s
 * `JsonApiBackend`) and the client (`LiveView`) call this one comparator, so
 * client and server agree on cursor windows by construction. There is no
 * locale-aware or case-insensitive collation, and none can be a client-local
 * `observe` option (ADR-0026): it would tear cursor pages against a server
 * assuming code-point order. If one is ever needed it must be declared on
 * the `Subset`/collection, wire-serialized, and threaded here on both sides.
 */
export const comparator =
  (orderBy: ReadonlyArray<OrderBy>) =>
  (a: Row, b: Row): number => {
    for (const term of orderBy) {
      const ordered = compareValues(fieldOf(a.value, term.field), fieldOf(b.value, term.field));
      if (ordered !== 0) return term.direction === "asc" ? ordered : -ordered;
    }
    return Predicate.compareText(a.id, b.id);
  };

const literalOf = (row: Row, term: OrderBy): Option.Option<Predicate.Literal> => {
  const value = fieldOf(row.value, term.field);
  if (Predicate.isNullish(value)) return Option.some(null);
  return P.isString(value) || (P.isNumber(value) && Number.isFinite(value)) || P.isBoolean(value)
    ? Option.some(value)
    : Option.none();
};

export const afterOf = (row: Row, orderBy: ReadonlyArray<OrderBy>): Option.Option<After> =>
  Option.map(Option.all(orderBy.map((term) => literalOf(row, term))), (values) => ({
    id: row.id,
    values,
  }));

export const afterKey = (subset: Subset): Option.Option<After> =>
  subset.after !== undefined &&
  subset.cursor === subset.after.id &&
  subset.after.values.length === subset.orderBy.length
    ? Option.some(subset.after)
    : Option.none();

export const sameAfter = (left: Option.Option<After>, right: Option.Option<After>): boolean =>
  Option.match(left, {
    onNone: () => Option.isNone(right),
    onSome: (leftValue) =>
      Option.match(right, {
        onNone: () => false,
        onSome: (rightValue) =>
          leftValue.id === rightValue.id &&
          leftValue.values.length === rightValue.values.length &&
          leftValue.values.every((value, index) => value === rightValue.values[index]),
      }),
  });

export const comparatorAfter =
  (orderBy: ReadonlyArray<OrderBy>) =>
  (after: After, row: Row): number => {
    const decided = Arr.findFirst(orderBy, (term, index) => {
      const ordered = compareValues(after.values[index], fieldOf(row.value, term.field));
      return ordered === 0
        ? Option.none()
        : Option.some(term.direction === "asc" ? ordered : -ordered);
    });
    return Option.getOrElse(decided, () => Predicate.compareText(after.id, row.id));
  };

export interface WindowRetarget {
  readonly limit?: number;
  readonly cursor?: string;
  readonly after?: After;
}

export const retarget = (subset: Subset, window: WindowRetarget): Subset => {
  const after =
    window.after !== undefined
      ? window.after
      : window.cursor !== undefined
        ? undefined
        : subset.after;
  const cursor = window.after?.id ?? window.cursor ?? subset.cursor;
  const limit = window.limit ?? subset.limit;
  return { ...subset, limit, cursor, after };
};

export const sameWindow = (left: Subset, right: Subset): boolean =>
  left.limit === right.limit &&
  left.cursor === right.cursor &&
  sameAfter(Option.fromUndefinedOr(left.after), Option.fromUndefinedOr(right.after));

/** Filter rows by the subset's predicate and sort by its `orderBy` (no window). */
export const sortFiltered = <R extends Row>(
  rows: ReadonlyArray<R>,
  subset: Subset
): ReadonlyArray<R> => {
  const filtered = rows.filter((row) => Predicate.test(subset.where, row.value));
  return filtered.toSorted(comparator(subset.orderBy));
};

/**
 * Apply the subset's window to already-filtered, already-sorted rows: a keyed
 * `after` seeks strictly past its stored sort values and id, while a legacy
 * `cursor` seeks past the row with that id; then `limit` applies. A legacy
 * cursor naming no row of `rows` is skipped, so the window starts at the first
 * row: rows a client or a remote backend holds for a cursor window are the rows
 * after the cursor, without the cursor row itself (`Coverage`). An inconsistent
 * keyed cursor gives an empty window. A backend holding the whole relation uses
 * {@link seekWindow} instead.
 */
export const window = <R extends Row>(rows: ReadonlyArray<R>, subset: Subset): ReadonlyArray<R> => {
  let result = rows;
  if (subset.after !== undefined) {
    const after = afterKey(subset);
    if (Option.isNone(after)) return [];
    const compare = comparatorAfter(subset.orderBy);
    const index = result.findIndex((row) => compare(after.value, row) < 0);
    result = index >= 0 ? result.slice(index) : [];
  } else if (subset.cursor !== undefined) {
    const index = result.findIndex((row) => row.id === subset.cursor);
    result = index >= 0 ? result.slice(index + 1) : result;
  }
  if (subset.limit !== undefined) result = result.slice(0, subset.limit);
  return result;
};

/**
 * {@link window} over **every** row the subset matches, as a backend holding
 * the whole relation reads them: a legacy cursor naming none of them (deleted,
 * no longer matching, never existing) gives an empty window, since its position
 * is unknown and starting from the first row would repeat an earlier page. A
 * keyed cursor seeks by its stored key whether or not its row is present.
 */
export const seekWindow = <R extends Row>(
  rows: ReadonlyArray<R>,
  subset: Subset
): ReadonlyArray<R> =>
  subset.after === undefined &&
  subset.cursor !== undefined &&
  !rows.some((row) => row.id === subset.cursor)
    ? []
    : window(rows, subset);

/**
 * Reference in-memory evaluation of a subset over `(id, value)` rows: filter,
 * sort, then window (cursor + limit). Used by the memory backend, the client
 * mirror, and as the semantics other backends must match.
 */
export const apply = <R extends Row>(rows: ReadonlyArray<R>, subset: Subset): ReadonlyArray<R> =>
  window(sortFiltered(rows, subset), subset);

/**
 * {@link apply}, with the subset's **total**: how many rows match its
 * `where`, whatever its `orderBy`, `cursor` and `limit`. The window's rows
 * are cut from exactly that set, so a backend that filters in memory has the
 * total for free.
 */
export const applyCounted = <R extends Row>(rows: ReadonlyArray<R>, subset: Subset) => {
  const matching = sortFiltered(rows, subset);
  const windowed = window(matching, subset);
  const total = matching.length;
  return { rows: windowed, total };
};

/**
 * {@link applyCounted} over every row of the relation, windowed by
 * {@link seekWindow}: what a backend holding the whole relation answers.
 */
export const seekCounted = <R extends Row>(rows: ReadonlyArray<R>, subset: Subset) => {
  const matching = sortFiltered(rows, subset);
  return { rows: seekWindow(matching, subset), total: matching.length };
};

/** The subset without its window: the same `where` and `orderBy`, no `limit` or `cursor`. */
export const unwindowed = (subset: Subset): Subset => ({
  collection: subset.collection,
  where: subset.where,
  orderBy: subset.orderBy,
  limit: undefined,
  cursor: undefined,
  after: undefined,
});

// ─── Indexed evaluation ─────────────────────────────────────────
//
// Same semantics as `sortFiltered`/`apply`, but over an id-keyed row map with
// an optional `Index.CollectionIndex` in front of the filter step: an
// indexable `where` resolves via `O(hits)` index lookups instead of testing
// every row. A predicate the index can't narrow (or no index at all) falls
// back to exactly the full scan — the index only ever accelerates
// `Predicate.evaluate`, never changes its answer.

const fullScan = <R extends Row>(
  rowsById: ReadonlyMap<RowId, R>,
  where: Predicate.Predicate
): Array<R> => {
  const result: Array<R> = [];
  for (const row of rowsById.values()) {
    if (Predicate.test(where, row.value)) result.push(row);
  }
  return result;
};

/** {@link sortFiltered}, but reading rows from an id-keyed map with optional index acceleration. */
export const sortFilteredIndexed = <R extends Row>(
  rowsById: ReadonlyMap<RowId, R>,
  subset: Subset,
  index?: Index.CollectionIndex
): ReadonlyArray<R> => {
  const filtered =
    (index !== undefined ? Index.evaluate(index, rowsById, subset.where) : undefined) ??
    fullScan(rowsById, subset.where);
  return filtered.toSorted(comparator(subset.orderBy));
};

/** {@link apply}, but reading rows from an id-keyed map with optional index acceleration. */
export const applyIndexed = <R extends Row>(
  rowsById: ReadonlyMap<RowId, R>,
  subset: Subset,
  index?: Index.CollectionIndex
): ReadonlyArray<R> => window(sortFilteredIndexed(rowsById, subset, index), subset);
