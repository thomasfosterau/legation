---
"@thomasfosterau/legation": minor
---

Add `ReplicaReactivity`, which publishes each change the replica reveals (a pull, a rebase, an optimistic write or its reversal) to `effect/reactivity`'s `Reactivity` service as one invalidation keyed `{ [collection]: [rowIds] }`, so an Effect UI query or a `Reactivity.query` atom keyed on a row re-runs when the replica changes it. `ClientEngine` gains `revealedChanges`, the scoped subscription it reads.
