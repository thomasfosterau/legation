---
"@thomasfosterau/legation": patch
---

Faster hot paths, with identical results: `Hash.contentHash` caches each object key list's sorted, quoted keys (versions are byte-identical, so stored CVRs stay valid); the PostgreSQL `evaluateMany` scanner for inexact JSON numbers is one pass and checks only number tokens that could be inexact; a push ensures each client's ledger row once per transaction rather than once per mutation; and `assemblePatch` appends ids without copying arrays. The docs of `fromCollection` and `TableMapping.versionColumn` now recommend a version column, which spares the content hash.
