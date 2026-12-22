---
"@thomasfosterau/legation": minor
---

`ClientStore` gains a local-row layer for local-only collections (ADR-0038): `getLocalRow`, `listLocalRows`, `listLocalCollections`, `applyLocalOps` and `clearLocalRows`. Local rows live under their own keys (`local/`, `localBucket/`, `localDir/`, …), apart from synced rows, so `clearRows` and a `Clear` patch leave them alone. The change only adds keys: existing stores need no migration, and the layout version stays 3. A custom `ClientStore` must implement the new members.
