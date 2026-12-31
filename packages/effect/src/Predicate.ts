/**
 * Predicate
 *
 * The serializable expression language over row fields used by
 * subscriptions and live queries. Predicates are data (an expression tree),
 * not opaque functions, so they can travel over the wire, be narrowed by
 * server-side auth filters (AND-ed, never widened), be evaluated against
 * any storage, and later feed incremental view maintenance.
 *
 * Semantics are Postgres's, per ADR-0028 (`docs/adr/0028-filter-grammar-
 * and-normative-semantics.md`): `evaluate` is three-valued (`Option<boolean>`
 * with Kleene connectives), an absent attribute is NULL, text orders by code
 * point, and a `Compare`/`In` against a `null` literal is unknown. `test` is
 * the `WHERE` collapse of `evaluate`: a row matches iff the result is
 * `Some(true)`. The differential harness in `@thomasfosterau/legation/sql` proves every
 * evaluator agrees with a real Postgres.
 *
 * Core ships this in-memory evaluator; storage-specific translators (e.g.
 * predicate → SQL WHERE clause) live with the backends that need them.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { fieldValue } from "./internal/EncodedField.js";
import * as RowDispatch from "./internal/RowDispatch.js";
import * as Schema from "effect/Schema";

/**
 * A literal comparable value. `null` stays in the wire union for
 * compatibility; under ADR-0028 NULL is not a literal (use `IsNull`), and a
 * `Compare`/`In` carrying `null` evaluates to unknown, as in Postgres.
 */
export type Literal = string | number | boolean | null;

/** Comparison operators over a row field. */
export type Comparison = "eq" | "ne" | "gt" | "gte" | "lt" | "lte";

/**
 * The literal kinds of ADR-0028 rule (e): `text` (code-point ordered),
 * `integer` (int4), `double` (double precision), `boolean`, and `instant`
 * (an ISO-8601 UTC string in the fixed `Date#toISOString` format, so text
 * order is chronological order). A declared attribute carries one of these;
 * the SQL compilers bind and collate by it (`@thomasfosterau/legation/sql`), and the
 * differential corpus (`FilterCorpus`) generates literals of it.
 */
export type LiteralKind = "text" | "integer" | "double" | "boolean" | "instant";

type RowPredicate =
  | { readonly _tag: "True" }
  | {
      readonly _tag: "Compare";
      readonly op: Comparison;
      readonly field: string;
      readonly value: Literal;
    }
  | { readonly _tag: "In"; readonly field: string; readonly values: ReadonlyArray<Literal> }
  | { readonly _tag: "NotIn"; readonly field: string; readonly values: ReadonlyArray<Literal> }
  | { readonly _tag: "IsNull"; readonly field: string; readonly negated?: boolean }
  | { readonly _tag: "And"; readonly predicates: ReadonlyArray<RowPredicate> }
  | { readonly _tag: "Or"; readonly predicates: ReadonlyArray<RowPredicate> }
  | { readonly _tag: "Not"; readonly predicate: RowPredicate }
  | {
      readonly _tag: "Exists";
      readonly collection: string;
      readonly localField: string;
      readonly foreignField: string;
      readonly where: RowPredicate;
    }
  | { readonly _tag: "InSet"; readonly field: string; readonly set: string };

export type {
  /**
   * A predicate expression tree.
   *
   * - `True` matches every row (the empty predicate).
   * - `Compare` compares a top-level row field against a literal.
   * - `In` tests field membership in a literal set; `NotIn` is its SQL
   *   `NOT IN` (`x <> a AND x <> b`), not the Kleene negation of `In`.
   * - `IsNull` is the only way to test for NULL (an absent field is NULL too);
   *   `negated` makes it `IS NOT NULL`.
   * - `And` / `Or` / `Not` compose (Kleene connectives).
   * - `Exists` is a correlated relationship test: this row matches if a row
   *   exists in `collection` whose `where` holds and whose `foreignField` equals
   *   this row's `localField`. It is a relational node — a single-row evaluator
   *   can't decide it; a backend resolves it to an `In` over `localField` against
   *   the matching `foreignField` set (`resolveExists`).
   * - `InSet` tests field membership in a **named set** (ADR-0015 amendment):
   *   the node carries the set's name, never its members, so an auth
   *   filter's authored form is stable while the set moves. It is server-authored
   *   only — the wire codec has no case for it — and the sync server binds it to
   *   the resolved values (`bindSets`) before a subset reaches a backend. An
   *   unbound `InSet` matches nothing.
   */
  RowPredicate as Predicate,
};

/** The fields of an {@link Predicate} `Exists` node. */
export interface ExistsNode {
  readonly collection: string;
  readonly localField: string;
  readonly foreignField: string;
  readonly where: RowPredicate;
}

