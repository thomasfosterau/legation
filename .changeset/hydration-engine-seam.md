---
"@thomasfosterau/legation": minor
---

`ClientEngine.hydrate` now writes snapshots under the engine's pull and overlay locks, then reloads its views, indexes and mutation tracking. Hosted hydration uses this path, so decorated stores cannot detach a write from its engine and hydration cannot cross an in-flight pull. `Hydration.hydrate` remains for stores without a running engine. The module-global engine registry and `ClientEngine.resyncAttachedEngines` are removed; `ClientEngine.withPullsHeld` now also supplies a hydration callback for work already holding the pull lock.
