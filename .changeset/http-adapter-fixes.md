---
"@thomasfosterau/legation-jsonapi": patch
"@thomasfosterau/legation": patch
---

Fix HTTP adapter bugs. `JsonApiBackend`'s per-resource `POST` and `PATCH` requests now carry `Content-Type: application/vnd.api+json` (they went out as `application/json`), and `GET` and `DELETE` requests send `Accept` only, so a cross-origin read is no longer preflighted for its content type. `JsonApiBackend` and `CollectionLoader` release every response body, read or not, so a run of error answers no longer holds connections open. `CollectionLoader.loadOne` URL-encodes the resource id. `RpcTransport.fromOrigin`'s HTTP fallback no longer sends `b3` / `traceparent` headers, so a cross-origin sync server needs no CORS allowance for them; `JsonApiSync.layer` and `JsonApiBackend.make` document what a cross-origin REST API needs.
