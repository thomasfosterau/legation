---
"@thomasfosterau/legation-jsonapi": patch
---

`JsonApiSync`'s `store` doc now says a durable client store has one writer: run it under `ServiceWorkerHost` or `ElectedHost`, or open it in one tab only. It no longer suggests a `localStorage` key/value store without that caveat.
