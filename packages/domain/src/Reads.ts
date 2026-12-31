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
 *   atom under a `Not` is guarded by `IS NOT NULL` (`QueryFilter`
 *   in the core) and the translated predicate admits exactly the rows
 *   `Read.evaluate` admits.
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

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Predicate as RowPredicate, Query } from "@thomasfosterau/legation";
import { QueryFilter as Filter, type Subset } from "@thomasfosterau/legation/internal";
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

/** A type's collection as `Filter` sees its rows: declared fields and relationships. */
const sourceOf = (collections: Collections, type: Type.Any): Filter.Source => ({
  type: type.name,
  field: (name) =>
    Option.match(collections.fieldSchema(type, name), {
      onNone: () => Result.fail(`${name} is not a field of ${type.name}'s collection`),
      onSome: (schema) =>
        Result.succeed({
          // An absent or `None` value is a NULL in the row, and no value of the field is.
          optional: true,
          nullable: false,
          literal: (value, use) => literalOf(schema, value, use),
        }),
    }),
  relation: (name) => relationOf(collections, type, name),
});

/** The JSON literal a decoded `value` encodes to on a row. */
const literalOf = (
  schema: Schema.Codec<unknown>,
  value: unknown,
  use: Filter.Use
): Result.Result<RowPredicate.Literal, string> => {
  if (use === "order" && Predicate.isBigInt(value)) {
    return Result.fail("is a bigint, whose JSON form does not order as it does");
  }
  // An `Option` field's row codec encodes an `Option`; `Query` compares its inner value.
  const encoded = Result.orElse(Schema.encodeUnknownResult(schema)(value), () =>
    Schema.encodeUnknownResult(schema)(Option.some(value))
  );
  return Result.match(encoded, {
    onFailure: () => Result.fail(`cannot hold ${String(value)}`),
    onSuccess: (literal) =>
      Predicate.isString(literal) || Predicate.isNumber(literal) || Predicate.isBoolean(literal)
        ? Result.succeed(literal)
        : Result.fail("has no scalar JSON form"),
  });
};

/**
 * The relationship `name` from `type`'s rows: a to-one relationship joins its
 * field to the range's ids, its inverse the subject's ids to the
 * relationship's field on the domain.
 */
const relationOf = (
  collections: Collections,
  type: Type.Any,
  name: string
): Result.Result<Filter.Relation, string> => {
  const { ontology } = collections;
  const relation = (localField: string, foreignField: string, to: Type.Any): Filter.Relation => ({
    localField,
    target: sourceOf(collections, to),
    join: (where) =>
      RowPredicate.exists({
        collection: collections.collectionOf(to),
        localField,
        foreignField,
        where,
      }),
  });
  const forward = Array.findFirst(ontology.relationships(type), (each) => each.name === name);
  if (Option.isSome(forward)) {
    return forward.value.cardinality === "many"
      ? Result.fail(`${name} is to-many, which no predicate joins`)
      : Result.succeed(relation(name, "id", forward.value.range));
  }
  const backward = Array.findFirst(ontology.inverses(type), (each) => each.name === name);
  if (Option.isSome(backward)) {
    const { of } = backward.value;
    return of.cardinality === "many"
      ? Result.fail(`${name} inverts the to-many ${of.name}`)
      : Result.succeed(relation("id", of.name, of.domain));
  }
  return Result.fail(`${name} is not a relationship of ${type.name}`);
};

/** `result` with its failure naming `read`. */
const inRead = <A>(
  read: string,
  result: Result.Result<A, Filter.Untranslatable>
): Result.Result<A, Untranslatable> =>
  Result.mapError(result, ({ reason, type }) => new Untranslatable({ read, type, reason }));

/**
 * The predicate `filter` translates to over `type`'s collection, or
 * {@link Untranslatable}. `read` names the read in the error.
 */
export const predicateResult = (
  collections: Collections,
  read: string,
  type: Type.Any,
  filter: DomainQuery.Expr
): Result.Result<RowPredicate.Predicate, Untranslatable> =>
  inRead(read, Filter.predicateResult(sourceOf(collections, type), filter));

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
  const source = sourceOf(collections, read.type);
  const filters: ReadonlyArray<DomainQuery.Expr> =
    query === undefined ? [read.filter(params)] : [read.filter(params), query.filter];
  return inRead(
    read.name,
    Result.gen(function* () {
      const each = yield* Result.all(
        Array.map(filters, (filter) => Filter.predicateResult(source, filter))
      );
      const orderBy = yield* Filter.orderResult(source, query?.sort ?? []);

      return {
        collection: collections.collectionOf(read.type),
        where: RowPredicate.and(...each),
        orderBy,
        limit: query === undefined ? undefined : Option.getOrUndefined(Filter.windowEnd(query)),
        cursor: undefined,
      };
    })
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
