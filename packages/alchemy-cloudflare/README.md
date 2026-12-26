# @thomasfosterau/legation-alchemy-cloudflare

The reference deployment of the [`@thomasfosterau/legation`](../effect) sync engine on
Cloudflare — per-user Durable Object rooms, topic-sharded fan-out, and a D1
backend — following ADR-0022 (topology) and ADR-0023 (topic-derived fan-out),
built on the Effect-native services of [Alchemy](https://alchemy.run)'s
Cloudflare provider, `@alchemy.run/cloudflare` (ADR-0034). The Durable Objects
are Alchemy Durable Objects, their state, storage and sockets are the provider's
`Cloudflare.DurableObjectState`, and the D1 executor runs through its
`Cloudflare.D1.QueryDatabase` client.

- **`Room`** — the per-user Durable Object (`LegationRoom.make(Room.make(...))`).
  It runs the sync `Server` for one user: push/pull/read over stateless HTTP,
  CVRs in the object's transactional storage (`DurableCvrStore`, co-located
  with the user), a `FanoutBus` over the topic shards, and WebSockets accepted
  under the hibernation API (`Cloudflare.upgrade`) that carry only poke frames
  (and the client's `ping`, which the runtime answers `pong` without running
  room code). A socket opened for a client group gets that group's pokes, each
  carrying the pull the room ran for it (a streamed patch, `streamPatches`,
  default on) so the client skips the request; any other gets contentless ones. **A room can hibernate**: it renews its shard leases from the
  object's alarm (`heartbeat`, default 30 seconds), not a timer, and re-arms the
  alarm only while it has poke sockets, so an idle room with open sockets costs
  one short wake per beat and a room with none lets its leases lapse. The
  leased topic set is persisted in the object's storage, so an instance woken
  from hibernation or rebuilt after an eviction leases it again at once. A
  polling `hints` source holds a timer, which keeps its room resident. Each shard call, room poke and lease
  registration is bounded by `publishTimeout` (default 5 seconds; a poke by a fifth of it): a hung shard
  is dropped with its poke, so it cannot hold a push open, and a lost poke only
  delays the next pull.
  A poke socket is closed after `maxSocketAge` (default 15 minutes) and its
  client dials again, so its session is checked again. When you revoke a user's
  sessions, call the room's `disconnect()` to do that at once. A room holds at
  most `maxSockets` (default 10,000); the next is a 503.
  A request body over `maxBodySize` (default 10 MiB) is a 413, and `limits`
  passes the sync server's request limits. A CVR nobody has read for 30 days is
  deleted from the object's storage, as are the longest unused past 10,000
  (`cvrs`).
- **`FanoutShard`** — one Durable Object per topic (`getByName(topic)` is the
  shard function), with a typed RPC surface (`register`, `publish`). Rooms lease
  their topics on a heartbeat; a publish answers every live room, and the
  publishing room pokes them (one `poke` RPC per room, carrying every topic it
  matched, and with `carryHints` the write's ids and row values on those
  topics' collections, so the receiving room pokes only the groups the write can
  affect). Expired leases age out lazily, so a crashed room needs no
  distributed cleanup.
- **`Worker` (`routeSync`)** — the stateless entry, for an Alchemy Worker's
  `fetch`. It claims only the sync base path (default `/sync`), resolves the
  caller's identity to their room (or, opted in, an anonymous caller to a shared
  anonymous room), forwards the request to the room's stub
  (WebSocket upgrades included), and answers `Option.none()` for everything
  else, so it composes inside any existing handler. A request from another
  website's page is a 403 (ADR-0049): list any other origin your pages are
  served from in `allowedOrigins`. A room behind a router of your own has no
  such check, so make it there.
- **`Attachments`** — the R2 side of offline attachments (ADR-0039): a Worker
  route answering `PUT`, `GET` and `DELETE` on `{basePath}/{id}` (default
  `/attachments`) over an Alchemy R2 bucket client, which
  `Attachment.httpRemote` speaks. It checks each type's `maxBytes` and
  `mediaTypes`, asks a required `authorize` hook, and answers `Option.none()`
  outside its base path, so it composes beside `routeSync`. An upload is read
  no further than its type's `maxBytes`, or `maxBodySize` (default 10 MiB) for
  a type that declares none, and must name exactly one media type; a download
  is streamed from the bucket. Files are users'
  uploads on your origin, so each is served with `nosniff` and a sandboxing
  `Content-Security-Policy`, and all but plain text and common raster images
  download (`Content-Disposition: attachment`) instead of opening.
