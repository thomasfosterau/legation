---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

`Edge.through(target, { join, from, to, where })` declares a many-to-many edge over a join node: the targets the join rows' `to` edge points at, for the join rows whose `from` edge points at the parent, in join-row order and each once. `Related` reads, the auto-subscribing read and the coverage check sync the join rows and then the targets they key; `Related.queryVia` fetches them in two batches. A `Collection.Relationship` carries the join hop as `through`.

Breaking: `Related.windowsFor` takes a row reader (`(subset) => Effect<rows>`) and returns an `Effect`, because a through edge's target window is keyed by join rows read from the replica.
