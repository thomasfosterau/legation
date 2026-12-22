---
"@thomasfosterau/legation": minor
---

`Node.make(name, { local: true, ... })` declares a local node (ADR-0038), which `Collection.isLocal` reports on its derived collection. `Node.registry` throws `LocalCollectionError` when a synced node points an edge at a local one, and `Authorization.policy` throws it when its `filters` would serve a local collection. Local writes and reads come in a later release.
