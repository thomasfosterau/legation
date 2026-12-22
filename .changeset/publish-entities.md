---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Out-of-band writers that know which entities changed, but not their rows, can poke the rooms leased on them. `FanoutTopics.topicsForEntities` (on `./internal`) derives each entity's coarse topic and a fine topic per derivable key it names, and `DurableFanoutBroker.publishEntities` publishes them through the shard and room namespaces, as `publishOutOfBand` does for change hints.
