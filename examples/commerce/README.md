# legation · SvelteKit · Commerce

A SvelteKit commerce catalog that drives the legation engine the way a real
product would — **a stress harness first, a showcase second**. Everything is
a progressive enhancement over server-rendered pages: with JavaScript
disabled the app still browses, signs in, and adds to the cart; with JS it
becomes offline-first and live.

## What it exercises

| App feature                                                 | Library path                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSR pages with no loading flash                             | the catalog seeds from the snapshot above; the product, cart and orders pages keep `initial` seeding, where it is simpler (their reads include edges, which a snapshot projection does not resolve): the loads read the JSON:API at the **canonical URL** of the read the page keeps live (`JsonApiQuery.canonical`), rune hooks' `initial` seeded from those documents — the SSR request and the tab's subscription are one string (ADR-0029 §2)                                                                                                    |
| SSR snapshot into the service worker's replica      | the root layout's `load` renders the shell's working set over a request-scoped engine (`server/snapshot.ts`, `loadSnapshot` over an HTTP carrier to the sync server); the tab hands it to the worker (`createClient({ channel, snapshot })`), which hydrates its IndexedDB replica only when it is empty and has not pulled (`hydrationWindow` holds a first visit's first pull for it), so the first pull continues from the server's cookie; the catalog's first paint is seeded from it (`Hydration.rowsFor`). A returning visitor's replica is never touched (`tests/snapshot-browser.test.ts`) |
| One read path for REST and sync                             | every `list` / `get` endpoint is **derived** (`RestHandlers`): the URL is the filter grammar (ADR-0028), parsed once into a `Query.Read`, run through `Query.plan` → `authorize` → `SqlBackend.evaluate` — the pull path — and serialised by `DocumentWriter`; the REST resources and the node graph agree declaration for declaration      |
| Public catalog + private cart/orders                        | deny-by-default auth: `allowAll` for catalog collections, identity-scoped allow-sets for private ones (ADR-0015), `IdentityResolver` looking up the session cookie each request carries in Better Auth's `session` table (`server/session.ts`) — identity is never client-asserted, and the client group id gives no access (a forged `userId` push is permanently rejected); the REST tier scopes by the same policy, no `WHERE userId` anywhere |
| Product page joins (variants, seller), cart lines → variants | declared edges + `include=` (live, incrementally-maintained joins over the mirror); reviews are their own windowed collection read (`useConnection`), not a product edge                                                                                                                                                                        |
| Category filter + pagination                                | `?category=` and `?after=` in the page URL: plain links for the no-JS tier, reactive rune-hook inputs re-subscribing typed subsets for the enhanced one; cursor+limit windows (`Subset.window`) on both tiers — `page[limit]` / `page[after]` and `links.next` on REST                                                                          |
| Instant writes, offline queueing                            | named mutators journaled + optimistic overlay; `order/place` recomputed server-side from the authoritative cart (conflict resolution is replay, ADR-0008)                                                                                                                                                                                       |
| Live sync over WebSockets, degrading to HTTP                | `RpcTransport` over WS (`/sync-ws`) with `Transport.withFallback` to plain HTTP POST (`/sync`), `withBrowserConnectivity` folding in `navigator.onLine`                                                                                                                                                                                         |
| No-JS writes                                                | plain form actions calling the sync server's JSON:API write endpoints (an Effect v4 `HttpApi`, consumed through the derived `HttpApiClient`) — out-of-band writers committing where the invalidation bus lives (ADR-0019), with `PollingHintSource` (tier 2) as the safety net                                                                  |
| Order-status notifications                                  | a non-UI live-query consumer watching `orders`; the fulfilment worker advances statuses out-of-band on the sync server                                                                                                                                                                                                                          |
| Durable storage                                             | `SqlBackend` over Effect's SQL packages (`@effect/sql-sqlite-node`'s `SqlClient`; the `SqlExecutor` seam is a thin adapter) that **passes `verifyBackendContract`** (see `tests/`); client side on IndexedDB                                                                                                                                    |
| HTTP cache                                                  | the service worker serves assets cache-first and pages stale-while-revalidate via `CacheApiHttpCache`                                                                                                                                                                                                                                          |
| Plain `fetch` served from the replica                       | the **façade** (ADR-0029, `JsonApiFacade.fetchHandler` composed first in `src/service-worker.ts`): the catalog load is universal (`src/routes/+page.ts`), so on client navigation its plain `fetch` of a canonical URL is intercepted in the worker and answered from the replica when the shell's pins cover it (`x-legation-served-at`); uncovered goes to the network, offline and uncovered is the 503 `offline` document; a pending cart write shows in a covered response (`tests/facade-browser.test.ts`) |

