# @thomasfosterau/legation-browser

Browser-runtime adapters for the legation engine: a service-worker engine host, an elected main-thread host, an IndexedDB client store, tab mirrors over BroadcastChannel, a Cache API HTTP cache, and Background Sync.

Code that depends on browser globals (`WebSocket`, `indexedDB`, `BroadcastChannel`, `navigator`) lives here, not in [`@thomasfosterau/legation`](../effect), so the core runs the same in browsers, workers, edge runtimes and Node ([ADR-0006](../../docs/adr/0006-dependency-based-package-boundaries.md)).

The recommended topology runs the engine in the per-origin service worker, and every tab mirrors it ([ADR-0010](../../docs/adr/0010-service-worker-hosted-client-engine.md)). Apps that cannot run a service worker run the same host on a tab's main thread, elected once per `clientGroupId` (see [ElectedHost](#electedhost)). Either way one engine per client group owns the durable store, and every other tab is a mirror.

## Install

```sh
npm install @thomasfosterau/legation-browser @thomasfosterau/legation @thomasfosterau/effect-ext effect @effect/platform-browser
```

## Effect version

Peers `effect ^4.2.0` (`BrowserConnectivity` reads `effect/ui`'s host signals). `@effect/platform-browser` is peered `^4.0.0` too. Tested against `4.2.0`, both the version CI pins and the floor. Install one copy of `effect` in your app: two copies break `Context` identity.

## Usage

The shared domain, imported by the tab, the service worker and the server:

```ts
// domain.ts
import { Schema } from "effect";
import { Mutation, Node, type Query } from "@thomasfosterau/legation";

export const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  done: Schema.Boolean,
});
const { id: _id, ...attributes } = Todo.fields;

export const nodes = Node.registry([
  Node.make("todos", { attributes, filterable: { done: ["eq"] } }),
]);

export const setTodo = Mutation.make("todo/set", Todo);
export const mutations = Mutation.registry([
  { mutator: setTodo, local: (todo, writer) => writer.put("todos", todo.id, todo) },
]);

export const openTodos = {
  collection: "todos",
  where: { done: false },
} as const satisfies Query.Read;
```

A tab holds no engine. It mirrors the one the service worker serves, over the `legation` BroadcastChannel:

```ts
// page.ts
import { Client } from "@thomasfosterau/legation";
import { BroadcastMirrorChannel } from "@thomasfosterau/legation-browser";
import { Effect, Stream } from "effect";
import { mutations, nodes, openTodos } from "./domain.js";

const program = Effect.gen(function* () {
  const channel = yield* BroadcastMirrorChannel.make("legation");
  const client = yield* Client.connect({ channel, nodes, mutations });
  yield* client.subscribe(openTodos);
  yield* client.mutate("todo/set", { id: "1", title: "Buy milk", done: false });
  yield* client
    .observe(openTodos)
    .pipe(Stream.runForEach((rows) => Effect.sync(() => console.log(`${rows.length} open`))));
});

Effect.runFork(Effect.scoped(program));
```

The service worker runs the engine. It is built from the same domain, over IndexedDB and the standard remote transport:

```ts
// service-worker.ts
import { Effect, Layer } from "effect";
import { IndexedDb } from "@effect/platform-browser";
import { Transport } from "@thomasfosterau/legation";
import { ClientEngine, RpcTransport } from "@thomasfosterau/legation/internal";
import {
  BackgroundSync,
  BrowserConnectivity,
  IndexedDbClientStore,
  ServiceWorkerHost,
} from "@thomasfosterau/legation-browser";
import { mutations, nodes } from "./domain.js";

const clientGroupId = "todo-group";

// 1. Top level, and synchronous: a worker woken for a `sync` event dispatches
//    it straight after evaluating this script, so the listener must exist now.
//    An app with sign-in has `identity` resolve its user's fingerprint instead.
const identity = BackgroundSync.identityUnchecked;
const backgroundSync = BackgroundSync.listen({ identity });

// 2. The durable store. A worker has no `window`, so IndexedDB comes from the
//    worker's own globals.
const indexedDb = Layer.succeed(IndexedDb.IndexedDb)(IndexedDb.make({ indexedDB, IDBKeyRange }));
const storeLayer = IndexedDbClientStore.layer({ database: "todo-sw" }).pipe(
  Layer.provide(indexedDb)
);

// 3. The carrier: the standard remote transport (WebSocket, HTTP fallback),
//    wrapped with browser connectivity signals.
const transportLayer = Layer.effect(Transport.ClientTransport)(
  RpcTransport.fromOrigin({ clientGroupId, origin: "https://sync.example.com" }).pipe(
    Effect.flatMap(BrowserConnectivity.withBrowserConnectivity)
  )
);

// 4. The engine, then the host that serves the tabs from it.
const engineLayer = ClientEngine.layer({
  clientId: `sw-${clientGroupId}`,
  clientGroupId,
  mutators: mutations,
  syncLoop: { pullInterval: "15 seconds" },
}).pipe(Layer.provide(Layer.merge(storeLayer, transportLayer)));

Effect.runFork(
  ServiceWorkerHost.run({ identity, registry: nodes.collections, backgroundSync }).pipe(
    Effect.provide(engineLayer),
    Effect.scoped
  )
);
```

The tab's `BroadcastMirrorChannel` name and the host's default channel name are both `legation`, so the two find each other. The host keeps running until its scope closes.

## API

### Entry points

| Entry                                                    | What it is                                                                                                                                                                                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@thomasfosterau/legation-browser`                       | Every module below.                                                                                                                                                                                                        |
| `@thomasfosterau/legation-browser/http-cache`            | `CacheApiHttpCache` and core's `HttpCache` alone, for a service worker that caches HTTP without the engine.                                                                                                                |
| `@thomasfosterau/legation-browser/OpfsSqliteClientStore` | Prototype: the client half of a `ClientStore` on SQLite in OPFS, over a `MessagePort` to the worker below ([ADR-0042](../../docs/adr/0042-opfs-sqlite-client-store.md)). Needs the optional peer `@journeyapps/wa-sqlite`. |
| `@thomasfosterau/legation-browser/OpfsSqliteWorker`      | Prototype: the dedicated worker that owns the SQLite database (`open`, `listen`).                                                                                                                                          |

### Modules

| Module                   | What it is                                                                                                                                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ServiceWorkerHost`      | `run` and `start`: the recommended host. It serves the engine to the tabs from a service worker, and `start` also returns what a JSON:API façade needs.                                                                                                                  |
| `ElectedHost`            | `run`: elects one tab per client group, with `navigator.locks`, to host the engine on its main thread. The other tabs mirror it.                                                                                                                                         |
| `Passkey`                | A passkey as an unlock method for `Accounts`: `passkey`, `ask` to prompt for one, and `extensions` with `fromCredential` for an app that signs in with one.                                                                                                              |
| `TabAccounts`            | Several accounts on one device, from a tab: the interface `ElectedHost.runAccounts` and `ServiceWorkerHost.connect` return, its error and its host-request kinds.                                                                                                        |
| `IndexedDbClientStore`   | The durable `ClientStore` over IndexedDB: `layer` (needs an `IndexedDb` service), `layerWindow` (the page's `indexedDB`), `layerNamespaced` (one replica per identity) and `layerKeyValue` / `layerKeyValueWindow` (the storage alone, for `Accounts.open`).             |
| `BroadcastMirrorChannel` | `make(name)`: the mirror seam over a named `BroadcastChannel`. The mirror types (`EngineHost`, `MirrorChannel`, `MirrorProtocol`, `Mirror`) are also re-exported from here.                                                                                              |
| `CacheApiHttpCache`      | `open`, `fetchHandler`, `isPublic` and `identityScoped`: a `ResponseCacheStore` over the Cache API, with stale-while-revalidate. Also on `./http-cache`.                                                                                                                 |
| `HttpCacheInvalidation`  | `collectionChanges` and `invalidateOnChanges`: evict cached responses as collections change, by the `collection:{name}` tag.                                                                                                                                             |
| `BrowserConnectivity`    | `withBrowserConnectivity(transport, options?)`: adds `navigator.onLine` and return-to-visible signals to a `ClientTransport`, or follows Effect UI's `Query.Connectivity` and `Query.Visibility` when the context provides them (or the `online` and `visible` options). |
| `BackgroundSync`         | `listen`, `register`, `registerOnPut` and `identityUnchecked`: flush the journal, and finish attachment uploads, after the tab has closed.                                                                                                                               |
| `PushPoke`               | `listen`: turn the library's Web Push into a Background Sync registration or a pull, so a client with no open tab converges.                                                                                                                                             |

### ServiceWorkerHost

`ServiceWorkerHost.run(options)` serves mirrors and runs the engine's sync loop (pull on poke, push and pull on reconnect). It never returns, so keep its scope open. `identity` is required: an Effect that resolves who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. The host reads it before each push, pull and server read, and sends nothing while the replica is stamped for someone else, so one user's unsent writes never go out as another. Resolve a stored fingerprint, or something as cheap. The other options are `channelName` (default `"legation"`), `registry` (the collection registry the mirrors' related reads resolve against: pass `nodes.collections` whenever a tab uses `include`), `nodes` and `urls` (for a page that pins a URL), `backgroundSync`, `attachments` (finish offline attachments under Background Sync), `pushPoke`, and `requests` (host-request handlers to serve, such as `Devtools.hostRequests(engine, store)` from `@thomasfosterau/legation-devtools`). When the engine's `ClientStore` is in the context (as under `ClientEngine.layer`), the host also serves the introspection request kinds, so a tab reads the worker's engine with `Introspection.fromMirror(mirror)` from the `internal` entry point, and the `hydrate` kind: a tab hands the page's server-rendered snapshot to the worker, which hydrates its replica only when that replica is empty and has not pulled (`createClient({ channel, snapshot })` in `@thomasfosterau/legation-svelte`). `hydrationWindow` (for example `"3 seconds"`) makes a worker started over an empty replica hold its first pull until the first tab's snapshot arrives or the window ends, so the snapshot wins rather than racing the sync loop's connect pull; a replica that already holds state is never held.

The engine comes from the context, which is why the example builds it with `ClientEngine.layer` from the `internal` entry point. `ServiceWorkerHost.start(options)` does the same and returns a `Host`: the `engine`, and `registrations`: every registration the host holds for its tabs, each with the pulled state of its windows. A covered read needs the windows its rows link to pulled (ADR-0029 amendment), so a registration made just now is listed before its rows have arrived. A worker that also serves JSON:API `GET`s from the replica (the façade, [ADR-0029](../../docs/adr/0029-replica-served-jsonapi-facade.md), `JsonApiFacade` in `@thomasfosterau/legation-jsonapi`) builds its coverage check from those registrations. The [`commerce` example](../../examples/commerce) runs this end to end, with its façade.

### BackgroundSync

A tab's journal flushes on reconnect and on return-to-visible, but only while a page is open. `BackgroundSync` covers the rest. The browser wakes the service worker with a `sync` event once connectivity returns, tab or no tab, and the host flushes the journal through `ClientEngine.push`.

- **Call `BackgroundSync.listen` at the top level of the worker script.** It holds a `sync` event open for `readyTimeout` (30 seconds by default) until a host attaches, so the host must boot without a tab. The service worker example does that.
- **`identity` is required.** It is an Effect that resolves who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in, which accepts that a store still stamped for a signed-out user would be pushed. A flush pushes only if the store is stamped for that identity, and otherwise skips with `"IdentityChanged"` and leaves the journal for the next page to reset or upgrade. A tab that closed before `Client.reset` ran would otherwise leave the old identity's journal pushable.
- **Registration happens only when the journal cannot drain now:** a mutation journaled while the worker is offline, or a push that failed terminally. Online, the sync loop drains the journal as usual, and a registration would bypass its batching.
- **A page can register too.** `BackgroundSync.register()` returns `"Registered"`, `"Unsupported"` or `"Refused"`, never fails, and is best-effort.
- **Two limits of registration from the worker.** Chromium refuses a registration made from a worker while no window of the origin is open, so a push that fails terminally after the last tab has closed registers nothing, and the journal waits for the next page. A page that wants to cover that case can call `BackgroundSync.register()` on `pagehide` (or `visibilitychange` to hidden) while it knows writes are pending. And on reconnect with a page open, both the sync loop and the `sync` flush push: the backend's ledger skips the duplicate, so the cost is one extra round trip, not a double write.
- **No retry ladder.** A flush that fails on the transport rejects the event's `waitUntil` promise, which is the browser's cue to reschedule it with its own backoff. The journal is untouched either way, and the next connectivity signal flushes it regardless.
- **Offline attachments finish here too.** Pass the host the attachment queue and the engine's store, `ServiceWorkerHost.run({ identity, backgroundSync, attachments: { queue, store } })`, with the engine's `pushGate` set to `queue.gate` and its `identityScoped` to `Attachment.identityScoped(queue)`, which keeps one user's files from the next (`Client.make({ attachments: { queue } })` sets both). A flush then uploads the queued files and pushes the mutations they held, and fails, so the browser reschedules it, while any upload is still queued. Where the app stores files, wrap its queue with `BackgroundSync.registerOnPut(queue)`: each `put` then registers the tag, online or not, so an upload outlives the page. A page may build its own queue over the same IndexedDB `KeyValueStore` as the worker's; give it `identity`, the user the page is for, so that a file put before the worker has changed users is kept for its owner.
- **Background Sync is Chromium-only.** On Safari and Firefox `register` returns `"Unsupported"`, and the journal flushes on the next connectivity signal when a page is open.
- **A foreign tag's event is left alone.** The listener answers only `BackgroundSync.defaultTag` (`"legation-flush"`) or the `tag` it was given.

Periodic Background Sync is not wrapped: it has its own permission story and battery cost. A worker that wants one can call `ClientEngine.pull` from its own `periodicsync` listener.

### PushPoke

Web Push is the one mechanism that wakes a service worker that is not running. A push-poke wakes it so the replica is current when the user opens the app, not after a round trip.

**The server side** is `PushPoke.sink` in `@thomasfosterau/legation/internal`, an `InvalidationSink` run with `InvalidationSink.run` where the bus is:

```ts
const sink =
  yield *
  PushPoke.sink({
    // The app's endpoint registry: which subscriptions a change should wake.
    targetsFor: (touched) => subscriptionsOfOwnersOf(touched),
    keyOf: (subscription) => subscription.endpoint,
    // The app signs and sends with its own VAPID keys; the library holds none.
    send: (subscription, payload) => sendWebPush(subscription, payload),
    coalesce: "5 minutes",
    budget: { pushes: 6, per: "1 hour" },
  });
yield * InvalidationSink.run(sink);
```

- **The payload is contentless.** Every push is `PushPoke.payload`, a fixed marker: no topic, no collection, no row id. A payload crosses a third-party push service, and a collection name would tell it what a user subscribes to. The pull the poke prompts is the authenticated channel, and the only place the data travels.
- **State your budget.** `coalesce` and `budget` are required and have no default. Browsers penalise a push that shows no notification (Chromium subscriptions require `userVisibleOnly`, and a worker that shows nothing for its pushes can lose the permission), and push services rate-limit each subscription. So wake a device for a change worth waking it for, not for every write: within `coalesce` a target gets one push, plus one more at the window's end if anything else changed, and past `budget.pushes` per `budget.per` it gets none until the period moves on. A skipped push costs nothing but a delay: the next pull converges. If your subscriptions are `userVisibleOnly`, show a notification from your own `push` handler for the pokes you send, or send them only where a notification is wanted anyway.

**The worker side** is `PushPoke.listen`, installed at the top level of the worker script and passed to the host as `pushPoke`:

```ts
const pushPoke = PushPoke.listen({ identity: currentFingerprint });
yield *
  ServiceWorkerHost.start({
    identity: currentFingerprint,
    backgroundSync,
    pushPoke,
    registry,
    nodes,
  });
```

- **By default a push-poke only registers the Background Sync tag** (the flush path above), so the browser syncs when it judges the connection good: the kinder choice on a metered connection. `action: "pull"` pulls at once instead.
- **Every other push is left alone.** The listener acts only on the library's marker, with no `waitUntil` on anything else, so the app's own `push` handler keeps working.
- **`identity` is required**, as for `BackgroundSync.listen`. A push acts only if the replica is stamped for whoever is signed in now, and otherwise returns `"IdentityChanged"`, so a push for a superseded identity never pulls or registers under the new one.

### ElectedHost

For apps without a service worker. `ElectedHost.run` elects exactly one tab per `clientGroupId` to host the engine on its main thread, through the Web Locks API (`navigator.locks`). The other tabs mirror that tab over the same BroadcastChannel. The lock is held for the tab's lifetime once won, unless someone else signs in (see `identity` below). When the elected tab closes or crashes, the next tab boots the engine against the same durable store. Its journal, rows and cookie carry over, so the CVR conversation resumes.

```ts
// elected.ts
import {
  ClientStore,
  Identity,
  type StoreError,
  Transport,
  TransportError,
} from "@thomasfosterau/legation";
import { RpcTransport } from "@thomasfosterau/legation/internal";
import {
  BrowserConnectivity,
  ElectedHost,
  IndexedDbClientStore,
} from "@thomasfosterau/legation-browser";
import { Effect, Latch, Layer, Stream } from "effect";
import { mutations, nodes, openTodos } from "./domain.js";

const clientGroupId = "todo-group";

// Who the device is signed in as, read afresh each time, and whether their session is still good.
// `/api/whoami` is the app's own route: a hash of the signed-in user's id, or a 401 without a
// session. A session that expired is not a sign-out, so the last user stands, as when offline.
// The app's sign-out button calls `localStorage.removeItem("user")`, which every tab reads.
const session = Latch.makeUnsafe(true);
const lastUser = (): Identity.Fingerprint => localStorage.getItem("user") ?? Identity.anonymous;
const identity = Effect.tryPromise(async () => {
  const response = await fetch("/api/whoami", { cache: "no-store" });
  if (response.ok) localStorage.setItem("user", await response.text());
  if (response.ok || lastUser() === Identity.anonymous) session.openUnsafe();
  else if (response.status === 401) session.closeUnsafe(); // and prompt for a sign-in
  return lastUser();
}).pipe(Effect.orElseSucceed(lastUser));

// Only built once this tab wins the election: nothing connects, and nothing
// opens IndexedDB, in a tab that is still mirroring.
const dependencies: Layer.Layer<ClientStore.ClientStore | Transport.ClientTransport, StoreError> =
  Layer.mergeAll(
    Layer.unwrap(
      Effect.map(identity, (current) =>
        IndexedDbClientStore.layerWindow({ database: "todo-app", identity: current })
      )
    ),
    Layer.effect(Transport.ClientTransport)(
      RpcTransport.fromOrigin({ clientGroupId, origin: "https://sync.example.com" }).pipe(
        Effect.flatMap(BrowserConnectivity.withBrowserConnectivity)
      )
    )
  );

const program = Effect.gen(function* () {
  const { client, role } = yield* ElectedHost.run({
    clientGroupId,
    identity,
    nodes,
    mutations,
    dependencies,
    // Without a session, pushes and pulls wait and queries answer from the replica.
    guardRequests: (request) =>
      request === "read" && !session.isOpen()
        ? Effect.fail(new TransportError({ message: "The session has ended" }))
        : session.await,
  });
  // `role` is for devtools and debug UI only. Never branch app logic on it.
  yield* Effect.forkScoped(
    role.pipe(Stream.runForEach((current) => Effect.sync(() => console.debug("role", current))))
  );
  // `client` works the same whether this tab is hosting or mirroring.
  yield* client.subscribe(openTodos);
  yield* client
    .observe(openTodos)
    .pipe(Stream.runForEach((rows) => Effect.sync(() => console.log(`${rows.length} open`))));
});

Effect.runFork(Effect.scoped(program));
```

`ElectedHost.run` returns one `Client` for the tab's lifetime: reads and writes go through the mirror until this tab is elected, and through the engine from then on. Live `observe` streams re-subscribe on the switch, and `subscribe` pins are replayed. The lock name is `clientGroupId`, and the host's sync-protocol identity defaults to `host-${clientGroupId}`, so whichever tab wins resumes the same journal. Without `navigator.locks` (some embedded webviews), `ElectedHost.run` logs a warning and becomes the host at once. That is correct only when a single tab is ever open. There, a `dependencies` layer that fails (a store that cannot open) fails `ElectedHost.run` with its `StoreError`; an elected tab logs the failure and keeps mirroring.

**`identity` is required.** It is an Effect that reads who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. A tab hosts and mirrors only for the user it started for, so tabs of two users on one browser never share a replica. A tab reads `identity` again before it hosts, and whenever another tab opens. If someone else has signed in, it gives up hosting, reports an `ElectedHost.IdentityChanged` problem and syncs nothing until it is reloaded, so prompt for a reload there. Return the current session, not the value the page loaded with. A page that talks to the elected tab without `ElectedHost.run` opens the channel `ElectedHost.channelNameFor(channelName, identity)`.

**A session that expires is not a sign-out.** While nobody has signed out, `identity` goes on answering the user it was, or their replica is reset. Hold requests with `guardRequests` until they sign in again: it runs before each push, pull and server read, with that kind as its argument. Make it wait for pushes and pulls, which then go out once the session is back, and fail for reads, so that a query answers from the replica. A request sent without a session is refused (`Unauthorized`) and leaves the replica as it is; an older server answers a pull as signed out, which empties the replica down to its public rows. `ServiceWorkerHost.run` takes `guardRequests` too.

Once the same user is signed in again, call the engine's `reset` with their fingerprint: it changes nothing in the replica, and sends what the server had refused before you held the requests.

**Offline attachments** take one option, on `run` and `runAccounts`: `attachments: { queue, interval }`. The elected tab then holds each write until the files it names have uploaded, and uploads and downloads every `interval` (default 5 seconds). Build the queue in every tab, over one durable `KeyValueStore` they share, and call `queue.put` in whichever tab the user is in: the elected tab finds the file there at its next round. Where users can change, give each queue `identity`, an Effect that answers whose tab it is, read at each `put`: `Attachment.makeQueue({ types, remote, identity })`. With `run` that is the user the tab started for, and with `runAccounts` the account it last moved to. A file put before that user's tab is elected then waits for them, and is not taken for the last user's. Uploads wait for `guardRequests` as pushes do, so a session that has expired does not fail them. With `runAccounts` only the active account's files move, as for [several accounts](../effect/README.md#several-accounts-on-one-device). Where strangers share the browser, give `run` the store's `keepAnonymous: false` too.

The elected tab's host serves the same request kinds as `ServiceWorkerHost`: the introspection and `hydrate` kinds over the engine's store from `dependencies`, plus any `requests` you pass. `hydrationWindow` holds a newly elected host's first pull over an empty store for another tab's snapshot. The elected tab's own Client does not offer a snapshot: it is the host, so seed its hooks from the snapshot (`initial`) and let its first pull fill the store.

### Several accounts across tabs

A device can hold several accounts, each with its own replica ([Several accounts](../effect/README.md#several-accounts-on-one-device)). Where tabs share an engine, a tab gets a `TabAccounts` beside its `Client`. Without a service worker, elect a tab with `runAccounts` in place of `run`:

```ts
const { client, accounts, role } =
  yield *
  ElectedHost.runAccounts({
    clientGroupId,
    identity,
    nodes,
    mutations,
    accounts: {
      unlockWith: [Unlock.recoveryCode], // or "none"
      storage: IndexedDbClientStore.layerKeyValueWindow({ database: "todo-app" }),
      transport: ({ clientGroupId }) =>
        RpcTransport.fromOrigin({ clientGroupId, origin: "https://sync.example.com" }).pipe(
          Effect.flatMap(BrowserConnectivity.withBrowserConnectivity)
        ),
    },
  });
```

With one, open the accounts in the worker, build its engine over them, and connect each tab:

```ts
// service-worker.ts, given the KeyValueStore of `IndexedDbClientStore.layerKeyValue`
const accounts =
  yield *
  ServiceWorkerHost.openAccounts({
    identity,
    transport,
    clientGroupId,
    unlockWith: [Unlock.recoveryCode],
  });
const engine = ClientEngine.layer({
  clientId: `sw-${clientGroupId}`,
  clientGroupId,
  mutators: mutations,
  accounts: accounts.replicas,
}).pipe(Layer.provideMerge(Accounts.layer(accounts)));
yield * ServiceWorkerHost.run({ identity, accounts, backgroundSync }).pipe(Effect.provide(engine));

// page.ts
const { client, accounts } = yield * ServiceWorkerHost.connect({ identity, nodes, mutations });
```

Then, from any tab:

```ts
// Sign the other user in first: the tab moves to whoever `identity` says is signed in now.
yield * accounts.switchTo({ last: "keep" }); // or "lock"
```

- **Change the session, then call `switchTo`.** Tabs share one session, so a tab does not name an account. After a sign-out `identity` answers `Identity.anonymous`. After an expiry it goes on answering the last user ([above](#electedhost)). In a worker, `identity` must give the same answer as the tab's, so update what it reads first.
- **The `Client` stays, and live reads go on** with the new account's rows.
- **Other tabs of the last account are cut off.** They keep showing what they had, get an `IdentityChanged` problem, and their writes fail with a `TransportError`. Call `switchTo` there too, or reload them.
- **A tab may start for another account than the last one, which never signed out.** Pass `last` if the answer is always the same. Otherwise the tab waits and `accounts.undecided` gives the account in question, so ask, and call `switchTo`.
- **`list`, `remove`, `methods`, `addMethod`, `removeMethod` and `unlock`** are those of `Accounts` ([Locking and unlocking](../effect/README.md#locking-and-unlocking)). A method asks for its key in the tab that calls, so it may show a prompt; only the key crosses to the host. Offer the same methods in `unlockWith` as the tabs use.
- **`switchTo({ last: "lock" })` can fail** with a `TabAccountsError` whose `reason` is `NoMethod` or `Unsupported`. The tab stays where it was, so add a method or call it again with `"keep"`.
- **Every open account can sync, not only the active one**, with `syncOpen` ([Syncing every open account](../effect/README.md#syncing-every-open-account)): beside `transport` in both forms above. Wrap its connections with `BrowserConnectivity` too. A `sync` event then flushes each of them, and a push pulls each with `action: "pull"`, whoever is signed in. Send the push for every account that syncs on the device, not only for the one that subscribed. In a tab, `accounts.list` gives what each does and `accounts.resume` starts one that was refused.
- **Public rows can be kept once for all accounts**, with `shared` ([Keeping public rows once](../effect/README.md#keeping-public-rows-once)): beside `syncOpen`, where the accounts are opened.
- **A tab connects with these, never with `Client.connect` on the shared channel name**, which nothing serves.

### Unlocking with a passkey

`Passkey` is an unlock method ([Locking and unlocking](../effect/README.md#locking-and-unlocking)) that uses WebAuthn's PRF extension: a passkey gives the same secret bytes each time it is used, and Legation derives the key from them. It works offline.

```ts
// unlockWith: [Passkey.passkey, Unlock.recoveryCode]
const code = yield * Unlock.generateRecoveryCode; // show it once
yield * accounts.addMethod(Unlock.recoveryCode, code);
yield * accounts.addMethod(Passkey.passkey, yield * Passkey.ask()); // from a click

// after a lock, signed in again
yield * accounts.unlock(Passkey.passkey, yield * Passkey.ask());
```

The user must already have a passkey for the site. Register it with `extensions: Passkey.extensions`, as some security keys can only unlock if that was asked for when the passkey was made.

An app that signs in with a passkey needs no second prompt. Add `Passkey.extensions` to that request and require user verification:

```ts
const credential = await navigator.credentials.get({
  publicKey: { ...fromServer, userVerification: "required", extensions: Passkey.extensions },
});
const output = yield * Passkey.fromCredential(credential); // for addMethod or unlock
```

- **Always offer another method.** A passkey can be deleted, or lost with its device, and what it locked is then lost too. An app that offers it alone gets an `UnlockMethodAlone` problem.
- **It may not be supported**, and then `ask` and `fromCredential` fail with a `SealError` whose `reason` is `Unsupported`, before the method is added. Registering a passkey shows nothing either way.
- **On a shared computer login, the next person may know the PIN** that the passkey asks for. Prefer a recovery code or a passphrase there.
- **A worker cannot prompt.** Call it from a page. It is still named in the worker's `unlockWith`.
- **An account has one passkey at a time.** Another passkey gives another key, so it opens nothing the first one locked.

As of December 2026 ([source](https://www.corbado.com/blog/passkeys-prf-webauthn)):

| Where                                    | Support                                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| macOS 15 and iOS 18, iCloud Keychain     | Yes: Safari 18, Chrome 132, Firefox 139. Avoid iOS 18.0 to 18.3 (bugs). |
| Android, Google Password Manager         | Yes: Chrome, Edge and Samsung Internet, and Firefox 149.                |
| Windows 11 with the February 2026 update | Yes: Windows Hello in Chrome and Edge 147 and Firefox 148.              |
| Windows 11 before it, Windows 10         | No with Windows Hello, and on Windows 10 no with security keys either.  |
| Other password managers                  | Varies. 1Password works, and Dashlane returns nothing.                  |

### IndexedDbClientStore

A durable `ClientStore` over IndexedDB. Every engine state transition lands in IndexedDB, so a killed service worker, or a closed tab in main-thread hosting, rehydrates without loss. The options are `database` (the IndexedDB database name), `prefix` (the key namespace, default `"legation/"`) and `identity`.

```ts
// idb.ts
import type { Identity } from "@thomasfosterau/legation";
import { IndexedDbClientStore } from "@thomasfosterau/legation-browser";

// One replica for whoever is signed in. A sign-in change resets it, and the
// unpushed journal and the local rows are quarantined under the old identity, never discarded.
export const sharedReplica = (fingerprint: Identity.Fingerprint) =>
  IndexedDbClientStore.layerWindow({ database: "todo-app", identity: fingerprint });

// One replica per identity, keyed by fingerprint. Switching back finds the replica warm.
export const perUserReplica = (fingerprint: Identity.Fingerprint) =>
  IndexedDbClientStore.layerNamespaced(fingerprint, { database: "todo-app" });
```

For one `Client` that moves between accounts, open them over the same database. A replica either layer above kept there is found:

```ts
// accounts.ts
import { Accounts, type Identity } from "@thomasfosterau/legation";
import { IndexedDbClientStore } from "@thomasfosterau/legation-browser";
import * as Effect from "effect/Effect";

export const openAccounts = (identity: Identity.Fingerprint) =>
  Accounts.open({ identity, transport: { url: "/sync" }, unlockWith: "none" }).pipe(
    Effect.provide(IndexedDbClientStore.layerKeyValueWindow({ database: "todo-app" }))
  );
```

That is for a page that owns its engine. `ElectedHost` and `ServiceWorkerHost` run on one replica.

Choose by how sign-ins behave on the device. Namespace when a few regular users switch back and forth, since each keeps a warm replica on disk. Reset when sign-ins are one-off or unbounded, such as a kiosk or a shared library machine, where a replica per visitor is the worse trade. There, also set `keepAnonymous: false` on the store and the `Client` (or the engine): by default a sign-in keeps what was written on the device while signed out, and pushes it as whoever signed in. With `false` those writes are quarantined under `Identity.anonymous` instead. Layers that take an `identity` (`layer`, `layerWindow`) turn the identity boundary on. `layerWindow` expects the page's own `indexedDB`. In a worker, provide `IndexedDb` yourself, as the service worker example does.

The store opens its database without a version, so a database a later app build already upgraded still opens. If another connection later upgrades the database, or deletes it, this store's connections close, since they would block that change. Every call after that fails with "the IndexedDB database was upgraded by another connection; reload to continue". The store does not reopen itself, so the app should reload to pick up the new schema. Writes that were committed before the upgrade are kept.

A database that cannot be opened at all (the browser refuses it, or storage is unavailable) fails the layer with a `StoreError`. Catch it on the layer to recover, for example by falling back to an in-memory replica:

```ts
IndexedDbClientStore.layerWindow({ database: "todo-app" }).pipe(
  Layer.catch(() => ClientStore.layerMemory)
);
```

### HTTP cache

`CacheApiHttpCache` keeps responses in a named Cache API cache, and its `fetchHandler` serves them stale-while-revalidate under a per-request policy. A policy of `Option.none()` bypasses the cache. A policy's `cacheable(response)` decides what is stored; `CacheApiHttpCache.isPublic` reads `Cache-Control: public`. By default an `ok` response is stored unless its `Cache-Control` says `private` or `no-store`, or the request carried `Authorization` and the response isn't `public`. An entry removed while the network answers is not stored again by that answer.

A service worker that wants only the cache imports it from `@thomasfosterau/legation-browser/http-cache`, which reaches nothing of the engine. It also re-exports core's `HttpCache` types:

```ts
// service-worker.ts
import { CacheApiHttpCache, type HttpCache } from "@thomasfosterau/legation-browser/http-cache";
import { Effect, Option } from "effect";

declare const self: ServiceWorkerGlobalScope;

const policy = (request: Request): Option.Option<HttpCache.HttpCachePolicy> =>
  request.mode === "navigate"
    ? Option.some({
        tags: ["pages"],
        staleTime: "5 seconds",
        timeToLive: "1 hour",
        cacheable: (response) => response.ok && CacheApiHttpCache.isPublic(response),
      })
    : Option.none();

const respond = (event: FetchEvent) =>
  Effect.gen(function* () {
    const store = yield* CacheApiHttpCache.open("app-cache");
    const result = yield* CacheApiHttpCache.fetchHandler({ store, policy })(event.request);
    // A stale response is served at once; the refresh finishes after it is sent.
    if (Option.isSome(result.revalidate)) {
      event.waitUntil(Effect.runPromise(Effect.ignore(result.revalidate.value)));
    }
    return result.response;
  });

self.addEventListener("fetch", (event) => event.respondWith(Effect.runPromise(respond(event))));
```

`HttpCacheInvalidation` (root entry only, since it follows the engine) evicts entries by tag as the engine's collections change: a response tagged `collection:todos` is dropped when `todos` changes.

```ts
import type { ClientEngine } from "@thomasfosterau/legation/internal";
import { CacheApiHttpCache, HttpCacheInvalidation } from "@thomasfosterau/legation-browser";
import { Effect } from "effect";

// Evict cached responses as the engine's collections change. Run it in a scope.
export const evictOnChanges = (engine: ClientEngine.ClientEngine) =>
  Effect.gen(function* () {
    const store = yield* CacheApiHttpCache.open("app-cache");
    yield* HttpCacheInvalidation.invalidateOnChanges({
      store,
      changes: HttpCacheInvalidation.collectionChanges(engine.engineEvents),
    });
  });
```

An entry names no user, so a cache that holds pages rendered for whoever is signed in must be emptied when someone else is. Pass `CacheApiHttpCache.identityScoped("app-cache")` as `identityScoped` to `Client.make` or `ClientEngine.make`: the cache is then cleared whenever the replica is reset for another identity. A page that can be served from the cache before the engine starts also needs its entries dropped as the sign-in or sign-out goes through, as the `commerce` example's service worker does.

### BrowserConnectivity

`BrowserConnectivity.withBrowserConnectivity(transport, options?)` wraps a `ClientTransport` so its status combines `navigator.onLine` with the transport's own signal. A return to the visible tab counts as a poke, so the sync loop catches up. The service worker and elected host examples above both use it. It is scoped: its listeners and probes are removed when the scope closes.

Where there is a `window`, the `online` and `offline` events drive the navigator signal. A service worker has no `window` and no such events, so there `navigator.onLine` is read every `pollInterval` (default `"5 seconds"`, set through `options`) and a change is emitted when it flips. In a worker or a window, when the navigator goes from offline back to online, `statusChanges` emits `connected` once, whatever the transport reports. The sync loop then runs its push and pull at once, instead of waiting on the push retry backoff. `status` still reads the worse of the two signals, so the two can disagree after a reconnect: `statusChanges` is an edge trigger for the sync loop, and a connection label should read `status`.

Auto-push does not consult this status. A push attempted while the status is `disconnected` goes out anyway. `navigator.onLine` is a hint and can read `false` while the transport still works, and a failed push already backs off on its own retry policy. The reconnect edge is what drains a journal that a failed push left behind.

### BroadcastMirrorChannel

`BroadcastMirrorChannel.make(name)` opens a `BroadcastChannel` as the mirror seam's `MirrorChannel`, and closes it with its scope. A tab passes it to `Client.connect`, as the tab example does. Its name must match the host's `channelName`, which defaults to `"legation"`.

## License

MIT
