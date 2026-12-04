---
"@thomasfosterau/legation": minor
---

Report client handlers that don't replay the same way. Every optimistic `mutate` now runs the mutator's local handler a second time over the same rows into a recording writer (its writes not applied), and reports `Problems.HandlerNotReplayable` when the handler changed its args (`MutatedArgs`) or the two runs wrote differently (`DifferentWrites`), once per mutator and kind. The check is always on and costs one extra handler run per mutate.
