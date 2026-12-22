---
"@thomasfosterau/legation": minor
---

Add local mutations (ADR-0038 §3). `Mutation.local(name, args, handler)` declares a mutation that writes only local collections: issuing it runs the handler once against the confirmed rows and commits its writes in one batch, with no mutation id, journal entry or push. A `Mutation.Service` takes `local: true` for the same. Reads of a local collection answer its local rows, ordinary mutations may read them but not write them, and a write across the local/synced line fails with a `LocalWriteMismatch` (the `cause` of the `MutatorError`). Local collections are never subscribed or pulled, and a local mutation cannot be submitted as a form. `Client.make` takes the local collections from the graph's `local` nodes; `ClientEngine.make` takes them as `localCollections`.
