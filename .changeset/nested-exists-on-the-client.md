---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-domain": patch
---

Sync a named query whose `Exists` nests in another, or crosses an `Edge.through`, on the client. Its pull was refused (`"Exists" is not allowed in a client predicate`), and every other subscription's pull with it.

The client asks for the rows the outer `Exists` tests without the inner one, and applies both itself, so it also syncs the outer rows that only the inner one rules out: for a join, every link row the user may read. Where those are too many, leave out the query's `local` half. `Predicate.widenExists` is the rewrite it uses.
