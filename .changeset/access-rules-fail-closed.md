---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Refuse what an app leaves unsaid about access (ADR-0048).

**Breaking:**

- `Authorization.policy` without `collections` lets clients filter and sort by `id` alone. Pass the node registry's `collections`, or `Authorization.filtersUnchecked` to allow any field. `Room.make` fills them in from its `nodes`. A client's `Exists` is always refused.
- A `SyncMiddleware` without `onRead` runs fallthrough reads through `onPull`, and `Authorization.passthroughMiddleware` no longer has an `onRead`.
- `JsonApiBackend.make` requires `authorizeWrite`: a rule asked about each write before it is sent, or `JsonApiBackend.upstreamAuthorizes` when the upstream sees the caller's own credentials.
- `Worker.routeSync` answers shared pulls only with `sharedCache` or `sharedPulls: true`, a room answers them only with `shared`, and an anonymous caller's push is a 401 unless `anonymousWrites` is `true`.
- `Authorization.namedSet` fails, and so binds nothing, when a member is not text, a number or a boolean, or when no row has the member field.

**Fixed:**

- `JsonApiBackend` reads every page of a listing, and fails one that stays incomplete instead of answering with its first page.
- `JsonApiBackend` answers a request with the row values it evaluated, not ones cached since.
- `SqlBackend` hides rows by a tombstone compared with a boolean when the database returns `0` / `1`, and keeps an `Exists` in SQL when its foreign values have no literal form (`bigint`).
- `MaintainedView` drops a window that missed a change instead of applying the next change to it.
