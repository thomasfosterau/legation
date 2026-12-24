---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

An edge can point to rows of several types, and a row can hold a list of links.

- `Edge.oneOf(["books", "films"], { via: "subjectId", type: "subjectType" })` reaches several node types: the row holds the target's id in `via` and its type in `type`. Each target can declare the inverse `Edge.many`.
- `Edge.links(["people", "places"], { via: "entities" })` reads a to-many relationship from a list of `{ type, id }` on the row. It has no inverse and cannot be filtered by.
- `Edge.one(target, { via, optional: true })` declares a key that may be `null`.
- `NodeBridge` turns a relationship to an effect-jsonapi `Resource.family` into an edge to several types. Its new `links` and `through` options declare a many-to-many relationship as a list on the row or over a join resource, and its `edges` option takes several targets with a `type` field, for a dependent resource that names its parent by type and id.
- JSON:API documents, includes and writes answered from the replica cover all of these.

Breaking: `NodeBridge` gives a `Relationship.optional` a nullable key. It declared a required one before, so a row with no target failed to decode.

Breaking, on `./internal`: `Collection.Relationship` is a union of keyed and linked relationships (`Collection.isLinked` tells them apart); a query plan's edge has `targets` instead of `target`; and `Related`'s join engine names each foreign set by a key made of its collection and field, with the collection in `ObservedTarget.collection`.