const Literal = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]);

/**
 * Wire codec for {@link Predicate}. `NotIn` and `IsNull` were added by
 * ADR-0028 (wire-additive: every older encoding still decodes). `InSet` has
 * no case: a named-set reference is server-authored only, so a client
 * can never send one, and the server binds every one before a subset is
 * stored or sent.
 */
// SAFETY: the members are `Predicate`'s (less `InSet`); they differ only in
// that `Schema.optional` types an optional key as `?: T | undefined`, where the
// type, under `exactOptionalPropertyTypes`, says `?: T`.
export const PredicateSchema: Schema.Codec<RowPredicate> = Schema.Union([
  Schema.Struct({ _tag: Schema.tag("True") }),
  Schema.Struct({
    _tag: Schema.tag("Compare"),
    op: Schema.Literals(["eq", "ne", "gt", "gte", "lt", "lte"]),
    field: Schema.String,
    value: Literal,
  }),
  Schema.Struct({
    _tag: Schema.tag("In"),
    field: Schema.String,
    values: Schema.Array(Literal),
  }),
  Schema.Struct({
    _tag: Schema.tag("NotIn"),
    field: Schema.String,
    values: Schema.Array(Literal),
  }),
  Schema.Struct({
    _tag: Schema.tag("IsNull"),
    field: Schema.String,
    negated: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    _tag: Schema.tag("And"),
    predicates: Schema.Array(Schema.suspend((): Schema.Codec<RowPredicate> => PredicateSchema)),
  }),
  Schema.Struct({
    _tag: Schema.tag("Or"),
    predicates: Schema.Array(Schema.suspend((): Schema.Codec<RowPredicate> => PredicateSchema)),
  }),
  Schema.Struct({
    _tag: Schema.tag("Not"),
    predicate: Schema.suspend((): Schema.Codec<RowPredicate> => PredicateSchema),
  }),
  Schema.Struct({
    _tag: Schema.tag("Exists"),
    collection: Schema.String,
    localField: Schema.String,
    foreignField: Schema.String,
    where: Schema.suspend((): Schema.Codec<RowPredicate> => PredicateSchema),
  }),
]) as Schema.Codec<RowPredicate>;

// ─── Constructors ────────────────────────────────────────────────────────────

/** The predicate every row matches. */
export const always: RowPredicate = { _tag: "True" };

/**
 * The raw `Compare` node. Prefer the named constructors: `eq`/`ne` desugar
 * a `null` literal to `IsNull`, whereas a `Compare` built here with `null`
 * evaluates to unknown for every row (ADR-0028 section 5).
 */
export const compare = (op: Comparison, field: string, value: Literal): RowPredicate => ({
  _tag: "Compare",
  op,
  field,
  value,
});

/** `field IS NULL` — true for an explicit `null` and for an absent field alike. */
export const isNull = (field: string): RowPredicate => ({ _tag: "IsNull", field });

/** `field IS NOT NULL`. */
export const isNotNull = (field: string): RowPredicate => ({
  _tag: "IsNull",
  field,
  negated: true,
});

/** `field = value`; `eq(field, null)` desugars to {@link isNull} (ADR-0028). */
export const eq = (field: string, value: Literal): RowPredicate =>
  value === null ? isNull(field) : compare("eq", field, value);
/** `field <> value`; `ne(field, null)` desugars to {@link isNotNull} (ADR-0028). */
export const ne = (field: string, value: Literal): RowPredicate =>
  value === null ? isNotNull(field) : compare("ne", field, value);
/** `field > value`; unknown when the field is null or absent (three-valued, ADR-0028). */
export const gt = (field: string, value: Literal): RowPredicate => compare("gt", field, value);
/** `field >= value`; unknown when the field is null or absent (three-valued, ADR-0028). */
export const gte = (field: string, value: Literal): RowPredicate => compare("gte", field, value);
/** `field < value`; unknown when the field is null or absent (three-valued, ADR-0028). */
export const lt = (field: string, value: Literal): RowPredicate => compare("lt", field, value);
/** `field <= value`; unknown when the field is null or absent (three-valued, ADR-0028). */
export const lte = (field: string, value: Literal): RowPredicate => compare("lte", field, value);

/** `field IN (values)`: unknown on a NULL or absent field; an empty list matches no row. */
export const isIn = (field: string, values: ReadonlyArray<Literal>): RowPredicate => ({
  _tag: "In",
  field,
  values,
});

/** `field NOT IN (values)`: SQL's `x <> a AND x <> b`, unknown on a NULL field. */
export const notIn = (field: string, values: ReadonlyArray<Literal>): RowPredicate => ({
  _tag: "NotIn",
  field,
  values,
});

