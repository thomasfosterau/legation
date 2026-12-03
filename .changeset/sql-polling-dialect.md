---
"@thomasfosterau/legation": patch
---

`PollingHintSource` takes a `dialect` option and quotes its detector query with it (it was always SQLite's quoting). A failed poll is now logged at `Warning`, once per collection until a later poll of it succeeds, instead of being skipped silently, and a defect in the poll loop is logged and reported.
