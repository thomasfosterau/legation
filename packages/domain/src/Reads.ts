/**
 * Reads
 *
 * effect-domain reads as legation subsets. A read's rows are its type's
 * extent, which is the type's collection ({@link Collections}), so its subset
 * is that collection narrowed by the read's own filter for the parameters and
 * the caller's query, both translated from effect-ext's `Query` into
 * legation's `Predicate` (ADR-0028). The translation is exact or refused:
 *
 * - `Query` is two-valued (an absent or `None` field matches no comparison,
 *   and `Not` is plain negation) where `Predicate` is three-valued, so each
 *   atom is guarded by `IS NOT NULL`, which makes it definite on a NULL and
 *   the translated predicate admits exactly the rows `Read.evaluate` admits.
 * - `Exists` over a to-one relationship or its inverse becomes a correlated
 *   `Predicate.exists` between the two types' collections.
 * - A nested field path, a text test, an ordering comparison on a value whose
 *   JSON form does not order as it does (a `bigint`), an `Exists` over a
 *   to-many relationship or an unknown one, and a field the collection does
 *   not hold (a computed field, a sensitive one) are refused with
 *   {@link Untranslatable}.
 *
 * A subset with an `Exists` is answered on the server through a named query
 * ({@link named}), since a client predicate may not carry one.
 */

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Predicate, Query } from "@thomasfosterau/legation";
import type { Subset } from "@thomasfosterau/legation/internal";
import type { Read, Type } from "@thomasfosterau/effect-domain";
import type * as DomainQuery from "@thomasfosterau/effect-ext/Query";
import type { Collections } from "./Collections.js";
import * as JsonCodec from "./internal/JsonCodec.js";

/**
 * A read, its parameters or a query over it that has no exact translation to
 * a legation subset: `reason` says which part, on which `type`.
 */
export class Untranslatable extends Schema.TaggedError<
  Untranslatable,
  { readonly brand: unique symbol }
>()("Untranslatable", {
  read: Schema.String,
  type: Schema.String,
  reason: Schema.String,
}) {}

/** What a translation of one filter needs: the collections and the type whose rows it tests. */
interface Scope {
  readonly collections: Collections;
  readonly read: string;
  readonly type: Type.Any;
}

const refuse = (scope: Scope, reason: string): Result.Result<never, Untranslatable> =>
  Result.fail(new Untranslatable({ read: scope.read, type: scope.type.name, reason }));

/** The JSON literal a decoded `value` of `field` encodes to on a row. */
const literalOf = (
  scope: Scope,
  field: string,
  value: unknown
): Result.Result<Predicate.Literal, Untranslatable> =>
  Option.match(scope.collections.fieldSchema(scope.type, field), {
    onNone: () => refuse(scope, `${field} is not a field of ${scope.type.name}'s collection`),
    onSome: (schema) => {
      // An `Option` field's row codec encodes an `Option`; `Query` compares its inner value.
      const encoded = Result.orElse(Schema.encodeUnknownResult(schema)(value), () =>
        Schema.encodeUnknownResult(schema)(Option.some(value))
      );
      return Result.match(encoded, {
        onFailure: () => refuse(scope, `${field} cannot hold ${String(value)}`),
        onSuccess: (literal) =>
          P.isString(literal) || P.isNumber(literal) || P.isBoolean(literal)
            ? Result.succeed(literal)
            : refuse(scope, `${field}'s JSON form is not a scalar`),
      });
    },
  });

/** The field of a top-level comparison: a dotted path is refused. */
const topLevel = (scope: Scope, field: string): Result.Result<string, Untranslatable> =>
  field.includes(".")
    ? refuse(scope, `the nested path ${field} has no predicate`)
    : Option.isSome(scope.collections.fieldSchema(scope.type, field))
      ? Result.succeed(field)
      : refuse(scope, `${field} is not a field of ${scope.type.name}'s collection`);

/** `atom`, definite on a NULL `field`: `field IS NOT NULL AND atom`. */
const guarded = (field: string, atom: Predicate.Predicate): Predicate.Predicate =>
  Predicate.and(Predicate.isNotNull(field), atom);

