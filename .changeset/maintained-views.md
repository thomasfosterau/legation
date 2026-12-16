---
"@thomasfosterau/legation": minor
---

Add `MaintainedView` on `./internal`: a public subset's ordered, capped windows, per group, kept in a `KeyValueStore` and updated from each write's change hints instead of reloaded (ADR-0037).
