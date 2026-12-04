---
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

`RoomTransport`'s `status` now follows its HTTP tier instead of the poke socket: `"connected"` after a push, pull or read succeeds and `"disconnected"` after one fails with a `TransportError`. A poke socket that can't open (header auth, a proxy that blocks WebSocket upgrades) no longer keeps the client at `"connecting"` and stops the sync loop's push and pull on connect. The socket's own state moves to the new `socketStatus` and `socketStatusChanges`, on the `RoomClientTransport` that `make` now returns. The poke stream emits a poke when it is subscribed and each time the socket opens, so the first pull settles `status` and a re-opened socket catches up the pokes it missed. `headers` now says it reaches the HTTP calls only: the socket authenticates by cookie.
