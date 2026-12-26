---
"@thomasfosterau/legation": patch
---

Make offline writes and text ordering cheaper. With 5,000 mutations pending, a mutate takes about 0.4 ms instead of 2.9 ms, because the key-value `ClientStore` no longer decodes the journal index it last wrote, and a one-shot query over a collection with no indexed field no longer reads the journal. `Predicate.compareText` uses the runtime's own string comparison where that agrees with code point order, so sorting text that shares a prefix is two to five times faster; the order is unchanged. No stored format changes.