/** Conjunction (three-valued); a single predicate is returned unchanged. */
export const and = (...predicates: ReadonlyArray<RowPredicate>): RowPredicate => {
  const only = predicates[0];
  return predicates.length === 1 && only !== undefined ? only : { _tag: "And", predicates };
};

/** Disjunction (three-valued); a single predicate is returned unchanged. */
export const or = (...predicates: ReadonlyArray<RowPredicate>): RowPredicate => {
  const only = predicates[0];
  return predicates.length === 1 && only !== undefined ? only : { _tag: "Or", predicates };
};

/** Negation (three-valued: `not` of unknown stays unknown). */
export const not = (predicate: RowPredicate): RowPredicate => ({ _tag: "Not", predicate });

// ─── Typed by row ────────────────────────────────────────────────────────────
//
// ADR-0041: a predicate can carry the row type it was built against, as a
// phantom, so its fields and literals are checked and predicates over
// different rows do not mix. The row is the stored (encoded) form, which is
// what evaluation reads. The value is a plain `Predicate` at runtime.

declare const RowTypeId: unique symbol;

/**
 * A {@link Predicate} built against row type `Row`. `Row` is invariant, so
 * `and(…)` of predicates over two rows is a compile error; an untyped
 * `Predicate` is assignable to every `Of<Row>`, as the escape hatch.
 */
export type Of<Row> = RowPredicate & { readonly [RowTypeId]?: (row: Row) => Row };

/** The fields of `Row` whose value is a filterable {@link Literal} (or absent). */
export type FieldOf<Row> = {
  readonly [K in keyof Row & string]-?: [Exclude<Row[K], undefined>] extends [Literal] ? K : never;
}[keyof Row & string];

/** The literals a field of `Row` compares against: its type, without `undefined`. */
export type ValueOf<Row, K extends keyof Row> = Exclude<Row[K], undefined> & Literal;

/**
 * Field-checked constructors for row type `Row` ({@link on}): each mirrors
 * the untyped constructor of the same name, but the field must be a
 * {@link FieldOf} `Row` and the literal of that field's type, and they
 * compose only with predicates over the same row.
 */
export interface Typed<Row> {
  eq<K extends FieldOf<Row>>(field: K, value: ValueOf<Row, K>): Of<Row>;
  ne<K extends FieldOf<Row>>(field: K, value: ValueOf<Row, K>): Of<Row>;
  gt<K extends FieldOf<Row>>(field: K, value: ValueOf<Row, K>): Of<Row>;
  gte<K extends FieldOf<Row>>(field: K, value: ValueOf<Row, K>): Of<Row>;
  lt<K extends FieldOf<Row>>(field: K, value: ValueOf<Row, K>): Of<Row>;
  lte<K extends FieldOf<Row>>(field: K, value: ValueOf<Row, K>): Of<Row>;
  in<K extends FieldOf<Row>>(field: K, values: ReadonlyArray<ValueOf<Row, K>>): Of<Row>;
  notIn<K extends FieldOf<Row>>(field: K, values: ReadonlyArray<ValueOf<Row, K>>): Of<Row>;
  isNull(field: FieldOf<Row>): Of<Row>;
  isNotNull(field: FieldOf<Row>): Of<Row>;
  and(...predicates: ReadonlyArray<Of<Row>>): Of<Row>;
  or(...predicates: ReadonlyArray<Of<Row>>): Of<Row>;
  not(predicate: Of<Row>): Of<Row>;
  readonly always: Of<Row>;
}

/**
 * The {@link Typed} constructors for row type `Row`, the stored row of a
 * collection: `Predicate.on<Collection.StoredOf<typeof todos>>()`.
 * `Subset.for(collection)` hands them to its `where`.
 */
export const on = <Row>(): Typed<Row> => ({
  eq: (field, value) => eq(field, value),
  ne: (field, value) => ne(field, value),
  gt: (field, value) => gt(field, value),
  gte: (field, value) => gte(field, value),
  lt: (field, value) => lt(field, value),
  lte: (field, value) => lte(field, value),
  in: (field, values) => isIn(field, values),
  notIn: (field, values) => notIn(field, values),
  isNull: (field) => isNull(field),
  isNotNull: (field) => isNotNull(field),
  and: (...predicates) => and(...predicates),
  or: (...predicates) => or(...predicates),
  not: (predicate) => not(predicate),
  always,
});

/**
 * A correlated relationship test: this row matches if a row exists in
 * `collection` where `where` holds and `foreignField` equals this row's
 * `localField`. Resolved server-side by a backend (`resolveExists`).
 */
