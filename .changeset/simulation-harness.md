---
"@thomasfosterau/legation": minor
---

Add `@thomasfosterau/legation/testing` with `Simulation`, a model-based convergence harness for an app's mutations. `Simulation.check` generates scenarios on several in-process clients over one server (mutations, pushes, pulls, connectivity changes, restarts), checks that no handler was reported not replayable or uncovered, that every journal drains, and that every client's reads equal the server's, and reports a failure as a shrunk scenario with a replay token. `Simulation.commands` and `Simulation.run` are its two halves.
