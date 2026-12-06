---
"@thomasfosterau/legation": patch
---

`CollectionIndex.rebuild` sorts each field's ordered runs once instead of splicing every row in, so a rebuild is `O(n log n)` (about 3× faster at 50k rows), and `CollectionIndex.plan` merges range conjuncts on the same field into one bounded scan, so `qty >= 990 and qty < 995` no longer collects every row below 995 before intersecting.
