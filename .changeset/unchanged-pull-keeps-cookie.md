---
"@thomasfosterau/legation": minor
---

A pull whose view did not change (no puts, no deletes, same scope epoch) now answers with the cookie it was given, and writes no CVR and drops none. A streamed pull that would send a kept cookie with the same watermarks, rejections and totals the session last sent no longer pokes the client; it counts in `legation_pokes_suppressed_total`. Clients see the same rows; only the cookie no longer changes on an empty pull.
