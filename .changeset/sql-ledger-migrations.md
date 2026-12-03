---
"@thomasfosterau/legation": minor
---

`SqlBackend.ledgerMigrations()` ships the mutation ledger's schema as an `effect/sql` `Migrator` loader. Its steps are idempotent, so a ledger created by hand from the README, with or without the `rejections` column, adopts it without error.