export const exists = (options: {
  readonly collection: string;
  readonly localField: string;
  readonly foreignField: string;
  readonly where?: RowPredicate;
}): RowPredicate => ({
  _tag: "Exists",
  collection: options.collection,
  localField: options.localField,
  foreignField: options.foreignField,
  where: options.where ?? always,
});

/**
 * `field IN set(name)`: membership in a named, session-resolved set.
 * The predicate refers to the set by name; the sync server binds it to the
 * values the set's resolver produced ({@link bindSets}). Server-authored only.
 */
export const inSet = (field: string, set: string): RowPredicate => ({ _tag: "InSet", field, set });

// ─── Ordering ────────────────────────────────────────────────────────────────

/** Each `typeof` name but `"object"`, with the refinement that recognises it. */
const typeNames: ReadonlyArray<readonly [Predicate.Predicate<unknown>, string]> = [
  [Predicate.isString, "string"],
  [Predicate.isNumber, "number"],
  [Predicate.isBoolean, "boolean"],
  [Predicate.isBigInt, "bigint"],
  [Predicate.isSymbol, "symbol"],
  [Predicate.isUndefined, "undefined"],
  [Predicate.isFunction, "function"],
];

/**
 * The name `typeof` gives a value (`"object"` for `null`, an array or an
 * object), read through `effect/Predicate`'s refinements. Orders values of
 * differing types and keys a literal by its type, so `"1"` and `1` differ.
 */
export const typeName = (value: unknown): string =>
  typeNames.find(([is]) => is(value))?.[1] ?? "object";

/**
 * Compare two strings by Unicode code point (ADR-0028 rule (c)): the order
 * of Postgres `COLLATE "C"` (UTF-8 bytes) and SQLite `BINARY`. JS `<`
 * compares UTF-16 code units, which diverges only where an astral character
 * (a surrogate pair, U+10000 and above) meets U+E000–U+FFFF. A lone
 * surrogate compares as its own code unit, exactly like iterating
 * `Array.from(s)`.
 */
export const compareText = (left: string, right: string): number => {
  if (left === right) return 0;
  // The engine's own comparison is several times faster than a walk in JS. It can only be wrong
  // where the string it puts first has a surrogate at the first difference.
  const before = left < right;
  if (SURROGATE.test(before ? left : right)) return compareCodePoints(left, right);
  return before ? -1 : 1;
};

const SURROGATE = /[\ud800-\udfff]/;

/** {@link compareText}, one code point at a time, without allocating. */
const compareCodePoints = (left: string, right: string): number => {
  let index = 0;
  while (index < left.length && index < right.length) {
    const codePoint = left.codePointAt(index) ?? 0;
    const yValue = right.codePointAt(index) ?? 0;
    if (codePoint !== yValue) return codePoint < yValue ? -1 : 1;
    index += codePoint > 0xffff ? 2 : 1;
  }
  return numericOrder(left.length, right.length);
};

/**
 * Order two same-typed literals: numbers numerically, text by code point,
 * booleans `false < true` (ADR-0028 section 3). `undefined` when the operands
 * are not of one comparable type — the "type mismatch" of rule (d).
 */
export const compareLiterals = (left: unknown, right: unknown): number | undefined => {
  if (Predicate.isNumber(left))
    return Predicate.isNumber(right) ? numericOrder(left, right) : undefined;
  if (Predicate.isString(left))
    return Predicate.isString(right) ? compareText(left, right) : undefined;
  if (Predicate.isBoolean(left)) {
    return Predicate.isBoolean(right) ? numericOrder(Number(left), Number(right)) : undefined;
  }
  return undefined;
};

const numericOrder = (left: number, right: number): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Whether a comparison operator holds for an ordering result (`-1`, `0`,
 * `1`) from {@link compareLiterals}: the per-operator table of ADR-0028
 * section 3 in one place, shared by `evaluate` and `CollectionIndex`.
 */
export const holds: (op: Comparison, ordered: number) => boolean = RowDispatch.holds;

// ─── Evaluation ──────────────────────────────────────────────────────────────

export { fieldValue };

/** Whether a field value is NULL for evaluation: an explicit `null` or absent. */
export const isNullish = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

/**
 * Whether a field value is a non-NULL {@link Literal}: a string, number or
 * boolean (under ADR-0028 NULL is not a literal).
 */
export const isLiteral: Predicate.Refinement<unknown, string | number | boolean> = Predicate.or(
  Predicate.isString,
  Predicate.or(Predicate.isNumber, Predicate.isBoolean)
);

const TRUE: Option.Option<boolean> = Option.some(true);
const FALSE: Option.Option<boolean> = Option.some(false);
const UNKNOWN: Option.Option<boolean> = Option.none();

