---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": patch
---

Read a collection's rows in one IndexedDB transaction on a cold start. `AtomicKeyValue` gains an optional `readPrefix(prefix)`: every entry whose key starts with `prefix`, in one read. When a host supplies it, the key-value `ClientStore` reads `listRows`, `pendingMutations` and `unpulled` with one prefix read each, after the index, instead of one read per key. The index still decides which rows and mutations exist, so results are unchanged. `IndexedDbClientStore` implements it with `getAll` over the prefix's key range, so a cold `listRows` of 10 000 rows takes 2 transactions instead of 10 001. The storage layout is unchanged, so no migration is needed.
