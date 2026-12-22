---
"@thomasfosterau/legation": minor
---

Pulls re-evaluate only the subscriptions whose collections were written since the last pull, when the backend keeps a change log (ADR-0040). `Backend` gains an optional `changeLog` (`position`, `changedSince`), which `MemoryBackend` implements, and the backend contract a rule for it. Stored CVRs gain two optional fields (`position` and per-subscription answers); CVRs written by earlier versions still decode, and the first pull over one evaluates every subscription as before.
