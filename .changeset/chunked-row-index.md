---
"@thomasfosterau/legation": minor
---

Storage format change: the key-value `ClientStore` moves to layout 3, which splits each collection's row id index into hashed buckets of at most about 1 024 ids (`rowBucket/{collection}/{n}`, counted by `rowDir/{collection}`) in place of the single `rowIndex/{collection}` array. A pull now rewrites only the buckets whose membership it changes: updating rows already held writes no index at all, and adding or removing a row writes one bucket of a few KB however large the collection is (layout 2 rewrote the whole array, 429 KB at 50k rows). A layout-1 or layout-2 store is migrated forward on open, in one batch where an `AtomicKeyValue` is in context; an interrupted migration reads correctly and finishes on the next open. Rows read back in bucket order rather than insertion order. An engine older than this one cannot read a layout-3 store's rows.
