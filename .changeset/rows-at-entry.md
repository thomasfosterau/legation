---
"@thomasfosterau/legation-devtools": minor
---

Show a row as it was at an activity entry.

- `DevtoolsCore.rowsAt(rows)` reads the named rows' values now, confirmed and as reads see them, decoded like `rows`. It is served over a mirror by `hostRequests`.
- The overlay keeps the values of the rows each pull or reveal names, as the entry arrives and for as long as the entry stays in the timeline. An entry's detail shows them with the fields that changed since the last kept entry, and a row opened in the Rows tab lists its kept values.
