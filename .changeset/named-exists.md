---
"@thomasfosterau/legation": minor
---

A named query whose local subset has an `exists` filter no longer treats it as true. Each pull also asks for the rows the filter tests (its collection where its `where` holds), and `queryNamed` / `observeNamed` resolve the filter against them, as a backend does, so the local answer matches the server's once they are pulled. `Predicate.existsNodes` lists a predicate's `exists` nodes.
