---
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Bound what one caller of the Cloudflare adapter can cost the others.

- `Attachments` reads an upload no further than its type's `maxBytes`, even when the request declares no length. A type without `maxBytes` now takes at most `maxBodySize`, a new option (default 10 MiB): set it if you store larger files.
- An upload's `Content-Type` must be exactly one media type, or it is a 415. A list such as `image/png;, text/html` was shown as an image and read by a browser as HTML. The type's `mediaTypes` are compared with the media type without its parameters.
- A download is streamed from R2 instead of being read into the Worker's memory first.
- `Worker.routeSync` keys a cached shared pull by the request's origin as well, and by `sharedCacheNamespace`, a new option for deployments that share an origin and a cache. Entries cached before the upgrade are not read.
- A publish gives each room's poke a fifth of `publishTimeout`, and pokes 32 rooms at once, so rooms that do not answer no longer stop the rooms after them from being told of a write.
