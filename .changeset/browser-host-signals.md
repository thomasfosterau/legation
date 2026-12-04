---
"@thomasfosterau/legation-browser": minor
---

`withBrowserConnectivity` takes the host's own signals: `online` and `visible` options, each a `HostSignal` (`get` and `subscribe`, the shape of Effect UI's `Query.Signal`). An app that renders with Effect UI passes `Query.Connectivity` and `Query.Visibility`, so the engine and Effect UI's query cache agree on when the page is online and visible. A signal given replaces the navigator's `online`/`offline` events or probe, or the `visibilitychange` listener; without one nothing changes. The package's `effect` floor is unchanged.
