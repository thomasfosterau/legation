---
"@thomasfosterau/legation": minor
---

A restarted client counts the windows the stored cookie's pull sent as pulled (ADR-0029 amendment): a covered read is answered from the replica before the first pull, offline too, instead of being forwarded. `ClientStore` keeps those windows beside the cookie (`getPulledWindows`, `setCookie`'s new `windows`, `PullRelease.windows`) and clears them with the cookie and the rows; `PullCounts` gains `restored`. Storage layout: the key-value store adds a `pulledWindows` key and an optional `windows` in the release record, with no migration; an older engine ignores them, and a store without them restores nothing.
