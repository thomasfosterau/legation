# ADR-0042: An OPFS SQLite `ClientStore`, in a dedicated worker a page owns

Date: 2026-12-22
Status: Proposed (issue #954). `IndexedDbClientStore` stays the default until this is accepted, and after it.

## Context

`IndexedDbClientStore` keeps every row as a key/value entry in one IndexedDB object store, in core's key-value layout (`ClientStore.makeKeyValue`), and the engine queries through the in-memory `CollectionIndex` after loading a whole collection with `listRows`. A SQLite replica on the Origin Private File System (OPFS) could commit a pull in one transaction and, later, serve filtered and ordered reads from disk without loading the collection.

The obstacle is where SQLite can run. The fast OPFS VFSes need `FileSystemFileHandle.createSyncAccessHandle()`, which only dedicated workers have. ADR-0010 hosts the engine in a service worker, which can neither create a sync access handle nor construct a `Worker`.

Issue #954 asked for the design and a prototype, measured against the IndexedDB store. The prototype is `@thomasfosterau/legation-browser/OpfsSqliteClientStore` (the client half) and `/OpfsSqliteWorker` (the worker half), over `@journeyapps/wa-sqlite` as an optional peer. (The `wa-sqlite` package on npm stopped at 1.0.0; the PowerSync fork is the maintained build.)

## Decision

1. **A page owns the worker.** A page spawns a dedicated worker that runs `OpfsSqliteWorker.listen(OpfsSqliteWorker.open({ wasmUrl }))`, makes a `MessageChannel`, and hands one port to the worker (`OpfsSqliteClientStore.connect`) and the other to whoever hosts the engine: itself (the elected tab host) or the service worker, by `postMessage`. `OpfsSqliteClientStore.layer(port)` is then a `ClientStore` wherever the port went. `listen` serves any number of ports over the one database connection, so a second page can connect to a worker that is already running, and it subscribes before the wasm loads, because a port that arrives before a listener is dropped.
2. **With no page open there is no worker, so there is no OPFS store.** A service worker woken by Background Sync, Periodic Background Sync or a push (ADR-0010's tab-less runs) cannot reach the database. A host that uses this store must treat those runs as having no store: skip them, or keep a second store for them, which splits the replica and is not recommended. This is the main reason the IndexedDB store, which a service worker opens directly, stays the default for the service-worker topology.
3. **VFS: `OPFSCoopSyncVFS`.** It uses sync access handles but hands them over cooperatively when another connection asks, so a second connection (another tab's worker during a handover) can take the file without the first being torn down, and it needs neither `SharedArrayBuffer` nor cross-origin isolation. It runs wherever sync access handles do: current Chromium, Firefox and Safari. The alternatives:
   - `AccessHandlePoolVFS` is the fastest but holds its handles for the life of the connection, so exactly one worker per origin can ever open the database. Handover would mean closing the old worker first.
   - `OPFSPermutedVFS` and `OPFSAdaptiveVFS` allow concurrent readers and a writer but rely on Chromium-only `readwrite-unsafe` handles.
   - `OPFSAnyContextVFS` and `IDBBatchAtomicVFS` run in any context, a service worker included, but go through the asynchronous file or IndexedDB APIs. They would remove the page dependency of point 2 at the cost of the speed that is the reason for SQLite, and `IDBBatchAtomicVFS` is IndexedDB underneath. They are the route to try if a tab-less SQLite store is ever needed.
4. **Single writer stays the host's job.** The worker serialises every request on its one connection (a semaphore), so each batch is one `BEGIN IMMEDIATE … COMMIT` that nothing interleaves with, whichever port sent it. Which engine writes is still decided by ADR-0010's host election, not by the store. Handover when the owning tab closes: the worker dies with its page, the host's port closes, and the host reconnects through the next page to start a worker. Requests in flight fail with `StoreError`; the batch they were part of either committed or rolled back. Until a page reconnects, the host has no store (as in point 2). Making the worker outlive one tab would take a `SharedWorker`, which cannot create sync access handles either.
5. **The layout is core's key-value layout, in one table.** The database holds `legation_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID` with `PRAGMA user_version = 1`, and core's `ClientStore.makeKeyValue` runs over it unchanged, with an `AtomicKeyValue` seam so a pull (`commitPull`) is one SQLite transaction. So the store inherits core's layout versions and migrations, and `user_version` versions only the table around them. Moving a replica from IndexedDB is copying the entries: read the IndexedDB store's entries, apply them as one batch, then delete the IndexedDB database. The prototype does not ship that step; nothing here changes the IndexedDB layout.
6. **No query push-down yet.** ADR-0028's grammar maps onto SQL: equality, `IN`, range comparisons on a field, `IS NULL`, `And` / `Or` / `Not` and ordering, with text in code-point order (`COLLATE BINARY` on UTF-8 is code-point order, which ADR-0028 rule (c) needs, so SQLite needs no byte-array keys where IndexedDB does). But the rows sit in JSON values under core's keys, so push-down needs a per-collection row table (or indexed generated columns over `json_extract`) first, which is a new layout. Until then `CollectionIndex` serves every predicate, as it does for IndexedDB.

## Measurements

The probe page (`packages/browser/src/__tests__/browser/`) runs both stores in Playwright's headless Chromium on a 2 vCPU cloud container: IndexedDB on the page, SQLite in a dedicated worker over a `MessageChannel`. Each pull is the engine's `commitPull` (rows, cookie and journal trim as one batch) of `n` row puts; times are milliseconds, medians for the repeated pulls and reads. `vp run bench` prints the tables (`opfs-sqlite.bench.ts`).

| Rows   | Store                | Seed (one pull of every row) | Cold start + `listRows` | 1-op pull | 100-op pull | 1 000-op pull | `getRow` | New worker + `listRows` |
| ------ | -------------------- | ---------------------------- | ----------------------- | --------- | ----------- | ------------- | -------- | ----------------------- |
| 10 000 | IndexedDB            | 421                          | 354                     | 1.8       | 21          | 77            | 0.2      |                         |
| 10 000 | OPFS SQLite (worker) | 1 015                        | 111                     | 10.7      | 187         | 739           | 0.6      | 786                     |
| 50 000 | IndexedDB            | 1 941                        | 1 900                   | 2.7       | 63          | 173           | 0.2      |                         |
| 50 000 | OPFS SQLite (worker) | 2 170                        | 1 350                   | 11.4      | 256         | 1 959         | 0.8      | 2 173                   |

What they say:

- **Full reads are faster** once the worker is up: `listRows` is about 3× faster at 10 000 rows and 1.4× at 50 000. Starting a worker and loading the wasm costs about 650 ms more, so a cold page load is not faster.
- **Pulls are 4 to 11× slower.** Core's key-value layout stages a batch by reading each row's previous entry and its id-index bucket, and every read is a round trip across the worker hop. The SQLite commit itself is a small part: writing each run of sets as one statement over a JSON array (rather than one statement per entry) did not change the numbers. A layout that stages inside the worker, or a per-collection row table, would remove the round trips, but either is a new storage format.
- **Point reads** pay the hop (0.6 ms against 0.2 ms).

## Consequences

- The prototype stays an opt-in subpath with an optional peer; the root entry, core and the IndexedDB path take no new dependency.
- The IndexedDB store remains the default and the recommendation, for every topology. The OPFS store is for an elected-tab host (no service worker) whose replica is read far more than it is written, and it gives up tab-less sync.
- Compared with `docs/indexeddb-native-store.md`, which keeps IndexedDB and gives each collection its own object store and native indexes: that note's layout attacks the same costs (whole-collection loads, read-heavy pulls) without the worker hop, the wasm download or the page dependency, so it is the cheaper next step. SQLite would earn its place only with push-down of `Or`, `Not`, ordering and joins that IndexedDB indexes cannot serve, over replicas too large for `CollectionIndex` in memory. Revisit this ADR then, with a row-table layout and staging inside the worker, and measure again.
- The shared `ClientStore` conformance cases (`src/__tests__/client-store-conformance.ts`) now run against both stores, in Node and in Chromium, and a durability check reopens the OPFS file from a fresh worker.
