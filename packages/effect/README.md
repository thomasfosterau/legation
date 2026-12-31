# @thomasfosterau/legation

An offline-first sync engine over a typed resource graph: Node (with its Edges), Collection, declarative Query reads, named Mutation writes, one Client per thread and one Server per backend.

Writes are named, schema-validated intents. They run optimistically on the client, and the server applies them authoritatively. Conflicts resolve by replaying pending intents on top of server state (rebase), not by merge strategies. Reads are declarative queries that compile to sync windows. The server tracks each client's view records (CVRs) and sends minimal row patches. The model is in [CONTEXT.md](../../CONTEXT.md) and [ADR-0022](../../docs/adr/0022-resource-graph-public-api.md).

## Install

```sh
npm install @thomasfosterau/legation @thomasfosterau/effect-ext effect
```

## Effect version

Peers `effect ^4.2.0`, where `effect/ui` first ships (`StreamQuery` and `MutationCommand` use it). Tested against `4.2.0`, both the version CI pins and the floor. Install one copy of `effect` in your app: two copies break `Context` identity.

Also peers `@thomasfosterau/effect-ext >=0.6.0 <0.18.0`, for `Reads` and `Live`.

## Usage

This is the whole pipeline in one process: a `Server` over the reference in-memory backend, and a `Client` connected to it by a loopback transport.

```ts
import { Effect, Schema, Stream } from "effect";
import {
  Authorization,
  Client,
  Edge,
  MemoryBackend,
  Mutation,
  Node,
  Server,
  Transport,
  type Query,
} from "@thomasfosterau/legation";

// 1. The domain, shared by client and server: a node graph, mutations, reads.
const projects = Node.make("projects", {
  attributes: { name: Schema.String },
  edges: { todos: Edge.many("todos", { inverse: "project" }) },
});
const todos = Node.make("todos", {
  attributes: { title: Schema.String, done: Schema.Boolean },
  // The foreign key is declared once, on the child; `projects.todos` is its inverse.
  edges: { project: Edge.one("projects", { via: "projectId" }) },
  filterable: { done: ["eq"] },
});
const nodes = Node.registry([projects, todos]);

const Project = Schema.Struct({ id: Schema.String, name: Schema.String });
const Todo = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  done: Schema.Boolean,
});
const setProject = Mutation.make("project/set", Project);
const setTodo = Mutation.make("todo/set", Todo);

// The optimistic (client-side) handlers: they run once when the mutation is
// issued and again on every rebase, so they must be re-runnable.
const mutations = Mutation.registry([
  { mutator: setProject, local: (p, writer) => writer.put("projects", p.id, p) },
  { mutator: setTodo, local: (t, writer) => writer.put("todos", t.id, t) },
]);

// Reads are plain literals, declared `as const satisfies Query.Read`: checked
// where they are declared, and literal enough to type their rows.
const projectsWithTodos = {
  collection: "projects",
  include: { todos: true },
} as const satisfies Query.Read;
const openTodos = { collection: "todos", where: { done: false } } as const satisfies Query.Read;

const program = Effect.gen(function* () {
  // 2. Server: one per backend. MemoryBackend is the reference backend; its
  //    handlers are the authoritative mutations. Read auth is deny-by-default.
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(setProject, (p, writer) => writer.put("projects", p.id, p)),
      MemoryBackend.handler(setTodo, (t, writer) => writer.put("todos", t.id, t)),
    ])
  );
  const server = yield* Server.make({
    backend,
    auth: {
      policy: Authorization.policy(
        { projects: Authorization.allowAll, todos: Authorization.allowAll },
        { collections: nodes.collections }
      ),
    },
  });

  // 3. Client: one per thread. Here it reaches the server over an in-process
  //    loopback transport; the sync loop pushes each write at the end of its tick.
  const clientGroupId = Client.ClientGroupId.make("group-1");
  const { client } = yield* Client.make({
    nodes,
    mutations,
    clientGroupId,
    transport: yield* Transport.makeInMemory(server.handler, clientGroupId),
  });

  // 4. Reads: `subscribe` pins a read's windows (edges included) so the
  //    replica syncs them; `observe` subscribes for the stream's lifetime.
  //    A read is answered from the replica only once the windows its rows
  //    link to have been pulled: a pull that started after they were
  //    subscribed has applied.
  yield* client.subscribe(projectsWithTodos);
  yield* Effect.forkScoped(
    client.observe(openTodos).pipe(Stream.runForEach((rows) => Effect.log(`${rows.length} open`)))
  );

  // 5. Writes: applied optimistically now, confirmed by the server later.
  yield* client.mutate("project/set", { id: "p1", name: "Launch" });
  yield* client.mutate("todo/set", { id: "t1", projectId: "p1", title: "Ship it", done: false });

  // Typed by the graph: `value` is a project row, `related.todos` its todo rows.
  const [project] = yield* client.query(projectsWithTodos);
  return project?.related.todos.map((todo) => todo.title);
});

Effect.runPromise(Effect.scoped(program)).then((rows) => console.log(JSON.stringify(rows)));
```

### Typed reads

A read's rows are typed from the node graph the Client was built over (`Client.make({ nodes })`, `Client.connect`, `Client.fromView`). Declare each read `as const satisfies Query.Read`, or write it inline: `satisfies` checks its shape where it is declared, and `as const` keeps the literal `collection`, `include` keys and `order` tokens the types are read from. No type arguments, no builder.

```ts
export const productDetail = (id: string) =>
  ({
    collection: "products",
    where: { id },
    include: { seller: true, variants: true },
  }) as const satisfies Query.Read;

const [row] = yield * client.query(productDetail("p1"));
row?.value.name; //            the products row: attributes, `id`, `one`-edge keys
row?.related.seller; //        a `one` edge: the sellers row, or `null` when it is absent
row?.related.variants; //      a `many` / `paginated` edge: the variants rows
row?.related.reviews; //       compile error: this read does not include `reviews`
```

`client.query`, `client.observe`, `client.answer`, `client.observeAnswers` and the framework hooks check the read against the graph where it is used (`Query.Validate`): a collection the graph does not have, an `include` key that is not an edge of the node, or a `where` key or `order` token that is not a field of its row, or a `where` value of the wrong literal kind, fails to compile, the error naming the key. Renaming an attribute or an edge therefore breaks every read and every row access that used the old name.

