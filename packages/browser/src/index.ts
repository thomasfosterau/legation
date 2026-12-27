/**
 * @thomasfosterau/legation-browser
 *
 * Browser-runtime adapters for the legation engine (ADR-0010):
 *
 * - `IndexedDbClientStore`: durable ClientStore over IndexedDB, scoped to one
 *   resolved identity (`identity`) or namespaced per identity
 *   (`layerNamespaced`) — see CONTEXT.md, "Identity boundary"
 * - `BroadcastMirrorChannel`: the mirror seam's BroadcastChannel binding
 *   (the seam itself — `MirrorChannel` / `MirrorProtocol` / `EngineHost` /
 *   `Mirror` — is runtime-agnostic and lives in `@thomasfosterau/legation`;
 *   re-exported here for compatibility)
 * - `ServiceWorkerHost`: the recommended host composition (engine sync
 *   loop + mirror serving) for the per-origin service-worker singleton
 * - `ElectedHost`: `navigator.locks`-based multi-tab leader election for the
 *   no-service-worker degraded topology — the shipped fallback for
 *   `ServiceWorkerHost`'s main-thread path
 * - `Passkey`: a passkey as an unlock method for `Accounts`
 * - `TabAccounts`: several accounts on one device, from a tab of either host
 * - `CacheApiHttpCache`: ResponseCacheStore over the Cache API plus the
 *   stale-while-revalidate fetch handler
 * - `HttpCacheInvalidation`: drives HTTP-cache tag invalidation from an
 *   engine's collection changes (the `collection:{name}` tag convention)
 * - `BrowserConnectivity`: layers `navigator.onLine` + focus signals onto a
 *   `ClientTransport` so the sync loop's reconnect/focus triggers fire
 * - `BackgroundSync`: the worker's `sync` listener and the registration
 *   helper, so a journal written offline flushes after its tab has closed
 *   — composed into `ServiceWorkerHost` via `backgroundSync`
 * - `PushPoke`: the worker's `push` listener for the library's contentless
 *   Web Push poke — composed into `ServiceWorkerHost` via `pushPoke`
 */

export * as IndexedDbClientStore from "./IndexedDbClientStore.js";
export * as BroadcastMirrorChannel from "./BroadcastMirrorChannel.js";
export * as ServiceWorkerHost from "./ServiceWorkerHost.js";
export * as ElectedHost from "./ElectedHost.js";
export * as Passkey from "./Passkey.js";
export * as TabAccounts from "./TabAccounts.js";
// The runtime-agnostic mirror seam lives in core (ADR-0006's dependency
// rule); re-exported here so host compositions need only this package.
export {
  EngineHost,
  MirrorChannel,
  MirrorProtocol,
  Mirror,
} from "@thomasfosterau/legation/internal";
export * as CacheApiHttpCache from "./CacheApiHttpCache.js";
export * as HttpCacheInvalidation from "./HttpCacheInvalidation.js";
export * as BrowserConnectivity from "./BrowserConnectivity.js";
export * as BackgroundSync from "./BackgroundSync.js";
export * as PushPoke from "./PushPoke.js";
