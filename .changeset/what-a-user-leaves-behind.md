---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

What one user leaves on a shared browser no longer reaches the next.

**Breaking, `legation`:**

- A `reset` that fails shuts the Client or engine until one succeeds: reads are empty, mutations fail with a `StoreError`, and pushes and pulls wait. Before, it went on with a half-reset replica. Call `reset` again; `SignOut.follow` does so by itself.
- A mutation made while a reset runs fails with a `StoreError` rather than being journaled for the next user.
- `HttpCache.ResponseCacheStore` gains `clear` and `watch`, which a custom store must implement.
- A tab and an engine host of different versions no longer agree on the key of a named query (`MirrorProtocol.namedKey`), so its rows stay empty until both run this version. Reload the tabs when the worker updates.

**Breaking, `legation-browser`:**

- `ServiceWorkerHost.run` / `start` require `identity`: who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. The host sends nothing while its replica belongs to someone else.
- `CacheApiHttpCache.fetchHandler` no longer stores, by default, a response marked `private` or `no-store`, or one to a request with `Authorization` that isn't `public`. Pass `cacheable` to decide for yourself. A response whose entry is removed while the network answers is not stored either.

**New:**

- `keepAnonymous: false`, on the store, `Client.make` and the engine, makes a sign-in reset the signed-out replica and quarantine its unsent writes, for browsers strangers share. By default whoever signs in still keeps both.
- `CacheApiHttpCache.identityScoped(name)` empties a response cache when another user takes over. Pass it as `identityScoped`, which `Client.make` now takes and which may be a list.
- `identityEpoch` counts a replica's changes of identity, `guardRequests` stops its requests while a check fails, and `transitionTo` says what a reset would do. `UndoManager.clear` forgets the history.

**Fixed:**

- `Paced` drops what it had buffered, and `Undo` its history, when another user takes over.
- A mirror drops the rows nobody in its tab reads any more, and ignores rows only another tab asked for.
- A row write, or a journal compaction, interrupted by a crash no longer leaves data that a reset misses, and a half-finished reset no longer leaves a pull cookie for rows that are gone.
- The OPFS SQLite store overwrites deleted rows on disk (`secure_delete`).
