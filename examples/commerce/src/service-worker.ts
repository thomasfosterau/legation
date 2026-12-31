/**
 * The service worker — the app's data-fetching, sync, and offline engine
 * (ADR-0010's recommended deployment).
 *
 * The ClientEngine lives HERE, over IndexedDB (durable journal + rows, all
 * IndexedDB access off the main thread) and the WebSocket→HTTP transport
 * stack. Tabs hold no engine at all: each runs a thin `Mirror` over a
 * BroadcastChannel, receiving materialized rows and resolved joins from
 * this host (`ServiceWorkerHost`), so the main thread does little besides
 * rendering. A killed worker rehydrates losslessly from IndexedDB.
 *
 * The engine boots on a config handshake: tabs broadcast their client-group
 * id (from the `legation-client-group` cookie, which this worker cannot
 * read) and who is signed in on `legation-config`. The first message starts the
 * host, and a change of user restarts it over a replica of their own.
 *
 * The `fetch` listener composes three fronts in ADR-0029 §1's order:
 *
 * 1. **The JSON:API façade** (`lib/facade.ts`), once the engine has booted:
 *    a `GET` of a catalog or account URL that the shell's pins cover is
 *    answered from the replica — `x-legation-served-at` names the cookie —
 *    and never reaches the cache. An uncovered one falls through; offline
 *    (`navigator.onLine` false, or the forward rejected at the transport)
 *    it becomes the 503 `offline` document (ADR-0029 §4).
 * 2. **The HTTP cache** (`CacheApiHttpCache`): built assets cache-first,
 *    page navigations stale-while-revalidate, exactly as before the façade.
 *    A `POST /jsonapi/reviews` with a client id is a **façade write**
 *    (ADR-0030): offline it is journaled and answered `202` with a write
 *    receipt; online it is forwarded (a clone kept first), and a forward
 *    that rejects at the transport is journaled from that clone instead.
 * 3. **The network**, request unchanged. Sync traffic (`/sync*`) passes
 *    straight through — the engine's journal + pull pipeline owns that path.
 *
 * The app still works fully without this worker (the SSR + JSON:API naive
 * experience).
 */
/// <reference lib="webworker" />
import { version } from "$app/env";
import { assets, immutable } from "$app/manifest";
import { asset, type AssetPath } from "$app/paths";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { IndexedDb } from "@effect/platform-browser";
import { Client, type StoreError } from "@thomasfosterau/legation";
import { ClientView, Coverage } from "@thomasfosterau/legation/internal";
import { CacheApiHttpCache, type HttpCache } from "@thomasfosterau/legation-browser/http-cache";
import type { JsonApiFacade } from "@thomasfosterau/legation-jsonapi";
import { nodes } from "./lib/domain.js";
import { makeFacade } from "./lib/facade.js";
import { runHost } from "./lib/host.js";

declare const self: ServiceWorkerGlobalScope;

// ─── HTTP cache ──────────────────────────────────────────────────────────────

/** The build's immutable files and the static directory, as the URLs the browser requests them by. */
const ASSETS = new Set(
  [...immutable, ...assets].map(({ path }) => asset(path as AssetPath))
);
const CACHE_PREFIX = "commerce-";
const CACHE_NAME = `${CACHE_PREFIX}${version}`;

/** Delete what earlier builds cached: nothing reads it, and it holds pages rendered for whoever was signed in. */
const deleteOldCaches = async (): Promise<void> => {
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
      .map((name) => caches.delete(name))
  );
};

const policy = (request: Request): Option.Option<HttpCache.HttpCachePolicy> => {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/sync")) return Option.none(); // engine-owned
  if (ASSETS.has(url.pathname)) {
    return Option.some({ tags: ["assets"], staleTime: "7 days", timeToLive: "30 days" });
  }
  if (request.mode === "navigate") {
    return Option.some({ tags: ["pages"], staleTime: "5 seconds", timeToLive: "1 hour" });
  }
  return Option.none();
};

/** The HTTP cache front: stale-while-revalidate under the request's policy. */
const viaCache = (event: FetchEvent): Effect.Effect<Response, unknown> =>
  Effect.gen(function* () {
    const store = yield* CacheApiHttpCache.open(CACHE_NAME);
    const handle = CacheApiHttpCache.fetchHandler({ store, policy });
    const result = yield* handle(event.request);

    if (Option.isSome(result.revalidate)) {
      event.waitUntil(Effect.runPromise(Effect.ignore(result.revalidate.value)));
    }
    return result.response;
  });

// ─── The façade ──────────────────────────────────────────────────────────────

/** Installed when the engine boots; until then JSON:API GETs are the network's. */
let facade: JsonApiFacade.FetchHandler | undefined;

/**
 * The network, last. A JSON:API request the façade recognised, whose forward
 * rejected at the transport, is offline by ADR-0029 §4's definition: a read
 * gets the 503 `offline` document (with the replica's cookie, as every façade
 * answer), and a write is journaled from the clone taken before forwarding
 * and answered with its `202` receipt (ADR-0030 §3). A forwarded write that
 * succeeds tells the façade, which pulls in the background. Anything else
 * fails as it always did.
 */
const network = (event: FetchEvent, candidate: Request | undefined): Promise<Response> =>
  fetch(event.request).then(
    (response) => {
      if (candidate !== undefined && facade !== undefined) {
        event.waitUntil(Effect.runPromise(facade.forwarded(candidate, response)));
      }
      return response;
    },
    (error: unknown) => {
      if (candidate !== undefined && facade !== undefined) {
        return Effect.runPromise(facade.offline(candidate));
      }
      throw error;
    }
  );

/**
 * A sign-in, sign-up or sign-out (the account page's form posts). The cached pages were rendered for
 * whoever was signed in before, so they go before the browser follows the redirect to one of them.
 */
