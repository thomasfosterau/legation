---
"@thomasfosterau/legation": patch
---

The client engine keeps the confirmed rows it has loaded across pulls and applies each pull's patch to them, so the first mutation or query after a pull no longer re-reads the whole collection from the store. The in-memory `ClientStore` copies each collection once per patch instead of once per row.