- **`D1Executor`** — a `SqlBackend` executor over the `QueryDatabaseClient` of
  `Cloudflare.D1.QueryDatabase`. D1 has no interactive transactions, so a
  mutation's writes and its mutation-id bump commit separately, and D1 isolates
  no handler's reads from another client group's writes: SqlBackend on D1 does
  not meet Backend guarantee 1. No savepoint is sent either, so a rejected
  mutation's writes stay committed. For apps that need it, use Durable
  Object storage or Postgres via Hyperdrive; on D1, prefer single-statement,
  idempotent handlers that reject before they write.
- **`RoomTransport`** — the browser-side `ClientTransport`: push/pull/read as
  HTTP POSTs plus one reconnecting poke socket. Give it the engine's
  `clientGroupId` and the socket names it, so the room streams that group's
  patches down it. Its `status` follows the HTTP
  tier (`connected` after a call succeeds, `disconnected` after one fails), so
  a socket that can't open never stalls sync: a dead socket only delays pokes.
  The socket's own state is `socketStatus` / `socketStatusChanges`, so a UI can
  show live updates as degraded. Each socket open pokes the client, so it pulls
  what the outage missed. It pings the room every `pingInterval` (default 5
  seconds) and drops a socket silent past `pingTimeout`, so a half-open
  connection re-dials rather than reading `connected`. `headers` reach the HTTP
  calls only: the socket authenticates by cookie. A push, pull or read the room
  doesn't answer within `requestTimeout` (default 30 seconds) fails with a
  `TransportError`.
- **`BindingTransport`** — the same protocol over a **service binding**
  (`env.API.fetch`), for the two-Worker shape where the Worker rendering the
  page is not the Worker holding the backend. It forwards the inbound cookie
  and origin, so the bound Worker resolves the same caller — and therefore the
  same room — that the browser will reach on its own first pull. With an absolute
  `path` on another host, name the page's origin in the bound Worker's
  `allowedOrigins`. Its calls
  take the same `requestTimeout`.

## Install

```sh
npm install @thomasfosterau/legation-alchemy-cloudflare @thomasfosterau/legation @thomasfosterau/effect-ext effect \
  alchemy@2.0.0-beta.87 @alchemy.run/cloudflare@2.0.0-beta.87
npm install --save-dev @cloudflare/workers-types
```

`alchemy` and `@alchemy.run/cloudflare` are peers at exactly 2.0.0-beta.87 (each
`@alchemy.run/*` release pins `alchemy` exactly). `@cloudflare/workers-types` is
not a peer of this package: the provider's own declarations import it, so a
Worker project type-checks with it installed.

## Usage

The app declares its two Durable Object classes and binds this package's
implementations to them; the Worker hosting them provides both layers.

```ts
// sync.ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { Authorization } from "@thomasfosterau/legation";
import { Sql, SqlBackend } from "@thomasfosterau/legation/sql";
import { D1Executor, FanoutShard, Room } from "@thomasfosterau/legation-alchemy-cloudflare";

export class LegationShard extends Cloudflare.DurableObject<
  LegationShard,
  FanoutShard.ShardObject
>()("LegationShard") {}

export class LegationRoom extends Cloudflare.DurableObject<LegationRoom, Room.RoomObject>()(
  "LegationRoom"
) {}

export const LegationShardLive = LegationShard.make(FanoutShard.make);

export const LegationRoomLive = LegationRoom.make(
  Effect.gen(function* () {
    // Bindings resolve at init; the room builds its server per instance.
    const db = yield* Cloudflare.D1.QueryDatabase(AppDatabase);
    return yield* Room.make({
      nodes,
      backend: Effect.map(D1Executor.make(db), (executor) =>
        SqlBackend.make({ executor, dialect: Sql.d1, nodes })
      ),
      policy: Effect.succeed(Authorization.policy({/* … */})),
      shards: LegationShard,
    });
  })
);
```

```ts
// worker.ts — the Worker that hosts both classes and routes /sync to the rooms
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Worker } from "@thomasfosterau/legation-alchemy-cloudflare";

export default Api.make(
  Effect.gen(function* () {
    const rooms = yield* LegationRoom;
    return {
      fetch: Effect.gen(function* () {
        const routed = yield* Worker.routeSync({ rooms, roomIdOf: resolveSession });
        return Option.isSome(routed) ? routed.value : yield* app;
      }),
    };
  }).pipe(Effect.provide(Layer.mergeAll(LegationRoomLive, LegationShardLive)))
);
```

`Room.make`'s `backend`, `policy`, `identity` and `queries` are effects run in
the room's per-instance phase, where the object's state and Alchemy's
`RuntimeContext` are available, so a backend over D1 (or any other binding)
is built there. A request reaches the room with its base path intact, and the
room answers by the path's last segment (`/sync/push` is the `push` route).
Clients may filter and sort by what `nodes` declares, unless the policy names
its own `collections`.

### Anonymous readers