const accountPost = async (request: Request): Promise<Response> => {
  const response = await fetch(request);
  await Effect.runPromise(
    CacheApiHttpCache.open(CACHE_NAME).pipe(
      Effect.flatMap((store) => store.invalidateTags(["pages"])),
      Effect.ignore
    )
  );
  await deleteOldCaches().catch(() => undefined);
  return response;
};

/** Façade, then cache, then network (ADR-0029 §1). */
const respond = async (event: FetchEvent, candidate: Request | undefined): Promise<Response> => {
  const { request } = event;
  try {
    const local =
      facade === undefined ? Option.none() : await Effect.runPromise(facade.handle(request));
    if (Option.isSome(local)) return local.value;
    if (policy(request) !== undefined) return await Effect.runPromise(viaCache(event));
  } catch {
    // A failed façade or cache is never fatal: the network answers either way.
  }
  return network(event, candidate);
};

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.all([self.clients.claim(), deleteOldCaches()]));
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method === "POST" && new URL(request.url).pathname === "/account") {
    event.respondWith(accountPost(request));
    return;
  }
  // Every method: the façade's writes are `POST` / `PATCH` / `DELETE` (ADR-0030 §5). A candidate is
  // cloned before anything reads or forwards it, so its body is still there for `offline`.
  const candidate = facade?.matches(request) === true ? request.clone() : undefined;
  if (candidate === undefined && (request.method !== "GET" || policy(request) === undefined)) return;
  event.respondWith(respond(event, candidate));
});

// ─── The engine host ─────────────────────────────────────────────────────────

/** IndexedDB from the worker's own globals (no `window` here). */
const indexedDbLayer = Layer.succeed(IndexedDb.IndexedDb)(
  IndexedDb.make({ indexedDB: self.indexedDB, IDBKeyRange })
);

/**
 * Post a message to every client page of this worker's origin, controlled or
 * not: on a first visit the tab that boots the engine is not controlled yet
 * (the worker claims it on activation), and it must still hear the engine's
 * first pull.
 */
const toClients = (message: unknown) =>
  self.clients
    .matchAll({ includeUncontrolled: true })
    .then((clients) => clients.forEach((client) => client.postMessage(message)))
    .catch(() => undefined);

/** A dead engine in a worker is undebuggable — relay failures to the tabs. */
const reportToClients = (message: string) => toClients({ legationInfo: message });

/** What a tab announces on `legation-config` (`lib/engine.ts`). */
interface Handshake {
  readonly clientGroupId: string;
  readonly identity: string;
  readonly loadedAt: number;
}

const isHandshake = (data: unknown): data is Handshake =>
  typeof data === "object" &&
  data !== null &&
  "clientGroupId" in data &&
  typeof data.clientGroupId === "string" &&
  data.clientGroupId.length > 0 &&
  "identity" in data &&
  typeof data.identity === "string" &&
  "loadedAt" in data &&
  typeof data.loadedAt === "number";

const serve = ({ clientGroupId, identity }: Handshake) =>
  runHost({
    clientGroupId: Client.ClientGroupId.make(clientGroupId),
    clientId: `sw-${clientGroupId}`,
    identity,
    syncOrigin: self.location.origin,
    indexedDb: indexedDbLayer,
    identityScoped: CacheApiHttpCache.identityScoped(CACHE_NAME),
    // Each completed pull, journaled write and acknowledged push, as a `legation:*` message to the
    // tabs (`PageSignal`): the browser test waits on these rather than polling the replica.
    onSignal: (signal) => void toClients(signal),
    // The façade reads the served engine through the host's own
    // registrations: the tabs' pins, refcounted per mirror, are the ledger.
    onStart: (host) => {
      const view = ClientView.fromEngine(host.engine);
      facade = makeFacade({
        view,
        coverageOf: Coverage.coverageOf(nodes, view.query, host.registrations),
        // A windowed pin's total for `meta.total`, from the engine's last pull.
        totalOf: host.engine.totalOf,
        cookie: host.cookie,
        // Façade writes journal into this worker's engine, never over the mirror channel.
        mutate: host.engine.mutateWithAck,
        pull: host.engine.pull,
        // The receipts' status URLs, answered from the engine's mutation-state map.
        mutationStates: host.engine.mutationStates,
      });
      void reportToClients("jsonapi façade serving covered GETs and journaling writes");
    },
  });

// Boot on the first tab's config handshake and ignore repeats, until a page loaded later says that
// someone else is signed in. The host then restarts over the same store, which sees the new
// identity as it opens: it drops the last user's rows and holds their unsent writes for them.
let serving: { readonly handshake: Handshake; readonly fiber: Fiber.Fiber<never, StoreError> } | undefined;

const start = (handshake: Handshake): void => {
  const previous = serving?.fiber;
  facade = undefined;
  void reportToClients(`engine host starting (group ${handshake.clientGroupId})`);
  const fiber = Effect.runFork(
    (previous === undefined ? Effect.void : Fiber.interrupt(previous)).pipe(
      Effect.andThen(serve(handshake))
    )
  );
  serving = { handshake, fiber };
  fiber.addObserver((exit) => {
    if (serving?.fiber !== fiber) return; // replaced by a later sign-in
    serving = undefined; // a failed boot may retry on the next handshake
    facade = undefined;
    void reportToClients(`engine host failed: ${String(exit)}`);
  });
};

const config = new BroadcastChannel("legation-config");
config.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
  if (!isHandshake(data)) return;
  if (serving !== undefined) {
    const { handshake } = serving;
    if (handshake.identity === data.identity || data.loadedAt <= handshake.loadedAt) return;
  }
  start(data);
});
