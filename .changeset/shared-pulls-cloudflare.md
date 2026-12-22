---
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Shared anonymous pulls (ADR-0032) on Cloudflare. A room answers the cacheable `GET` on the new `routes.sharedPull` route (`/shared-pull`), tuned by its new `shared` option. `Worker.routeSync` sends every shared pull to one room, `Worker.sharedRoomName`, whoever asks, and keeps the answers in an optional edge cache (`sharedCache`, e.g. `caches.default`). `RoomTransport` sends shared pulls, so an engine with `sharedPulls` on uses them.