const definite = (value: boolean): Option.Option<boolean> => (value ? TRUE : FALSE);

type CompareNode = Extract<RowPredicate, { readonly _tag: "Compare" }>;

/** `Compare`: unknown on a NULL field, a `null` literal or a type mismatch; else the operator. */
const evaluateCompare = (predicate: CompareNode, row: unknown): Option.Option<boolean> => {
  const left = fieldValue(row, predicate.field);
  if (isNullish(left) || predicate.value === null) return UNKNOWN;
  const ordered = compareLiterals(left, predicate.value);
  return ordered === undefined ? UNKNOWN : definite(holds(predicate.op, ordered));
};

/** A list's members, and which types of literal are among them. */
interface ListMembers {
  readonly members: ReadonlySet<unknown>;
  readonly strings: boolean;
  readonly numbers: boolean;
  readonly booleans: boolean;
}

// Built once per list: a filter is tested against every row, and a client chooses its length.
const listMembers = new WeakMap<ReadonlyArray<Literal>, ListMembers>();

const listOf = (values: ReadonlyArray<Literal>): ListMembers => {
  const known = listMembers.get(values);
  if (known !== undefined) return known;
  const built: ListMembers = {
    members: new Set<unknown>(values),
    strings: values.some(Predicate.isString),
    numbers: values.some(Predicate.isNumber),
    booleans: values.some(Predicate.isBoolean),
  };
  listMembers.set(values, built);
  return built;
};

/** Whether the list holds a literal of `left`'s type, which {@link compareLiterals} can order it against. */
const comparable = (left: unknown, list: ListMembers): boolean =>
  (list.strings && Predicate.isString(left)) ||
  (list.numbers && Predicate.isNumber(left)) ||
  (list.booleans && Predicate.isBoolean(left));

/**
 * `In` / `NotIn` over a present field and a non-empty list: `Some(onMatch)`
 * on a match; unknown when no listed literal matches and one of them is
 * `null`, or when no listed literal has the field's type (rule (d), so
 * `Not(In)` and `Not(eq)` agree on a mismatch); else `Some(!onMatch)`.
 */
const membership = (
  left: unknown,
  values: ReadonlyArray<Literal>,
  onMatch: boolean
): Option.Option<boolean> => {
  const list = listOf(values);
  if (list.members.has(left)) return definite(onMatch);
  if (list.members.has(null)) return UNKNOWN;
  return comparable(left, list) ? definite(!onMatch) : UNKNOWN;
};

/**
 * `In` (`onMatch` true) / `NotIn` (`onMatch` false). An empty list is
 * definite before the field is even read: SQL has no `x IN ()`, and the
 * compilers render it as `1 = 0` / `1 = 1`, which is false / true for a NULL
 * row too. The harness pins this.
 */
const evaluateMembership = (
  field: string,
  values: ReadonlyArray<Literal>,
  onMatch: boolean,
  row: unknown
): Option.Option<boolean> => {
  if (Array.isReadonlyArrayEmpty(values)) return definite(!onMatch);
  const left = fieldValue(row, field);
  return isNullish(left) ? UNKNOWN : membership(left, values, onMatch);
};

/** Kleene `And`: `Some(false)` if any operand is, else unknown if any is, else `Some(true)`. */
const evaluateAnd = (
  predicates: ReadonlyArray<RowPredicate>,
  row: unknown
): Option.Option<boolean> => {
  let unknown = false;
  for (const inner of predicates) {
    const result = evaluate(inner, row);
    if (Option.isNone(result)) unknown = true;
    else if (!result.value) return FALSE;
  }
  return unknown ? UNKNOWN : TRUE;
};

/** Kleene `Or`: `Some(true)` if any operand is, else unknown if any is, else `Some(false)`. */
const evaluateOr = (
  predicates: ReadonlyArray<RowPredicate>,
  row: unknown
): Option.Option<boolean> => {
  let unknown = false;
  for (const inner of predicates) {
    const result = evaluate(inner, row);
    if (Option.isNone(result)) unknown = true;
    else if (result.value) return TRUE;
  }
  return unknown ? UNKNOWN : FALSE;
};

/** Kleene `Not`, over the shared constants rather than `Option.map`: no allocation per row. */
const negate = (inner: Option.Option<boolean>): Option.Option<boolean> =>
  Option.isNone(inner) ? UNKNOWN : inner.value ? FALSE : TRUE;

