---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Bound every HTTP request legation sends, so a server that accepts a request and never answers fails the call instead of holding it. Each adapter takes a `requestTimeout` option (a `Duration.Input`, default 30 seconds) covering the whole exchange, from sending the request to reading its answer:

- `JsonApiBackend` (and `JsonApiSync.layer`, which passes it through): a read, write or atomic batch past the bound fails with a `BackendError` that says it timed out.
- `RoomTransport` and `BindingTransport` (`@thomasfosterau/legation-alchemy-cloudflare`): a push, pull or read past the bound fails with a `TransportError`.
- `RpcTransport.fromOrigin`: each call over the HTTP fallback carrier fails with a `TransportError` past the bound. The WebSocket keeps its own `fallback.primaryTimeout`.
