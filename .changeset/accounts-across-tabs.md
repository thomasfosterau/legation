---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Hold several accounts on one device where tabs share an engine. `ElectedHost.runAccounts` elects a hosting tab over `Accounts`, and `ServiceWorkerHost.openAccounts` with `ServiceWorkerHost.start({ accounts })` does it in a worker, which a tab joins with `ServiceWorkerHost.connect`. Either gives the tab one `Client` and a `TabAccounts`: `switchTo({ last })` moves the tab and its host to whoever is signed in now, `list` and `remove` are those of `Accounts`, and `undecided` says when an account that never signed out has to be kept or locked first.

Each account has a channel of its own and only the active one is served, so a tab left on another account sees none of its rows, and a write from that tab fails rather than being taken as the next user's.

Nothing changes for `ElectedHost.run`, or for a worker without `accounts`. The channel protocol gains no message: the new requests are host-request kinds (`accounts/list`, `accounts/remove`, `accounts/join`). `EngineHost` gains `serveRequests`, and its `Host` a `releaseAll`.
