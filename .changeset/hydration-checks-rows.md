---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-svelte": patch
---

Hydration can check snapshot rows against the client's collections. `Hydration.hydrate`, `hydrateIfEmpty`, `hydrateUnpulled` and `makeGate` take an optional `{ collections }` (`Hydration.HydrateOptions`). Given it, every row is decoded with its collection's row codec before anything is written. A row that fails, or whose collection the client does not declare, fails the whole hydrate as a `StoreError` naming the collection, the row id and the failing paths, never the value. An engine host checks with its `registry` (or `nodes.collections`), and the SvelteKit `clientRuntime` with its `nodes.collections`.