/**
 * Evaluate a predicate against a row value under Postgres's three-valued
 * semantics (ADR-0028 section 3). `Some(true)` / `Some(false)` are definite;
 * `None` is unknown (a NULL got involved). Per node:
 *
 * - `True` → `Some(true)`.
 * - `Compare` → unknown if the field is NULL/absent or the literal is `null`;
 *   else the comparison over same-typed operands (numbers numerically, text
 *   by code point, booleans `false < true`); a type mismatch is unknown.
 * - `In` → `Some(false)` on an empty list (definite even for a NULL field:
 *   the compilers render it `1 = 0`); else unknown if the field is NULL;
 *   `Some(true)` on a match; unknown if no match and a listed literal is
 *   `null` or none has the field's type; else `Some(false)`.
 * - `NotIn` → the same with `true`/`false` swapped (`x <> a AND x <> b`;
 *   empty list `Some(true)`, `1 = 1`).
 * - `IsNull` → always definite: `Some(field is NULL)`, flipped by `negated`.
 * - `And` / `Or` / `Not` → Kleene's tables, written by hand: `And` is
 *   `Some(false)` if any operand is, else unknown if any operand is, else
 *   `Some(true)`; `Or` is the dual; `Not` maps over the option. Deliberately
 *   not `Option.all`/`zipWith`, which would make unknown absorbing.
 * - `Exists` → `Some(true)`. It is relational and can't be decided from one
 *   row: a backend resolves it to an `In` before evaluation (`resolveExists`),
 *   and on the client the rows were already narrowed by the server.
 * - `InSet` → `Some(false)`: an unbound named set is the empty set.
 *   The sync server binds every one before evaluation ({@link bindSets}).
 */
export const evaluate = <Row>(predicate: Of<Row>, row: Row): Option.Option<boolean> =>
  dispatch(predicate._tag, predicate, row);

/** A predicate node by its tag: the key the evaluator table is correlated over. */
type NodeOf = {
  readonly [Tag in RowPredicate["_tag"]]: Extract<RowPredicate, { readonly _tag: Tag }>;
};

/** The evaluator table's contract: one handler per node tag, each given its own node. */
type Evaluators = {
  readonly [Tag in RowPredicate["_tag"]]: (
    node: NodeOf[Tag],
    row: unknown
  ) => Option.Option<boolean>;
};

/** Runs the evaluator for `tag` on its node; the shared `Tag` keeps the lookup typed without an assertion. */
const dispatch = <Tag extends RowPredicate["_tag"]>(
  tag: Tag,
  node: NodeOf[Tag],
  row: unknown
): Option.Option<boolean> => evaluators[tag](node, row);

/**
 * One evaluator per node tag, keyed by `_tag`: a property lookup, not a
 * `Match`, because `evaluate` runs per row per node (a hoisted `Match.fn` tag
 * chain measured ~2.3x slower and `Match.typeTags` ~1.7x, the lookup ~8%
 * slower than a `switch`). `Evaluators` keeps it exhaustive, and `dispatch` correlates a tag with its node, so no assertion is needed.
 */
const evaluators: Evaluators = {
  True: () => TRUE,
  Exists: () => TRUE,
  Compare: evaluateCompare,
  InSet: () => FALSE,
  In: (node, row) => evaluateMembership(node.field, node.values, true, row),
  NotIn: (node, row) => evaluateMembership(node.field, node.values, false, row),
  IsNull: (node, row) =>
    definite(isNullish(fieldValue(row, node.field)) !== (node.negated === true)),
  And: (node, row) => evaluateAnd(node.predicates, row),
  Or: (node, row) => evaluateOr(node.predicates, row),
  Not: (node, row) => negate(evaluate(node.predicate, row)),
};

/**
 * Whether a row satisfies a predicate: the SQL `WHERE` collapse of
 * {@link evaluate} — `true` iff the result is `Some(true)`, so an unknown
 * (a NULL or absent field under `ne`, `NotIn`, `Not(eq)`, …) never matches.
 */
export const test = <Row>(predicate: Of<Row>, row: Row): boolean =>
  Option.getOrElse(evaluate(predicate, row), () => false);

/** The equality conjuncts of a predicate (a bare `Compare`, or an `And` of them) against a non-null literal. */
export const equalities = (
  predicate: RowPredicate
): ReadonlyArray<{ readonly field: string; readonly value: string | number | boolean }> => {
  if (
    Predicate.isTagged(predicate, "Compare") &&
    predicate.op === "eq" &&
    isLiteral(predicate.value)
  ) {
    return [{ field: predicate.field, value: predicate.value }];
  }
  return Predicate.isTagged(predicate, "And") ? predicate.predicates.flatMap(equalities) : [];
};

/**
 * Whether no row can satisfy a predicate, as far as its own literals show: the fields its equality
 * conjuncts pin are tested against the rest of it. `false` means only that nothing was found.
 */
