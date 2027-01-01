# @thomasfosterau/legation-alchemy-cloudflare

## 0.22.0

### Minor Changes

- 36fde47: Peer on `alchemy` and `@alchemy.run/cloudflare` 2.0.0-beta.88, which require `effect ~4.2.0`. Move both with this release: each Alchemy release pins the others exactly.

### Patch Changes

- @thomasfosterau/legation@0.22.0

## 0.21.0

### Patch Changes

- @thomasfosterau/legation@0.21.0

## 0.20.0

### Patch Changes

- db19925: Bundlers now drop the parts of the library an app doesn't use: the calls each module makes while loading are marked pure.
- Updated dependencies [3a2f81b]
- Updated dependencies [303ebb3]
- Updated dependencies [db19925]
  - @thomasfosterau/legation@0.20.0

## 0.19.0

### Patch Changes

- a416359: Trim the trailing slashes of a base URL in linear time, however many slashes it holds.
- 62d9508: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [be9ed13]
- Updated dependencies [62d9508]
  - @thomasfosterau/legation@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies [f64cf67]
- Updated dependencies [deab4e3]
- Updated dependencies [f07e980]
- Updated dependencies [da69161]
- Updated dependencies [e683772]
- Updated dependencies [19fdd84]
- Updated dependencies [b72b3bf]
- Updated dependencies [36ef452]
- Updated dependencies [6bbf1d7]
- Updated dependencies [ff97a2d]
- Updated dependencies [4a27644]
- Updated dependencies [f5a2a12]
- Updated dependencies [b0c6c14]
- Updated dependencies [694c9cf]
- Updated dependencies [2c2bd41]
- Updated dependencies [75ae208]
- Updated dependencies [5fe5633]
  - @thomasfosterau/legation@0.18.0

## 0.17.0

### Minor Changes

- 2ea9b05: Bound what one caller of the Cloudflare adapter can cost the others.

  - `Attachments` reads an upload no further than its type's `maxBytes`, even when the request declares no length. A type without `maxBytes` now takes at most `maxBodySize`, a new option (default 10 MiB): set it if you store larger files.
  - An upload's `Content-Type` must be exactly one media type, or it is a 415. A list such as `image/png;, text/html` was shown as an image and read by a browser as HTML. The type's `mediaTypes` are compared with the media type without its parameters.
  - A download is streamed from R2 instead of being read into the Worker's memory first.
  - `Worker.routeSync` keys a cached shared pull by the request's origin as well, and by `sharedCacheNamespace`, a new option for deployments that share an origin and a cache. Entries cached before the upgrade are not read.
  - A publish gives each room's poke a fifth of `publishTimeout`, and pokes 32 rooms at once, so rooms that do not answer no longer stop the rooms after them from being told of a write.

- 6947514: Row versions, server caches and attachments hold up against input a client chose.

  **When you upgrade:**

  - **Every row is sent once more.** `Hash.contentHash` is now 128 bits of SHA-256 instead of 32-bit FNV-1a, for which anyone can find two values with one hash, so a changed row could look unchanged. Backends that version rows by it (JSON:API, and SQL tables with no version column) give every row a new version. No store needs a migration.
  - **SQL change log on PostgreSQL:** a collection's count is spread over 16 rows, so pushes to one collection rarely conflict. The table and the positions clients hold keep their format, but servers of the previous version misread the new rows. Stop them before starting this one, or name a new table in `changeLog`.

  **Breaking:**

  - `Attachment.Ref(type)` decodes only ids of its own type, and `Attachment.Id` and `isId` only `att:{type}:{uuid}`.
  - `FanoutTopics.topicForSubset` returns an `Option`: `None` for a window its own literals leave empty, which would otherwise tell a client when rows it may not read are written.
  - The `key` of `ReadRegistered`, `ReadHeld` and `ReadReleased` activity entries is `ActivityLog.readKey` of the ledger key, not the key, which holds the read's filter values.
  - `Hash.fnv1a` spreads keys over buckets and rooms. Use it where you used `contentHash` to pick a shard, to keep the same shards.

  **Fixed:**

  - The attachment queue downloads only registered types, refuses a file its type would not accept, stops reading at `maxBytes`, and gives up on a file the device has no room for.
  - `MaintainedView` could keep a deleted row, take a short window for a complete one, or go on serving a view it had failed to mark stale. It also stored a window for any group a reader named.
  - `ReadThroughCache.row` misses after a change that names its collection but no rows. `HttpCache.Touched` carries those as `anyRowOf`.
  - Servers sharing a CVR store no longer use one name for two shared generations.
  - An SQLite tombstone on a generated column hides its rows.
  - Row ids chosen to share an index bucket no longer double the stored index without end.
  - The WebSocket and BroadcastChannel brokers bound what they queue (`capacity`) and drop past it, as the other buses do.
  - JSON:API: an included row answers only for the request that brought it, and `loadOne` returns `None` for an id a URL would resolve elsewhere.
  - Devtools show a read's filter values only where the collection's Schema says they are not redacted.

### Patch Changes

- Updated dependencies [6947514]
- Updated dependencies [5d5efa1]
- Updated dependencies [307bd50]
  - @thomasfosterau/legation@0.17.0

## 0.16.0

### Minor Changes

- 06ba54f: Refuse what an app leaves unsaid about access (ADR-0048).

  **Breaking:**

  - `Authorization.policy` without `collections` lets clients filter and sort by `id` alone. Pass the node registry's `collections`, or `Authorization.filtersUnchecked` to allow any field. `Room.make` fills them in from its `nodes`. A client's `Exists` is always refused.
  - A `SyncMiddleware` without `onRead` runs fallthrough reads through `onPull`, and `Authorization.passthroughMiddleware` no longer has an `onRead`.
  - `JsonApiBackend.make` requires `authorizeWrite`: a rule asked about each write before it is sent, or `JsonApiBackend.upstreamAuthorizes` when the upstream sees the caller's own credentials.
  - `Worker.routeSync` answers shared pulls only with `sharedCache` or `sharedPulls: true`, a room answers them only with `shared`, and an anonymous caller's push is a 401 unless `anonymousWrites` is `true`.
  - `Authorization.namedSet` fails, and so binds nothing, when a member is not text, a number or a boolean, or when no row has the member field.

  **Fixed:**

  - `JsonApiBackend` reads every page of a listing, and fails one that stays incomplete instead of answering with its first page.
  - `JsonApiBackend` answers a request with the row values it evaluated, not ones cached since.
  - `SqlBackend` hides rows by a tombstone compared with a boolean when the database returns `0` / `1`, and keeps an `Exists` in SQL when its foreign values have no literal form (`bigint`).
  - `MaintainedView` drops a window that missed a change instead of applying the next change to it.

