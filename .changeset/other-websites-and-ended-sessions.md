---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Refuse sync requests from other websites, and stop streaming rows after a session ends (ADR-0049).

**Breaking:**

- `RpcTransport.layerHandlers` and `layerHandlersWith` require an `OriginGuard`. Wrap each RPC protocol in `RpcTransport.sameOrigin(...)`, which answers a request from another website's page with a 403, or provide `RpcTransport.originUnchecked` when no browser reaches the server.
- `Worker.routeSync` answers a request from another website's page with a 403. Name any other origin your pages are served from in `allowedOrigins`.
- `Room.RoomObject` has a `disconnect` method, so a hand-written room implements it.

**Added:**

- `pokeIdentityTtl` (default 30 seconds): how long a poke stream's identity is trusted before a streamed patch resolves it again.
- `Room.make` takes `maxSocketAge` (default 15 minutes), after which a poke socket is closed and its client dials again, and `maxSockets` (default 10,000). `disconnect()` on a room closes its sockets at once, for when you revoke a user's sessions.
- `RequestOrigin` on `./internal`, for a carrier of your own.
