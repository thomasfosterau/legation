---
"@thomasfosterau/legation-jsonapi": minor
---

Raise the `@thomasfosterau/effect-jsonapi` peer range to `^0.32.0` (was `^0.29.1`) and adapt the bridge to the APIs added through 0.32.0, including keyed atomic lids, stricter top-level document validation, writable to-one relationships, and `ResourceService.authorize` composition.

`RestHandlers` now exposes node-backed `service` and `layer` APIs over `ResourceService`; `make` is deprecated. The façade also forwards query vocabulary the engine cannot express, including server-specific top-level parameters, instead of answering 400 before the server can rule on the URL.
