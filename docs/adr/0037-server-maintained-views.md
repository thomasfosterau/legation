# ADR-0037: Server-maintained views, kept current from change hints

Date: 2026-12-16
Status: Proposed. Amends [ADR-0027](0027-client-local-ivm-delta-model.md), whose incremental operators were client-local only.

## Context

An app that serves lists from its own HTTP API (a JSON:API index, a backlinks panel) recomputes each list from the database on every request, or caches it and evicts the whole collection on any write (`ReadThroughCache`). For a list whose rows change one at a time, both throw away work: the write that changed one row already says, in its `ChangeHint`, which row changed and its new value. ADR-0027 put `LiveView` and the `Incremental` operators in the client, over rows the client holds; nothing on the server applied a change to a stored result.

## Decision

- `MaintainedView` (on `./internal`) keeps one ordered, capped window per group of a subset (`collection`, `where`, `orderBy`, optional `groupBy`) in a `KeyValueStore`, and folds each write's `ChangeHint`s into it with `LiveView`'s `put` / `del`. A read is served from the window when it covers the requested range, and otherwise reloads from the backend and stores the first `capacity` rows.
- It applies only to **public** views: the window is shared by every reader, as ADR-0032's anonymous CVRs are, so a view never holds a row some reader may not see. Per-viewer reads stay on the sync tier.
- A hint that carries no values, or a value the view's schema refuses, bumps the view's generation, and every window misses until reloaded. A row's previous group comes from a reverse index the view keeps, since the SQL backend's hints carry new values only.
- Each window records the generation and group token it was stored under; a write bumps the group's token before folding. A window written by a read that raced a write carries the old token and is never served. This is exact over a store with one writer or serial operations, and best-effort over an eventually consistent one (Workers KV), where an expiry on the window keys bounds how long a lost update can last.
- A change the generation cannot be moved for (Workers KV refuses more than about one write a second to a key) leaves that instance reading through the view until a move succeeds. Other instances learn of it only from the expiry.
- A group with no rows is not stored, since a reader names the group.
- An incomplete window (the backend had more rows than `capacity`) holds a prefix of the order; a changed row that sorts after its last row stays out, since rows before it might not be held.

## Consequences

- ADR-0027's rule still holds for the client: derived combinators never widen what syncs. The server-side view is a cache of a serializable subset, not a derived tier.
- A view's correctness rests on every write to its collection reaching `apply` with values. A write path that skips it (a migration, a manual SQL change) must bump the generation or wait out the expiry.
- Joins and aggregates are out of scope: a view is one collection's subset, grouped.
