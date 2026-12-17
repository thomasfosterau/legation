---
"@thomasfosterau/legation": minor
---

The sync server forgets a client group that has not pulled for `groupIdleTtl` (default 15 minutes) while nothing listens for its pokes: its subscriptions, last-synced view, streamed-pull session and cached named sets are dropped, and a room stops leasing its topics. Its next pull registers it again. If its poke stream reconnects first, the stream starts with a poke, so the client pulls. The activity log gains a `ClientGroupEvicted` entry, and the fan-out state is kept in persistent maps, so a pull no longer copies every group's entry.
