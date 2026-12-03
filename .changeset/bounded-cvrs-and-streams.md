---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-alchemy-cloudflare": patch
---

The sync server now removes superseded CVRs: each lineage keeps its two newest, so memory, `KeyValueStore` and Durable Object CVR stores stay bounded per client group. Stored CVRs gain an optional `previous` cookie; CVRs stored before it still read back. The Redis Streams bus broker trims its stream on every publish (`maxLen`, default 10,000).