## The JSON:API

`src/lib/resources.ts` declares the resources and `src/lib/api.ts` the
endpoints (no handlers, so the service worker's façade can load it too);
`server/jsonapi.ts` binds the handlers. Reads are derived from the node graph in `src/lib/domain.ts`, so a
URL is the filter grammar over each node's **filterable set** (`id` and the
`one`-edge keys by `eq` / `in`; `userId` by `eq` on the private collections;
`sort` by `id`, `name` on categories, `createdAt` on reviews and orders):

```text
GET /jsonapi/products?filter[categoryId]=c-audio&sort=id&page[limit]=4       # the catalog page
GET /jsonapi/products?include=seller%2Cvariants&filter[id]=p-01              # a product's detail read
GET /jsonapi/products/p-01?include=variants                                  # the same, as a single resource
GET /jsonapi/reviews?filter[productId]=p-01&sort=-createdAt                  # a product's reviews, newest first
GET /jsonapi/cartItems?include=variant&filter[userId]=u1                     # the cart (as u1's session)
GET /jsonapi/orders?filter[userId]=u1&sort=-createdAt                        # the orders
GET /jsonapi/products?fields[products]=name&sort=id                          # a sparse fieldset
GET /jsonapi/products?filter[priceCents][gt]=abc                             # 400: not a filterable field
```

