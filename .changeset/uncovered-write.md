---
"@thomasfosterau/legation": minor
---

Report `Problems.UncoveredWrite` when a mutation's optimistic write lands on a row no active subscription admits, either as the row was before the write or as written, so the write would disappear from the view once the mutation is confirmed. It names the mutator, the collection and the row id, never the value, and is reported once per mutator and collection. Deletes never report, and a paginated window counts by its predicate, not its limit.