`roomIdOf` resolves the caller's room id as an `Effect<Option<string>>`;
`Option.none()` is a 401 (`Option.fromNullishOr(session)` adapts a nullable
lookup). To serve public collections to
anonymous readers, give `routeSync` an `anonymousRoomOf`: it names the shared
room an anonymous caller uses, under the reserved `Worker.anonymousRoomPrefix`,
so an anonymous caller never reaches a user's room (and a `roomIdOf` id with
that prefix is refused with a 500). `Worker.shardByClientGroup` spreads them
over a fixed number of rooms by their client-group cookie, so one Durable
Object is not their ceiling:

```ts
Worker.routeSync({
  rooms,
  roomIdOf: resolveSession,
  anonymousRoomOf: Worker.shardByClientGroup({ shards: 16 }),
});
```

A group always lands in the same room, so its CVRs stay there. A caller with
no `legation-client-group` cookie (the SvelteKit adapter's `clientGroupId`
sets it) gets a 401. Changing `shards` moves most groups, whose next pull is
then a reset. The room's policy sees these callers as anonymous, so it must
allow only the public collections to the anonymous identity.

These callers read only: their push is a 401. `anonymousWrites: true` lets it
through, and then every mutation handler runs for a caller with no identity, so
each must refuse what a stranger may not do.

### Shared pulls

A client with the engine's `sharedPulls` option pulls a public subscription as
a cacheable `GET` (`RoomTransport` sends it to `/sync/shared-pull`; ADR-0032).
`routeSync` sends every such request to one room, `Worker.sharedRoomName`,
whoever asks, and its `sharedCache` keeps the answers at the edge:

```ts
Worker.routeSync({ rooms, roomIdOf: resolveSession, sharedCache: caches.default });
```

A cached answer is kept per origin. When two deployments answer on one origin
and share the cache, give each its own `sharedCacheNamespace`.

Both sides opt in. Without `sharedCache` (or `sharedPulls: true`, for a router
with no cache) the route is a 404, and so it is in a room without `shared`. An
answer never asks `roomIdOf`, so once both are on **anyone may read a collection
whose auth filter is the same for every anonymous reader**, `allowAll` included.

The room's `shared` option sets how long an answer may be served
(`maxAge`, default 1 second, also its `Cache-Control` `max-age`). The shared
room hears no other room's writes, so `maxAge` bounds how stale a shared answer
can be. Each client's own room still pokes it on a write to a collection it
pulls shared.

The room presents each push, pull and read request's headers to `identity` as
its `Authorization.RequestCredentials` (ADR-0035), so a resolver can verify the
session cookie or API key the request carried: `routeSync` forwards the request
unchanged, and a `BindingTransport` forwards the document request's cookie.

```ts
identity: Effect.succeed({
  resolve: ({ credentials }) =>
    Option.match(credentials.header("cookie"), {
      onNone: () => Effect.succeed(undefined), // anonymous
      onSome: (cookie) => verifySession(cookie), // your own check
    }),
}),
```

Only the resolver sees the headers; auth filters and mutators see the identity
it returns on `SyncContext.identity`.

## Writes that bypass the rooms

A cron or queue Worker that writes rows itself, with no mutation, publishes
the write's `ChangeHint`s with `DurableFanoutBroker.publishOutOfBand`, and
every room leased on the derived topics is poked, as after a push:

```ts
const publish = DurableFanoutBroker.publishOutOfBand({
  shards: yield * LegationShard,
  rooms: yield * LegationRoom,
  nodes,
});
// after the write commits
yield * publish([{ collection: "results", ids, values }]);
```

Pass the written rows as `values` (and the previous ones as `oldValues` for a
row that moved or was deleted): a hint without values derives only the
collection's coarse topic, so a room whose window leased a fine topic (an
equality on an edge or hint key) waits for its next interval pull. Each call is
bounded by `timeout` (default 5 seconds) and fire-and-forget.

`Room.make` also takes `hints`, a `HintSource` the room runs on its bus. A
polling source (`PollingHintSource`) polls only while the instance is in
memory, and every resident room polls and publishes the same change, so N
rooms read the source N times per interval. Prefer publishing from the writer.

## PostgreSQL inside a room

A client built in `backend` outlives the request: the room builds its backend
once per in-memory instance and serves every request with it until the
instance is evicted; a wake builds a new one. `backend` runs in the instance's
scope, so `Layer.build(PgClient.layer(...))` there holds a pool for the
instance's life. That scope is never closed: on eviction the connections are
dropped, not closed.

- **Direct connection** (PostgreSQL or PgBouncer): build the pool in `backend`,
  never as a layer on the room class or its Worker (Alchemy builds those once
  per isolate and shares them across rooms). Keep it small (every awake room
  holds one) and give it an idle timeout.
