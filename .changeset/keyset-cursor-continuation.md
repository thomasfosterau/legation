---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-jsonapi": patch
---

Add keyed cursor continuation so pagination keeps its position when the cursor row was deleted, changed, or is absent from the local replica. `Subset` additively accepts an optional `after` key (`id` plus sort values) alongside `cursor`; JSON:API `links.next` now emits versioned `~legation:after:v1:` opaque tokens carrying that key.

Legacy bare-id cursors outside the reserved token prefix and persisted legacy subscriptions decode unchanged and retain their original behavior. Older peers ignore `after` and fall back to `cursor`; keyed behavior requires updated peers. The native client prototypes remain legacy-cursor-only.
