---
"@thomasfosterau/legation": patch
---

Drop the type assertions on raw field values. `Predicate.isLiteral` is new: whether a field value is a string, number or boolean. An `Exists` predicate's resolved values, and the `Related` join keys, now take only literal field values (a non-literal value joined nothing before either). An edge window orders its rows by `Predicate.compareLiterals` (text by code point, as the SQL backends and `evaluate` already do), and a SQL backend `versionColumn` read as a `bigint` is now the version's decimal text.
