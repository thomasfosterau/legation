---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": patch
---

Shared anonymous pulls travel as a cacheable `GET` (ADR-0032). `SharedPullHttp.serve` (on `./internal`) answers it from the in-context `ServerHandler`: a patch with `Cache-Control: public, max-age=…` (`maxAge`, default 1 second), and a refusal, a malformed request or anything else with `no-store`, since a refusal can depend on the caller's credentials. `SharedPullHttp.sharedPull` sends it, and `SharedPullHttp.url` gives equal subscriptions one URL, so a CDN or Workers cache answers every reader at a cookie after the first. `RpcTransport.fromOrigin` now sets `sharedPull` to the `GET` at `/sync-shared` (`sharedPullPath`); the engine sends it only when built with `sharedPulls: true`.

The JSON error bodies and statuses the room's HTTP routes answer with move to the core as `HttpWire` (on `./internal`), which the `GET` shares. `RoomProtocol` re-exports them under the same names.
