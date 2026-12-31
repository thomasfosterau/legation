/**
 * Filter
 *
 * effect-ext's `Query` filters as legation predicates (ADR-0028), exactly or
 * not at all. `Query` is two-valued and `Predicate` three-valued, so an atom
 * under a `Not` is guarded to be definite on a NULL. Outside one, unknown and
 * false both leave the row out and the plain atom stands, which keeps it
 * usable by indexes, coverage and fan-out topics.
 */

import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Query from "@thomasfosterau/effect-ext/Query";
import * as Predicate from "./Predicate.js";

/** A filter or sort key with no exact translation: `reason` says which part, on which `type`. */
export class Untranslatable extends Schema.TaggedError<
  Untranslatable,
  { readonly brand: unique symbol }
>()("Untranslatable", {
  type: Schema.String,
  reason: Schema.String,
}) {}

/** How a comparison uses its literal: for equality alone, or for its order. */
export type Use = "equality" | "order";

/** One field of a row, as a filter over it needs to know it. */
export interface Field {
  /** The stored literal a filter's value compares as, or why it has none. */
  readonly literal: (value: unknown, use: Use) => Result.Result<Predicate.Literal, string>;
  /** Whether a row may have no value here (`None`, or a missing key), which no comparison matches. */
  readonly optional: boolean;
  /** Whether `null` is one of the field's values, which `ne` matches as it does any other. */
  readonly nullable: boolean;
}

/** A relationship a filter may cross with `Exists`. */
export interface Relation {
  /** The field on this row the relationship joins from. */
  readonly localField: string;
  /** The rows it reaches. */
  readonly target: Source;
  /** The predicate that holds when a related row meets `where`. */
  readonly join: (where: Predicate.Predicate) => Predicate.Predicate;
}

/** The rows a filter tests: how its field and relationship names resolve. */
export interface Source {
  readonly type: string;
  /** The row's field of that name, or why a filter cannot use it. */
  readonly field: (name: string) => Result.Result<Field, string>;
  /** The relationship of that name, or why a filter cannot cross it. */
  readonly relation: (name: string) => Result.Result<Relation, string>;
}

type Translated = Result.Result<Predicate.Predicate, Untranslatable>;

const never = Predicate.not(Predicate.always);

const untranslatable = (source: Source) => (reason: string) =>
  new Untranslatable({ type: source.type, reason });

/** The field a top-level path names; a nested path is refused. */
export const fieldOf = (source: Source, path: string): Result.Result<Field, Untranslatable> =>
  Result.mapError(
    path.includes(".")
      ? Result.fail(`the nested path ${path} has no predicate`)
      : source.field(path),
    untranslatable(source)
  );

/** `atom` over `path`, false rather than unknown where the field is NULL. */
const guard = (path: string, field: Field, definite: boolean, atom: Predicate.Predicate) =>
  definite && (field.optional || field.nullable)
    ? Predicate.and(Predicate.isNotNull(path), atom)
    : atom;

/** Refused where a missing value and a `null` would answer differently: storage holds one NULL. */
const distinctNull = (
  source: Source,
  path: string,
  field: Field
): Result.Result<void, Untranslatable> =>
  field.optional && field.nullable
    ? Result.fail(
        untranslatable(source)(
          `${path} may be missing or null, which a predicate cannot tell apart`
        )
      )
    : Result.succeed(undefined);

const literalOf = (source: Source, path: string, field: Field, value: unknown, use: Use) =>
  Result.mapError(field.literal(value, use), (reason) =>
    untranslatable(source)(`${path} ${reason}`)
  );

const compare = (source: Source, node: Query.Compare, definite: boolean): Translated =>
  Result.gen(function* () {
    const path = node.field;
    const field = yield* fieldOf(source, path);
    const equality = node.op === "eq" || node.op === "ne";
    const literal = yield* literalOf(
      source,
      path,
      field,
      node.value,
      equality ? "equality" : "order"
    );
    if (literal === null) {
      if (!equality) return never;
      yield* distinctNull(source, path, field);
      return node.op === "eq" ? Predicate.isNull(path) : Predicate.isNotNull(path);
    }
    const atom = Predicate.compare(node.op, path, literal);
    if (node.op !== "ne" || !field.nullable) return guard(path, field, definite, atom);
    yield* distinctNull(source, path, field);

    return Predicate.or(Predicate.isNull(path), atom);
  });