| Type                       | What it is                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Client.ResolvedRow<R, G>` | A row of read `R` over graph `G` (default: the registered graph): `{ id, value: Node.StoredOf<N>, related }` (the row as stored: reads do not decode), `related` holding exactly the included edges. `Client.ResolvedRow` alone is the untyped row.                                                                                  |
| `Client.Answer<R, G>`      | What `client.answer` resolves to and `client.observeAnswers` emits: `{ rows, completeness }`, `rows` typed as `Client.ResolvedRow<R, G>` types them.                                                                                                                                                                                 |
| `Client.Client<G>`         | A Client over graph `G` (`typeof nodes`). `Client.Client` alone accepts any read and resolves untyped rows; a typed Client is assignable to it.                                                                                                                                                                                      |
| `Node.NodeRegistry<N>`     | What `Node.registry([...])` returns: the graph, carrying the union of its node types `N`.                                                                                                                                                                                                                                            |
| `Node.StoredOf<N>`         | A node's row as the replica stores it (ADR-0041): its decoded type where that is what is stored (branded ids: `Id<"products">` is `string & Brand<"products/id">`, so it assigns to `string`), its encoded type where the schema transforms a field (a `DateTime` attribute is its ISO string). `Node.RowOf<N>` is the decoded type. |
| `Query.Validate<G, R>`     | The checks a read must pass against a graph; a function that forwards a checked read takes `read: R & Query.Validate<G, R>` and passes `R` on explicitly (`client.query<R>(read)`).                                                                                                                                                  |
| `Register`                 | The app's graph, registered once for the hooks that find the Client in context (below).                                                                                                                                                                                                                                              |

A read the graph cannot describe statically is not checked, and its rows are untyped (`value: unknown`, `related` keyed by `string`), never a compile error: one whose `collection` is a `string` (built at runtime, or annotated `const read: Query.Read = …`, which widens it), the dynamic parts of a literal read (a `where` built as a `Record`, a full `Predicate`, `order` tokens typed `string`), and any read over a Client typed `Client.Client`.

**Hooks need the graph registered.** A framework hook (`useQuery` in `@thomasfosterau/legation-svelte`) finds the Client in context, so it learns the graph's types from one declaration, next to the graph:

```ts
export const nodes = Node.registry([products, sellers, variants]);

declare module "@thomasfosterau/legation" {
  interface Register {
    readonly nodes: typeof nodes;
  }
}
```

Register the graph the app's Client is built over: the hooks trust that the rows the context Client emits are that graph's. Without a registration the hooks accept any read and resolve it to untyped rows.

In a real deployment the server runs on its own (a Worker, or a process of its own) and the client connects with `transport: { url }`. See [`@thomasfosterau/legation-alchemy-cloudflare`](../alchemy-cloudflare) for the Cloudflare Workers topology, [SQL backend](#sql-backend-thomasfosteraulegationsql) below for a database-backed `Backend`, and [`@thomasfosterau/legation-browser`](../browser) for the browser hosts. The fuller examples are [`examples/todo`](../../examples/todo), one node with optimistic writes and offline use, and [`examples/commerce`](../../examples/commerce), the full deployment.

### LINQ-style queries and live dataflow

`Reads` turns a `Query` from [effect-ext](https://www.npmjs.com/package/@thomasfosterau/effect-ext) into what legation syncs. `Live` runs its differential `Dataflow` over live reads: each page a read emits steps the dataflow with the rows that changed, so a join, count or window is updated rather than recomputed.

```ts
import { Live, Reads } from "@thomasfosterau/legation";
import * as Dataflow from "@thomasfosterau/effect-ext/Dataflow";
import * as Query from "@thomasfosterau/effect-ext/Query";

const todo = Reads.fields(Todo);
const open = Reads.read(
  Todo,
  pipe(
    Query.make<Node.StoredOf<typeof Todo>>(),
    Query.where(Query.and(todo.eq("done", false), todo.gte("priority", 3)))
  )
);
const lists = Reads.read(List, Query.make());

// A page of [list name, open todos] each time either read changes.
const perList = Live.rows(
  { todos: client.observe(open), lists: client.observe(lists) },
  ({ lists, todos }) =>
    pipe(
      todos,
      Dataflow.join(
        lists,
        (todo) => todo.listId,
        (list) => list.id
      ),
      Dataflow.count(([, list]) => list.name)
    )
);
```

A filter that crosses an edge goes through a named query, because the server refuses an
`exists` a client writes:

```ts
const busy = Query.where(
  Query.make<Node.StoredOf<typeof List>>(),
  Query.exists("todos", todo.eq("done", false))
);
const subset = () => Reads.subset(nodes, List, busy);
// Server: Query.resolver([{ query: BusyLists, server: () => Effect.sync(subset) }])
// Client: Query.registry([{ query: BusyLists, local: subset }])
```

#### Exact or refused

A translated filter admits exactly the rows `Query` itself would, or fails with
`Reads.Untranslatable` (`readResult` and `subsetResult` return it; `read` and `subset`
throw it). Refused:

- `contains`, `startsWith` and `endsWith`, nested field paths, and unknown fields and edges;
- a value the field cannot hold, such as text for a number;
- a test that tells a missing field from a `null` one, where the field may be either;
- an offset on a client read: take to the page's end and drop the rows before it;
- `exists` on a client read, and over an edge that `select`s its rows on the client.

#### Limits

- `Live` sees only the rows its reads hold. Filter in the read what must be complete.
- `Live` compares each new page with the last, so a change costs time in the page's size
  before the dataflow's own step.
- On the client, a named query whose `exists` nests, or crosses an `Edge.through`, also syncs
  the outer rows that only the inner test rules out: for a join, every link row the user may
  read. Where those are too many, use it in the server half only. The client reads the rows
  an `exists` tests, so the fields it tests must be `filterable`.
- Order differs from `Query.run` in two places: NULLs sort last ascending, and text sorts
  by code point.
- `Live` outputs records, not `{ id, value }` rows. For an atom, use `Atom.make(Live.rows(...))`.

### Identity: who sent a request

Auth filters and mutators see the request's identity on `SyncContext.identity`. You supply it with an `IdentityResolver` on `Server.make({ auth: { identity } })`: the server calls `resolve` once per push, pull and read with an `IdentityRequest`, which is the client group the request names and the `RequestCredentials` of the transport request it arrived on. The resolver verifies a credential (a signed session cookie, an API key) and returns the principal. Lookup by header name is case-insensitive, and an absent header is `Option.none()`:

```ts
import { Effect, Option } from "effect";
import { Authorization, Server } from "@thomasfosterau/legation";

const identity: Authorization.IdentityResolver = {
  resolve: ({ credentials }) =>
    Option.match(credentials.header("authorization"), {
      // Fail closed to anonymous: return the anonymous identity, don't fail.
      onNone: () => Effect.succeed(undefined),
      onSome: (header) => verifyApiKey(header), // your own check: Effect<User | undefined>
    }),
  // Who that is, by an id that outlives their session and roles: it owns the client ids it pushes under.
  principal: (user) => Option.map(Option.fromUndefinedOr(user as User | undefined), (u) => u.id),
};

