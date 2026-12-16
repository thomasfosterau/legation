---
"@thomasfosterau/legation": minor
---

The SQL backend sends only a collection's declared columns, and pushes windows into SQL.

- **`TableMapping.columns`** lists the columns a mapping reads and sends. `SqlBackend.fromCollection` derives it from the collection's row schema, so a column the schema does not declare (a password hash, an internal flag) no longer leaves the server in `getRows` or a pull. A hand-written mapping without `columns` still reads every column: add the list to close it. The row's content-hash version is taken over the projected row, so rows of a mapping that gains `columns` get a new version once and are re-sent to every client on its next pull; nothing on the wire or in a client store changes shape.
- **Windows are pushed down** on SQLite and PostgreSQL (`Dialect.pushesWindow`): a read with `first` compiles to `ORDER BY … LIMIT n`, a cursor to a keyset predicate, and its total to `COUNT(*)` (`COUNT(*) OVER ()` inside `evaluateMany`), instead of reading the whole filtered table into memory. A window is pushed only when the mapping's `kinds` declare its id as `text` and every order field as `text`, `integer`, `double` or `boolean`; otherwise it is applied in memory as before. Results are unchanged (`BackendContract`).
- `Sql.compileSelect` takes an optional `columns` list, and `Sql.compileOrderBy` compiles a window's order with the engine's NULL ordering and id tie-break.
