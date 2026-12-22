---
"@thomasfosterau/legation-browser": minor
---

A prototype `ClientStore` on SQLite in the Origin Private File System (ADR-0042): `./OpfsSqliteWorker` runs the database in a dedicated worker a page spawns, and `./OpfsSqliteClientStore` reaches it over a `MessagePort` from the page or the service worker. It keeps core's key-value layout in one table and commits each pull as one transaction. `@journeyapps/wa-sqlite` is a new optional peer, needed only by these two subpaths. `IndexedDbClientStore` stays the default.
