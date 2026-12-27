---
"@thomasfosterau/legation": minor
---

Keep public rows once on a device, for every account on it. Declare a node `shared` and give `Accounts.open({ shared: { nodes, pull } })` the server's shared pull route: its public rows are then stored once, and each account reads them from there. `clearedByLock` has a lock delete them. Without `shared` nothing changes.

An account keeps its own copy of a shared collection where its user may see other rows than the public, and from a write of theirs until the public copy has caught up.

**Wire change, additive.** `PullResponse` gains an optional list, `notShared`: of the request's `sharedCollections`, those whose auth filter gives this user another scope than the public one. An older client ignores it. With an older server, which does not send it, a new client shares nothing. A client already using `sharedPulls` gets the field and needs no change.

**Storage change, additive.** The public rows are kept under a prefix of their own, `public/`, and an account's replica stores which shared collections are its own among its pulled windows. There is no migration, and an older version passes over both. If you go back to one, the public rows stay on the device, unread.

`Collection.make` and `Node.make` take `shared`, and `SharedPullHttp.sharedPull` takes `credentials: "omit"`.
