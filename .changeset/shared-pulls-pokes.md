---
"@thomasfosterau/legation": minor
---

A client that pulls subscriptions through shared conversations is now poked when their rows change. The session pull names those collections in a new optional `PullRequest.sharedCollections` field (an additive wire change: older servers ignore it, and older clients don't send it), and the server pokes the group on any write to one of them. While shared conversations are followed, the engine pulls on a streamed patch instead of applying it.
