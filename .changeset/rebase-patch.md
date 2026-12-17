---
"@thomasfosterau/legation": minor
---

A pull that lands while mutations are pending no longer rebuilds every observed query on the collections it touches. The client patches the rows the rebase can have moved (the pull's rows and the rows the optimistic overlay wrote before and after it) with their new effective values, so observers update incrementally while the user edits. It still rebuilds when the overlay before the pull was not materialized, when replaying the journal fails, and on a `Clear`.