const server = yield * Server.make({ backend, auth: { policy, identity } });
```

- **Only the resolver sees the credentials.** `SyncContext`, middleware, auth filters, logs, spans and errors get the client group and the identity `resolve` returned, never a header. `RequestCredentials` offers no way to list its headers, and prints as `RequestCredentials(<redacted>)`. Don't put a credential's value in the identity you return or in an `AuthorizationError`'s message: a failing `resolve` fails the request as a `SyncRejectedError` whose `reason` is `Unauthorized`, and a carrier configured to expose messages sends the message to the client.
- **The client group is client-chosen.** Never treat `clientGroupId` alone as proof of who is asking. Resolve from a verified credential, or from a binding your own sign-in wrote (as `examples/commerce` does).
- **A client id belongs to the first signed-in user who writes with it.** A push under it from anyone else is refused as `Forbidden`, so learning a client's ids is not enough to push as it. `principal` says who the identity is. A string or number identity needs none; an identity object without it is not protected, and the server warns once. A client that several people use must have an `identity` (`Client.make({ identity })`), so that each of them pushes under an id of their own (ADR-0045).
- **Carriers present the credentials.** `RpcTransport.layerHandlers` (on `./internal`) passes each RPC call's headers: the HTTP request's over `RpcServer.layerProtocolHttp`, the upgrade request's over `layerProtocolWebsocket`. Headers the RPC client attaches to a call (`RpcClient.withHeaders`) are merged in and win on a clash, so never trust a header an upstream proxy sets to vouch for a user. The Cloudflare room passes the room request's headers, and the SvelteKit helpers take `credentials: requestCredentials(event)`. A carrier you write passes `{ credentials: Option.some(Authorization.credentialsFromHeaders(request.headers)) }` as the second argument of `handler.handlePush`, `handlePull`, `handleRead` and `pokes`. `credentialsFromHeaders` accepts a WHATWG `Headers`, any iterable of `[name, value]` pairs, or a plain record. Such a carrier also refuses other websites' requests itself (next point). A handler outside the sync protocol builds its request's `SyncContext` the same way, with `Authorization.resolveContext(Option.some(resolver), { clientGroupId, credentials })` (legation-jsonapi's `RestHandlers` does).
- **Another website may not call the server.** A browser sends a user's cookies with a request any page makes, and lets any page open a WebSocket. Wrap each RPC protocol in `RpcTransport.sameOrigin(RpcServer.layerProtocolHttp({ path: "/sync" }))`: a request whose `Origin` is neither the server's own host nor in `allowedOrigins` is a 403 before it is read (ADR-0049). Name the page's origin there when it is served from another host, or when a proxy rewrites `Host`. `RpcTransport.layerHandlers` doesn't compile without it or `RpcTransport.originUnchecked`, which is for a server no browser reaches or whose resolver never reads a cookie.
- **Rows are streamed only to the identity that pulled.** With `streamPatches`, a poke can carry the group's next patch. A client group's id is not a secret, so a poke stream gets that patch only when its own credentials resolve to the identity the pull resolved to. Otherwise, as when a WebSocket can't send the `Authorization` header the pulls use, its pokes are contentless and the client pulls. A stream's credentials are resolved again before a patch once `pokeIdentityTtl` has passed (default 30 seconds), so a session that ends stops seeing rows.
- **A dying handler stays on the server.** `RpcTransport.layerHandlers` logs a handler's defect and answers its call with a generic `SyncRpcError`, so neither the defect's message nor its stack reaches a client, and the client's other calls and poke stream carry on. Serve the group with `RpcServer.layer(RpcTransport.SyncRpcs, { disableFatalDefects: true })` so a defect raised outside the handlers (in your middleware, say) also fails only its own call. A typed failure is logged there too and reaches the client redacted.
- **An expired session does not empty the replica.** A client whose replica is stamped for a user (`identity`) says so on each push, pull and read (`signedIn: true`; the fingerprint stays on the device). If the `IdentityResolver` then names nobody, the server refuses the request as `Unauthorized` and the client keeps its rows, cookie and unsent writes. Nobody is `undefined`, `null`, `""`, `shared.anonymousIdentity`, or an identity whose `principal` is `None`. An anonymous identity of another shape needs one of the last two, or the server takes it for a user. A server with no resolver refuses nothing.
- **A refusal is not carrier trouble.** The sync server fails a push, pull or read it won't serve with a `SyncRejectedError` and a `reason`: `Unauthorized` (the resolver refused the credentials, or named nobody for a signed-in user's request), `Forbidden` (an auth filter or middleware denied it), `Invalid` (an unknown query, or a filter or sort the collection doesn't declare), `Unavailable` (the backend failed) or `Internal` (misconfiguration, such as no `QueryResolver`). It crosses the RPC carrier and the Cloudflare room as itself, with a fixed message per `reason` (`Transport.publicMessage`); the server's own message and cause stay in its log unless the carrier is built with `exposeErrorMessages: true` (`RpcTransport.layerHandlersWith`, `Room.make`), which is for development. The client retries only `Unavailable`, surfaces the rest on `syncFailures` at once, and `Transport.withFallback` never changes carriers over a refusal.
- **No request means no credentials.** `Transport.makeInMemory` (the loopback) and a handler call without options present `Authorization.noCredentials`. `Hydration.snapshot({ credentials })`, `Server.mutate({ credentials })` and `Transport.makeInMemory(handler, group, { credentials })` act for a real request in the same process. The loopback's `credentials` may also be an `Effect<Option<RequestCredentials>>`, read on every call, for a client whose session changes (a cookie jar a sign-in writes).

### Several accounts on one device

`client.reset` empties the replica when the user changes. Where one person has several accounts, `Accounts` keeps a replica for each, and one `Client` moves between them:

```ts
import { Accounts, Client, Unlock } from "@thomasfosterau/legation";

// Needs a KeyValueStore: in a browser, IndexedDbClientStore.layerKeyValueWindow().
const accounts =
  yield *
  Accounts.open({
    identity,
    transport: { url: "/sync" },
    unlockWith: [Unlock.recoveryCode, Unlock.passphrase], // or "none"
  });
const { client } = yield * Client.make({ nodes, mutations, accounts });

yield * accounts.switchTo(work, { last: "keep" }); // the last account stays on the device, unread
yield * accounts.switchTo(personal, { last: "lock" }); // only the last one's unsent work stays
yield * accounts.signOut; // lock, and go on signed out
```

- **You say what becomes of the last account.** `last` has no default. If the app starts as another user than the one it stopped with, `Accounts.open` fails with `AccountUndecided` until it is given `last`. Going from signed out to signed in needs no choice: `keepAnonymous` decides it, as for one replica.
- **A kept account needs no pull to come back**, and its unsent work is pending again. It isn't synced meanwhile, unless you ask for it ([below](#syncing-every-open-account)).
- **A switch ends live reads and subscriptions**, as `client.reset` does. Open them again after it.
- **Each account has its own connection, client id and client group.** `transport` can be a function of the account, to connect with its credentials. The server must resolve that account's identity from them: with one session cookie, change the session before you switch.
- **Tabs that share an engine** use `ElectedHost.runAccounts` or `ServiceWorkerHost.connect` ([Several accounts across tabs](../browser/README.md#several-accounts-across-tabs)).
- **Only `accounts.remove(identity)` deletes unsent work.** Kept accounts add up on disk, and `accounts.list` shows them.

#### Keeping public rows once

Each account keeps its own copy of the rows everyone may read. Declare such a node `shared`, and the device keeps one copy for all its accounts, which the signed-out replica and the next user read too, offline included:

```ts
const Article = Node.make("article", { fields: { title: Schema.String }, shared: true });

const accounts =
  yield *
  Accounts.open({
    identity,
    transport: { url: "/sync" },
    unlockWith: "none",
    shared: { nodes, pull: { url: "/sync-shared" } }, // the server's shared pull route
  });
```

- **`shared` grants nobody anything.** The one copy is filled by shared pulls, sent without credentials, so the server must answer them (`SharedPullHttp.serve`, or `sharedCache` on Cloudflare). A collection is shared only where its auth filter is the same for every signed-out reader.
- **A user who may see other rows than the public keeps their own copy** of that collection: an author with drafts, say. The server says so on each pull. A server from before this feature doesn't, and then nothing is shared.
- **So does a user who writes to it**, from the write until the public copy has caught up.
- **A shared pull can be as old as the cache allows** (`maxAge`), so other people's changes arrive that much later than they would for one account.
- **What only a server handler writes arrives late in the same way.** Where the local handler and the server's write different collections, the user may not see the server's part at once.
- **Named queries and reads with `exists` over a shared collection** keep that collection in the account's own copy.
- **The rows stay after a lock**, and show whoever uses the browser next which public rows were looked at. Set `clearedByLock: true` to have a lock delete them.
- **The devtools and `Hydration.dehydrate`** list the account's own rows only.

#### Syncing every open account

By default only the active account syncs. With `syncOpen`, the open ones do too, each on a connection you give for it:

```ts
const accounts =
  yield *
  Accounts.open({
    identity,
    unlockWith: "none",
    transport: connect, // or { url }
    syncOpen: connect, // ({ identity, clientGroupId }) => a transport with that account's credentials
  });
