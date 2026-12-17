---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": patch
---

New `SyncServer.readSubsetsCounted` (on `./internal`): `readSubsets` with the request's total beside its rows, from one pass through the filterable check, `onRead` middleware and auth filters, and, on a backend with `evaluateCounted`, one evaluation. The REST `list` handler uses it for its root read, so `meta.total` costs no second authorisation or evaluation; the total is the same.