export const admitsNone = (predicate: RowPredicate): boolean => {
  const pinned = Record.fromEntries(
    equalities(predicate).map(({ field, value }) => [field, value])
  );
  // Whether some row with the pinned values could satisfy `node`; `true` when it can't be told.
  const maySatisfy = (node: RowPredicate): boolean =>
    Match.valueTags(node, {
      True: () => true,
      Exists: () => true,
      InSet: () => true,
      Not: () => true,
      And: ({ predicates }) => predicates.every(maySatisfy),
      Or: ({ predicates }) => predicates.some(maySatisfy),
      Compare: (leaf) => !Record.has(pinned, leaf.field) || test(leaf, pinned),
      In: (leaf) =>
        Array.isReadonlyArrayNonEmpty(leaf.values) &&
        (!Record.has(pinned, leaf.field) || test(leaf, pinned)),
      NotIn: (leaf) => !Record.has(pinned, leaf.field) || test(leaf, pinned),
      IsNull: (leaf) => !Record.has(pinned, leaf.field) || test(leaf, pinned),
    });
  return !maySatisfy(predicate);
};

/**
 * Rewrite every `Exists` node to an `In` over its `localField`, using `resolve`
 * to materialize the matching `foreignField` values from the related
 * collection. Backends call this before evaluation, turning a correlated join
 * into a flat, locally-evaluable predicate (an allow-set).
 *
 * A nested `Exists` (one inside another's `where`) is resolved first, innermost
 * out, so `resolve` always receives a node whose `where` holds no `Exists` and
 * every level reads its own collection through the backend (ADR-0028 §3).
 */
export const resolveExists = <E, R>(
  predicate: RowPredicate,
  resolve: (node: ExistsNode) => Effect.Effect<ReadonlyArray<Literal>, E, R>
): Effect.Effect<RowPredicate, E, R> =>
  Match.value(predicate).pipe(
    Match.tag("Exists", (node) =>
      resolveExists(node.where, resolve).pipe(
        Effect.flatMap((where) => resolve({ ...node, where })),
        Effect.map((values) => isIn(node.localField, values))
      )
    ),
    Match.tag("And", (node) =>
      Effect.forEach(node.predicates, (rowPredicate) => resolveExists(rowPredicate, resolve), {
        concurrency: 1,
      }).pipe(Effect.map((predicates) => and(...predicates)))
    ),
    Match.tag("Or", (node) =>
      Effect.forEach(node.predicates, (rowPredicate) => resolveExists(rowPredicate, resolve), {
        concurrency: 1,
      }).pipe(Effect.map((predicates) => or(...predicates)))
    ),
    Match.tag("Not", (node) => resolveExists(node.predicate, resolve).pipe(Effect.map(not))),
    Match.tag("True", "Compare", "In", "NotIn", "IsNull", "InSet", (node) =>
      Effect.succeed<RowPredicate>(node)
    ),
    Match.exhaustive
  );

/**
 * The distinct `foreignField` values among rows matching an Exists `where`.
 * NULL and absent values are left out: NULL equals nothing, so a related row
 * without the field can never satisfy the correlation (ADR-0028 rule (b)).
 * Pass the node {@link resolveExists} hands its resolver: an `Exists` left in
 * `where` would evaluate as `Some(true)` and match every row.
 */
export const existsValues = (node: ExistsNode, rows: Iterable<unknown>): ReadonlyArray<Literal> => {
  const values = new Set<Literal>();
  for (const row of rows) {
    if (!test(node.where, row)) continue;
    const value = fieldValue(row, node.foreignField);
    if (isLiteral(value)) values.add(value);
  }
  return [...values];
};

const hasExistsNode = Match.type<RowPredicate>().pipe(
  Match.tag("Exists", () => true),
  Match.tag("And", "Or", (node) => node.predicates.some(hasExists)),
  Match.tag("Not", (node) => hasExists(node.predicate)),
  Match.tag("True", "Compare", "In", "NotIn", "IsNull", "InSet", () => false),
  Match.exhaustive
);

/** Whether a predicate contains any (unresolved) `Exists` node. */
export const hasExists = (predicate: RowPredicate): boolean => hasExistsNode(predicate);

/**
 * Every `Exists` node of a predicate, nested ones included (an `Exists`
 * inside another's `where` follows its parent), with repeats. Each names the
 * foreign rows its test reads: `collection` where `where` holds.
 */
export const existsNodes = (predicate: RowPredicate): ReadonlyArray<ExistsNode> =>
  Match.valueTags(predicate, {
    Exists: (node): ReadonlyArray<ExistsNode> => [node, ...existsNodes(node.where)],
    And: (node) => node.predicates.flatMap(existsNodes),
    Or: (node) => node.predicates.flatMap(existsNodes),
    Not: (node) => existsNodes(node.predicate),
    True: () => [],
    Compare: () => [],
    In: () => [],
    NotIn: () => [],
    IsNull: () => [],
    InSet: () => [],
  });

