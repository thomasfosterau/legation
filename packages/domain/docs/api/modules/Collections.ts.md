---
title: Collections.ts
nav_order: 3
parent: Modules
---

## Collections.ts overview

Collections

One legation collection per type of an effect-domain ontology, holding the
type's extent: a row for every instance whose instance type is the type or
one of its subtypes (ADR-0004's "a type's collection is its extent"). A row
is the instance's encoded id, its instance type's name and the type's
exposed fields, each in its JSON form, with an `Option` as a nullable value
so a predicate tests it as SQL tests a nullable column. A sensitive field
never reaches a row (`FIELD-003`). An instance is stored once per type in
its instance type's ancestry: its own type's row carries every exposed
field, each supertype's only that supertype's.

---

## Exports Grouped by Category

- [utils](#utils)
  - [Collections (interface)](#collections-interface)
  - [FieldSchema (type alias)](#fieldschema-type-alias)
  - [OntologyView (interface)](#ontologyview-interface)
  - [Row (interface)](#row-interface)
  - [RowSchema (type alias)](#rowschema-type-alias)
  - [make](#make)

---

# utils

## Collections (interface)

The collections of an ontology, as `make` derives them.

**Signature**

```ts
export interface Collections {
  /** The ontology the collections are derived from. */
  readonly ontology: OntologyView;
  /** One node per type, named after it; pass it to `Client.make` and `Authorization.policy`. */
  readonly nodes: Node.NodeRegistry;
  /** The collection a type's extent is held in: the type's name. */
  readonly collectionOf: (type: Type.Any) => string;
  /** The JSON codec of a row of `type`'s collection. */
  readonly rowSchema: (type: Type.Any) => RowSchema;
  /** The JSON codec of one field of a row of `type`'s collection, `none` for a field it does not hold. */
  readonly fieldSchema: (type: Type.Any, field: string) => Option.Option<FieldSchema>;
  /**
   * The rows an instance is stored as, one in the collection of each type in
   * its instance type's ancestry. Dies when the instance's type is not in
   * the ontology or a field does not encode, both defects of the caller.
   */
  readonly rowsOf: (
    id: string,
    instance: Type.Instance<Type.Any>
  ) => Effect.Effect<ReadonlyArray<Row>>;
  /**
   * The instance a row of its own instance type's collection holds, `none`
   * for a row of a supertype's collection or one that does not decode. Its
   * open statements are empty, and a sensitive field is absent: neither is
   * in a row.
   */
  readonly instanceOf: (row: unknown) => Effect.Effect<Option.Option<Type.Instance<Type.Any>>>;
}
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Collections.ts#L57)

## FieldSchema (type alias)

The JSON codec of one field of a row: its decoded value to its JSON form.

**Signature**

```ts
type FieldSchema = JsonCodec.Json;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Collections.ts#L41)

## OntologyView (interface)

What the collections read of an ontology: an `Ontology.Ontology` is one.

**Signature**

```ts
export interface OntologyView {
  readonly types: ReadonlyArray<Type.Any>;
  get(name: string): Option.Option<Type.Any>;
  relationships(type: Type.Any): ReadonlyArray<Relationship.Relationship>;
  inverses(type: Type.Any): ReadonlyArray<Relationship.Inverse>;
}
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Collections.ts#L33)

## Row (interface)

One row an instance is stored as: its collection, its id and its encoded value.

**Signature**

```ts
export interface Row {
  readonly collection: string;
  readonly id: string;
  readonly value: R.ReadonlyRecord<string, unknown>;
}
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Collections.ts#L50)

## RowSchema (type alias)

The JSON codec of one row of a type's collection.

**Signature**

```ts
type RowSchema = Schema.Codec<R.ReadonlyRecord<string, unknown>, R.ReadonlyRecord<string, unknown>>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Collections.ts#L44)

## make

Derive one collection per type of `ontology`. Each node is named after its
type, keyed by the instance's encoded id, and declares every field with a
derivable literal kind filterable with every operator and sortable.

**Example**

```ts
import { Ontology, Type } from "@thomasfosterau/effect-domain";
import { Collections } from "@thomasfosterau/legation-domain";
import * as Schema from "effect/Schema";

const Work = Type.make("Work", { fields: { title: Schema.String } });
const Note = Type.make("Note", { supertypes: [Work], fields: { body: Schema.String } });
const collections = Collections.make(Ontology.make([Work, Note]));
console.log([...collections.nodes.collections.keys()]);
// → [ 'Work', 'Note' ]
```

**Signature**

```ts
declare const make: <Types extends Type.Any>(ontology: Ontology.Ontology<Types>) => Collections;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Collections.ts#L153)
