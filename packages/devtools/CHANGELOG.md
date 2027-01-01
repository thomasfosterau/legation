# @thomasfosterau/legation-devtools

## 0.22.0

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

- f36ef19: effect-ext's query engine is in the core (ADR-0044). `Reads` turns a LINQ-style `Query` into a read for `client.query` and `client.observe`, or a named query's subset, and refuses a filter it cannot translate exactly (`Reads.Untranslatable`). `Live` runs a differential `Dataflow` over live reads, so joins, counts and windows are updated from the rows that changed.

  Breaking: `@thomasfosterau/effect-ext` (`>=0.6.0 <0.15.0`) is a new required peer of every package. Install it beside `effect`.

  Breaking: `Derive` and `Incremental` are removed from `@thomasfosterau/legation/internal`. Build the same view in `Live.rows({ name: stream }, ({ name }) => ...)`: `filter`, `map`, `distinct` and `join` are `Dataflow`'s; a left `join` is a `Dataflow.join` with a `Dataflow.antijoin`; `groupBy` is `Dataflow.reduce` or `count`; `orderedWindow` is `Dataflow.query` with the `order` option; `atom` is `Atom.make`; `observed` is `client.observe`. `Live` outputs records rather than `{ id, value }` rows.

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

- e994879: Local rows across an identity change and in devtools (ADR-0038 §4, §6). An identity reset, and a key-value store opened under another identity, clear local rows with the synced ones. Attachment rounds keep the attachments local rows name. Devtools' `collections` lists local-only collections after the synced ones, flagged `local: true`, and `storedRows` reads a local collection's rows.

### Patch Changes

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

### Patch Changes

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

### Patch Changes

- Updated dependencies [61c666d]
- Updated dependencies [c48962d]
- Updated dependencies [95878d7]
  - @thomasfosterau/legation@0.10.0

## 0.3.1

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

## 0.3.0

### Minor Changes

- d7a527d: Follow an activity entry's chain.

  - `ActivityLog.chain(entries, seq)` returns the chain an entry belongs to, oldest first: what caused it, what it caused, and each mutation it is about with its journal entry, the push that sent it, its acknowledgement or rejection, and the pull that confirmed it, with what each of those caused. Other mutations' entries are left out.
  - A `PullCompleted` entry names the pushed mutations it confirmed (`confirmed`), taking them out of the overlay, and the rows a mutation reveals when it is journaled are caused by its `MutationJournaled` entry.
  - The overlay lists the selected entry's chain, each entry a link, and links the rows an entry names to a new Rows tab.
  - `DevtoolsCore.rows(collection)` lists a collection's rows as reads see them and as the server last confirmed them, as JSON text. Pass `collections` to `Devtools.make` (or to `hostRequests`, whose third argument is now an options object with `log` and `collections`, over a mirror) to decode each value by its collection's Schema, so a `Schema.Redacted` field shows its placeholder. The Rows tab marks the pending mutations still on each row.

- 472b26f: Add `ActivityLog`, an opt-in log of sync activity for devtools, shaped like Effect UI's `MessageLog`.

  - Provide `ActivityLog.layerMemory()` (or `ActivityLog.layer(...sinks)`) where the engine is made. The engine records its events, revealed rows and terminal sync failures. The Client records its window ledger (`ReadRegistered`, `ReadHeld`, `ReadReleased`), and `Problems.report` records each problem. Without a log nothing is built.
  - Each entry has a `seq` shared by every sink, an `at` time and, where one exists, the `cause` it ran under: a push's acknowledgements and completion point to its `PushStarted`, which names its `trigger` and `mutationIds`; a pull's entries point to its `PullStarted`, and a pull a poke started points to the `PokeReceived`.
  - `ActivityLog.Entry` and `ActivityLog.Frame` are Schemas for sending entries to a devtools process. Entries carry ids, never row values or mutation args.
  - `Devtools.make` / `fromMirror` take `log` and expose `activity`, the log's held entries then each new one. `Devtools.hostRequests` takes the host's log to serve it over a mirror, and the Svelte panel lists it.