- **Hyperdrive**: don't hold it across requests. Its credentials are valid
  only within the invocation that read them, so return
  `Backend.perRequest(acquire)` from `backend`: the room builds the client in
  `acquire` once per push, pull and read, in that request's scope, and one
  push's transaction stays on its connection. Hyperdrive pools in
  transaction mode, so the push stays atomic. Bind the room to a
  configuration with **query caching disabled** (`--caching-disabled`):
  Hyperdrive caches reads outside a transaction without invalidating them on
  a write, and the pull's reads run outside one.

Details: [`docs/alchemy-postgres.md`](../../docs/alchemy-postgres.md).

## What Alchemy does not cover

- **Interactive transactions on D1.** The provider's client has `batch()`
  (statements in one implicit transaction) but nothing interactive, so the
  executor reports `transactional: false`, as before.
- **Aborting a shard or room call.** Alchemy's RPC stubs take no abort signal.
  A call past `publishTimeout` is abandoned, not aborted: the room stops
  waiting for it and workerd cancels it with the event that made it.
- **The `/socket` upgrade in tests.** `Cloudflare.upgrade` needs workerd's
  `WebSocketPair` and a 101 response, which Node lacks; the tests accept a fake
  socket directly.

## Effect version

Peers `effect ^4.2.0`, the core's floor (Alchemy itself requires `^4.1.4`:
`alchemy` and `@alchemy.run/cloudflare` 2.0.0-beta.87 peer `effect ^4.1.4`).
Tested against `4.2.0`, which is both the version CI pins and the floor; install one copy of `effect` in your app
(ADR-0003).

## SSR from a separate Worker

A binding-only API Worker (`workersDev: false`, no custom domain) is reachable
only through the front door's service binding, so an SSR render cannot hold the
sync server in-process. `Hydration.snapshot` takes a `ClientTransport`; give it
a `BindingTransport` and the render pulls over the binding:

```ts
// +page.server.ts — the effect an Effect-based `load` runs
import { BindingTransport } from "@thomasfosterau/legation-alchemy-cloudflare";
import { loadSnapshot } from "@thomasfosterau/legation-svelte/kit";

const pageSnapshot = ({ cookies, request, platform }) =>
  loadSnapshot(cookies, {
    nodes,
    reads: [{ collection: "products" }],
    transport: BindingTransport.make({
      binding: platform.env.API,
      request, // the document request: its cookie and origin are forwarded
    }),
  });
```

The render happens under the _browser's_ client group id, so the snapshot's
pull cookie continues that group's CVR conversation and the browser's first
pull is a delta rather than a reset. That only holds while the hop preserves
the caller's identity — drop the cookie and the snapshot still carries the
right rows while its cookie belongs to another room's CVR, which is a silent
reset on every first paint. `binding-snapshot.test.ts` pins both sides of that.

## Evicting server-side caches on a write

`EdgeInvalidation` turns the hints a committed write publishes into evictions
of the caches an app keeps on Cloudflare: `kv` deletes the
`{collection}:{id}` entry of every touched row from a KV read-through cache, and
`cachePurge` purges the Workers cache by tag, with the same tag spelling the
browser's Cache API invalidation uses (`collection:{name}`,
`collection:{name}:{id}`, from `HttpCache` in `@thomasfosterau/legation/internal`).
The eviction is no longer an obligation of each mutation: it subscribes to the
bus (`InvalidationSink.run`).

**The cache lives in a different Worker than the write.** `cache.purge({ tags })`
purges only the calling Worker's cache. In the usual shape the front door (the
SvelteKit Worker serving every page) holds the cache, while writes land in the
API Worker behind its service binding. So the API Worker forwards what each
write touched, and the front door runs the sinks:

```ts
// API Worker, where the server and its bus run (a Durable Object room, say)
yield * InvalidationSink.run(EdgeInvalidation.forward(env.FRONT_DOOR));

// Front door Worker: an RPC entrypoint, reachable only through the binding
export class Invalidation extends WorkerEntrypoint<Env> {
  invalidate(payload: string): Promise<void> {
    const sink = InvalidationSink.all([
      EdgeInvalidation.kv(this.env.RESOURCES),
      EdgeInvalidation.cachePurge(this.ctx.cache),
    ]);
    return Effect.runPromise(EdgeInvalidation.receive(sink)(payload));
  }
}
```

Expose the receiving end as an RPC method, not as a route on the front door's
`fetch`: a `fetch` route is reachable from the internet, and anyone could then
purge the cache.

Every eviction is fire-and-forget. A failed KV delete, a failed forward, and a
purge that rejects or resolves `{ success: false }` (which is how `cache.purge`
reports a Cloudflare-side failure, so a `catch` alone misses it) are logged;
none of them fails or delays the write, which committed before its hint was
published. The cache's TTL is the backstop for a lost eviction. A large write is
purged in calls of at most `maxTagsPerPurge` tags (default 30).

## License

MIT
