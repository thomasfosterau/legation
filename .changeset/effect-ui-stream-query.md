---
"@thomasfosterau/legation": minor
---

New `StreamQuery` and `MutationCommand` modules connect the engine to Effect UI (`effect/ui`). `StreamQuery.Service(read)` defines an Effect UI stream query whose values are the client's answers to a read, holding back a cold, empty answer for a short grace so a component doesn't flash empty before the first pull. `MutationCommand.Service(mutation)` defines an Effect UI command that issues the mutation, optionally waiting for the server's acknowledgement (`acknowledge: true`, succeeding with `Outcome`) or for the refetch after it (`afterRefetch`). Both are on the root entry and have their own subpaths.

The `effect` peer floor rises to `^4.2.0`, the first release with `effect/ui`.
