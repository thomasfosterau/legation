---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

`Edge.many` and `Edge.paginated` take a `where`: a static filter predicate over the target's rows, ANDed into every window the edge registers. `Related` reads and the JSON:API linkage resolve the edge from the rows that meet it. `Node.registry` refuses a `where` whose fields or operators the target's filterable set does not admit.
