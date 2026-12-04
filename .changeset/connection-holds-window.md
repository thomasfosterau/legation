---
"@thomasfosterau/legation-svelte": patch
---

`useConnection` now holds a subscription for its current window when it pages a plain (non-include) read, so a pull keeps the rows of every page it has loaded. Before, the window was observed locally but never subscribed, and a pull could drop the widened rows.
