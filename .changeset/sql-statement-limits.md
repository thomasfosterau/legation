---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": patch
---

The SQL backend keeps each statement within the database's limits. `Sql.Dialect` gains `maxParams` and `maxCompoundTerms` (SQLite: 32,766 and 500; PostgreSQL: 65,535), and the new `Sql.d1` dialect binds at most 100 parameters, for D1 and Durable Object SQLite: pass it to `SqlBackend.make` there. `evaluateMany` splits a pull's `UNION ALL` into as many statements as the limits need, and a resolved `Exists` whose values would take more than a quarter of `maxParams` stays a subquery against the mapped relation, skipping tombstoned and NULL rows, instead of a list of literals. `Sql.compileWhere` takes `relations` for those subqueries, and an `Exists` subquery's local field now takes its declared text collation, as an `In` does.