The documents carry `links.self` (the request's canonical string) and, for a
full page, `links.next` (`page[after]` at the last row's id). A URL outside
the grammar — an undeclared field, an operator the field does not admit, a
literal of the wrong kind, an unsortable field, an edge no node has — is a
400 error document whose `source.parameter` names the key, before any
database call. A private collection read without identity is empty (the
policy's empty allow-set), never a 401: the loads guard sign-in themselves.
Each endpoint declares its query as the graph's own codec
(`JsonApiQuery.querySchema` for a `list`, `singleRowSchema` for a `get`), so
the api's contract and the handler's parse are one grammar. The writes (`create` / `delete`) stay hand-written SQL that
`broadcast`s its hints, and so does the atomic operations endpoint below.

A request acts as the Better Auth session its cookie names, which the sync
server looks up itself (`server/session.ts`), so signing out, expiry and
revocation end access at once. The app serves the same URLs on its own origin
through a **read proxy** (`src/routes/jsonapi/[...path]/+server.ts`) that
forwards a `GET` with the browser's session cookie, as the loads do. The universal catalog load calls it in-process on the
server and through the service worker in the browser, where the façade
answers covered URLs from the replica before the proxy is ever reached.

**Collation.** ADR-0028 orders and filters text by code point. SQLite's
default `BINARY` collation already is (`server/db.ts` says so beside the
DDL); a Postgres deployment declares its filterable and sortable text
columns `COLLATE "C"`.

## Atomic operations

Besides the per-resource endpoints, the JSON:API serves the
[atomic operations extension](https://jsonapi.org/ext/atomic/) at
`POST /jsonapi/operations` (`Endpoint.operations` over `reviews`,
`cartItems` and `orders`). One request carries an ordered batch of `add` /
`update` / `remove` operations; the batch is applied inside one SQL
transaction under the same authoritative rules as the sync mutators and the
REST write handlers — identity from the session (never the payload), a
review's `userId` is the caller and its text bounded, a cart line's quantity is
a whole number from 1 to 999, a cart add checks the variant's stock, updates
and removes only touch the caller's own rows, an order is recomputed from the
authoritative cart. Relationship operations are not supported.

- **Media type.** Requests and responses carry the extension parameter:
  `Content-Type: application/vnd.api+json; ext="https://jsonapi.org/ext/atomic"`
  (and the same `Accept`). The content-negotiation middleware is provided once
  with the extension declared (`Middleware.layerWith`), which still accepts a
  bare `application/vnd.api+json` on the ordinary endpoints.
- **Identity.** The session cookie, as for every other user-scoped endpoint.
- **Ids and lids.** effect-jsonapi's typed `add` operation has no `id`
  member, so a client-generated id is recovered from the raw request document
  (as `@thomasfosterau/legation-jsonapi`'s atomic push always sends one). An `add` without an
  id gets a server id; give it a `lid` and later operations in the same batch
  can reference it (`{ "op": "update", "data": { "type": "reviews", "lid": "…" } }`,
  or through the operation's `ref`). A lid stands only for the type its `add`
  created; a ref that crosses types is a `422`.
- **Rejection contract.** The first failing operation aborts the transaction —
  nothing from earlier operations persists — and the response is a single
  JSON:API error document whose one error carries
  `source.pointer = /atomic:operations/<index>` of the failing operation:
  `401` with no identity, `404` for someone else's row, `409` for a client id
  that names another user's row, `422` for a business rule (insufficient
  stock, rating out of range, unknown lid, unsupported operation). A `remove`
  of a row already gone is a no-op, as the mutators' deletes are, so a batch
  resent after a lost response is not read as a rejection. A statement
  failure is a `500`, which a pushing client treats as transient.
- **Success.** A `200` `atomic:results` document with one entry per operation
  (the resource for `add` / `update`, empty for `remove`), and every touched
  collection is `broadcast` once so live sync clients are poked.

`@thomasfosterau/legation-jsonapi`'s `JsonApiSync.inspect` detects the endpoint from the api,
so a `JsonApiBackend` over this server pushes each journal batch as one
all-or-nothing request, drops a pointer-named rejection as a permanent
rejection of that mutation, and resends the rest. Because that backend reads each
row an update or delete touches before writing it, a queued cart-item delete
for an item an order placement already removed fails with a 404 on that read and
stalls that client's queue until the client is reset: an accepted trade-off.

## Running it

SvelteKit 3 needs Node 22.17 or later.

```bash
pnpm install && vp run build          # workspace root: build the packages
cd examples/commerce
pnpm run dev:server                    # the sync server (WS + HTTP + JSON:API, port 3100)
pnpm run dev                           # the SvelteKit app (port 5178, proxies /sync*)
```

The sync server listens on localhost only; set `SYNC_HOST=0.0.0.0` to reach it
from another machine. It takes at most 4 MiB per HTTP body or WebSocket message
(`server/limits.ts`). Rate limits on it are left to the reverse proxy in front;
Better Auth limits sign-in and sign-up itself, to three attempts in ten seconds
from one address (in a build, not under `vp dev`).

Create an account with any email address and password. Try: two browsers with different users;
DevTools offline while adding to cart, then reconnect; killing the sync
server (calls degrade WS→HTTP first, then queue); a no-JS browser; DevTools
offline, then a plain `fetch("/jsonapi/products?page[limit]=4&sort=id", { headers: { accept: "application/vnd.api+json" } })`
in the console — the response carries `x-legation-served-at`.

An existing database (`COMMERCE_DB`, default `commerce.db`) keeps the ledger table it was created with: `CREATE TABLE IF NOT EXISTS` does not add the `rejections` column, so its first push fails with the migration error. Add the column as described in the [core README](../../packages/effect/README.md#ledger-without-the-rejections-column), or delete the file to start over.

A production build (`pnpm run build`, adapter-node) needs `BETTER_AUTH_SECRET`
set, and serves the read proxy itself; put a reverse proxy in front that
routes `/sync*` to the sync server, as the dev server and the browser test's
harness do. adapter-node takes the app's origin from the request, not from an
`ORIGIN` variable: behind a proxy that terminates TLS, name the scheme with
`PROTOCOL_HEADER=x-forwarded-proto` (it defaults to `https`), or set
`kit.paths.origin` at build time. Name the header that holds the client's
address too (`ADDRESS_HEADER=x-forwarded-for`, with `XFF_DEPTH`): without it
every visitor has the proxy's address, and they share one sign-in limit.

## Tests

`pnpm run test` (from this directory) runs the app's server-side suites in
the workspace runner:

- `backend-contract.test.ts` — the ADR-0009 contract verification of the
  SQLite executor, whose rule 6 carries the differential harness's generated
  corpus: every operator in the core over NULL, absent and astral
  values, so the SQLite compiler is proven exact against `Subset.apply`.
- `rules.test.ts` — the write rules every path shares: cart quantities, an
  order's stock, a review's bounds, and the tables' own checks.
- `limits.test.ts` — a body or WebSocket message over the limit is refused, over
  a real Node server.
- `auth-split.test.ts` — the public/private auth split over the sync tier
  (anonymous catalog sync, empty private allow-sets, a client group id without
  its session, forged-identity rejection, the `order/place` round trip with stock decrement and cart
  clear).
- `derived-rest.test.ts` — the derived JSON:API end to end: every read the
  app makes at its canonical URL against a committed fixture
  (`tests/fixtures/rest/`, regenerate with `COMMERCE_FIXTURES=write`), the
  resources bridged through `NodeBridge` equal to the hand-written node
  graph, and the tier's promises (policy scoping, 400 with
  `source.parameter`, `fields[]`, cursor paging).
- `atomic-operations.test.ts` — the atomic operations endpoint:
  all-or-nothing batches, `lid` resolution, identity, remove-as-no-op, order
  placement, and a `JsonApiBackend` pushing through it as one request per
  batch (the backend contract, end to end against this server).
- `no-js-loads.test.ts` — the no-JS baseline: the real SvelteKit `load`
  functions (the server loads and the universal catalog load, as the server
  runs it for the first render) run against the in-process api, page by
  page, plus the read proxy's identity rule. Rendering the markup itself
  needs the Kit runtime and stays a manual check.
- `replica-documents.test.ts` — same URL, same result (ADR-0029 §6): every
  declared read's document from a synced replica equals the derived REST
  handler's byte for byte, and the façade over that replica answers covered
  URLs with those bytes.
- `facade-browser.test.ts` — the façade end to end in a browser: the
  `commerce-browser` Vitest project's global setup
  (`tests/support/global-setup.ts`) builds the app (`vite build`, about
  fifteen seconds) once per run, before any test file starts, so the build
  doesn't compete with the parallel test phase; the harness
  (`tests/support/app.ts`) serves that build in-process with its service
  worker active, in front of the sync server on ephemeral ports; Playwright
  drives the pre-installed Chromium and issues plain `fetch()`es from the
  page. It asserts, in order: online, an uncovered URL is the network's and
  a covered one is served from the replica once pulled, byte for byte the
  network's document; offline (`context.setOffline(true)` — Playwright's CDP
  network emulation over the page and the worker, the DevTools toggle's
  equivalent), the covered URL is still served, header present; offline, the
  uncovered URL is the 503 `offline` error document, both when the browser
  reads offline and when it reads online but the harness drops the worker's
  forward at the socket (the emulation leaves the worker's own fetches
  reachable); offline, "Add to cart" journals a mutation the covered cart
  URL shows before the server has the row, and the server catches up on
  reconnect. It needs Chromium: `pnpm exec playwright-core install chromium` (or
  `PLAYWRIGHT_BROWSERS_PATH` pointing at an install); without it the suite
  fails naming the missing binary — it never skips. About forty seconds wall
  time, most of it the build and the engine's first pull. Run it through the
  root config (`pnpm run test` here selects both projects); a run without the
  global setup fails rather than serving a stale `build/`.

## Deliberate next steps

- Host the engine in the service worker with tab mirrors over `ClientView`
  (ADR-0010/0021) — the binding-level proof already exists in
  `@thomasfosterau/legation-svelte`'s mirror test.
- Convert the remaining page loads to universal loads over the read proxy,
  so client navigation to the product, cart and orders pages also reads
  through the façade (the catalog is the one that does today).
- Confirm an email address before its account is created, so that signing up
  does not tell a stranger which addresses are taken.
- An SSR-stub runtime helper for `@thomasfosterau/legation-svelte/kit` (see `lib/engine.ts`).
