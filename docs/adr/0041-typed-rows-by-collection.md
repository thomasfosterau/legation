# ADR-0041: Rows are typed by collection, as stored

Date: 2026-12-22
Status: Accepted (issue #696, owner decision 2026-12-21: option 2, typed by collection).

## Context

Row values are `unknown` through most of the engine core. A typed layer already existed in places: `Subset.for(collection)` checked a `where`'s field names and literals, typed `ClientEngine.query` / `observe` refined rows to the collection's row type, and graph reads (`Client.query` over a registered graph) typed each row's `value` by its node. All three typed rows by the schema's **decoded** type.

The replica never decodes (ADR-0014): it holds each row in the encoded form its schema writes, predicates evaluate that form (ADR-0028), and reads hand it back unchanged. For any schema that transforms a field, the decoded type is wrong. A `DateTime` attribute stored as an ISO string was typed `DateTime.Utc`, and `Subset.for(events).make({ where: (p) => p.lt("at", someDateTime) })` type-checked and then compared a `DateTime` object against a string, which never matches. Predicates themselves carried no row type, so predicates built over two collections combined freely.

The owner chose option 2 of the issue: each collection's row type flows through the subset, predicate and view layers, so predicates type-check their field paths.

## Decision

1. **The row type is the stored row.** `Collection.Stored<A, I>` types each field of the encoded form `I` as its decoded type where that value is also what is stored (a branded id is a string, a refined number a number) and as its encoded type where the schema transforms it. It is shallow: a nested object that a schema transforms anywhere inside is typed as encoded. `Collection.StoredOf<C>` and `Node.StoredOf<N>` apply it; `RowOf` stays the decoded type, for what a read class's schema decodes to.
2. **Predicates carry their row.** `Predicate.Of<Row>` is a `Predicate` with the row as an invariant phantom. `Predicate.on<Row>()` gives the field-checked constructors (`Predicate.Typed<Row>`): fields must hold a filterable literal (`Predicate.FieldOf<Row>`), literals must match the field's type, and `and` / `or` / `not` take only predicates over the same row. An untyped `Predicate` is assignable to every `Of<Row>`, as the escape hatch. `evaluate` and `test` check the row against the predicate's row type, and `fieldValue` returns a typed row's field type.
3. **Subsets and reads use it.** `Subset.for(collection)` builds over `StoredOf`, so typed engine reads return stored rows. Graph reads type `value` and included rows by `Node.StoredOf`, field names in a read are the stored row's, and an equality `where` checks each value against its field's literal kind (`string`, `number`, `boolean`, or `null` for `IS NULL`); a branded id compares as its base string.
4. **Everything stays data.** The phantom never exists at runtime; a typed predicate is the same tree, on the wire and in storage, as an untyped one. Nothing here changes a protocol or storage format.

## Consequences

- Breaking for types only: an app whose schema transforms a field now sees the stored type in typed reads and must pass stored literals to typed predicates. Apps whose schemas only brand or refine see no change. A read class (`Query.Service`) still decodes with its own schema.
- Untyped surfaces (`Subset.make`, the plain constructors, `LocalRow`) are unchanged; the typed layer is additive over them, as ADR-0006 wants.
- Later steps, as they are needed: `Edge` conditions typed against the target node, and the view layers (`LiveView`, `MaintainedView`, `Incremental`) parameterised by the stored row.
