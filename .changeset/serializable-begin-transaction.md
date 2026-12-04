---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
"@thomasfosterau/legation-devtools": minor
"@thomasfosterau/legation-svelte": minor
---

`PgExecutor` starts each push's transaction with `BEGIN ISOLATION LEVEL SERIALIZABLE`, through effect's `SqlClient.BeginTransaction`, instead of following `BEGIN` with `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`: one round trip fewer per push (two through Hyperdrive or a pooler).

- `SqlExecutor` has a new optional `serializableTransaction`. When the dialect has a `serializable` statement (`Sql.postgres`), `SqlBackend` runs each push in it if the executor provides one, and otherwise falls back to `transaction` with the statement first, as before. A wrapper that overrides `transaction` should override `serializableTransaction` too, or drop it.
- `PgExecutor` refuses a push nested in a transaction of the same client with a `BackendError` rather than running it as a savepoint at the outer transaction's level, so a nested push still fails as it did.
- `PgExecutor.Client` now picks `transactionService` as well as `unsafe` and `withTransaction`. Every `effect/sql` client has it.
- The `effect` peer floor rises from `^4.0.0` to `^4.0.6`, the first release with `SqlClient.BeginTransaction`.
