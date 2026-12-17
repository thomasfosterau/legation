---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": patch
---

`Backend` gains an optional `ledger` method: a client group's `lastMutationIds` and `rejections` from one read. A pull's tail now reads both at once, so on `SqlBackend` it is one statement instead of two. `Backend.ledgerOf` falls back to the two methods for a backend without it, and `BackendContract` rule 13 checks that `ledger` agrees with them. A wrapper that overrides `lastMutationIds` or `rejections` should also override or drop `ledger`.
