---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-jsonapi": patch
---

`ClientStore.makeMemory`, `Cvr.makeMemoryStore`, `FanoutBroker.makeInProcess`, `Introspection.fromServices`, `MirrorChannel.makeLoopbackPair` and `JsonApiSync.start` now run under a named span (`legation/ClientStore.makeMemory`, …). They are still `Effect` values, so callers don't change.
