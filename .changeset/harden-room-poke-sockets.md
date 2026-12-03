---
"@thomasfosterau/legation-alchemy-cloudflare": patch
---

Harden the room's poke sockets. `Room` sends each poke frame to each socket on its own, so a socket whose `send` throws no longer takes the poke from the room's other sockets; it reciprocates a client's close in `webSocketClose`; and it registers `ping`/`pong` as the Durable Object's WebSocket auto-response. `RoomTransport` pings the room every `pingInterval` (default 5 seconds) and drops and re-dials a socket silent past `pingTimeout` (default the interval), so a half-open connection no longer reads `"connected"`; its reconnect backoff now restarts when a socket opens, not only when a frame arrives.
