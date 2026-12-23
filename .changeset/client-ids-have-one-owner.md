---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

A client id belongs to the first signed-in user who pushes with it, and a push under it from anyone else is refused as `Forbidden`. Before, anyone who learned a client's ids could push as that client and make its next writes be skipped as already applied (ADR-0045).

**Action required (SQL backend): the ledger table gains an `owner` column.** Run `SqlBackend.ledgerMigrations`, or add it by hand before upgrading. A ledger without it fails each push with a `BackendError` that names this migration, and writes nothing. Existing clients go to the first signed-in user who pushes with them.

```sql
ALTER TABLE sync_mutations ADD COLUMN owner TEXT;
```

- **A client that several people use needs an `identity`** (`Client.make({ identity })` or the store's `identity`, and `client.reset` when the session changes), so each of them gets a client id of their own. Without one, the second person's pushes are now refused.
- `IdentityResolver` takes an optional `principal`, which returns the user's id from the identity it resolved. A string or number identity needs none. An identity object without it is not protected, and the server warns once.
- `SyncContext.principal` carries that id. Set it if you call `Backend.applyMutations` with a context you build yourself.
- A backend built with `Backend.transaction` should add the `bind` step, and one written without it must refuse such a push with `ClientOwner.make` (on `./internal`): `BackendContract` rule 19 checks it.
- `JsonApiBackend`'s ledger store keeps the owners in `GroupLedger.owners`: a store you wrote must keep the field.
