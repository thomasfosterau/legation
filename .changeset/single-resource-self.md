---
"@thomasfosterau/legation-jsonapi": patch
---

A single-resource document's `links.self` is the resource's own URL (`/products/p-2?include=variants`), as JSON:API 1.1 defines it, not the collection read it compiles to. `DocumentWriter.Input` takes the addressed `id`; the REST `get` handler and `ReplicaDocuments` pass it.
