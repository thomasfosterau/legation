import { packageConfig } from "../../vite.package.ts";

// `.` is every browser adapter; `./http-cache` the Cache API HTTP cache alone,
// for a service worker that doesn't run the engine. `OpfsSqliteWorker` and
// `OpfsSqliteClientStore` stay off `.`: the worker half needs the optional
// `@journeyapps/wa-sqlite` peer.
export default packageConfig({
  entries: {
    index: "src/index.ts",
    "http-cache": "src/http-cache.ts",
    IndexedDbClientStore: "src/IndexedDbClientStore.ts",
    BroadcastMirrorChannel: "src/BroadcastMirrorChannel.ts",
    ServiceWorkerHost: "src/ServiceWorkerHost.ts",
    ElectedHost: "src/ElectedHost.ts",
    Passkey: "src/Passkey.ts",
    TabAccounts: "src/TabAccounts.ts",
    CacheApiHttpCache: "src/CacheApiHttpCache.ts",
    HttpCacheInvalidation: "src/HttpCacheInvalidation.ts",
    BrowserConnectivity: "src/BrowserConnectivity.ts",
    BackgroundSync: "src/BackgroundSync.ts",
    PushPoke: "src/PushPoke.ts",
    OpfsSqliteClientStore: "src/OpfsSqliteClientStore.ts",
    OpfsSqliteWorker: "src/OpfsSqliteWorker.ts",
  },
});
