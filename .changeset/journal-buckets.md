---
"@thomasfosterau/legation": minor
---

A write made offline costs the same however many are waiting to sync. The key-value and IndexedDB stores wrote the whole list of waiting writes again for each one.

Storage change: with more than 128 writes waiting, `journalIndex` holds the newest of them and names `journalBucket/{n}` values for the rest. Up to 128 it is the array it was. An existing store needs no step of its own: a list of any length is read, and split at its next write. **Going back to an earlier version** works while 128 or fewer writes wait. With more, that version refuses to use the waiting writes instead of sending part of them, and nothing is lost: this version reads them again.
