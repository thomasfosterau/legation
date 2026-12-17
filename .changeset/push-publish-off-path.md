---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

A push no longer waits for its fan-out publish. `SyncServer` forks the publish into the server's scope from inside the push's uninterruptible commit region, so the push answers as soon as its transaction commits, and a slow or hung broker no longer holds a Room's request open for `publishTimeout`. The publish still runs to its bound, and pokes stay best effort (ADR-0009). `FanoutBus.publish` now publishes first and then renews the room's lease off the publish's path, only when the leased topics changed or the last registration is older than half a heartbeat, instead of registering on every publish.

`FanoutShard` keeps its leases in memory, loaded from storage once per instance. A publish reads no storage, and a renewal writes storage only when the stored lease would expire within two thirds of its TTL. Breaking: `FanoutShard.leases` is now a function, `leases(storage)`, returning `{ register(roomId, ttlMillis, now), live(now) }`, in place of an object whose methods took the storage as their first argument. `live` returns room ids in key order.