```

One session cookie names one user, so each account needs credentials that can sit beside the others'. `RpcTransport` (on `./internal`) covers both kinds:

```ts
// A cookie for each account, `HttpOnly` and limited by `Path` to a URL of its own.
const connect = ({ identity, clientGroupId }) =>
  RpcTransport.fromOrigin({
    clientGroupId,
    origin: "https://app.example.com",
    httpPath: `/accounts/${slug(identity)}/sync`,
    wsPath: `/accounts/${slug(identity)}/sync-ws`,
  });

// Or a token for each account.
const connect = ({ identity, clientGroupId }) =>
  RpcTransport.fromOrigin({ clientGroupId, origin: "https://sync.example.com" }).pipe(
    Effect.map(
      RpcTransport.withHeaders(
        Effect.map(tokenOf(identity), (token) => ({ authorization: `Bearer ${token}` }))
      )
    )
  );
```

- **Scripts can read a token, but not an `HttpOnly` cookie.** A script injected into the page can take a token away and use it elsewhere, for every account that has one there. With a cookie it can only send requests from that page. Prefer the cookies where the server can give each account its own URL.
- **The server must refuse missing or expired credentials** (`Unauthorized`). `SyncServer` does when its `IdentityResolver` names nobody; one that answers as for someone signed out empties the account's rows. A URL of its own must also refuse another account's cookie.
- **An account that is refused stops by itself.** `accounts.list` gives it as `sync: "refused"`, an `AccountRefused` problem is reported, and the others go on. Once it has new credentials, call `accounts.resume(identity)`.
- **An account is pulled for what was subscribed while it was last active**, so it starts to sync once it has been active with `syncOpen` set.
- **Changes that name an attachment wait**, with those made after them, until the account is active again: only the active account uploads files.
- **Locked accounts and the signed-out replica never sync** beside another. Each account that does costs an engine, a connection and its state on the server.

#### Locking and unlocking

A lock encrypts the unsent work it leaves behind: changes, local rows and attachments not uploaded. An account opens with any one of its **unlock methods**, set up while it is active:

```ts
const code = yield * Unlock.generateRecoveryCode; // show it once
yield * accounts.addMethod(Unlock.recoveryCode, code);

yield * accounts.signOut; // seals, without a prompt or a connection

yield * accounts.switchTo(identity, { last: "lock" }); // signed in again
yield * accounts.unlock(Unlock.recoveryCode, code); // the unsent work is pending again
```

- **Losing every method loses the unsent work of a locked account.** Nothing in Legation, and nobody on the server, can recover it. Ask for a recovery code to be kept, and offer more than one method.
- **`unlockWith` has no default.** With `"none"`, a lock sets unsent work aside in plain text, which anyone using the browser can read.
- **A lock can fail.** Where there is unsent work and no method, or no `crypto.subtle` (it needs HTTPS or `localhost`), it fails with a `SealError` and nothing has changed. Offer a method, send the work first, or keep the account. Through `client.reset`, the `SealError` is the `StoreError`'s `cause`.
- **`sendBeforeSignOut`** has a sign-out try to send first, for the time you give. It sends with the session there is, so call `accounts.signOut` before you end the session.
- **`lockedKeeps: "everything"`** keeps the synced rows too, encrypted, so an unlocked account can be read offline and its next pull is a patch. By default a lock keeps the unsent work alone, and the rows are pulled again. In Chromium over IndexedDB, keeping 10,000 rows made a sign-out take 1.5 s where it took 0.6 s, and an unlock 0.6 s. For 50,000 rows it was 8.7 s against 3.4 s, and 2.9 s. The page stays responsive meanwhile.
- **Unlock before the account syncs, to use the rows it kept.** Rows pulled since the lock are newer, so they stand and the kept ones are dropped. Hold pulls with `guardRequests` while the active account in `accounts.list` has a `sealed` entry with `hasRows`.
- **Only a locked account is encrypted.** An active or kept one is readable, and so are the keys it will be locked with. What is set aside of the signed-out replica is always plain text, as there is nobody to hold a key for it.
- **A weak passphrase can be guessed** by someone who copies the device's storage. Set your own minimum.
- **A passkey can be a method too**, from a page: `Passkey` in the [browser package](../browser/README.md#unlocking-with-a-passkey).
- **`Unlock.Method` is an interface**, so an app can add its own, such as one that fetches a key from a server (`Unlock.fromKey`).

### Request limits

A request over a limit is refused as `Invalid` before the server resolves an identity or calls the backend (ADR-0046). `limits` in the server's options changes any of them:

| Limit                | Default | Counts                                                    |
| -------------------- | ------- | --------------------------------------------------------- |
| `mutations`          | 1,000   | The mutations of one push (the client sends at most 512)  |
| `subsets`            | 500     | The subscriptions of one pull, or the subsets of one read |
| `filterNodes`        | 1,000   | The predicates in one subset's filter                     |
| `requestFilterNodes` | 10,000  | The predicates in all of a request's filters              |
| `listValues`         | 100,000 | The values in all of a request's `in` lists               |
| `orderBy`            | 16      | The sort terms of one subset                              |
| `idLength`           | 1,024   | The characters of a client, group or cookie id            |
| `readRows`           | 100,000 | The rows one read returns                                 |

`maxIdleGroups` (default 10,000) bounds the client groups the server keeps in memory that nobody is listening for. The limits do not cover the size of the body itself, which is decoded first. The Cloudflare adapter bounds it; over `effect/rpc`, set `HttpIncomingMessage.MaxBodySize` for HTTP and, for WebSockets, `maxPayload` on the server (`websocket` in `NodeHttpServer`'s options) with `maxBufferSize` on the NDJSON serialization (`RpcSerialization.layerNdjsonWith`), which bounds a message split over many frames. The server keeps a ledger row for every client id that has pushed, so refuse anonymous pushes in its middleware if you do not want them.

### Partial answers offline

`client.query` answers an uncovered read from the server; when no server can answer (offline, or a transport without `read`), it answers from the replica instead, which can hold fewer rows than the server would return. To know which happened, ask with `client.answer(read)` instead: it resolves to the same rows with their completeness beside them. `client.observeAnswers(read)` is `observe` with the same addition. Both are checked and typed as `query` is, so `answer.rows` holds the read's typed rows:

```ts
const answer = yield * client.answer({ collection: "todos" });
answer.rows; // what client.query resolves to
answer.completeness; // "partial" offline and uncovered; "complete" otherwise
```

- `"complete"`: a pulled subscription covers the read, or the server answered it. Rows are only called complete when they were read after the pull that covers them.
- `"partial"`: the read is uncovered and the replica answered it. An `observeAnswers` stream is partial until its windows are pulled, then emits the rows again as complete.

The answer is a plain value, `Client.Answer<R, G>` (`{ rows, completeness }`, with `Client.Completeness` = `"complete" | "partial"`), so filtering or copying the rows never loses it. `query` and `observe` resolve to the rows alone.

### Presence

Presence is who else is looking at a row, and where: cursors, selections, "typing…". It is not sync data. Nothing is journaled, stored or pulled, and losing it loses nothing durable ([ADR-0043](../../docs/adr/0043-ephemeral-presence.md)). Declare a channel on a node, serve it, and join an instance of it by row id:

```ts
import { Presence } from "@thomasfosterau/legation";

