---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

One request can no longer make the server do or keep an unbounded amount of work (ADR-0046).

**Refused by default.** The sync server refuses these as `Invalid`, before it resolves an identity or calls the backend. Raise any of them with `limits` in the server's options:

- a push of more than 1,000 mutations (the client now sends at most 512 at a time)
- a pull or read of more than 500 subsets, or a read of more than 100,000 rows
- a filter of more than 1,000 predicates, or 10,000 in one request
- more than 100,000 values in one request's `in` lists, or 16 sort terms in a subset
- a client, group or cookie id longer than 1,024 characters

`JsonApiQuery.PageSize` gains `maxOffset`: a `page[offset]` past 10,000 is a 400. On Cloudflare, a request body over 10 MiB is a 413 (`maxBodySize` on the room and on `routeSync`).

**Bounded memory and storage.**

- The server keeps at most 10,000 client groups that nobody listens for (`maxIdleGroups`), and at most eight CVR lineages per user in each: a group that keeps pulling without a cookie loses the oldest.
- The in-memory CVR store holds 20,000 CVRs or 2 million rows, and drops the longest unused (`Cvr.makeMemoryStoreWith`). If you back `Cvr.makeKeyValueStore` with your own store, give it an expiry.
- A Cloudflare room deletes CVRs unused for 30 days, and the longest unused past 10,000 (`cvrs`). It records when each was last used under new `legation:cvr-used:` keys; stored CVRs need no migration.
- A Cloudflare fan-out shard sets an alarm that deletes lapsed leases, so its surface (`FanoutShard.ShardObject`) gains `alarm`. A shard class that spreads what `FanoutShard.make` returns needs no change.
- A room leases at most 1,000 topics (`maxTopics`), and whole collections past that.
- A client's 2,000 newest rejections are remembered.

**Less work per request.** Equal subsets are evaluated once, a sort that repeats a field no longer makes the SQL grow with the square of its terms, a push of many rejections writes the SQL ledger once, a JSON:API push binds its clients in one ledger write, and an `atomic:operations` batch that keeps being refused is sent in smaller parts after eight rounds.

An invalidation too long for the channel (64 KiB, `maxPayload`) is sent without its row values, then without its ids, and receivers match it by collection.
