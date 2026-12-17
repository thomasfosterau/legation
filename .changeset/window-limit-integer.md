---
"@thomasfosterau/legation": minor
---

Wire format: a `Subset`'s `limit` now decodes only as a non-negative integer, so a push or pull carrying `2.5`, `-1` or `NaN` is refused rather than windowed differently by the server (`slice`) and the client (`LiveView`). `Query.plan` / `planResult` / `tryPlan` refuse a read whose `first`, `offset` or an `include`'s `first` is not a non-negative integer with a `QueryError`.
