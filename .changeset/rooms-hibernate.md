---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Rooms can hibernate. `FanoutBus.makeLeased` builds the bus without its heartbeat timer and returns `renew` for the host to call, with `extraTopics` and `onRegistered` options. The Cloudflare room now renews its shard leases from its Durable Object `alarm` (a new member of `Room.RoomObject`, which the app's room class must expose), re-arming it only while the room has poke sockets, and persists its leased topic set under the storage key `legation:room:topics` so a woken or rebuilt instance leases it again before any client pulls. `heartbeat` is now the alarm interval.
