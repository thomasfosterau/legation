---
"@thomasfosterau/legation": minor
---

New `checkReplayable: "always" | "never"` option on `Client.make` and `ClientEngine.make`. `"always"`, the default, keeps today's behaviour: each optimistic mutate rehearses its handler and reports `HandlerNotReplayable`. `"never"` runs each handler once per mutate, for an app with heavy handlers that has already checked them.
