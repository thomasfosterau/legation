---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

The sync loop now pushes journaled mutations by default. Every mutation journaled in the same tick goes out in one push at the end of that tick, and mutations journaled while a push is in flight go out together in the next one. Before, a client without `syncLoop.pushDebounce` never pushed a mutation on its own while connected.

`syncLoop.pushDebounce` (and `JsonApiSync`'s `pushDebounce`) still sets a debounce window, and now also takes `false` to turn auto-push off for a host that pushes by hand. Drop a `pushDebounce` you set only to get writes sent: the default sends them sooner. `Paced.coalesce` collapses only calls made in the same tick under the default, since a push claims the unpushed tail; use `Paced.debounce` or `Paced.throttle`, or set a window, to bound a burst spread over many ticks.