const Cursors = Presence.make("cursors", {
  on: Article,
  state: Schema.Struct({ from: Schema.Int, to: Schema.Int }),
}); // ttl: 30 seconds by default

const server = yield * Server.make({ backend, auth, options: { presence: [Cursors] } });

const cursors = yield * client.presence(Cursors, "a1"); // scoped: leaves when the scope closes
yield * cursors.set({ from: 3, to: 9 });
cursors.observe; // Stream<HashMap<PeerId, { from, to }>>: the other tabs' states
```

- **Joining is a read.** The server admits a join only when the session's auth filter lets it read the row, and checks again every `ttl / 2`. A refused join fails with `PresenceRejected`; a revoked one ends `observe` with it.
- **Peers are tabs.** A peer is the client group plus a slot (`JoinOptions.slot`, random by default); its id doesn't reveal the group, and no other group can change it. Each state carries a clock the peer raises; the latest wins, so a late or repeated frame never rolls a peer back.
- **Lossy and bounded.** `set` sends the latest state at most once per `throttle` (50 ms), re-sends it every `ttl / 2`, and again after a reconnect. A peer silent for `ttl` drops out. A joiner gets the current states in the join's reply.
- **The carrier must carry it.** `ClientTransport.presence` and `presenceFrames` are optional; `Transport.makeInMemory` has them when the handler serves presence. On a carrier without them, or a client from `Client.make` without a transport, `client.presence` fails with `PresenceUnavailable` rather than showing an empty room. The RPC carrier, the Cloudflare room and mirror tabs don't carry presence yet.

### Effect UI components

`StreamQuery` and `MutationCommand` connect the engine to [Effect UI](https://effect.website) (`effect/ui`). A component lists a read in `queries` and issues a mutation from `update`; the replica's optimistic overlay and the journal do what Effect UI's stream-write recipes do by hand.

```ts
import { MutationCommand, StreamQuery } from "@thomasfosterau/legation";

class OpenTodosQuery extends StreamQuery.Service<OpenTodosQuery>()(OpenTodos) {}
class SetTodoCommand extends MutationCommand.Service<SetTodoCommand>()(SetTodo) {}

// A component: queries: { todos: { query: OpenTodosQuery, args: { listId } } }
// update: $.run(SetTodoCommand.make({ id, title, listId }).pipe(Command.match({ … })))

