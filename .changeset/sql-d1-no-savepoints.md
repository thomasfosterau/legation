---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-alchemy-cloudflare": patch
---

`SqlBackend` sends no `SAVEPOINT`, `ROLLBACK TO SAVEPOINT` or `RELEASE SAVEPOINT` to an executor with `transactional: false` (D1), where a savepoint would open a transaction the backend doesn't control or be refused. A rejected mutation's writes then stay committed on D1, as `D1Executor` and `SqlBackend` now document: on D1, reject before writing.
