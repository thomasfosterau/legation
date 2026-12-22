---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

`Edge.many` and `Edge.through` take a `select`: a client-local selection over each parent's rows after the edge's `where` (its target rows, or a through edge's join rows), such as `Edge.preferring("rank", ["preferred", "normal"])`, which shows the preferred rows if there are any and the normal ones otherwise. The edge still syncs every row its `where` admits; `Related` reads and the replica's JSON:API linkage show what the selection keeps. A `Collection.Relationship` carries it as `select`, and `Collection.applySelect` applies one.
