# ADR-0040: Change-log pulls re-evaluate only the subscriptions a write touched

Date: 2026-12-22
Status: Accepted.

## Context

Every pull evaluates every subscription against the backend, then diffs the result against the CVR the cookie names. For a client holding many subscriptions over collections that rarely change, almost every evaluation returns what the CVR already says. The cost grows with the number of subscriptions, not with the number of writes.

## Decision

- `Backend.changeLog` is an optional seam: `position(context)` returns an opaque position in the backend's write history, and `changedSince(context, position)` returns `Some` of the collections written since it, or `None` when the backend cannot say (a position from another process, a pruned history). Guarantee 5 of the backend contract, and contract rule 18, require that it never omits a written collection; reporting more is allowed. A backend whose rows change outside `applyMutations` offers no change log.
- The sync server reads the position **before** it evaluates, and stores it in the new CVR with each subscription's answer (its entries and total), keyed by the subset's hash. The next pull asks `changedSince` for that position; a subscription whose collection and whose `Exists`-joined collections were not written reuses its stored answer, and the rest are evaluated as before. A write that lands between reading the position and evaluating is reported again on the next pull, so the race only re-evaluates.
- The granularity is the collection. A finer one (rows, predicates) would need the backend to report what each write touched in a shape the subset can be tested against, which is what change hints already do for invalidation; this decision leaves that alone.
- `MemoryBackend` keeps a change log (a commit counter and each collection's last written commit, under a per-instance epoch). The SQL backend keeps one when `SqlBackendConfig.changeLog` is set: a table of per-collection counters (plus an epoch row; where pushes run at SERIALIZABLE, a collection's count is the sum of 16 counters and a push bumps one of them at random, so that pushes to one collection rarely conflict) bumped inside the push transaction from the handlers' hints. It is opt-in because writes outside the push transaction would not bump it, and it needs a transactional executor.

## Consequences

- The stored CVR gains two optional fields, `position` and `subsets`. A CVR written before this change has neither and decodes as before; the pull that reads it evaluates everything and stores both. No migration is needed, and an older server reading a newer CVR ignores the fields.
- A CVR roughly doubles in size when the backend has a change log, since each subscription's answer is stored beside the merged rows. A backend without one stores neither field.
- A wrapper backend that does not forward `changeLog` (a per-request backend before it is acquired, an app's decorator) simply turns the optimisation off.

## Amendment, 2026-12-27: an idle pull does not load the CVR

An idle pull still decoded the whole CVR to learn that nothing had changed, at about 100 ms for 50,000 rows. A server now remembers, beside each reader's last view, that view's cookie, position and totals. A pull that presents that cookie, for the same identity, scope epoch and subsets, asks `changedSince` first. When nothing it reads was written, it answers from memory and keeps its cookie. In every other case it loads the CVR as before: a write, a `None` from the change log, other subscriptions, an older cookie, or a server that has not served the group.

- Nothing stored changes, so servers of different versions can share a CVR store.
- The rows were already in memory, for matching deletes in the fan-out. They are dropped with the reader.
- Idle pulls read the CVR at least every five minutes, so a store that drops what is used least, or expires what nobody reads, still sees it in use. If the store loses it sooner, the next changed pull is a reset patch, as before.
- A changed pull still loads and rewrites the whole CVR. A base plus deltas, or a CVR per collection, would avoid that but change the stored format, so they were left out until large views need them.