- 632ef6f: One request can no longer make the server do or keep an unbounded amount of work (ADR-0046).

  **Refused by default.** The sync server refuses these as `Invalid`, before it resolves an identity or calls the backend. Raise any of them with `limits` in the server's options:

  - a push of more than 1,000 mutations (the client now sends at most 512 at a time)
  - a pull or read of more than 500 subsets, or a read of more than 100,000 rows
  - a filter of more than 1,000 predicates, or 10,000 in one request
  - more than 100,000 values in one request's `in` lists, or 16 sort terms in a subset
  - a client, group or cookie id longer than 1,024 characters

  `JsonApiQuery.PageSize` gains `maxOffset`: a `page[offset]` past 10,000 is a 400. On Cloudflare, a request body over 10 MiB is a 413 (`maxBodySize` on the room and on `routeSync`).

  **Bounded memory and storage.**

  - The server keeps at most 10,000 client groups that nobody listens for (`maxIdleGroups`), and at most eight CVR lineages per user in each: a group that keeps pulling without a cookie loses the oldest.
  - The in-memory CVR store holds 20,000 CVRs or 2 million rows, and drops the longest unused (`Cvr.makeMemoryStoreWith`). If you back `Cvr.makeKeyValueStore` with your own store, give it an expiry.
  - A Cloudflare room deletes CVRs unused for 30 days, and the longest unused past 10,000 (`cvrs`). It records when each was last used under new `legation:cvr-used:` keys; stored CVRs need no migration.
  - A Cloudflare fan-out shard sets an alarm that deletes lapsed leases, so its surface (`FanoutShard.ShardObject`) gains `alarm`. A shard class that spreads what `FanoutShard.make` returns needs no change.
  - A room leases at most 1,000 topics (`maxTopics`), and whole collections past that.
  - A client's 2,000 newest rejections are remembered.

  **Less work per request.** Equal subsets are evaluated once, a sort that repeats a field no longer makes the SQL grow with the square of its terms, a push of many rejections writes the SQL ledger once, a JSON:API push binds its clients in one ledger write, and an `atomic:operations` batch that keeps being refused is sent in smaller parts after eight rounds.

  An invalidation too long for the channel (64 KiB, `maxPayload`) is sent without its row values, then without its ids, and receivers match it by collection.

- f36ef19: effect-ext's query engine is in the core (ADR-0044). `Reads` turns a LINQ-style `Query` into a read for `client.query` and `client.observe`, or a named query's subset, and refuses a filter it cannot translate exactly (`Reads.Untranslatable`). `Live` runs a differential `Dataflow` over live reads, so joins, counts and windows are updated from the rows that changed.

  Breaking: `@thomasfosterau/effect-ext` (`>=0.6.0 <0.15.0`) is a new required peer of every package. Install it beside `effect`.

  Breaking: `Derive` and `Incremental` are removed from `@thomasfosterau/legation/internal`. Build the same view in `Live.rows({ name: stream }, ({ name }) => ...)`: `filter`, `map`, `distinct` and `join` are `Dataflow`'s; a left `join` is a `Dataflow.join` with a `Dataflow.antijoin`; `groupBy` is `Dataflow.reduce` or `count`; `orderedWindow` is `Dataflow.query` with the `order` option; `atom` is `Atom.make`; `observed` is `client.observe`. `Live` outputs records rather than `{ id, value }` rows.

- b7345c4: Switching users on one device no longer carries anything of the last user over to the next (ADR-0047).

  - **Requests in flight.** A pull or push still running when `client.reset` changes the identity is stopped, its answer is dropped, and it runs again as the new user. Before, a late answer could put the last user's rows into the new user's replica.
  - **Connections.** `ClientTransport` gains an optional `renew`, which the engine calls on every change of identity. `RpcTransport.fromOrigin` and `RoomTransport` re-dial their sockets, which were still authenticated as the last user. **If you wrote a transport that holds an authenticated connection, implement it**, or build the transport with the new `Transport.renewable`. A wrapper around another transport must forward it.
  - **Attachments.** The queue keeps the replica's identity beside its files, and gains `adopt` and `discard`. When someone else signs in, unsent uploads and deletes are set aside until their owner is back, and other files are deleted from the device. Files already stored go to whoever the replica belongs to at the next start. `Client.make({ attachments })` wires this up. **If you build the engine yourself, pass `identityScoped: Attachment.identityScoped(queue)` beside `pushGate`.**
  - **`ElectedHost.run` requires `identity`**: an Effect that reads who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. A tab opened by one user no longer mirrors another user's tab, and a tab left open since before a sign-in no longer hosts: it reports an `ElectedHost.IdentityChanged` problem and needs a reload. The channel name now ends with the identity (`ElectedHost.channelNameFor`).

  The attachment queue's stored records gain an optional `heldFor` field and an `identity` key. Existing records need no migration.

- a05205f: Refuse sync requests from other websites, and stop streaming rows after a session ends (ADR-0049).

  **Breaking:**

  - `RpcTransport.layerHandlers` and `layerHandlersWith` require an `OriginGuard`. Wrap each RPC protocol in `RpcTransport.sameOrigin(...)`, which answers a request from another website's page with a 403, or provide `RpcTransport.originUnchecked` when no browser reaches the server.
  - `Worker.routeSync` answers a request from another website's page with a 403. Name any other origin your pages are served from in `allowedOrigins`.
  - `Room.RoomObject` has a `disconnect` method, so a hand-written room implements it.

  **Added:**

  - `pokeIdentityTtl` (default 30 seconds): how long a poke stream's identity is trusted before a streamed patch resolves it again.
  - `Room.make` takes `maxSocketAge` (default 15 minutes), after which a poke socket is closed and its client dials again, and `maxSockets` (default 10,000). `disconnect()` on a room closes its sockets at once, for when you revoke a user's sessions.
  - `RequestOrigin` on `./internal`, for a carrier of your own.

- 7fe6aa8: Security fixes to the sync tier.

  - A streamed patch reaches only a poke stream whose credentials resolve to the identity that pulled. Before, anyone who knew a client group's id could open its poke stream and read its rows. `ServerHandler.pokes` takes the request's options as a second argument: a carrier you wrote must pass its credentials, or its pokes are contentless and clients pull instead. The Cloudflare room does the same per socket.
  - Cookies are random and valid only for the client group they were issued to; another group's cookie resets like an unknown one. **Stored format:** a CVR now records its `clientGroupId`. One stored before this release is not used, so each client is reset once, with no loss of pending writes.
  - A presence peer's id no longer contains its client group's id, which every co-viewer could read, and only the group that created a peer can change it.
  - Shared anonymous pulls keep at most 1,000 conversations and never cache an answer per made-up cookie, so an anonymous caller can't grow the server's memory.
  - A mutator or filter field named after an inherited object property (`constructor`) is refused as unknown instead of failing the server.
  - `Attachments` serves files with `nosniff` and a sandboxing `Content-Security-Policy`, downloads all but plain text and common raster images, and refuses an oversized `content-length` before reading the body.
  - The devtools server's status page refuses a `Host` that isn't loopback.

### Patch Changes

- Updated dependencies [06ba54f]
- Updated dependencies [632ef6f]
- Updated dependencies [60610fe]
- Updated dependencies [555624c]
- Updated dependencies [79dea71]
- Updated dependencies [f36ef19]
- Updated dependencies [b7345c4]
- Updated dependencies [247522e]
- Updated dependencies [a05205f]
- Updated dependencies [7fe6aa8]
- Updated dependencies [aec66c7]
  - @thomasfosterau/legation@0.16.0

## 0.15.0

### Minor Changes

- 3719396: Attachments reach a server: `Attachment.httpRemote({ url })` is a `RemoteBlobStore` over `HttpClient` (`PUT`, `GET` and `DELETE` on `{url}/{id}`; a network failure, 408, 429 or 5xx is retried, any other refusal is final, and a 404 on delete is a success), and `Attachment.accepts` is exported. legation-alchemy-cloudflare adds `Attachments.make(bucket, { types, authorize })`, a Worker route that stores the bytes in R2, refusing a file over its type's `maxBytes` (413) or outside its `mediaTypes` (415).
- 8bf5fec: Cross-room pokes can carry the write's change hints. With `FanoutBus.MakeOptions.carryHints` (the Cloudflare room's `carryHints`, or `publishOutOfBand`'s), a publish sends each poked room the write's ids and row values on the matched topics' collections, so the receiving room's fan-out matches them against its groups' predicates as it does for its own writes, instead of pulling for every group on a poked collection. Values stay server-side, and a write with more than 256 ids and values together carries none. Off by default.

  Breaking for broker implementations: `FanoutBroker.publish` takes optional `hints`, and `pokes` streams `FanoutBroker.Poke` (`{ topics, hints? }`) instead of a topic array. The room's `poke` RPC and `DurableFanoutBroker`'s `poke`, `PokeSurface.poke` and `notify` take optional hints; a room decodes them (`FanoutBroker.decodeHints`) and falls back to the collection-level match for malformed ones. A room on the previous version ignores the extra argument, so rooms can roll out in any order.

