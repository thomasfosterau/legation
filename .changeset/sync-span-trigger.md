---
"@thomasfosterau/legation": minor
---

Client pull and push spans carry a `trigger` attribute saying what started them (`poke`, `visibility`, `connectivity`, `reconnect`, `interval`, `mutation`, `push`, `subscribe` or `manual`). `Telemetry` documents the `Trigger` union and adds `CurrentTrigger` and `withTrigger`, so a caller can name the trigger of a pull or push it runs.