const never: RowPredicate = not(always);
const isNever = (node: RowPredicate): boolean =>
  Predicate.isTagged(node, "Not") && isAlways(node.predicate);
const isAlways = (node: RowPredicate): boolean => Predicate.isTagged(node, "True");

const itself = (leaf: RowPredicate): RowPredicate => leaf;

// The members a rewrite of a filter's sets and semi-joins leaves alone.
const leaves = {
  True: itself,
  Compare: itself,
  In: itself,
  NotIn: itself,
  IsNull: itself,
};

/**
 * The predicate with every `Exists` replaced by the constant that admits more
 * rows: true, or false under an odd number of `Not`s. The result holds no
 * `Exists` and admits every row the original can, whatever the foreign rows
 * are, so a reader that cannot send an `Exists` asks for these rows and tests
 * the original over them.
 */
export const widenExists = (predicate: RowPredicate): RowPredicate => {
  const widen = (node: RowPredicate, negated: boolean): RowPredicate =>
    Match.valueTags(node, {
      Exists: (): RowPredicate => (negated ? never : always),
      And: ({ predicates }): RowPredicate => {
        const parts = Array.filter(
          Array.map(predicates, (inner) => widen(inner, negated)),
          (inner) => !isAlways(inner)
        );
        if (Array.isReadonlyArrayEmpty(parts)) return always;
        return Array.some(parts, isNever) ? never : and(...parts);
      },
      Or: ({ predicates }): RowPredicate => {
        const parts = Array.filter(
          Array.map(predicates, (inner) => widen(inner, negated)),
          (inner) => !isNever(inner)
        );
        if (Array.isReadonlyArrayEmpty(parts)) return never;
        return Array.some(parts, isAlways) ? always : or(...parts);
      },
      Not: ({ predicate: inner }): RowPredicate => {
        const widened = widen(inner, !negated);
        return isNever(widened) ? always : not(widened);
      },
      ...leaves,
      InSet: (leaf): RowPredicate => leaf,
    });
  return hasExists(predicate) ? widen(predicate, false) : predicate;
};

// ─── Named sets ───────────────────────────────────────────────────────

/** The sets a predicate's `InSet` nodes refer to, by name, with repeats. */
const setsIn = (node: RowPredicate): ReadonlyArray<string> =>
  Match.valueTags(node, {
    InSet: (branch): ReadonlyArray<string> => [branch.set],
    And: (branch) => branch.predicates.flatMap(setsIn),
    Or: (branch) => branch.predicates.flatMap(setsIn),
    Not: (branch) => setsIn(branch.predicate),
    Exists: (branch) => setsIn(branch.where),
    True: () => [],
    Compare: () => [],
    In: () => [],
    NotIn: () => [],
    IsNull: () => [],
  });

/** The names of the sets a predicate's `InSet` nodes refer to, each once. */
export const setNames = (predicate: RowPredicate): ReadonlyArray<string> =>
  Array.dedupe(setsIn(predicate));

/**
 * Bind every `InSet` node to its resolved values: `InSet(field, name)`
 * becomes `In(field, values)`. A name with no binding — its resolver failed,
 * or it was never declared — **narrows, never widens** (ADR-0015 amendment,
 * rule 5): it becomes the empty `In` (false) where it occurs positively, and
 * `True` under an odd number of `Not`s, so the negation around it is false.
 * Either way that branch admits no row, and the predicate's other branches
 * still apply.
 */
export const bindSets = (
  predicate: RowPredicate,
  bindings: HashMap.HashMap<string, ReadonlyArray<Literal>>
): RowPredicate => {
  const bind = (node: RowPredicate, negated: boolean): RowPredicate =>
    Match.valueTags(node, {
      InSet: (branch): RowPredicate =>
        Option.match(HashMap.get(bindings, branch.set), {
          onSome: (values) => isIn(branch.field, values),
          onNone: () => (negated ? always : isIn(branch.field, [])),
        }),
      And: (branch): RowPredicate => ({
        _tag: "And",
        predicates: branch.predicates.map((inner) => bind(inner, negated)),
      }),
      Or: (branch): RowPredicate => ({
        _tag: "Or",
        predicates: branch.predicates.map((inner) => bind(inner, negated)),
      }),
      Not: (branch): RowPredicate => not(bind(branch.predicate, !negated)),
      Exists: (branch): RowPredicate => ({ ...branch, where: bind(branch.where, negated) }),
      ...leaves,
    });
  return Array.isReadonlyArrayEmpty(setNames(predicate)) ? predicate : bind(predicate, false);
};
