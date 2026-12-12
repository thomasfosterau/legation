---
title: Reads.ts
nav_order: 6
parent: Modules
---

## Reads.ts overview

Reads

effect-domain reads as legation subsets. A read's rows are its type's
extent, which is the type's collection (`Collections`), so its subset
is that collection narrowed by the read's own filter for the parameters and
the caller's query, both translated from effect-ext's `Query` into
legation's `Predicate` (ADR-0028). The translation is exact or refused:

- `Query` is two-valued (an absent or `None` field matches no comparison,
  and `Not` is plain negation) where `Predicate` is three-valued, so each
  atom is guarded by `IS NOT NULL`, which makes it definite on a NULL and
  the translated predicate admits exactly the rows `Read.evaluate` admits.
- `Exists` over a to-one relationship or its inverse becomes a correlated
  `Predicate.exists` between the two types' collections.
- A nested field path, a text test, an ordering comparison on a value whose
  JSON form does not order as it does (a `bigint`), an `Exists` over a
  to-many relationship or an unknown one, and a field the collection does
  not hold (a computed field, a sensitive one) are refused with
  `Untranslatable`.

A subset with an `Exists` is answered on the server through a named query
(`named`), since a client predicate may not carry one.

---

## Exports Grouped by Category

- [utils](#utils)
  - [Named (interface)](#named-interface)
  - [Untranslatable (class)](#untranslatable-class)
  - [named](#named)
  - [predicateResult](#predicateresult)
  - [subset](#subset)
  - [subsetResult](#subsetresult)

---

# utils

## Named (interface)

A read as a named legation query: its definition, its client subset and its server subset.

**Signature**

```ts
export interface Named<Rd extends Read.Any> {
  /** The named query, its args the read's parameters in their JSON form. */
  readonly query: Query.Query<Rd["name"], Read.ParamsOf<Rd>>;
  /** The subset the client renders, for `Query.registry`. */
  readonly local: (params: Read.ParamsOf<Rd>) => Subset.Subset;
  /** The subset the server syncs, for `Query.resolver`. */
  readonly server: (params: Read.ParamsOf<Rd>) => Effect.Effect<Subset.Subset>;
}
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Reads.ts#L259)

## Untranslatable (class)

A read, its parameters or a query over it that has no exact translation to
a legation subset: `reason` says which part, on which `type`.

**Signature**

```ts
declare class Untranslatable
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Reads.ts#L45)

## named

`read` as a named query, so a client subscribes to it by name and the
server resolves its subset, `Exists` included. Its parameters are its
args, in their JSON form on the wire. A read's filter depends on its
parameters, so it is translated per call: `local` throws
`Untranslatable` and `server` dies with it when a call's filter has
no translation, a defect of the read's declaration that a test of each
named read finds.

**Example**

```ts
import { Ontology, Read, Type } from "@thomasfosterau/effect-domain";
import { Collections, Reads } from "@thomasfosterau/legation-domain";
import { Query } from "@thomasfosterau/legation";
import * as Schema from "effect/Schema";

const Post = Type.make("Post", { fields: { status: Schema.String } });
const ontology = Ontology.make([Post]);
const Published = Read.make("Published", { ontology, type: Post }).where((_, post) =>
  post.eq("status", "published")
);
const named = Reads.named(Collections.make(ontology), Published);
const queries = Query.registry([named]);
console.log(named.local({}).collection);
// → Post
```

**Signature**

```ts
declare const named: <Rd extends Read.Any>(collections: Collections, read: Rd) => Named<Rd>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Reads.ts#L295)

## predicateResult

The predicate `filter` translates to over `type`'s collection, or
`Untranslatable`. `read` names the read in the error.

**Signature**

```ts
declare const predicateResult: (
  collections: Collections,
  read: string,
  type: Type.Any,
  filter: DomainQuery.Expr
) => Result.Result<Predicate.Predicate, Untranslatable>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Reads.ts#L200)

## subset

`subsetResult`, throwing `Untranslatable`.

**Signature**

```ts
declare const subset: <Rd extends Read.Any>(
  collections: Collections,
  read: Rd,
  params: Read.ParamsOf<Rd>,
  query?: DomainQuery.Query<Read.RowOf<Rd>>
) => Subset.Subset;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Reads.ts#L251)

## subsetResult

The subset `read` selects for `params` and `query`: the read type's
collection, filtered by the read's own filter and the query's, sorted by
the query's sort keys and limited to its window's end. `offset` is not part
of a subset; a caller pages by slicing the rows. Sorting differs from
`Read.evaluate` in one place: a NULL sorts last ascending, where `None`
sorts first.

**Signature**

```ts
declare const subsetResult: <Rd extends Read.Any>(
  collections: Collections,
  read: Rd,
  params: Read.ParamsOf<Rd>,
  query?: DomainQuery.Query<Read.RowOf<Rd>>
) => Result.Result<Subset.Subset, Untranslatable>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Reads.ts#L227)
