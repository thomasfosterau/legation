---
"@thomasfosterau/legation": minor
---

Rows are typed by collection, as stored (ADR-0041). `Collection.StoredOf` / `Node.StoredOf` type a row as the replica holds it: the decoded type where that is what is stored (branded ids, refined numbers) and the encoded type where the schema transforms a field. `Predicate.on<Row>()` gives field-checked constructors returning `Predicate.Of<Row>`, which compose only with predicates over the same row; `evaluate`, `test` and `fieldValue` are typed by the row. A graph read's equality `where` checks each value's literal kind.

Breaking (types only): `Subset.for(collection)`, typed `ClientEngine` reads and graph reads (`Client.ResolvedRow`, `Client.RelatedOf`) now type rows by the stored row rather than the decoded one, so a schema that transforms a field (a `DateTime` stored as an ISO string) reads, and filters, as its stored type. `Subset.TypedPredicate` is now an alias of `Predicate.Typed`, and its composition takes typed predicates.
