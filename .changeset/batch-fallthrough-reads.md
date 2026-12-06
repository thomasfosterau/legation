---
"@thomasfosterau/legation": patch
---

Fallthrough reads made in the same tick are sent as one `read`. `ClientEngine.readThrough` batches its calls with Effect's `RequestResolver` and splits the answer per caller, so each gets the rows its own read would have returned; a failed read fails every caller in it. No wire change.