const isIn = (source: Source, node: Query.In, definite: boolean): Translated =>
  Result.gen(function* () {
    const path = node.field;
    const field = yield* fieldOf(source, path);
    const literals = yield* Result.all(
      Array.map(node.values, (value) => literalOf(source, path, field, value, "equality"))
    );
    const values = Array.filter(literals, (literal) => literal !== null);
    const atom = guard(path, field, definite, Predicate.isIn(path, values));
    if (values.length === literals.length) return atom;
    yield* distinctNull(source, path, field);

    return Predicate.or(Predicate.isNull(path), atom);
  });

const present = (source: Source, path: string): Translated =>
  Result.gen(function* () {
    const field = yield* fieldOf(source, path);
    yield* distinctNull(source, path, field);

    return field.optional ? Predicate.isNotNull(path) : Predicate.always;
  });

const exists = (source: Source, node: Query.Exists, definite: boolean): Translated =>
  Result.gen(function* () {
    const relation = yield* Result.mapError(
      source.relation(node.relationship),
      untranslatable(source)
    );
    // The related rows are chosen by a `WHERE` of their own, so the guard starts afresh.
    const joined = relation.join(yield* go(relation.target, node.filter, false));

    return definite ? Predicate.and(Predicate.isNotNull(relation.localField), joined) : joined;
  });

const go = (source: Source, expr: Query.Expr, definite: boolean): Translated => {
  const all = (filters: ReadonlyArray<Query.Expr>) =>
    Result.all(Array.map(filters, (filter) => go(source, filter, definite)));
  return Match.value(expr).pipe(
    Match.tags({
      All: (): Translated => Result.succeed(Predicate.always),
      Compare: (node) => compare(source, node, definite),
      In: (node) => isIn(source, node, definite),
      Present: (node) => present(source, node.field),
      Text: (node): Translated =>
        Result.fail(
          untranslatable(source)(`the text test ${node.op} on ${node.field} has no predicate`)
        ),
      Exists: (node) => exists(source, node, definite),
      And: (node) => Result.map(all(node.filters), (each) => Predicate.and(...each)),
      // An empty `Or` matches nothing.
      Or: (node) =>
        Array.isReadonlyArrayNonEmpty(node.filters)
          ? Result.map(all(node.filters), (each) => Predicate.or(...each))
          : Result.succeed(never),
      Not: (node) => Result.map(go(source, node.filter, true), Predicate.not),
    }),
    // Later minors of effect-ext have filters the installed one may not.
    Match.orElse((other: { readonly _tag: string }): Translated =>
      Result.fail(untranslatable(source)(`the filter ${other._tag} has no predicate`))
    )
  );
};

/**
 * The predicate that admits exactly the rows of `source` that `filter`
 * matches, or {@link Untranslatable}: a text or period test, a nested path, an unknown
 * field or relationship, and a value the field cannot hold have none.
 *
 * Text is ordered by code point where `Query` orders it by UTF-16 code unit;
 * the two differ only for characters above U+FFFF.
 */
export const predicateResult = (source: Source, filter: Query.Expr): Translated =>
  go(source, filter, false);

/** One sort term of a subset. */
export interface OrderBy {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

/**
 * The sort terms a query's sort keys translate to. A NULL sorts last
 * ascending (ADR-0028), where `Query` sorts a missing value first.
 */
export const orderResult = (
  source: Source,
  sort: ReadonlyArray<OrderBy>
): Result.Result<ReadonlyArray<OrderBy>, Untranslatable> =>
  Result.all(
    Array.map(sort, ({ direction, field }) =>
      Result.map(fieldOf(source, field), () => ({ field, direction }))
    )
  );

/** How many rows from the start of its order a query's window reaches, if it ends. */
export const windowEnd = (query: {
  readonly offset: number;
  readonly limit: Option.Option<number>;
}): Option.Option<number> => Option.map(query.limit, (limit) => query.offset + limit);
