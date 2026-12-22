---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-jsonapi": patch
---

Wire, storage and filter schemas decode numbers with `Schema.Finite` rather than `Schema.Number`, so `NaN` and `±Infinity` are refused, as ADR-0028 already says. No version of the engine writes them (JSON and the journal carry finite numbers only), so stored data and other tabs are unaffected; a JSON:API `filter` literal of `Infinity` on a `double` field is now refused instead of passed on.
