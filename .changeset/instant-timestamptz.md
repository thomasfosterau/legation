---
"@thomasfosterau/legation": minor
---

`SqlBackend` decodes a column declared `instant` to ADR-0028's fixed `Date#toISOString` text: a driver's `Date` (a PostgreSQL `timestamptz`) and `row_to_json`'s offset text both. The local re-filter and sort after the `WHERE` now agree with it, so `evaluate` no longer drops the rows a `Compare` on such a column matched, nor orders them by weekday name, and `evaluateMany` no longer compares offset text by code point. `getRows` carries the same text, so a row whose `instant` column the driver gave as a `Date` gets a new content-hash version once (one re-put per client). Sub-millisecond precision is truncated: store instants as `timestamptz(3)`.
