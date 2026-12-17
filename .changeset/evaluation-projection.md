---
"@thomasfosterau/legation": minor
---

`SqlBackend` evaluates a subset over only the columns it reads (the id, the version, and the `where`, `orderBy` and tombstone fields) when its mapping declares `columns` and every such field is among them, so with a `versionColumn` a pull moves a few narrow columns per row rather than whole rows. PostgreSQL's `evaluateMany` arms build that object with `json_build_object`; the `Json` variant of `Sql.UnionRows` gains an optional `columnsJson`. A mapping without `columns`, or a subset reading a field outside them, still reads every column.
