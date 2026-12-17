---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

A cursor window whose cursor names no live matching row (deleted, no longer matching, or never existing) is now empty on `MemoryBackend` and `SqlBackend`, pushed down or not, instead of restarting at the first page; its total is unchanged. The REST `list` handler therefore answers a stale or bogus `page[after]` with an empty page. New `Subset.seekWindow` / `Subset.seekCounted` give this rule over a whole relation; `Subset.window` keeps skipping an absent cursor row, as rows held for a cursor window (the client's, `JsonApiBackend`'s) never include it.
