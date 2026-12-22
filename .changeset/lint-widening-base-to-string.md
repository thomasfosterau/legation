---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-jsonapi": patch
"@thomasfosterau/legation-svelte": patch
---

Name the return types that were anonymous: `Incremental.Diffed` for `diff`, `SpecExport.Document` as an interface, and `QueryMany` for `useQueryMany`. The row comparator's last-resort order for values of the same non-literal type (objects, arrays, dates) now uses their `Formatter.format` text instead of `String`, so dates order by ISO time and distinct objects no longer tie.