const compare = (
  scope: Scope,
  node: DomainQuery.Compare
): Result.Result<Predicate.Predicate, Untranslatable> =>
  Result.flatMap(topLevel(scope, node.field), (field) =>
    node.op !== "eq" && node.op !== "ne" && P.isBigInt(node.value)
      ? refuse(scope, `${field} is a bigint, whose JSON form does not order as it does`)
      : Result.map(literalOf(scope, field, node.value), (literal) =>
          guarded(field, Predicate.compare(node.op, field, literal))
        )
  );

const isIn = (
  scope: Scope,
  node: DomainQuery.In
): Result.Result<Predicate.Predicate, Untranslatable> =>
  Result.flatMap(topLevel(scope, node.field), (field) =>
    Result.map(
      Result.all(Arr.map(node.values, (value) => literalOf(scope, field, value))),
      (literals) => guarded(field, Predicate.isIn(field, literals))
    )
  );

/**
 * The `Exists` over `relationship` from `scope.type`'s rows: a to-one
 * relationship joins its field to the range's ids, its inverse the subject's
 * ids to the relationship's field on the domain.
 */
const exists = (
  scope: Scope,
  node: DomainQuery.Exists
): Result.Result<Predicate.Predicate, Untranslatable> => {
  const { ontology } = scope.collections;
  const forward = Arr.findFirst(
    ontology.relationships(scope.type),
    (relationship) => relationship.name === node.relationship
  );
  if (Option.isSome(forward)) {
    const relationship = forward.value;
    return relationship.cardinality === "many"
      ? refuse(scope, `${relationship.name} is to-many, which no predicate joins`)
      : Result.map(translate({ ...scope, type: relationship.range }, node.filter), (where) =>
          Predicate.exists({
            collection: scope.collections.collectionOf(relationship.range),
            localField: relationship.name,
            foreignField: "id",
            where,
          })
        );
  }
  const backward = Arr.findFirst(
    ontology.inverses(scope.type),
    (inverse) => inverse.name === node.relationship
  );
  if (Option.isSome(backward)) {
    const relationship = backward.value.of;
    return relationship.cardinality === "many"
      ? refuse(scope, `${backward.value.name} inverts the to-many ${relationship.name}`)
      : Result.map(translate({ ...scope, type: relationship.domain }, node.filter), (where) =>
          Predicate.exists({
            collection: scope.collections.collectionOf(relationship.domain),
            localField: "id",
            foreignField: relationship.name,
            where,
          })
        );
  }
  return refuse(scope, `${node.relationship} is not a relationship of ${scope.type.name}`);
};

const all = (
  scope: Scope,
  filters: ReadonlyArray<DomainQuery.Expr>
): Result.Result<ReadonlyArray<Predicate.Predicate>, Untranslatable> =>
  Result.all(Arr.map(filters, (filter) => translate(scope, filter)));

const translate = (
  scope: Scope,
  expr: DomainQuery.Expr
): Result.Result<Predicate.Predicate, Untranslatable> =>
  Match.valueTags(expr, {
    All: () => Result.succeed(Predicate.always),
    Compare: (node) => compare(scope, node),
    In: (node) => isIn(scope, node),
    Present: (node) =>
      Result.map(topLevel(scope, node.field), (field) => Predicate.isNotNull(field)),
    Text: (node) => refuse(scope, `the text test ${node.op} on ${node.field} has no predicate`),
    Exists: (node) => exists(scope, node),
    And: (node) => Result.map(all(scope, node.filters), (each) => Predicate.and(...each)),
    // An empty `Or` matches nothing, as an empty `Predicate.or` may not.
    Or: (node) =>
      Arr.isReadonlyArrayNonEmpty(node.filters)
        ? Result.map(all(scope, node.filters), (each) => Predicate.or(...each))
        : Result.succeed(Predicate.not(Predicate.always)),
    Not: (node) => Result.map(translate(scope, node.filter), Predicate.not),
  });

/**
 * The predicate `filter` translates to over `type`'s collection, or
 * {@link Untranslatable}. `read` names the read in the error.
 */
export const predicateResult = (
  collections: Collections,
  read: string,
  type: Type.Any,
  filter: DomainQuery.Expr
): Result.Result<Predicate.Predicate, Untranslatable> =>
  translate({ collections, read, type }, filter);