- e239946: Add tools for coding agents, modelled on Effect UI's devtools MCP server.

  - New package `@thomasfosterau/legation-devtools-node`: `DevtoolsServer`, an MCP server on `127.0.0.1:4775` that also receives `ActivityLog` sessions, and `DevtoolsVite.plugin()`, which starts it in `vite dev` and tells the page where it is. It peers `@effect/platform-node`.
  - `Agent.layer(core, options)` answers the server's live reads from the page and registers the same tools over WebMCP, prefixed `legation_` and marked `debugging`.
  - Read tools: `list_sessions`, `list_entries`, `get_entry`, `get_chain`, `list_mutations`, `list_reads`, `get_rows`, `list_problems`, `wait`. The action tools (`force_pull`, `force_push`, `set_offline`, `mutate`) are served only with `actions: true`. Rows and args are decoded through the app's Schemas, so `Redacted` fields stay hidden.
  - `DevtoolsCore` gains `storedRows(collection)` (a collection's confirmed rows as stored) and `mutate(mutator, args)`, also served over a mirror by `Devtools.hostRequests`. A new `./internal` entry holds the seams the server is built from.

- 28ba360: Add `Overlay`, an in-page devtools overlay built with Effect UI (`effect/ui`), like `@effect/ui-devtools`, and retire the Svelte panel.

  - `Overlay.mount(core, options)` adds a launcher to a corner of the page, in an iframe of its own so the page's styles never reach it, for the scope's lifetime. `Overlay.layer(options)` builds the core over the `ClientEngine` and `ClientStore` in context, reading the `ActivityLog.MemoryLog` when one is provided. Both are also on the `./Overlay` subpath.
  - The panel has four tabs: the activity timeline (filter by kind or collection, follow the latest entry, and open an entry to follow its cause and what it led to), the journal, subscriptions and collections, and the actions. Clearing the store asks for a confirm.
  - The launcher counts failures recorded while the panel is closed. The panel remembers whether it was open and which corner it was in. `exclude` hides entries by tag or collection, and `size` bounds the timeline.
  - **Breaking:** the `./svelte` entry (`DevtoolsPanel`) and the optional `svelte` peer are removed. Mount the overlay instead: it works in any framework.

- 448f562: Add devtools sessions for headless clients and the sync server, as Effect UI's `DevToolsHeadless.layer`.

  - `SyncServer` records to the `ActivityLog` provided where it is made: `PushReceived`, `PushHandled` (each mutation applied, rejected or skipped), `PullServed` (cookie from and to, rows patched, CVR size), `PokeSent`, `ClientGroupCreated` and `RequestFailed`, each naming its client group and never row values, mutation args or credentials. A request's entries go to the server's log even over an in-process transport.
  - A client engine's log starts with `EngineStarted` (client group and client), and `PushStarted` names its `clientId`.
  - The wire to a devtools process is now version 2 and session-aware: `ActivityLog.Wire` is a `Hello` (version, session, host) then `Frame`s (`{ session, entry }`), replacing `{ version, entry }`, with `decodeWire` / `encodeWire`.
  - `ActivityLog.socket`, `layerSocket` and `layerHeadless` stream a session to a devtools server (`DEFAULT_SERVER`, port 4775), replaying the newest frames and the session's start on each reconnection.
  - `Sessions` (`@thomasfosterau/legation-devtools/Sessions`) holds the sessions a devtools server receives and links a client's push to the server entries that handled it.

- f6b0042: The `effect` peer floor rises to `^4.2.0`, to match `@thomasfosterau/legation`, whose Effect UI modules need it.
- ae87b30: Show a Client's live reads in the devtools.

  - `Client.ledger` streams the Client's window ledger now and on every change: each read it registers, with its observers and pins, its windows and whether each is pulled, the entry that covers it, and when a released read's idle time to live ends. It never carries rows.
  - `DevtoolsOptions.client` feeds the new `DevtoolsCore.reads`, and the overlay's Reads tab lists those reads by collection, with "Show active", a find field and each read's lifecycle from the activity log.

- 80707f0: Show a row as it was at an activity entry.

  - `DevtoolsCore.rowsAt(rows)` reads the named rows' values now, confirmed and as reads see them, decoded like `rows`. It is served over a mirror by `hostRequests`.
  - The overlay keeps the values of the rows each pull or reveal names, as the entry arrives and for as long as the entry stays in the timeline. An entry's detail shows them with the fields that changed since the last kept entry, and a row opened in the Rows tab lists its kept values.

- e82e933: `PgExecutor` starts each push's transaction with `BEGIN ISOLATION LEVEL SERIALIZABLE`, through effect's `SqlClient.BeginTransaction`, instead of following `BEGIN` with `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`: one round trip fewer per push (two through Hyperdrive or a pooler).

  - `SqlExecutor` has a new optional `serializableTransaction`. When the dialect has a `serializable` statement (`Sql.postgres`), `SqlBackend` runs each push in it if the executor provides one, and otherwise falls back to `transaction` with the statement first, as before. A wrapper that overrides `transaction` should override `serializableTransaction` too, or drop it.
  - `PgExecutor` refuses a push nested in a transaction of the same client with a `BackendError` rather than running it as a savepoint at the outer transaction's level, so a nested push still fails as it did.
  - `PgExecutor.Client` now picks `transactionService` as well as `unsafe` and `withTransaction`. Every `effect/sql` client has it.
  - The `effect` peer floor rises from `^4.0.0` to `^4.0.6`, the first release with `SqlClient.BeginTransaction`.

### Patch Changes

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

## 0.2.5

### Patch Changes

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

## 0.2.4

### Patch Changes

- a6cb2f0: Doc comments no longer cite issue numbers.
- Updated dependencies [a6cb2f0]
- Updated dependencies [7cd6f7f]
- Updated dependencies [cfa9b14]
- Updated dependencies [fc73997]
  - @thomasfosterau/legation@0.6.1

## 0.2.3

### Patch Changes

- Updated dependencies [a7d5a09]
  - @thomasfosterau/legation@0.6.0

## 0.2.2

### Patch Changes

- 1ce8b2b: Effects that must run at a callback edge run on a runtime the adapter owns (#562). Background Sync's listener, the Svelte undo hooks and the devtools panel use a module-level `ManagedRuntime.make(Layer.empty)` in place of the implicit-runtime `Effect.runPromise` / `runFork` / `runSync`, and the room transport's poke socket offers to its queue with `Queue.offerUnsafe`. No behaviour changes.
- dc243b9: `dist/` is one ESM module per source module instead of merged shared chunks (#678), so a consumer's bundler can tree-shake with `sideEffects: false`. The entries and their exports are unchanged.
- Updated dependencies [f1f0092]
- Updated dependencies [515a427]
- Updated dependencies [584ea1c]
- Updated dependencies [87e83f9]
  - @thomasfosterau/legation@0.5.0

## 0.2.1

### Patch Changes

- 6b520e3: `Devtools.OfflineControl`'s doc comment names the in-memory loopback's `Transport.makeInMemory(...).setOnline` as a second way to build the offline control, beside `Transport.simulateOffline`.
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

## 0.2.0

### Minor Changes

- 1760b99: Devtools attaches over the mirror seam (#136): `Devtools.fromMirror(mirror, options)` builds the same `DevtoolsCore` from a tab that reaches a service-worker-hosted engine only through a `Mirror`.

  - The reads ride core's introspection request kinds (served by a host given its store). The row counts and the four actions ride this package's own kinds, `Devtools.requests` (named `@thomasfosterau/legation-devtools/…`), served once the host is given `Devtools.hostRequests(engine, store)`.
  - **Breaking:** `DevtoolsCore.syncFailures` is now a point-in-time read (`Effect` of the engine's recent terminal sync failures, oldest first), not a `Stream`; the Svelte panel re-reads it on every event and every 5 seconds. The core's reads and actions may also fail with `HostRequestError`, and `events` may fail with it before it is retried. The Svelte store helpers (`toStreamStore`, `toSnapshotStore`, `toLogStore`) accept streams that can fail, and stop on a failure.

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

- fc880dc: Ship `@thomasfosterau/legation-devtools` (#120): a devtools panel over the introspection
  substrate — journal & mutation timeline, subscriptions & collections (with
  row counts and the pull cookie), a sync activity log, and actions (force
  pull/push, a simulated-offline toggle, drop a subscription, and a destructive
  clear-store behind a confirm).

  Architecture: a framework-agnostic headless core built entirely over
  already-public substrate (`Introspection`, `ClientEngine.mutationStates`,
  `engineEvents`/`syncFailures`, `ClientStore`), with thin per-framework panels
  — `@thomasfosterau/legation-devtools/react` and `@thomasfosterau/legation-devtools/svelte` — as separate,
  lazily-loadable entry points so an app that never imports them pays nothing
  for the panel in production. This is a functional first cut: plain, legible
  markup; visual polish is deliberately out of scope.

  Scoped to the owned-engine case (an app that constructs its own `ClientEngine`

  - `ClientStore` in-process); attaching over the mirror seam needs a
    mirror-protocol introspection extension, tracked separately (#136).

  Demonstrated in `examples/northwind`.

- 5496ddf: Bump the pinned Effect version from `4.0.0-beta.84` to `4.0.0-beta.107` across
  all packages (catalog and exact `peerDependencies`), and move
  `@thomasfosterau/legation-jsonapi` and the commerce example from
  `@thomasfosterau/effect-jsonapi@^0.6.0` to `^0.12.0` (#152).

  **Why beta.107.** effect-jsonapi 0.12 requires `effect >= 4.0.0-beta.104` and
  develops against `4.0.0-beta.107` exactly, so that is the version its typings
  are known to line up with. The later `4.0.0-rc.*` releases were not attempted
  in this change: the exact-pin policy (ADR-0003) prefers the version the
  adopted library is built against, and every `effect/unstable/*` module this
  repo uses (`httpapi`, `http`, `rpc`, `reactivity`, `persistence`, `sql`)
  compiles and tests clean on beta.107.

  **Effect API drift absorbed (no behavioural change):**

  - `Schedule.either` / `Schedule.both` are gone; the default retry policy is now
    `Schedule.max([Schedule.min([exponential, spaced]), recurs(5)])`, which is
    the same policy (`min` recurs while any schedule recurs at the shortest
    delay, `max` recurs while all recur at the longest delay).
  - `Schema.TaggedErrorClass` is now `Schema.TaggedError` (the wire
    `SyncRpcError` is unchanged on the wire).
  - `SchemaRepresentation.fromASTs` is now `SchemaRepresentation.toRepresentations`
    (spec export output is unchanged).
  - `HttpApiGroup.Any` is gone and `HttpApi`'s group parameter is now
    invariant, so `JsonApiSync.layer`, `JsonApiSync.inspect` and
    `Convention.reflectResources` are generic over the concrete `HttpApi`
    instead of accepting a widened alias. The exported `JsonApiSync.JsonApi`
    alias is now `HttpApi.Constraint` (identifier and groups erased); pass your
    concrete api to the functions rather than annotating it with the alias.

  **effect-jsonapi 0.6 → 0.12 at the ADR-0016 boundary.** `Document`, `Query`,
  `Resource`, `Relationship` and `Endpoint` lost no exports; `Query` gained
  `IncludeOption`/`IncludePathsOf`/`OffsetPageStruct`/`bracketPageKeys` and
  `Resource` gained `IncludeDepth`/`IncludePathsTo`. `schema.ts`, `types.ts` and
  `CollectionLoader.ts` compile unchanged. One typing regression was noticed in
  0.12: endpoints with `:id` params (`Endpoint.get`/`delete`/`update`) declare
  their params as `Schema.Struct<Schema.Struct.Fields & { id }>`, which leaks
  `unknown` into the requirements of the corresponding `HttpApiClient` calls.
  The commerce example narrows this with a small `run` helper in
  `server/client.ts`; nothing in the published packages is affected.

  The bump is `minor` rather than `patch` because the exact `effect` peer pin
  means every consumer must move `effect` in the same change, and the
  `@thomasfosterau/legation-jsonapi` type signatures above changed shape.

- fed4634: Peer the Effect v4 release-candidate line through an open floor rather than
  an exact pin (#222), so an app can install `@thomasfosterau/legation-*` beside
  `@thomasfosterau/effect-auth` and `@thomasfosterau/effect-jsonapi` and resolve
  a single copy of `effect`. The published floor is `>=4.0.0-rc.118` (see
  `effect-rc118-floor.md`), on `effect` and on the `@effect/platform-browser` /
  `@effect/platform-node` peers.

  **`@thomasfosterau/legation-jsonapi`**: a repeated shorthand filter key
  (`?filter[name]=a&filter[name]=b`) is read as the comma list it spells
  (`filter[name]=a,b`, an `In` predicate) rather than rejected with a 400,
  because `@thomasfosterau/effect-jsonapi` accepts the repeated-key spelling at
  every list-valued position.

  The packages run in browsers and workers and deliberately declare no `engines`
  (ADR-0003).

- fcc52eb: Target Effect `4.0.0-rc.118`: every package peers `effect >=4.0.0-rc.118`
  (#261), and the `@effect/platform-browser` / `@effect/platform-node` peers use
  the same floor. Install `effect` and every `@effect/*` companion at
  `4.0.0-rc.118` or later together.

  The packages import Effect's modules at their rc.118 paths (`effect/rpc`,
  `effect/http`, `effect/http-api`, …); rc.118 removed the `effect/unstable/*`
  export paths, so the packages don't resolve beside an earlier `effect`.

  **`@thomasfosterau/legation-jsonapi`** depends on `@thomasfosterau/effect-jsonapi@^0.16.1`,
  the first release that peers `effect >=4.0.0-rc.118`.

  **`@thomasfosterau/legation-svelte`** depends on `@thomasfosterau/effect-svelte@^0.4.0`, for
  the same reason.

- 3538a81: Depend on the engine core under its new name, `@thomasfosterau/legation` (formerly `@thomasfosterau/legation-effect`), and its engine seams at `@thomasfosterau/legation/internal`. Install `@thomasfosterau/legation` alongside these packages and import the core from it.
- 16889f0: Rename every package from the `@legation/*` scope to
  `@thomasfosterau/legation-*` (#303): `@legation/effect` is now
  `@thomasfosterau/legation`, and likewise for `browser`, `cloudflare`,
  `devtools`, `jsonapi`, `node`, `sql` and `svelte`. Subpath entries keep their
  paths (`@thomasfosterau/legation/internal`,
  `@thomasfosterau/legation-svelte/kit`,
  `@thomasfosterau/legation-devtools/svelte`). Update imports and dependency
  names accordingly; no `@legation/*` name was ever published to npm.

  `Context.Service` identifiers and `Symbol.for` keys follow the package name
  (`@legation/effect/Client` → `@thomasfosterau/legation/Client`, and
  per-package equivalents). The reserved identity sentinels
  (`@legation/anonymous`, `@legation/unstamped`), the `legation/` client-store
  prefixes, metric and span names are unchanged.

### Patch Changes

- 7b21d11: The `clearStore` action now clears through the running engine (`ClientEngine.clearRows`). It previously cleared the store directly, so the engine's view kept showing the cleared rows until something else invalidated it.
- 99edbe2: Correct the package description: the devtools ship one framework panel, the Svelte one on `@thomasfosterau/legation-devtools/svelte`. There is no React panel.
- 40d28f3: Fix the types of the `@thomasfosterau/legation-devtools/svelte` entry in the published
  package. `svelte/store.ts` and `DevtoolsPanel.svelte` (shipped as source)
  imported their `DevtoolsCore` types from `../src/Devtools.js`, which is not in
  the tarball, so a consumer's type check couldn't resolve them. They now import
  them from `@thomasfosterau/legation-devtools`, the package's own root entry.
- ae18cb3: Add a one-sentence doc comment to every exported declaration that had none, so editor hovers on the published `.d.ts` say what each export is for. This covers the root `@thomasfosterau/legation` surface (`Backend`, `Server`, `ClientStore`, the `Predicate` and `Aggregate` constructors, …), its `/internal` seams, and the options and config interfaces of the other packages. The `@thomasfosterau/legation` module header now counts seven concepts (Hydration joined ADR-0022's six). Documentation only; no API or behaviour changes.
- d1b01a4: Tested against `effect` 4.0.0 (and the matching `@effect/*` companions); the
  peer floor is unchanged at `effect >=4.0.0-rc.118`.

  `@thomasfosterau/legation` adapts to 4.0.0's stricter, type-only `Schema.brand`:

  - `Node.Id` keeps its signature and runtime behaviour; its internal brand
    identifier is cast to satisfy the new concrete-identifier check.
  - `Node.AnyNode`'s `Id` property is now
    `Schema.Codec<string & Brand.Brand<string>, string>` instead of `Id<string>`.
    4.0.0's `brand<String, B>` is type-only and no longer assignable to a wider
    ``brand<String, `${string}/id`>``, so no concrete `Node<"todos", …>` was
    assignable to `AnyNode`. Every concrete node is assignable again, and `Id`
    is still a string-encoded branded id schema; only code that reads `.Id` off
    an `AnyNode`-typed value sees the wider brand.

  Checked the 4.0.0 behavioural changes against the packages and found no impact:
  no use of `partition`/`separate`/`Option.partitionMap`, `Queue.State`,
  `MessageStorage` or `RpcMessage.ExitEncoded`. The RPC client's missed-pong
  handling now fails in-flight WebSocket calls rather than reporting a transient
  error; `RpcTransport.fromOrigin` already treats a failed WebSocket call as a
  `TransportError` and falls back to HTTP. The RPC server's WebSocket route now
  closes with 1000/1001/1011, which nothing in the packages inspects.

- c5d3484: README: the `effect` floor (`4.0.0-rc.118`) is now tested on every pull
  request, where CI runs the test suite against it, instead of in a weekly
  canary. The peer range (`effect >=4.0.0-rc.118`) and the tested pin (`4.0.0`)
  are unchanged.
- e9363c0: Peer `effect ^4.0.0` (was `>=4.0.0-rc.118`), and `@effect/platform-node` /
  `@effect/platform-browser` `^4.0.0` likewise, per the peer-range policy: the
  range is raised only when a dependency requires it. The range form changes
  (the caret no longer admits the 4.0 release candidates or Effect 5); every
  package's tests pass at `effect` 4.0.0.

  `@thomasfosterau/legation-svelte` peers `effect ^4.0.2`: its dependency
  `@thomasfosterau/effect-svelte` 0.6.0 peers `effect >=4.0.2`.

- 97cc5f9: Build with `vp pack` (tsdown) instead of `tsc --build`. Each entry point is now one ESM bundle with one declaration file (the two `@thomasfosterau/legation` entries share a chunk, so a value reached through `.` and `./internal` is still one instance). The `exports` map, entry file names and published dependency and peer ranges are unchanged, and nothing from npm is bundled. The source also moved to the Effect lint presets' idioms (namespace imports from `effect/*` submodules, `effect/Predicate` guards, tag-exact error recovery); behaviour is unchanged.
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
