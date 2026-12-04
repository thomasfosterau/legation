---
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-svelte": patch
---

`Query.InfiniteService` widens and resets its window in place over an engine-backed view, instead of opening a new observation on each load more. It shares this paging with `useConnection` through the new internal `Paging` module (`@thomasfosterau/legation/internal`). A read with `include`, or a mirror-backed view, still resubscribes at each new page count. A failed widen in place now falls back to the pages held before it and reports the failure, as a resubscribing one does.