/** The sort terms a query's sort keys translate to; a dotted path is refused. */
const orderOf = (
  scope: Scope,
  sort: ReadonlyArray<{ readonly field: string; readonly direction: "asc" | "desc" }>
): Result.Result<ReadonlyArray<Subset.OrderBy>, Untranslatable> =>
  Result.all(
    Arr.map(sort, (key) =>
      Result.map(topLevel(scope, key.field), (field) => ({ field, direction: key.direction }))
    )
  );

/**
 * The subset `read` selects for `params` and `query`: the read type's
 * collection, filtered by the read's own filter and the query's, sorted by
 * the query's sort keys and limited to its window's end. `offset` is not part
 * of a subset; a caller pages by slicing the rows. Sorting differs from
 * `Read.evaluate` in one place: a NULL sorts last ascending, where `None`
 * sorts first.
 */
export const subsetResult = <Rd extends Read.Any>(
  collections: Collections,
  read: Rd,
  params: Read.ParamsOf<Rd>,
  query?: DomainQuery.Query<Read.RowOf<Rd>>
): Result.Result<Subset.Subset, Untranslatable> => {
  const scope: Scope = { collections, read: read.name, type: read.type };
  const filters: ReadonlyArray<DomainQuery.Expr> =
    query === undefined ? [read.filter(params)] : [read.filter(params), query.filter];
  return Result.flatMap(all(scope, filters), (each) =>
    Result.map(orderOf(scope, query?.sort ?? []), (orderBy) => ({
      collection: collections.collectionOf(read.type),
      where: Predicate.and(...each),
      orderBy,
      limit:
        query === undefined
          ? undefined
          : Option.getOrUndefined(Option.map(query.limit, (limit) => query.offset + limit)),
      cursor: undefined,
    }))
  );
};

/** {@link subsetResult}, throwing {@link Untranslatable}. */
export const subset = <Rd extends Read.Any>(
  collections: Collections,
  read: Rd,
  params: Read.ParamsOf<Rd>,
  query?: DomainQuery.Query<Read.RowOf<Rd>>
): Subset.Subset => Result.getOrThrowWith(subsetResult(collections, read, params, query), identity);

/** A read as a named legation query: its definition, its client subset and its server subset. */
export interface Named<Rd extends Read.Any> {
  /** The named query, its args the read's parameters in their JSON form. */
  readonly query: Query.Query<Rd["name"], Read.ParamsOf<Rd>>;
  /** The subset the client renders, for `Query.registry`. */
  readonly local: (params: Read.ParamsOf<Rd>) => Subset.Subset;
  /** The subset the server syncs, for `Query.resolver`. */
  readonly server: (params: Read.ParamsOf<Rd>) => Effect.Effect<Subset.Subset>;
}

/**
 * `read` as a named query, so a client subscribes to it by name and the
 * server resolves its subset, `Exists` included. Its parameters are its
 * args, in their JSON form on the wire. A read's filter depends on its
 * parameters, so it is translated per call: `local` throws
 * {@link Untranslatable} and `server` dies with it when a call's filter has
 * no translation, a defect of the read's declaration that a test of each
 * named read finds.
 *
 * @example
 * ```ts
 * import { Ontology, Read, Type } from "@thomasfosterau/effect-domain";
 * import { Collections, Reads } from "@thomasfosterau/legation-domain";
 * import { Query } from "@thomasfosterau/legation";
 * import * as Schema from "effect/Schema";
 *
 * const Post = Type.make("Post", { fields: { status: Schema.String } });
 * const ontology = Ontology.make([Post]);
 * const Published = Read.make("Published", { ontology, type: Post }).where((_, post) =>
 *   post.eq("status", "published")
 * );
 * const named = Reads.named(Collections.make(ontology), Published);
 * const queries = Query.registry([named]);
 * console.log(named.local({}).collection);
 * // → Post
 * ```
 */
export const named = <Rd extends Read.Any>(collections: Collections, read: Rd): Named<Rd> => {
  const args = JsonCodec.typed<Read.ParamsOf<Rd>>(read.parameters);
  const local = (params: Read.ParamsOf<Rd>) => subset(collections, read, params);
  return {
    // SAFETY: `read` is an `Rd`, so its name is `Rd["name"]`; `Read.Any`
    // widens it to `string`.
    query: Query.make(read.name as Rd["name"], args),
    local,
    server: (params) => Effect.sync(() => local(params)),
  };
};
