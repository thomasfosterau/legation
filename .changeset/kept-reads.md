---
"@thomasfosterau/legation": minor
---

A service worker that syncs with no page open keeps the replica, and brings it up to date. It pulled for nothing, so the server dropped every row: after a Web Push, a Background Sync, or a poke once the last tab had closed, the next visit started empty, and offline it showed nothing. An engine with nothing subscribed now pulls for the reads it was last pulled for, until something subscribes.

An app that releases its only read therefore keeps those rows until it makes another one. A read released while others are held is dropped by the next pull, as before.

Storage addition: a replica gains `reads`, what it was last pulled for, deleted with its cookie. Nothing needs migrating, and an earlier version ignores it. A replica from an earlier version gains it at its next pull with a page open.