- ca6d711: Out-of-band writers that know which entities changed, but not their rows, can poke the rooms leased on them. `FanoutTopics.topicsForEntities` (on `./internal`) derives each entity's coarse topic and a fine topic per derivable key it names, and `DurableFanoutBroker.publishEntities` publishes them through the shard and room namespaces, as `publishOutOfBand` does for change hints.
- f998e93: Rooms can hibernate. `FanoutBus.makeLeased` builds the bus without its heartbeat timer and returns `renew` for the host to call, with `extraTopics` and `onRegistered` options. The Cloudflare room now renews its shard leases from its Durable Object `alarm` (a new member of `Room.RoomObject`, which the app's room class must expose), re-arming it only while the room has poke sockets, and persists its leased topic set under the storage key `legation:room:topics` so a woken or rebuilt instance leases it again before any client pulls. `heartbeat` is now the alarm interval.
- 22adc9c: Shared anonymous pulls (ADR-0032) on Cloudflare. A room answers the cacheable `GET` on the new `routes.sharedPull` route (`/shared-pull`), tuned by its new `shared` option. `Worker.routeSync` sends every shared pull to one room, `Worker.sharedRoomName`, whoever asks, and keeps the answers in an optional edge cache (`sharedCache`, e.g. `caches.default`). `RoomTransport` sends shared pulls, so an engine with `sharedPulls` on uses them.

### Patch Changes

- ce4c86c: Shared anonymous pulls travel as a cacheable `GET` (ADR-0032). `SharedPullHttp.serve` (on `./internal`) answers it from the in-context `ServerHandler`: a patch with `Cache-Control: public, max-age=…` (`maxAge`, default 1 second), and a refusal, a malformed request or anything else with `no-store`, since a refusal can depend on the caller's credentials. `SharedPullHttp.sharedPull` sends it, and `SharedPullHttp.url` gives equal subscriptions one URL, so a CDN or Workers cache answers every reader at a cookie after the first. `RpcTransport.fromOrigin` now sets `sharedPull` to the `GET` at `/sync-shared` (`sharedPullPath`); the engine sends it only when built with `sharedPulls: true`.

  The JSON error bodies and statuses the room's HTTP routes answer with move to the core as `HttpWire` (on `./internal`), which the `GET` shares. `RoomProtocol` re-exports them under the same names.

- Updated dependencies [535a922]
- Updated dependencies [3719396]
- Updated dependencies [8bf5fec]
- Updated dependencies [b72f951]
- Updated dependencies [efc1ddc]
- Updated dependencies [4f7c87d]
- Updated dependencies [39aad24]
- Updated dependencies [e5b66de]
- Updated dependencies [9bcf410]
- Updated dependencies [387a904]
- Updated dependencies [e837225]
- Updated dependencies [e837225]
- Updated dependencies [e994879]
- Updated dependencies [e837225]
- Updated dependencies [69dbdee]
- Updated dependencies [d55c544]
- Updated dependencies [ca6d711]
- Updated dependencies [f998e93]
- Updated dependencies [5b454c9]
- Updated dependencies [7066b46]
- Updated dependencies [88bf73c]
- Updated dependencies [9f422bb]
- Updated dependencies [ce4c86c]
- Updated dependencies [c30143b]
- Updated dependencies [8fca229]
- Updated dependencies [3162a27]
- Updated dependencies [79a9934]
  - @thomasfosterau/legation@0.15.0

## 0.14.0

### Patch Changes

- @thomasfosterau/legation@0.14.0

## 0.13.1

### Patch Changes

- Updated dependencies [371075b]
  - @thomasfosterau/legation@0.13.1

## 0.13.0

### Minor Changes

- 06d6d2e: Options that hold a time now take a `Duration.Input`, like the rest of the public options, and the devtools server checks its counts.

  - **Breaking:** `RoomTransport`'s `maxReconnectDelayMillis: number` is now `maxReconnectDelay?: Duration.Input` (default 10 seconds). Replace `maxReconnectDelayMillis: 1500` with `maxReconnectDelay: "1500 millis"`.
  - `DevtoolsServer`'s `timeout` takes a `Duration.Input` (default 10 seconds). A bare number still reads as milliseconds, and the timeout message formats the duration.
  - `DevtoolsServer.make` dies with an `InvalidOption` defect for a `size` that is not a positive integer or a `keep` that is not a non-negative integer, instead of clamping `0` to `1` and passing `NaN` through.
  - The devtools server advertises its package's own version to MCP clients, not `0.1.0`.

### Patch Changes

- 05a79a0: The SQL backend keeps each statement within the database's limits. `Sql.Dialect` gains `maxParams` and `maxCompoundTerms` (SQLite: 32,766 and 500; PostgreSQL: 65,535), and the new `Sql.d1` dialect binds at most 100 parameters, for D1 and Durable Object SQLite: pass it to `SqlBackend.make` there. `evaluateMany` splits a pull's `UNION ALL` into as many statements as the limits need, and a resolved `Exists` whose values would take more than a quarter of `maxParams` stays a subquery against the mapped relation, skipping tombstoned and NULL rows, instead of a list of literals. `Sql.compileWhere` takes `relations` for those subqueries, and an `Exists` subquery's local field now takes its declared text collation, as an `In` does.
- Updated dependencies [693b36b]
- Updated dependencies [71c1398]
- Updated dependencies [a39673c]
- Updated dependencies [7dc196c]
- Updated dependencies [a3dd51c]
- Updated dependencies [18e4ab0]
- Updated dependencies [4932ae1]
- Updated dependencies [05a79a0]
- Updated dependencies [92d3838]
  - @thomasfosterau/legation@0.13.0

## 0.12.0

### Minor Changes

- 4662aac: A server's refusal is no longer carrier trouble. **Breaking, and a wire-format change.**

  - **New `SyncRejectedError`** with a `reason`: `Unauthorized` (the `IdentityResolver` refused the credentials), `Forbidden` (an auth filter or middleware denied the request), `Invalid` (an unknown query, or a filter or sort the collection does not declare), `Unavailable` (the backend or CVR store failed) or `Internal` (misconfiguration, such as a named subscription with no `QueryResolver`). `SyncServer` fails push, pull and read with it (or `VersionNotSupportedError`) instead of a `TransportError`.
  - **The client branches on it.** Only `Unavailable` is retried; any other refusal surfaces on `syncFailures` at once. `Transport.withFallback` and `withInferredStatus` never treat a refusal as a carrier failure, and `RoomTransport`'s `status` stays `connected` on one. `SyncRejectedError` joins `Transport.CallError` (the new alias for what a push, pull or read can fail with), `ClientEngine.SyncFailure["error"]`, `ClientView.ClientViewError`, `StreamQuery.ReadError`, `Hydration.SnapshotError`, `Server.mutate`'s error, `BackgroundSync.flush`'s error and devtools' `forcePush`. Code that matches on these unions exhaustively needs a `SyncRejectedError` case.
  - **Typed failures are redacted on the wire.** The RPC carrier and the Cloudflare room log a refusal's message and cause on the server and send a fixed message per `reason` (`Transport.publicMessage`); a handler's `TransportError` is redacted the same way. For development, `RpcTransport.layerHandlersWith({ exposeErrorMessages: true })` and `Room.make({ exposeErrorMessages: true })` send the server's own message. `RpcTransport.layerHandlers` is `layerHandlersWith()`.
  - **`PgExecutor` keeps SQL out of messages.** A failed statement's `BackendError` reads `query failed` / `statement failed`; the statement's text is on the current span as `db.query.text`, and the driver's `SqlError` stays its `cause`. `Authorization.namedSet` no longer appends the backend's message; the `BackendError` is the `AuthorizationError`'s new optional `cause`.
  - **Wire, RPC carrier.** The push, pull and read error union gains `SyncRejectedError` (`{ _tag, reason, message }`); `SpecExport` lists it. Native clients that decode by tag treat it as an unknown error until they learn it.
  - **Wire, Cloudflare room.** A refusal is answered with its reason's status (401, 403, 400, 503, 500) and `{ _tag: "SyncRejectedError", reason, error }`; a `VersionNotSupportedError` with `409` and `{ _tag: "VersionNotSupportedError", schemaVersion, error }`, so `RoomTransport` and `BindingTransport` deliver it as itself and `onUpdateNeeded` fires; a relaying handler's `TransportError` with `502`. An undecodable body is still `400 { error }`. An older client still reads `error` as a `TransportError`, as before. `RoomProtocol` exports the body (`ErrorBody`, `errorOfBody`) and statuses (`refusalStatus`, `versionNotSupportedStatus`).

### Patch Changes

- Updated dependencies [4662aac]
  - @thomasfosterau/legation@0.12.0

## 0.11.0

### Minor Changes

- 2f522f8: A push no longer waits for its fan-out publish. `SyncServer` forks the publish into the server's scope from inside the push's uninterruptible commit region, so the push answers as soon as its transaction commits, and a slow or hung broker no longer holds a Room's request open for `publishTimeout`. The publish still runs to its bound, and pokes stay best effort (ADR-0009). `FanoutBus.publish` now publishes first and then renews the room's lease off the publish's path, only when the leased topics changed or the last registration is older than half a heartbeat, instead of registering on every publish.

  `FanoutShard` keeps its leases in memory, loaded from storage once per instance. A publish reads no storage, and a renewal writes storage only when the stored lease would expire within two thirds of its TTL. Breaking: `FanoutShard.leases` is now a function, `leases(storage)`, returning `{ register(roomId, ttlMillis, now), live(now) }`, in place of an object whose methods took the storage as their first argument. `live` returns room ids in key order.

### Patch Changes

- Updated dependencies [2f522f8]
- Updated dependencies [74ab080]
- Updated dependencies [74ab080]
- Updated dependencies [2f522f8]
- Updated dependencies [2f522f8]
- Updated dependencies [2f522f8]
- Updated dependencies [2f522f8]
- Updated dependencies [74ab080]
  - @thomasfosterau/legation@0.11.0

## 0.10.0

### Minor Changes

- c48962d: Add `ReadThroughCache` and `PageSizes` on `./internal`: a read-through cache of rows and collection pages over Effect's `KeyValueStore`, made race-safe by generation tokens and kept current as an `InvalidationSink`, and a ladder of page sizes that limits and offset windows snap onto so nearby reads share an entry, with `PageSizes.subscription` for the replica window that covers them. `legation-alchemy-cloudflare` adds `KvStore`, Effect's `KeyValueStore` over a Workers KV namespace, with `readThroughTtl` for the cache's expiries.

### Patch Changes

- Updated dependencies [61c666d]
- Updated dependencies [c48962d]
- Updated dependencies [95878d7]
  - @thomasfosterau/legation@0.10.0

## 0.7.0

### Minor Changes

- c8ed473: Stream patches over sockets (#925). `SyncServerOptions.streamPatches` makes a write's fan-out run a listening client group's pull and send the response on the poke (`Poke.streamed`, a `StreamedPatch` with the cookie it was diffed from), so the client applies it without a request. The client engine applies one only when it holds that cookie and its subscriptions are unchanged since its last pull, and pulls otherwise; contentless pokes stay the fallback. Protocol: `Poke` gains the optional `streamed` field, additive per ADR-0018, so an older client reads it as a contentless poke and pulls, and no migration is needed. The sync server's `PokeSent` activity entry gains an optional `streamed` flag, and two metrics are new: `legation_streamed_patches_total` and `legation_client_streamed_patches_total{outcome}`.

  The Cloudflare room streams patches by default (`Room.make`'s `streamPatches`, `false` to turn it off): a socket opened with `?clientGroupId=` is tagged with its group and gets that group's pokes from the sync server, and `RoomTransport.make` takes a `clientGroupId` to open its socket that way. A socket that names no group gets contentless poke frames, as before.

### Patch Changes

- Updated dependencies [9b7c31b]
- Updated dependencies [8b50210]
- Updated dependencies [21f4c3c]
- Updated dependencies [69a3299]
- Updated dependencies [e2d4eb1]
- Updated dependencies [17a2ce1]
- Updated dependencies [f6ce341]
- Updated dependencies [c8ed473]
  - @thomasfosterau/legation@0.9.0

## 0.6.0

### Minor Changes

- f6b0042: The `effect` peer floor rises to `^4.2.0`, to match `@thomasfosterau/legation`, whose Effect UI modules need it.
- f1fa963: Bound every HTTP request legation sends, so a server that accepts a request and never answers fails the call instead of holding it. Each adapter takes a `requestTimeout` option (a `Duration.Input`, default 30 seconds) covering the whole exchange, from sending the request to reading its answer:

  - `JsonApiBackend` (and `JsonApiSync.layer`, which passes it through): a read, write or atomic batch past the bound fails with a `BackendError` that says it timed out.
  - `RoomTransport` and `BindingTransport` (`@thomasfosterau/legation-alchemy-cloudflare`): a push, pull or read past the bound fails with a `TransportError`.
  - `RpcTransport.fromOrigin`: each call over the HTTP fallback carrier fails with a `TransportError` past the bound. The WebSocket keeps its own `fallback.primaryTimeout`.

- 94bbbd3: `RoomTransport`'s `status` now follows its HTTP tier instead of the poke socket: `"connected"` after a push, pull or read succeeds and `"disconnected"` after one fails with a `TransportError`. A poke socket that can't open (header auth, a proxy that blocks WebSocket upgrades) no longer keeps the client at `"connecting"` and stops the sync loop's push and pull on connect. The socket's own state moves to the new `socketStatus` and `socketStatusChanges`, on the `RoomClientTransport` that `make` now returns. The poke stream emits a poke when it is subscribed and each time the socket opens, so the first pull settles `status` and a re-opened socket catches up the pokes it missed. `headers` now says it reaches the HTTP calls only: the socket authenticates by cookie.

### Patch Changes

- 8051252: The sync server now removes superseded CVRs: each lineage keeps its two newest, so memory, `KeyValueStore` and Durable Object CVR stores stay bounded per client group. Stored CVRs gain an optional `previous` cookie; CVRs stored before it still read back. The Redis Streams bus broker trims its stream on every publish (`maxLen`, default 10,000).
- 923dd5a: Harden the room's poke sockets. `Room` sends each poke frame to each socket on its own, so a socket whose `send` throws no longer takes the poke from the room's other sockets; it reciprocates a client's close in `webSocketClose`; and it registers `ping`/`pong` as the Durable Object's WebSocket auto-response. `RoomTransport` pings the room every `pingInterval` (default 5 seconds) and drops and re-dials a socket silent past `pingTimeout` (default the interval), so a half-open connection no longer reads `"connected"`; its reconnect backoff now restarts when a socket opens, not only when a frame arrives.
- 7acc6bf: `SqlBackend` sends no `SAVEPOINT`, `ROLLBACK TO SAVEPOINT` or `RELEASE SAVEPOINT` to an executor with `transactional: false` (D1), where a savepoint would open a transaction the backend doesn't control or be refused. A rejected mutation's writes then stay committed on D1, as `D1Executor` and `SqlBackend` now document: on D1, reject before writing.
- Updated dependencies [d7a527d]
- Updated dependencies [472b26f]
- Updated dependencies [4548832]
- Updated dependencies [8051252]
- Updated dependencies [c956bc5]
- Updated dependencies [448f562]
- Updated dependencies [f6b0042]
- Updated dependencies [02eac96]
- Updated dependencies [d0f6bb6]
- Updated dependencies [60422ea]
- Updated dependencies [f1fa963]
- Updated dependencies [3814a72]
- Updated dependencies [0927918]
- Updated dependencies [ae87b30]
- Updated dependencies [b6a0249]
- Updated dependencies [8e66e67]
- Updated dependencies [8051252]
- Updated dependencies [c956bc5]
- Updated dependencies [02eac96]
- Updated dependencies [38a941f]
- Updated dependencies [02eac96]
- Updated dependencies [e82e933]
- Updated dependencies [d950c7b]
- Updated dependencies [50f0d0b]
- Updated dependencies [7acc6bf]
- Updated dependencies [7acc6bf]
- Updated dependencies [7acc6bf]
- Updated dependencies [c956bc5]
- Updated dependencies [33cf396]
- Updated dependencies [f47b247]
  - @thomasfosterau/legation@0.8.0

## 0.5.0

### Minor Changes

- a212238: Mutation ids, client group ids and row ids are now branded types, so the compiler rejects one where another is expected: `MutationId` (a branded `number`), `ClientGroupId` and `RowId` (branded `string`s). They are defined in `Protocol` (`@thomasfosterau/legation/internal`) and re-exported where apps use them: `Client.ClientGroupId`, `Client.MutationId`, `Backend.ClientGroupId`, `Backend.MutationId` and `Collection.RowId`. A node's `Node.Id` is now a `RowId` too, so every node id works wherever a row id does.

  The brands are compile-time only: the wire format, the stored formats and the runtime values don't change, and no migration of data is needed.

  **Migration.** Each brand's schema has a `make` constructor for literals and values you mint yourself:

  - `Client.make`, `ClientEngine.make` / `layer`, `Transport.makeInMemory`, `RpcTransport`, `ElectedHost.run`, `JsonApiSync.layer` and `Hydration` snapshots take a `ClientGroupId`: replace `clientGroupId: "g1"` with `clientGroupId: Client.ClientGroupId.make("g1")`. SvelteKit's `clientGroupId(cookies)` already returns one.
  - A `Backend.SyncContext` (from an identity resolver, a `RestHandlers` `context`, or a direct `backend.applyMutations` call) carries a `ClientGroupId`: use `Backend.ClientGroupId.make(...)`.
  - A `Protocol.Mutation` built by hand (seeding a backend with `applyMutations`, `Server.mutate`) needs `mutationId: Client.MutationId.make(n)`. `lastMutationIds` maps are `Record<string, MutationId>`.
  - Row ids read from the engine (`row.id` from a query, patches, CVRs, `ChangeHint.ids`, `SeedRow.id`, `Backend.getRows`) are `RowId`. A backend or handler that returns `ChangeHint`s builds their ids with `Collection.RowId.make(id)`; a row id mapped from your own data (a JSON:API resource id, a SQL column) needs the same.
  - Write inputs still take plain strings: `LocalWriter` and `BackendWriter` (`put` / `del` / `get`) and `Server.broadcast`'s `ids` accept a `string` id, so handlers that mint ids from their args don't change.
  - Code generic over a schema's codec, such as `Schema.Codec<A>`, should take the encoded type too (`Schema.Codec<A, I>`) so a branded type isn't widened back to its unbranded encoding.

- 5b65c8f: Each module the root entry re-exports as a namespace is now also its own subpath, named after the namespace, as Effect's own packages are laid out: `import * as Node from "@thomasfosterau/legation/Node"` is the root's `Node`. The engine seams stay on `@thomasfosterau/legation/internal` only, and the deprecated `Mutator` alias has no subpath (use `/Mutation`). Nothing is removed: imports from the root entry keep working.
- e671751: `RoomTransport`'s `status` and `statusChanges` now follow the poke socket instead of always reading `"connected"`, so a UI can show that live updates are degraded while the socket is down: `"connecting"` until the socket first opens (it dials when `pokes` is first subscribed) and while it re-dials, `"connected"` while it is open, and `"disconnected"` once a `reconnect` schedule ends. Push, pull and read never wait on the socket, so sync stays correct over HTTP alone. Each re-open emits `"connected"`, which starts the sync loop's push and pull, so pokes missed during an outage are caught up at once. A label that treated anything but `"connected"` as offline will now show the socket's outages; read `"disconnected"` as offline instead.
- 58f39a4: `RoomTransport`'s poke socket runs on `effect/socket` (`Socket.makeWebSocket`) and reconnects through `Stream.retry`, so a re-dial is interruptible and follows the `Clock` (testable with `TestClock`). The new `reconnect` option takes the re-dial `Schedule`; without it, `defaultReconnect(maxReconnectDelayMillis)` (also exported) keeps the old linear backoff of one more second per failed attempt, capped at `maxReconnectDelayMillis`, restarting once a frame arrives. `maxReconnectDelayMillis` keeps working. Two behaviour changes: a socket that has not opened within 10 seconds is abandoned and re-dialled, and a `reconnect` schedule that ends fails `pokes` with a `TransportError`. The socket's constructor can be replaced through `Socket.WebSocketConstructor` in the context.

  `BindingTransport` sends through Effect's Fetch `HttpClient` over the binding's `fetch`, as `RoomTransport` does, and decodes each answer with the protocol's response schema: an answer that is not the protocol's response now fails with a `TransportError` ("binding /pull answer is invalid") instead of reaching the engine unchecked.

- e671751: The carrier seams' subscriptions are now streams instead of pull-style `{ take }` handles. `MirrorChannel.subscribe`, `BusBroker.subscribe`, `InvalidationBus.subscribe` and `FanoutBroker.pokes` return `Effect<Stream<A>, never, Scope>`: the subscription is still open once the effect completes, so nothing published afterwards is missed however late the stream runs, and it still closes with the scope. The stream is single-use, keeps arrival order, and ends when the scope closes. Buffering is unchanged: the in-process bus, the memory broker and the in-process fan-out broker stay bounded and dropping; the listener-backed carriers stay unbounded. `MirrorChannel.MirrorInbox`, `InvalidationBus.HintSubscription` and `FanoutBroker.TopicPokes` are removed.

  **Migration.**

  - A consumer that looped on `take` runs the stream: replace `const sub = yield* bus.subscribe; yield* Effect.forkScoped(Effect.forever(sub.take.pipe(Effect.flatMap(handle))))` with `const hints = yield* bus.subscribe; yield* Effect.forkScoped(Stream.runForEach(hints, handle))`. The same goes for `channel.subscribe` and `broker.pokes(roomId)`.
  - A custom `BusBroker` or `MirrorChannel` over an event source no longer feeds a queue by hand: build the stream with `Stream.fromEventListener` (or `Stream.callback`) and open it with `MirrorChannel.subscribeNow`, as in `subscribe: MirrorChannel.subscribeNow(Stream.fromEventListener(socket, "message").pipe(Stream.map((event) => event.data)))`. A broker over a `PubSub` returns `Effect.map(PubSub.subscribe(hub), Stream.fromSubscription)`. A custom `FanoutBroker.pokes` returns a stream the same way.

### Patch Changes

- 6a87c19: Reusable operations are now `Effect.fn` / `Effect.fnUntraced` functions instead of arrows returning `Effect.gen`. Operation-level calls now emit a tracing span named `<package>/<Module>.<op>`: in `@thomasfosterau/legation`, for example `legation/Client.make`, `legation/Client.connect`, `legation/ClientEngine.pushClaimed`, `legation/ClientEngine.applyPull`, `legation/ClientEngine.seed`, `legation/ClientEngine.ensureSubset`, `legation/SyncServer.readPullOnce`, `legation/Server.mutate`, `legation/Mirror.read`, the `legation/Hydration.*`, `legation/Transport.*` and `legation/Paced.*` constructors, and the `legation/BackendContract.rule*` conformance steps; in `@thomasfosterau/legation-browser`, `legation-browser/BackgroundSync.flush` (renamed from `legation.backgroundSync.flush`), `legation-browser/ServiceWorkerHost.start`, `legation-browser/ElectedHost.run` and others; in `@thomasfosterau/legation-jsonapi`, `legation-jsonapi/JsonApiBackend.getRows`, `.sendAtomic`, `.applyAtomic`, `.applyMutations` and the `CollectionLoader` / `JsonApiFacade` handlers; in `@thomasfosterau/legation-alchemy-cloudflare`, `legation-alchemy-cloudflare/Worker.routeSync` and `legation-alchemy-cloudflare/DurableFanoutBroker.make`. Per-row, per-poke and per-change internals (overlay replay, patch apply, live views, the store's journal, the join engine, CVR diffs, fan-out) stay untraced. Types and behaviour are unchanged; a trace that filtered on `legation.backgroundSync.flush` should match the new name.
- 3ea8640: Failures that a caller can act on are now typed errors or `Result`s instead of throws and defects, and background work reports how it stopped.

  **Sync loop.** `ClientEngine.runSync` is now `Effect<void, never, Scope>`: it never failed (each leg retries and then surfaces its failures on `syncFailures`), and its type now says so. A leg that dies (a defect in a transport stream, for example) is logged at `Error` with its cause and handed to any installed `ErrorReporter` (`Effect.withErrorReporting`), where before it stopped without a trace. `Client.make` and `JsonApiSync.start` no longer wrap the loop in `Effect.orDie`. Migration: drop any `Effect.orDie`, `Effect.ignore` or `catchTag` you applied to `runSync`; a `catchTag` on it no longer type-checks.

  **One-shot reads fail with the view's error.** `Query.run`, `Query.runRows`, `Related.query`, `Related.queryRows`, `Related.queryWith`, `Related.resolveExistsLocally` and `legation-jsonapi`'s `Relationships.query` now fail with `ClientViewError` when the view cannot be read (a store error, or a mirror that lost its host), where they died before. `Client.query` and `Client.answer` already declared that error and now fail with it. Migration: handle (or `Effect.orDie`) the new error channel where you call these directly.

  **Live joins end instead of hanging.** A `Related.observe` join (and every observed read with `include`) whose base or foreign observer dies now ends with that defect; before, the join stopped emitting and never ended. The auto-subscribing relational read (`Related.related`, `Related.trackEdges`) logs a failed read of its base rows and reconciles again on the next change, rather than dying.

  **Reads are compiled when the effect runs.** `Client.query`, `Client.answer`, `Client.observe`, `Client.observeAnswers`, `Client.coverageOf`, `Query.run`, `Query.runRows` and `Query.observe` compile the read when the effect or stream runs, so an unknown collection or edge (a read that bypassed `Query.Validate`) is a defect of the effect, not an exception thrown at the call. `Query.planResult` is new: the `Result` that `Query.plan` throws from and `Query.tryPlan` fails with.

  **`FractionalIndex` (`/internal`).** `generateBetween` and `generateNBetween` return `Result<…, InvalidBounds>` instead of throwing, and `InvalidBounds` is exported. `generateNBetween` now checks its bounds even for a count of 0. Migration: unwrap with `Result.match` (or `Result.getOrThrowWith(result, identity)` where your bounds are ordered by construction).

  **`FilterCorpus` (`/internal`).** `resolveSeed` returns `Result<number, InvalidCorpusInput>`; `generateRows` and `generateCorpus` fail with `InvalidCorpusInput` for a row count below `minimumRows`, where they threw (a defect) before. `InvalidCorpusInput` is exported. Migration: `Result.getOrThrowWith(FilterCorpus.resolveSeed(env), identity)` at a test's module top level, and handle or `orDie` the new error channel.

  **`legation-jsonapi` URL encoding.** `JsonApiQuery.canonical`, `toRequestOptions`, `buildQueryString` and `flatFilter` keep their signatures and still throw a `QueryError` for input they refuse; internally each is now a `Result`, so `urlReads(…).canonical` and the `defaultEncoder` fail with that `QueryError` directly. A filter tree that the flat codec cannot encode is now a `QueryError` from `flatFilter` and `buildQueryString`, where it was a `SchemaError`.

  **`legation-alchemy-cloudflare`.** `BindingTransport` reads a failed call's error body without throwing inside its promise; the `TransportError` it fails with is unchanged.

- Updated dependencies [a212238]
- Updated dependencies [a212238]
- Updated dependencies [39b395c]
- Updated dependencies [4b84a47]
- Updated dependencies [a212238]
- Updated dependencies [6a87c19]
- Updated dependencies [0ece363]
- Updated dependencies [e671751]
- Updated dependencies [5b65c8f]
- Updated dependencies [a212238]
- Updated dependencies [e671751]
- Updated dependencies [5b65c8f]
- Updated dependencies [99d89bb]
- Updated dependencies [e671751]
- Updated dependencies [3ea8640]
  - @thomasfosterau/legation@0.7.0

## 0.4.1

### Patch Changes

- caa0dfe: A few reads of untyped values use guards instead of casts. Valid data behaves as before; on malformed data, `BackendContract` reads a non-numeric counter row as absent, and the Durable Object binding transport falls back to its default message for a non-string error body.
- d4ffe63: JSON is encoded and decoded through Schema's JSON codec. The text is byte-identical; a value with no JSON text (`undefined`, a function, a `BigInt`, a cycle) now fails with a `SchemaError` instead of a `TypeError` or an `undefined` result.
- Updated dependencies [caa0dfe]
- Updated dependencies [d4ffe63]
  - @thomasfosterau/legation@0.6.2

## 0.4.0

### Minor Changes

- a2786dc: The `alchemy` and `@alchemy.run/cloudflare` peers move to exactly `2.0.0-beta.87` (were `2.0.0-beta.85`), and the `effect` peer to `^4.1.4` (was `^4.1.0`), because Alchemy 2.0.0-beta.87 peers `effect ^4.1.4`. Upgrade Alchemy and `effect` together with this release.

### Patch Changes

- a6cb2f0: Doc comments no longer cite issue numbers.
- 64d8c43: `Room.make`'s `backend` doc comment says to bind a Hyperdrive configuration with query caching disabled: Hyperdrive caches reads outside a transaction without invalidating them on a write, and the pull's reads run outside one. Hyperdrive's transaction pooling keeps a push atomic.
- 8d3d468: The docs no longer call a room hibernation-friendly. `FanoutBus`'s lease heartbeat keeps a timer pending, so a room Durable Object stays in memory, billed for its duration, until the platform evicts it; `Room.make`'s doc comments and the README now say so.
- Updated dependencies [a6cb2f0]
- Updated dependencies [7cd6f7f]
- Updated dependencies [cfa9b14]
- Updated dependencies [fc73997]
  - @thomasfosterau/legation@0.6.1

## 0.3.1

### Patch Changes

- f04f4de: `RoomTransport.make` now sends its push, pull and read requests through Effect's Fetch `HttpClient` instead of calling `fetch` directly. The request is unchanged: a JSON `POST` with your `headers`, and no `b3` or `traceparent` trace headers, so a cross-origin room needs no extra CORS allowance. Each answer is now decoded through the protocol's response schema, and an answer that doesn't match it fails with `TransportError`. Interrupting a request now aborts it. `make` still returns a `ClientTransport` with no requirements.

  `FanoutShard.ShardObject` is now declared in a private module and re-exported from `FanoutShard`. Its name and shape are unchanged.

- Updated dependencies [a7d5a09]
  - @thomasfosterau/legation@0.6.0

## 0.3.0

### Minor Changes

- f1f0092: A room can use a per-request backend (#681): return `Backend.perRequest(acquire)` from `Room.make`'s `backend`, and the room builds the store in `acquire` once per push, pull and read, in that request's scope, so a Hyperdrive-backed `PgClient` is built from the current invocation's credentials and one push's transaction stays on its connection. The `backend` doc comment, the README and `docs/alchemy-postgres.md` (its Hyperdrive section, with an example over `Hyperdrive.ConnectClient`) say how.
- 486b0ef: **Breaking:** `Worker.RouterConfig.roomIdOf` returns `Effect<Option<string>, never, R>` instead of `Effect<string | undefined, never, R>` (#683), matching `anonymousRoomOf`. `Option.none()` is the anonymous caller (a 401, unless `anonymousRoomOf` routes it). Migrate by wrapping the result: `Option.fromNullishOr(id)` for a nullable lookup, or `Effect.succeed(Option.some(id))` for a constant id.

### Patch Changes

- 1ce8b2b: Effects that must run at a callback edge run on a runtime the adapter owns (#562). Background Sync's listener, the Svelte undo hooks and the devtools panel use a module-level `ManagedRuntime.make(Layer.empty)` in place of the implicit-runtime `Effect.runPromise` / `runFork` / `runSync`, and the room transport's poke socket offers to its queue with `Queue.offerUnsafe`. No behaviour changes.
- 2478811: Name the failures of the promises these packages await. A rejected KV delete, cache purge or forwarded invalidation (`EdgeInvalidation`), a rejected Background Sync registration lookup or registration (`BackgroundSync`) and an unreadable write-request body (`JsonApiFacade`) now carry a module-private tagged error with the rejection as its `cause`, where they were the generic `UnknownError`. Behaviour is unchanged; only the error a log line shows differs.
- dc243b9: `dist/` is one ESM module per source module instead of merged shared chunks (#678), so a consumer's bundler can tree-shake with `sideEffects: false`. The entries and their exports are unchanged.
- Updated dependencies [f1f0092]
- Updated dependencies [515a427]
- Updated dependencies [584ea1c]
- Updated dependencies [87e83f9]
  - @thomasfosterau/legation@0.5.0

## 0.2.0

### Minor Changes

- 85b11f6: Anonymous readers can be sharded over rooms (#679). `Worker.routeSync` takes `anonymousRoomOf`, which routes a caller `roomIdOf` left anonymous to a shared room named under the reserved `Worker.anonymousRoomPrefix` (`Option.none()` keeps the 401), so an anonymous caller never reaches a user's room; a `roomIdOf` id inside that namespace is refused with a 500. `Worker.shardByClientGroup({ shards, cookie? })` spreads anonymous callers over `shards` rooms by a stable hash of their client-group cookie. Without `anonymousRoomOf`, anonymous callers still get a 401.
- da296dc: Out-of-band hints for the Cloudflare rooms (#679). `DurableFanoutBroker.publishOutOfBand({ shards, rooms, nodes, timeout? })` lets a cron or queue Worker that writes rows without a mutation poke every room leased on the write's topics, with each shard and room call bounded and fire-and-forget as in a room's own publish. `Room.make` takes a `hints` option, a `HintSource` the room runs on its bus; its doc comment and the README say that a polling source keeps the room from hibernating. `RoomObject` now extends `DurableFanoutBroker.PokeSurface`. In `@thomasfosterau/legation/internal`, `FanoutTopics.topicsForHints` derives the topics of a batch of change hints, the derivation `FanoutBus` publishes with.
- ea344a3: `Room.make`'s `backend` and `hints` run with the room instance's `Scope` (#679), so a backend can hold a resource for the instance's life, such as a PostgreSQL pool built with `Layer.build(PgClient.layer(...))`. The README and the `backend` doc comment say what that lifetime is against hibernation and eviction, and that a Hyperdrive client must not be held across requests (#506).
- 82eb11e: The room (`Room.make`) presents each push, pull and read request's headers to its `identity` resolver as `Authorization.RequestCredentials` (ADR-0035, #219), so a resolver can verify the session cookie or API key the request carried. A resolver now has the core's new signature, `({ clientGroupId, credentials }) => …`.
- 0a725be: **Breaking:** `FanoutShard.make` is now an Effect value, not a function: write `LegationShard.make(FanoutShard.make)` instead of `FanoutShard.make()`. `Room.RoomObject`'s `webSocketMessage` and `webSocketClose` now declare the parameters Alchemy's Durable Object handler signature passes; nothing changes at runtime.

### Patch Changes

- Updated dependencies [da296dc]
- Updated dependencies [9441aa0]
- Updated dependencies [520e1c8]
- Updated dependencies [9b22e38]
- Updated dependencies [20d9793]
- Updated dependencies [da04d41]
- Updated dependencies [82eb11e]
- Updated dependencies [b0f51d9]
- Updated dependencies [ed8dd92]
- Updated dependencies [3c83004]
- Updated dependencies [e8e3419]
- Updated dependencies [0e102c0]
- Updated dependencies [aab6099]
- Updated dependencies [3ca13de]
- Updated dependencies [d5b8f8b]
- Updated dependencies [8a60f29]
- Updated dependencies [20d9793]
- Updated dependencies [89eef12]
- Updated dependencies [2afcd9f]
  - @thomasfosterau/legation@0.4.0

## 0.1.2

### Patch Changes

- Updated dependencies [1760b99]
- Updated dependencies [cec6dba]
  - @thomasfosterau/legation@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [7c93af9]
  - @thomasfosterau/legation@0.2.0

## 0.1.0

### Minor Changes

- 604ffd3: New package `@thomasfosterau/legation-alchemy-cloudflare` (ADR-0034): the reference deployment of ADR-0022's topology on Cloudflare, built on the Effect-native services of Alchemy's Cloudflare provider. It replaces `@thomasfosterau/legation-cloudflare`, which was never published.

  - `Room.make(config)` is the per-user room's Alchemy Durable Object implementation: the sync server over stateless HTTP push/pull/read, CVRs in the object's storage (`DurableCvrStore`), a `FanoutBus` over the topic shards, and hibernatable sockets (`Cloudflare.upgrade`) that carry only contentless pokes. `backend`, `policy`, `identity` and `queries` are effects built in the object's per-instance phase; `shards` is the app's shard class. Every shard call, room poke and lease registration is bounded by `publishTimeout`.
  - `FanoutShard.make` is the topic shard's implementation, with a typed RPC surface (`register`, `publish`): a shard answers its leased rooms and the publishing room pokes each once, over the `poke` RPC, with every topic it matched.
  - The app declares the classes (`class LegationRoom extends Cloudflare.DurableObject<LegationRoom, Room.RoomObject>()("LegationRoom") {}`) and binds the implementations (`LegationRoom.make(Room.make(...))`, `LegationShard.make(FanoutShard.make)`).
  - `Worker.routeSync` routes an Alchemy Worker's `/sync` requests to the caller's room through the namespace's stub, answering `Option.none()` outside the base path. A room answers a route by the path's last segment.
  - `D1Executor.make(db)` is `SqlBackend`'s executor over `Cloudflare.D1.QueryDatabase`'s client; D1 has no interactive transactions, so it reports `transactional: false` and does not meet Backend guarantee 1 (#342, #353).
  - `RoomTransport`, `BindingTransport` and `EdgeInvalidation` are unchanged from the package this one replaces.

  Peers: `alchemy` and `@alchemy.run/cloudflare` at exactly 2.0.0-beta.85, and `effect ^4.1.0`, which Alchemy requires. `@cloudflare/workers-types` is not a peer.

### Patch Changes

- Updated dependencies [2a1f63c]
- Updated dependencies [ef59fa7]
- Updated dependencies [56a2e51]
- Updated dependencies [d09dc65]
- Updated dependencies [db2366a]
- Updated dependencies [97db489]
- Updated dependencies [cc67999]
- Updated dependencies [a94df19]
- Updated dependencies [d76b04d]
- Updated dependencies [6f53fb1]
- Updated dependencies [d675d2e]
- Updated dependencies [1743c2b]
- Updated dependencies [1c56914]
- Updated dependencies [615e792]
- Updated dependencies [c8d9afc]
- Updated dependencies [4709f41]
- Updated dependencies [f0348b4]
- Updated dependencies [3e29e1b]
- Updated dependencies [a053736]
- Updated dependencies [8a8adfc]
- Updated dependencies [8995115]
- Updated dependencies [8995115]
- Updated dependencies [87fa7a5]
- Updated dependencies [822001c]
- Updated dependencies [4c59860]
- Updated dependencies [961e604]
- Updated dependencies [5937efe]
- Updated dependencies [08ac9cd]
- Updated dependencies [1fc3725]
- Updated dependencies [8995115]
- Updated dependencies [8a8adfc]
- Updated dependencies [025fabb]
- Updated dependencies [0b8fccb]
- Updated dependencies [e7369e1]
- Updated dependencies [8995115]
- Updated dependencies [c856d66]
- Updated dependencies [01a8c64]
- Updated dependencies [3362c37]
- Updated dependencies [62dcb1c]
- Updated dependencies [be4be06]
- Updated dependencies [ae18cb3]
- Updated dependencies [be0a44d]
- Updated dependencies [cc2f5b7]
- Updated dependencies [e818dc4]
- Updated dependencies [d1b01a4]
- Updated dependencies [5496ddf]
- Updated dependencies [19eb4b0]
- Updated dependencies [a874acb]
- Updated dependencies [c5d3484]
- Updated dependencies [38c3147]
- Updated dependencies [e9363c0]
- Updated dependencies [fed4634]
- Updated dependencies [fcc52eb]
- Updated dependencies [454e75c]
- Updated dependencies [2003cd6]
- Updated dependencies [52c614f]
- Updated dependencies [94d6327]
- Updated dependencies [91f07db]
- Updated dependencies [6e9e119]
- Updated dependencies [6c2c802]
- Updated dependencies [ebcc6aa]
- Updated dependencies [a1b95d4]
- Updated dependencies [c105fbf]
- Updated dependencies [e1a028a]
- Updated dependencies [dfb8759]
- Updated dependencies [9260efb]
- Updated dependencies [0644af5]
- Updated dependencies [4b05d55]
- Updated dependencies
- Updated dependencies [82911cc]
- Updated dependencies [9c9f2b0]
- Updated dependencies [7b21d11]
- Updated dependencies [6f54de8]
- Updated dependencies [ab1fb4e]
- Updated dependencies [792d8f5]
- Updated dependencies [a3b2ee4]
- Updated dependencies [eb9555a]
- Updated dependencies [c0ab703]
- Updated dependencies [8c65627]
- Updated dependencies [26ad3f3]
- Updated dependencies [d7cafd2]
- Updated dependencies [cb0a33d]
- Updated dependencies [912d95d]
- Updated dependencies [7290d2b]
- Updated dependencies [41c33e3]
- Updated dependencies [a77261c]
- Updated dependencies [c47786c]
- Updated dependencies [501b12c]
- Updated dependencies [7f1efac]
- Updated dependencies [a04918b]
- Updated dependencies [cf0b26c]
- Updated dependencies [ddb1fda]
- Updated dependencies [f54f568]
- Updated dependencies [fc880dc]
- Updated dependencies [9cbd160]
- Updated dependencies [0bebedf]
- Updated dependencies [bc4c599]
- Updated dependencies [20a6e18]
- Updated dependencies [b4d2b80]
- Updated dependencies [2201b4c]
- Updated dependencies [0cdefe7]
- Updated dependencies [66f3b5b]
- Updated dependencies [7e11e61]
- Updated dependencies [6175e38]
- Updated dependencies [caf4761]
- Updated dependencies [821b10d]
- Updated dependencies [9e74a83]
- Updated dependencies [49fd066]
- Updated dependencies [06405ed]
- Updated dependencies [e7f4871]
- Updated dependencies [916d91b]
- Updated dependencies [47f4e15]
- Updated dependencies [f829146]
- Updated dependencies [13658a7]
- Updated dependencies [31cfb2c]
- Updated dependencies [a1cea1c]
- Updated dependencies [7e94abc]
- Updated dependencies [4fbd0b7]
- Updated dependencies [9d2f21b]
- Updated dependencies [3016170]
- Updated dependencies [f4a1a60]
- Updated dependencies [507ccb1]
- Updated dependencies [c671ccf]
- Updated dependencies [16889f0]
- Updated dependencies [fb2a992]
- Updated dependencies [22f320d]
- Updated dependencies [652ae7b]
- Updated dependencies [83bcf76]
- Updated dependencies [20e57d3]
- Updated dependencies [f010749]
- Updated dependencies [8d02113]
- Updated dependencies [bf9054d]
- Updated dependencies [e40c73a]
- Updated dependencies [ca38874]
- Updated dependencies [27e1040]
- Updated dependencies [e68eb3e]
- Updated dependencies [985c4d5]
- Updated dependencies [3be5abc]
- Updated dependencies [97db489]
- Updated dependencies [4a23603]
- Updated dependencies [f441941]
- Updated dependencies [a01f43b]
- Updated dependencies [9a6426b]
- Updated dependencies [97cc5f9]
- Updated dependencies [fc880dc]
- Updated dependencies [e34bc24]
- Updated dependencies [0470e1c]
- Updated dependencies [439f449]
- Updated dependencies [3a88118]
- Updated dependencies [1b8b120]
- Updated dependencies [cf48723]
- Updated dependencies [b4489c5]
  - @thomasfosterau/legation@0.1.0
