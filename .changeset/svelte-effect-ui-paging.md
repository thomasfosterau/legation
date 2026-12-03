---
"@thomasfosterau/legation-svelte": minor
---

Align the live hooks with Effect UI's component queries. `useConnection` gains `more` (shaped like Effect UI's `Query.More`: `Available`, `Loading`, `End`, or `Failed` with the `error`), `items` and `pages`; a failed `loadMore` keeps the held pages and the next `loadMore` or `reset` clears it, and a window holding exactly the total a pull reported is at its `End` without an extra empty page. `hasMore` and `loading` stay as derived getters. `loadMore` now widens a read with `include`, and one over a connected Client, which it previously left at the first page. The live hooks take `dropPrevious` (show a waiting `Initial` rather than the previous rows while new inputs load) and `debounce` (a `Duration.Input` to wait after an input change before subscribing). `createClient` passes `idleTimeToLive` to a connected Client.
