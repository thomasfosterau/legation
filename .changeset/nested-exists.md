---
"@thomasfosterau/legation": patch
---

Resolve a nested `Exists` (one inside another's `where`) innermost first, in every backend (ADR-0028 §3):

- `Predicate.resolveExists` resolves the inner `where` before handing a node to its resolver, so `MemoryBackend` and `Related.resolveExistsLocally` no longer treat a nested `Exists` as always true.
- `SqlBackend` reads each level through its own mapping (`readRelation ?? table`, tombstone, NULL foreign values dropped) instead of compiling it against a table named after the collection.
- `SqlBackend` now reads a foreign mapping's tombstone columns when it resolves an `Exists`, so a tombstoned foreign row no longer satisfies a correlation when the tombstone tests a column other than the foreign field.
- `Sql.compileWhere` leaves NULL foreign values out of an `Exists` subquery (`foreignField IS NOT NULL`).
- `BackendContract` adds rule 16: a backend resolves a nested `Exists` innermost first, or refuses it.
