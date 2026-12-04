---
"@thomasfosterau/legation": minor
---

Rebuild `BusBrokers.makeWebSocketBroker` on Effect's `Socket`, so a relay that closes or errors is seen and re-dialled instead of silently stopping invalidations. Breaking on `./internal`:

- `makeWebSocketBroker(options?)` now takes the `Socket.Socket` from context (build it with `Socket.makeWebSocket(url)` and your runtime's `WebSocketConstructor`) and needs a `Scope`; `WebSocketLike` is removed.
- A dropped connection is re-dialled on `options.retry` (default: exponential back-off from 200 ms, capped at 5 s, forever). When that schedule ends, every subscription fails with the new `WebSocketBrokerError`.
- `publish` goes through the socket's writer and fails with a `WebSocketBrokerError` instead of dying when the relay is down past `options.timeout` (default 5 s) or the send throws.
- `BusBroker` takes an error type, `BusBroker<E = never>`. `InvalidationBus.makeSerialized` accepts any broker: it logs and drops a failed publish, and logs a failed subscription at `Error` and ends the bus's stream, so sessions fall back to pulling.
