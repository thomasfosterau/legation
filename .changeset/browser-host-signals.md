---
"@thomasfosterau/legation-browser": minor
---

`withBrowserConnectivity` follows Effect UI's `Query.Connectivity` and `Query.Visibility` when the context provides them, so the engine and Effect UI's query cache agree on when the page is online and visible. The `online` and `visible` options pass a `Query.Signal` directly instead. A signal replaces the navigator's `online`/`offline` events or probe, or the `visibilitychange` listener; without one nothing changes.

The `effect` peer floor rises to `^4.2.0`, the first release with `effect/ui`.
