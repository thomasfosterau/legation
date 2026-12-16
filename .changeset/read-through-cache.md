---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Add `ReadThroughCache` and `PageSizes` on `./internal`: a read-through cache of rows and collection pages over Effect's `KeyValueStore`, made race-safe by generation tokens and kept current as an `InvalidationSink`, and a ladder of page sizes that limits and offset windows snap onto so nearby reads share an entry, with `PageSizes.subscription` for the replica window that covers them. `legation-alchemy-cloudflare` adds `KvStore`, Effect's `KeyValueStore` over a Workers KV namespace, with `readThroughTtl` for the cache's expiries.
