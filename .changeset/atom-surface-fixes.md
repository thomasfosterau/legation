---
"@thomasfosterau/legation": patch
---

Fix the Atom surface (`EngineAtoms`, `LiveQuery`):

- `EngineAtoms.fromLayer` keeps its runtime alive, so the engine is built once per registry instead of being rebuilt (store reopened, sync restarted) each time every engine atom unmounts. Disposing the registry releases it.
- `mutation` and `mutationWithAck` run overlapping calls concurrently instead of interrupting the call still running. The new `mutationWithAckFor(key)` gives a caller its own atom, so it gets its own authoritative outcome.
- Live query, named query, aggregate and `mutationsFor` atoms are memoised with `Atom.family`, so an atom nothing holds can be collected instead of being cached forever.
