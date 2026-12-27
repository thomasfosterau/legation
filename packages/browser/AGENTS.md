# packages/browser — `@thomasfosterau/legation-browser`

Browser-runtime adapters. Read the root [AGENTS.md](../../AGENTS.md) first.

## Boundary

- Everything that touches browser globals (`WebSocket`, `indexedDB`, `BroadcastChannel`, `navigator`, the Cache API, service-worker and Background Sync APIs) lives here, never in `packages/effect` (ADR-0006). Imports from the workspace: `@thomasfosterau/legation` only.
- Peers: `effect`, `@effect/platform-browser` (both `catalog:peers`), and the optional `@journeyapps/wa-sqlite` for the OPFS SQLite store alone.
- Entries: `src/index.ts` (`.`, every adapter but the OPFS SQLite store), `src/OpfsSqliteClientStore.ts` and `src/OpfsSqliteWorker.ts` (their own subpaths only, so nothing else imports the optional peer; ADR-0042), and `src/http-cache.ts` (`./http-cache`: `CacheApiHttpCache` and core's `HttpCache` alone, for a service worker without the engine). Nothing reachable from `./http-cache` imports the engine or `HttpCacheInvalidation`; `src/__tests__/http-cache-size.test.ts` holds its bundle-size budget. `src/internal/` is private implementation, not exported.

## Invariants

- **The service-worker-hosted engine is the recommended topology** (ADR-0010); tabs are mirrors over `BroadcastChannel`, and the elected main-thread host is the fallback. A mirror never owns a store.
- **An elected tab hosts and mirrors only for the user it started for** (ADR-0047): the channel is named after the identity, the lock is not, and `identity` is read again under the lock. `ServiceWorkerHost` checks its `identity` before every request.
- **Over several accounts, one channel per account and only the active one's served** (ADR-0050). A worker stops serving before its engine moves (`ServiceWorkerHost.serveAccounts`); a tab's write waits for its own account to be served, and never goes to one the tab moves to (`internal/TabSession.ts`).
- **A passkey's PRF output comes from a verified sign-in** (ADR-0050), never from a registration, and `Passkey`'s PRF input and `Unlock.fromKey`'s derivation are storage formats: changing either locks people out.
- **The IndexedDB store is the durable `ClientStore`**: its object-store layout is a storage format other sessions read (see `docs/indexeddb-native-store.md`); change it only with a migration.

## Tests

`src/__tests__/` (Vitest project `node`, over `fake-indexeddb` and in-memory channels); `native-store.bench.ts` and `opfs-sqlite.bench.ts` are benchmarks (`vp run bench`). `opfs-sqlite-browser.test.ts`, `passkey-browser.test.ts` (with a virtual authenticator) and the bench drive the probe page in `src/__tests__/browser/` in real Chromium through Vite's dev server; they fail rather than skip without Chromium. `bundle-size.ts` measures what a consumer's bundler ships for an import (minified, gzipped): it packs the packages in memory with `packOptions` from `vite.package.ts`, so it needs no build.