// The app: each class's layer over the Client.
const adapters = Layer.mergeAll(OpenTodosQuery.layer, SetTodoCommand.layer).pipe(
  Layer.provide(clientLayer)
);
```

The stream query's name and args are the read class's, and every watcher of one args shares one stream over `Client.observeAnswers`. Its rows are decoded by the class's `success` Schema when it has one; otherwise they cross Effect UI's dehydration as they are, which holds for rows of plain JSON values. A cold replica's first answer is `partial` and empty: the stream holds it back until an answer is complete or holds rows, so it never replaces a server-rendered result, or until `coldGrace` (default 2 seconds) passes, so an offline first load still shows empty. Effect UI's `invalidate` re-reads the replica; to pull from the server, call the read class's own `invalidate`.

The command's name defaults to the mutation's key with `/Command` appended (`name` overrides it). Its runs are concurrent: the journal applies every mutation once, in order. `acknowledge: true` succeeds with the server's outcome (`{ _tag: "applied" }` or `{ _tag: "rejected", reason }`), and `afterRefetch` holds the success until the pull that reveals the confirmed rows. A run fails only when the journal does.

In the browser, `withBrowserConnectivity` from `@thomasfosterau/legation-browser` follows Effect UI's `Query.Connectivity` and `Query.Visibility` when the context provides them, so the engine and Effect UI's query cache agree on when the page is online and visible.

## API

Everything below is on the root entry, `@thomasfosterau/legation`.

| Export            | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Node`            | A resource type. `Node.make(type, { attributes, edges, filterable, sortable })` defines one; `Node.registry([...])` closes and validates a graph.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Edge`            | A relationship between nodes: `Edge.one` (a foreign key on this node), `Edge.oneOf` (the same to one of several types, with the type in a second field), `Edge.links` (a list of `{ type, id }` on the row), `Edge.many` (the dependent collection, named by its `inverse`) and `Edge.paginated` (a cursor-windowed collection with a fixed `order`).                                                                                                                                                                                                                                                                                                                            |
| `Collection`      | The named set of one node type that a client materializes. `Node.registry` derives it from the graph.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `Query`           | The read. A `Query.Read` is a plain literal `{ collection, where, include, order, first, after }`, declared `as const satisfies Query.Read` (or `Query.make({...})`, which keeps it literal too) so its rows are typed ([Typed reads](#typed-reads)). `Query.Service` names a read as a class with args, shaped like Effect UI's: `OpenTodos.get(args)`, `changes`, `peek`, `prefetch`, `invalidate`, and `Client.query(OpenTodos, args)`. `Query.InfiniteService` adds a `pageSize` and Effect UI's `loadMore`, `reset` and `items`, with its pages as the success; a load more widens one window (ADR-0024). `Query.named(name, args)` declares a server-resolved named query. |
| `Reads`           | An effect-ext `Query` as a read: `Reads.read` for `client.query` and `client.observe`, `Reads.subset` for a named query ([LINQ-style queries](#linq-style-queries-and-live-dataflow)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Live`            | An effect-ext `Dataflow` over live reads: `Live.rows` (pages) and `Live.changes` (signed changes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Aggregate`       | Read projections over a query: `Aggregate.count`, `Aggregate.sum(field)`, `min`, `max` and `avg`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Mutation`        | The write. `Mutation.Service` defines one as a class shaped like Effect UI's `Command.Service`: `toLayer` attaches its optimistic body, `make(args)` issues it for `client.mutate`, `Mutation.afterRefetch(budget)` holds the success until the confirming pull. `Mutation.make(name, schema)` is the plain definition the wire and the server take, and `Mutation.registry` pairs it with a `local` handler.                                                                                                                                                                                                                                                                    |
| `Client`          | The one-per-thread object. `Client.make` owns an engine and returns `{ client, engine, store }`, so engine-level tools such as devtools attach to what it built; `Client.connect` joins one hosted elsewhere, such as a service worker. It offers `query`, `observe`, `answer`, `observeAnswers` (the rows with their completeness), `subscribe`, each taking a read or a `Query.Service` class with its args, `mutate` (an issued `Mutation.Service`; the `(name, args)` form is deprecated), `mutateWithAck`, `mutationStates`, `reset` and `totalOf` (a subscription's total as the last pull reported it).                                                                   |
| `ClientStore`     | Durable replica and journal storage. `makeMemory` is the default; `makeKeyValue` and `layerKeyValue` wrap any key-value store. The browser package supplies IndexedDB.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Transport`       | The carrier seam: the `ClientTransport` and `ServerHandler` services, plus `makeInMemory` (loopback; `setOnline(false)` fails its calls until it is back), `simulateOffline` and `withFallback`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Identity`        | The identity boundary. A durable replica belongs to one resolved identity; `Client.make({ identity })` and `client.reset(fingerprint)` enforce it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Accounts`        | Several accounts on one device, each with its own replica: `Accounts.open`, `switchTo`, `signOut`, `addMethod`, `unlock`, `list` and `remove`, for `Client.make({ accounts })`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Unlock`          | What opens a locked account: `recoveryCode` and `passphrase`, `generateRecoveryCode`, and `Method` for an app's own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `Hydration`       | Serialisable snapshots of a client's durable state (`dehydrate`, `hydrate`, `snapshot`), for server rendering and hydration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Server`          | One per backend. `Server.make({ backend, auth })` gives the protocol `handler` to mount on a carrier, `broadcast` announces out-of-band changes, and `mutate` runs a named Mutation as one of a client group's mutations (a form action's entry point, ADR-0030) and answers its receipt.                                                                                                                                                                                                                                                                                                                                                                                        |
| `Backend`         | The storage contract you implement: apply mutations transactionally, evaluate a subset, and list permanent rejections (`rejections`, which a pull reports so a lost push response still settles the mutation as rejected). An optional `evaluateCounted` also reports each subset's total, the rows its filter matches whatever its window, which each pull then carries (`PullResponse.totals`); the memory, SQL and JSON:API backends provide it at no extra cost. The `Backend` service is what `Server.make` consumes.                                                                                                                                                       |
| `MemoryBackend`   | The reference in-memory backend, for tests and prototypes: `make`, `layer`, `handler` and `validatedHandlers`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `Authorization`   | Deny-by-default read filters: `policy` builds them per collection (`allowAll` opts a collection in), a filter's `NamedSet`s are resolved per session (`namedSet` reads one's members off a backend collection), `IdentityResolver` resolves a request's identity from its client group and `RequestCredentials` (`credentialsFromHeaders`, `noCredentials`), and `SyncMiddleware` hooks the request path.                                                                                                                                                                                                                                                                        |
| `FilterPolicy`    | The filterable and sortable declarations a node makes, which `Authorization` enforces on client-supplied `where` and `order`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Predicate`       | The filter algebra (`eq`, `isIn`, `and`, `or`, `not`, `exists` and others). It is the full form of `Query`'s `where` and the form auth filters take.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `StreamQuery`     | A `Query.Service` read class as an Effect UI `Query.StreamService` over `Client.observeAnswers` ([Effect UI components](#effect-ui-components)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MutationCommand` | A `Mutation.Service` class as an Effect UI `Command.Service` over `Client.mutate`, or `Client.mutateWithAck` with `acknowledge: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Errors            | Typed errors, including `StoreError`, `TransportError`, `SyncRejectedError`, `QueryError`, `MutationRejected` and `AuthorizationError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### Adapter authors: `@thomasfosterau/legation/internal`

The engine seams live on a second entry point, `@thomasfosterau/legation/internal`: `ClientEngine`, `ClientView`, `Subset`, `Mirror`, `EngineHost`, `MirrorChannel`, `MirrorProtocol`, `SyncServer`, `Cvr`, `InvalidationBus`, `HintSource`, `Undo` and the protocol and transport codecs. The sibling packages (`@thomasfosterau/legation-browser`, `@thomasfosterau/legation-jsonapi`, `@thomasfosterau/legation-alchemy-cloudflare`) compose from it. It is not the app-facing API, and it moves faster than the root entry.

#### Host requests and introspection over a mirror

A `Mirror` asks its engine host for anything outside the `ClientView` surface through one generic envelope (`HostRequest`, ADR-0021 amendment). A **request kind** is declared once, with its schemas, and both sides encode and decode through it:

```ts
import { EngineHost, HostRequest, Introspection, Mirror } from "@thomasfosterau/legation/internal";
import * as Schema from "effect/Schema";

// Declared once, shared by host and mirror. Outside core, prefix the name with your package.
const echo = HostRequest.single("my-package/echo", {
  request: Schema.Struct({ text: Schema.String }),
  response: Schema.String,
});

// Host: `store` serves the introspection kinds; `requests` serves your own.
yield *
  EngineHost.run({
    channel,
    engine,
    store,
    requests: [HostRequest.handler(echo, ({ text }) => Effect.succeed(text))],
  });

// Mirror: typed answers, or a `HostRequestError`.
const mirror = yield * Mirror.make({ channel, mutators, requestTimeout: "5 seconds" });
const text = yield * mirror.request(echo, { text: "hi" });
const intro = Introspection.fromMirror(mirror); // an `EngineIntrospection<HostRequestError>`
const journal = yield * intro.journal;
```

- `HostRequest.single(name, { request, response })` / `HostRequest.streaming(...)` declare a kind; `HostRequest.handler(kind, (input) => Effect)` / `HostRequest.streamHandler(kind, (input) => Stream)` serve one. A later handler for a name replaces an earlier one. `HostRequest.NoInput` and `HostRequest.Done` are the empty request and response.
- `mirror.request(kind, input)` waits for one value; `mirror.stream(kind, input)` follows a streaming kind's answer until the host ends it. Stopping or interrupting the stream sends `HostRequestCancel`, and the host interrupts its handler; the mirror's `Disconnect` (or the host's liveness sweep) cancels everything it holds.
- Failures are a `HostRequestError` with `kind`, `message` and `reason`: `UnknownKind` (the host does not serve it), `InvalidRequest` (the payload does not fit the request schema), `Failed` (the handler failed or died), or `Unanswered`. A request is `Unanswered` when no answer arrives within `requestTimeout` (default 10 seconds; what a host that predates the envelope looks like), and every request in flight is `Unanswered` when the host restarts. A stream's first reply is due within `requestTimeout` too (the host sends `Started` as soon as it accepts the request), and after that it has no deadline, since it may rightly stay quiet. A stream is not replayed after a restart: re-request it.
- **Introspection.** Given its `store`, the host serves `Introspection.requests`: single-reply `introspect/subscriptions`, `introspect/journal`, `introspect/cookie`, `introspect/collections` and `introspect/syncFailures`, and streaming `introspect/events`, each typed by the `EngineIntrospection` member it serves. `Introspection.fromMirror(mirror)` builds the same view `Introspection.make(engine, store)` does. Mutation states stay on `mirror.mutationStates`. `EngineIntrospection.syncFailures` is the engine's recent terminal sync failures (`ClientEngine.recentSyncFailures`, the last 50, oldest first).
- **Hydration into a hosted store**. Given its `store`, the host also serves `Hydration.requests.hydrate` (on the root entry): a tab holding a server-rendered `Hydration.Snapshot` asks `mirror.request(Hydration.requests.hydrate, snapshot)`, and the host answers `{ hydrated: true }` or `{ hydrated: false, reason }`. The host owns the empty-store gate (`Hydration.hydrateUnpulled(engine, store, snapshot)`): with the engine's pulls held (`ClientEngine.withPullsHeld`), it hydrates iff the store is empty (`Hydration.isEmpty`: no cookie, no rows, no journalled or unpulled mutations) and no pull has started since the engine was built. Otherwise the reason is `NotEmpty` or `AlreadyPulling`, the store is untouched, and nothing needs doing: the host's replica is at least as fresh as the snapshot. The first snapshot to reach an empty host wins. After a hydration `ClientEngine.hydrate` has re-synced the engine's views and indexes, and its first pull continues from the snapshot's cookie. A cold host's first pull usually beats the tab's snapshot across the mirror, so `EngineHost.run({ hydrationWindow })` holds the pulls of a host started over an empty, unpulled store until the first `hydrate` request or the window's end (`Hydration.makeGate`); a store that is not empty is never held. `@thomasfosterau/legation-svelte`'s `createClient({ channel, snapshot })` is the tab half.

```ts
import { ClientEngine, Subset } from "@thomasfosterau/legation/internal";

// Adapter code is typed against the seams, not the app-facing surface.
export type Engine = ClientEngine.ClientEngine;
export type Plan = Subset.Subset;
```

## Testing: `@thomasfosterau/legation/testing`

`Simulation` checks that an app's mutations converge. `Simulation.check(app, { clients, maxSteps, runs })` generates scenarios (mutations with args from their schemas, pushes, pulls, connectivity changes and restarts on several clients over one in-process server), runs each, and fails with a shrunk scenario, the broken invariant and a replay token. `Simulation.commands` and `Simulation.run` are its two halves. It builds on `effect/Arbitrary` and needs no other dependency; the root entry never loads it. See [docs/adoption.md](../../docs/adoption.md#testing-that-your-mutations-converge).

## SQL backend: `@thomasfosterau/legation/sql`

A driver-agnostic SQL reference backend, on its own entry point so an app
without a database never loads it. It needs only `effect`; the driver is yours.

- **`Sql`** — a pure translator from a `Subset` predicate to a parameterized
  `WHERE` clause (and a full `SELECT`), with SQLite (`?`) and PostgreSQL (`$n`)
  dialects.
- **`SqlBackend`** — an implementation of the core `Backend` contract over a
  tiny `SqlExecutor` seam (`query` / `run` / `transaction`, and the optional
  `transactional` flag, which an executor without transactions sets to
  `false`). Bring your own
  driver (`better-sqlite3`, `effect/sql`, `pg`, …); the backend supplies
  subset evaluation, row fetching, and the transactional, idempotent,
  gap-checked mutation-id ledger.
- **`PgExecutor`** — the `SqlExecutor` for PostgreSQL, over an `effect/sql`
  client: the `SqlClient` service or the driver's own client (the driver, such
  as `@effect/sql-pg`, is yours to provide). See [PostgreSQL](#postgresql) below.
- **`PollingHintSource`** — a tier-2 change-data-capture hint source over the
  same `SqlExecutor` seam: it polls each table on an interval for a cheap
  change-detector (`COUNT(*)` plus `MAX(versionColumn)`) and pokes subscribers
  when a collection changes out of band (cron, admin tools, `psql`). See the
  [change-data-capture guide](../../docs/change-data-capture.md).

Reads push the predicate to the database via `WHERE`. A windowed subset (one
with a `limit`) whose order fields and id column all have a declared kind
other than `instant` (the id `text`) is ordered, limited and counted in the
statement. A keyed `after` window seeks directly by its stored sort values; a
legacy `cursor` window reads its cursor row first and then uses a keyset
predicate. Any other subset reads every matching row and is windowed locally
with `Subset.apply`. Declare the kinds (`SqlBackend.fromCollection` derives
them from the filterable set) so a page never loads a whole table.

**Only a mapping's `columns` leave the server.** `SqlBackend.fromCollection`
derives them from the collection's row schema, and `getRows` selects and
returns only them, so a pull's patch and a `read` carry the same attributes
the REST tier writes. A hand-written mapping without `columns` sends every
column of its read relation (`SELECT *`) to every reader of a row: list the
columns, or read a view that holds only them.

The `WHERE` is exact on both
dialects (ADR-0028): every node compiles to the three-valued expression
`Predicate.evaluate` computes. A table mapping's `kinds` declare which columns
are text, instants, numbers or booleans: a column declared `text` gets an
explicit code-point collation (`COLLATE "C"` / `COLLATE BINARY`) on every
comparison, literals bind by the declared kind, and booleans are stored as
`0`/`1` on SQLite and decoded back by the backend. Writes run app-authored
handlers inside one transaction, and each mutation's `lastMutationId` is
claimed before its handler runs. Mutations from different client groups are
serialisable: SQLite serialises its writers, and PostgreSQL runs each
transaction at `SERIALIZABLE` (a handler whose reads went stale is refused
with a serialization failure, which the client retries). An executor without
transactions sets `transactional: false` and bumps after the handler instead
(D1), and D1 does not isolate handlers, so it does not meet that guarantee.
A permanent rejection is remembered in the client's ledger row, and a replayed
copy reports it. A copy that a concurrent call committed first is dropped
differently by dialect: on SQLite it lists its rejection directly, and on
PostgreSQL it is refused with a transient `BackendError`, and its retry lists it.

> **PostgreSQL apps must pass `dialect: Sql.postgres` to `SqlBackend.make`.**
> That dialect is what sets `SERIALIZABLE` on each mutation transaction. Leave it
> out and the backend falls back to SQLite's dialect, which runs no isolation
> statement and raises no error for that. Batches then run at PostgreSQL's default
> READ COMMITTED, and a lost update across client groups goes unreported.
> A hand-written dialect without a `serializable` statement also gets no
> isolation statement, so its executor must provide the isolation itself. The
> push's transaction must also be top-level, not a savepoint nested in another:
> `PgExecutor` refuses to nest it (as PostgreSQL refuses `SET TRANSACTION` there
> for an executor that sends one), and the batch fails with a `BackendError`
> instead of running weaker.

### PostgreSQL

`PgExecutor.make(sql)` turns a PostgreSQL client into the executor
`SqlBackend` runs over. It needs only `effect`, so the package gains no
dependency; install a driver, such as `@effect/sql-pg`, and pass
`dialect: Sql.postgres`. The client is either the `SqlClient` service or the
driver's own (`PgClient`, or a `db.$client` that holds one): `make` takes a
`PgExecutor.Client`, the two members it uses (`unsafe` and `withTransaction`),
so it accepts both on every effect 4 release, including effect 4.1.3 and later,
where a driver's client is no longer a `SqlClient`.

```ts
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import { PgExecutor, Sql, SqlBackend } from "@thomasfosterau/legation/sql";

const makeBackend = Effect.gen(function* () {
  const sql = yield* SqlClient; // provided by PgClient.layer({ url }) from @effect/sql-pg
  return SqlBackend.make({
    executor: PgExecutor.make(sql),
    dialect: Sql.postgres,
    tables,
    mutators,
    handlers,
  });
});
```

What the executor guarantees:

- **Each push is one transaction.** `transaction` is the client's
  `withTransaction`: one `BEGIN … COMMIT` on one connection, so a batch's
  mutation-id claims commit together with its handlers' writes, and a failure
  rolls back both. With `Sql.postgres` a push begins with `BEGIN ISOLATION
  LEVEL SERIALIZABLE` (through `SqlClient.BeginTransaction`, so no separate
  `SET TRANSACTION` round trip); a handler whose reads went stale is refused
  (SQLSTATE 40001) with a `BackendError`, and the client retries. Don't run the
  backend inside an outer `withTransaction` of the same client: the batch would
  be a savepoint at the outer transaction's level, so the push fails instead.
- **Statements run unprepared.** Nothing depends on a named prepared statement
  surviving from one query to the next, which a transaction-mode pooler does
  not promise.
- **Round trips.** A push costs one transaction, however many mutations it
  holds. `evaluate` costs one statement per subset, plus one per `exists` node
  in its predicate. A pull goes through `evaluateCounted`, which asks for all
  of its subsets in one `UNION ALL` statement (the one `evaluateMany` uses),
  plus one per `exists` node, however many subsets it holds. The same
  statement gives each subset's total, since the backend reads every matching
  row and cuts the window itself.
- **Rows as JSON in a pull.** Each arm of `evaluateMany`'s statement carries
  its row as JSON (`row_to_json`), since mappings' columns differ, and the
  backend orders, windows and versions the rows it reads back from that JSON.
  **Keep integer, double and text values in typed columns (`integer`,
  `double precision`, `text`), not in JSON or wide numeric types:** those are
  the types JSON carries exactly as the driver reads them, so a pull over them
  gives the same answer as `evaluate` in one statement.
  - A number JSON cannot carry exactly (an integer past ±(2^53 − 1), such as
    a wide `bigint` id or version; a `numeric` with more digits than a double
    holds; such a number inside a `json` / `jsonb` column) sends the pull to
    one `evaluate` per subset, so it reads each value as the driver does, and
    the backend reports a `SqlBackend.InexactJsonNumber` problem (`Problems`),
    once per collection and column for the backend's life, naming the
    collection and the column (never the value). A scalar `bigint` or
    `numeric` column then arrives exactly, as the driver's text. A number
    nested in a `json` / `jsonb` column does not: the driver parses that
    column with `JSON.parse` too, so `evaluate` rounds it the same way, and
    the fallback only keeps the pull equal to `evaluate`. Keep such values in
    typed columns, or as JSON strings, if they must be read exactly. Declare
    a scalar column with a typed column in the read relation (a view can cast
    it) to keep the pull one statement.
  - Other types the driver does not read as JSON does (`bigint` and `numeric`
    within a double's range, which the driver reads as text; `timestamptz`,
    which it reads as a `Date`) reach the backend as JSON gives them, so a
    `versionColumn` or ordered column of those types gives the pull versions
    or an order of a different type than `evaluate` and `getRows`. Cast them
    to the typed columns above in the read relation.
  - SQLite has no such caveat: its `UNION ALL` columns take any type per row,
    so each arm carries the relation's own columns by position.
- **Errors.** A failed statement or transaction fails as a `BackendError` with
  the statement's text, never its parameters, in the message, and the driver's
  `SqlError` as its `cause`.

#### Behind a pooler (Hyperdrive)

The atomicity above holds only if every statement from `BEGIN` to `COMMIT`
reaches the same server connection. A pooler that runs a transaction on one
connection keeps it; one that can split a transaction across connections breaks
Backend guarantee 1, as D1 does (see `D1Executor`). In a Worker, build the
`PgClient` layer per request, inside the request's scope, from the binding's
connection string: a Worker cannot reuse one request's connection in another.
`Backend.perRequest(acquire)` does that for a `Server`: `acquire` builds the
`SqlBackend` for one request, and the server runs it once per push, pull and
read, so a push's transaction is on the one client it opened.
Hyperdrive pools in transaction mode, so a transaction stays on one origin
connection and the `BEGIN ISOLATION LEVEL SERIALIZABLE` that `PgExecutor`
opens it with is honoured: Backend guarantee 1 holds through it.
Its query caching does not: it serves read-only queries outside a transaction
from cache, without invalidating them on a write, and `evaluate` and `getRows`
run outside one. Use a Hyperdrive configuration with caching disabled for the
sync backend. The details are in the repository's `docs/alchemy-postgres.md`.

### The ledger's migrations

`SqlBackend.ledgerMigrations()` is the ledger's schema as an `effect/sql`
`Migrator` loader. Run it with the `SqlClient` the backend's executor wraps, in
a migrations table of its own so its ids don't collide with the app's:

```ts
import * as Migrator from "effect/sql/Migrator";

yield *
  Migrator.make({})({
    loader: SqlBackend.ledgerMigrations(), // { mutationsTable } if you configured one
    table: "legation_migrations",
  });
```

Each step is idempotent: it creates the ledger if it is missing and adds the
`rejections` and `owner` columns if a ledger created by hand lacks them, so a database set up
from the DDL below adopts the migrations without error. An app that doesn't use
the migrator runs the DDL below instead. D1 has no transactions for the migrator,
so create its ledger from the DDL.

### Change log

With `changeLog: {}` (or `{ table }`), `SqlBackend` keeps a change log: a
count per collection (over 16 rows on PostgreSQL, so that pushes at SERIALIZABLE rarely
contend for one), bumped inside the push transaction for every collection
a handler's hints name, so a pull skips the collections nothing has written
since the client's position (ADR-0040). It is opt-in: hints must name every
collection a handler writes, writes made outside the push transaction don't bump
it, and it needs a transactional executor (`make` throws on D1). Create the
table with `ledgerMigrations({ changeLogTable: "legation_change_log" })`, or:

```sql
CREATE TABLE legation_change_log (collection TEXT NOT NULL PRIMARY KEY, version BIGINT NOT NULL);
-- the epoch: any random number, new each time the table is created
INSERT INTO legation_change_log (collection, version) VALUES ('', 48211);
```

The row keyed `''` is the log's epoch. Recreating the table with a new one makes
clients holding an old position pull in full.

### Ledger without the `rejections` or `owner` column

**Action required before upgrading**, unless you run the ledger's migrations
(above). `SqlBackend` remembers each permanent
rejection in the client's ledger row, in a `rejections` column, so a replayed
copy of a rejected mutation reports the committed rejection and its reason. It
keeps the signed-in user each client id belongs to in `owner`. A ledger created
without either column fails each push with a `BackendError` that names this
migration, and that push writes nothing. Whatever version created your ledger
table (`sync_mutations`, or the `mutationsTable` you configured), check whether it
has each column (the same check with `'owner'`), and add it only if it does not:

```sql
-- PostgreSQL: returns a row only when the column is already there
SELECT 1 FROM information_schema.columns
WHERE table_schema = current_schema()
  AND table_name = 'sync_mutations' AND column_name = 'rejections';

-- SQLite: returns a row only when the column is already there
SELECT 1 FROM pragma_table_info('sync_mutations') WHERE name = 'rejections';
```

If the check returns no row, add the column:

```sql
ALTER TABLE sync_mutations ADD COLUMN rejections TEXT;
ALTER TABLE sync_mutations ADD COLUMN owner TEXT;
```

On PostgreSQL, `ALTER TABLE sync_mutations ADD COLUMN IF NOT EXISTS rejections TEXT;`
does the check and the change in one statement, and is safe to repeat. SQLite has
no `IF NOT EXISTS` for columns, so run the check first: the plain `ALTER TABLE`
fails with "duplicate column" on a ledger that already has the column.

The columns are nullable and have no default, so existing rows are unchanged: a
client that pushed before the upgrade belongs to the first signed-in user who
pushes with it after. Each is a metadata-only change on both databases, with a brief lock on the ledger table.

A new install creates the ledger with both:

```sql
CREATE TABLE sync_mutations (
  client_group_id TEXT NOT NULL, client_id TEXT NOT NULL, last_mutation_id INTEGER NOT NULL,
  rejections TEXT, owner TEXT,
  PRIMARY KEY (client_group_id, client_id)
);
```

The `rejections` value is a JSON object that maps each remembered mutation id to
its reason. A push forgets the rejections below its lowest id per client, and a
client that never pushes again keeps its last push's rejections. A pull reports
the rejections its watermark covers, so a client whose push response was lost
settles those mutations as rejected.

## License

MIT
