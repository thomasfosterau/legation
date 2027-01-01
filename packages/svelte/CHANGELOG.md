# @thomasfosterau/legation-svelte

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

### Patch Changes

- 387a904: Name the return types that were anonymous: `Incremental.Diffed` for `diff`, `SpecExport.Document` as an interface, and `QueryMany` for `useQueryMany`. The row comparator's last-resort order for values of the same non-literal type (objects, arrays, dates) now uses their `Formatter.format` text instead of `String`, so dates order by ISO time and distinct objects no longer tie.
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

## 0.4.1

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

## 0.4.0

### Minor Changes

- f6b0042: The `effect` peer floor rises to `^4.2.0`, to match `@thomasfosterau/legation`, whose Effect UI modules need it.
- 0927918: Paged reads can be defined as classes shaped like Effect UI's `Query.InfiniteService`. `Query.InfiniteService<Self>()(name, { args, read, pageSize })` is a read class whose success is its pages: `get`, `changes` and `peek` return the window's rows split by `pageSize`, `loadMore(args)` widens the window by a page and resolves with `{ pages, hasMore }`, `reset(args)` collapses it, and `items(pages)` flattens them. Every call at the same args on one Client shares the page count. `changesWithMore(args)` streams `{ items, pages, more }`, where `Query.More` is `End`, `Available`, `Loading` or `Failed { error }`.

  In `@thomasfosterau/legation-svelte`, `useQuery(Def, () => args)` of an infinite class returns `{ items, pages, more }` with `loadMore` and `reset`, and `useQueryMany(Def, () => argsList)` reads one class at many args as keyed results `{ args, result }` with `get(args)`, as Effect UI's `queryMany` entry does. The hooks' `More` is now `Query.More`.

- 8e66e67: Report diagnostics through a `Problems` sink shaped like Effect UI's `Query.Problems`.

  - New `Problems` module (on the root entry and the `./Problems` subpath): `Problems.Any` (`{ _tag, message }`), the `Problems.Problems` reference (`(problem) => void`, defaulting to `console.warn(problem.message)`), `Problems.report`, `Problems.layer(sink)` and `Problems.layerLog`, which logs each problem at `Warning`.
  - Developer-actionable warnings that were log lines are now problems: `Problems.RelatedWithoutRegistry` (engine host), `Problems.RejectionContradicted` (client engine), `Problems.PullViewUnsettled` (sync server), `SqlBackend.InexactJsonNumber`, `ElectedHost.LocksUnavailable`, `HttpCacheInvalidation.CacheTagBudgetExceeded` and the Svelte `SnapshotNotTaken`. Apps that read them from the log provide `Problems.layerLog`.
  - `SqlBackend.InexactJsonNumber` is now a problem class (`Schema.TaggedClass`) rather than a tagged error, and its `message` is a getter.
  - An engine host given two request handlers of one kind reports `Problems.DuplicateName`; the later handler still wins.
  - The Svelte client reports `SnapshotNotTaken` when the host never answers the snapshot within `hydrateTimeout`, as well as when the offer fails.

- e82e933: `PgExecutor` starts each push's transaction with `BEGIN ISOLATION LEVEL SERIALIZABLE`, through effect's `SqlClient.BeginTransaction`, instead of following `BEGIN` with `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`: one round trip fewer per push (two through Hyperdrive or a pooler).

  - `SqlExecutor` has a new optional `serializableTransaction`. When the dialect has a `serializable` statement (`Sql.postgres`), `SqlBackend` runs each push in it if the executor provides one, and otherwise falls back to `transaction` with the statement first, as before. A wrapper that overrides `transaction` should override `serializableTransaction` too, or drop it.
  - `PgExecutor` refuses a push nested in a transaction of the same client with a `BackendError` rather than running it as a savepoint at the outer transaction's level, so a nested push still fails as it did.
  - `PgExecutor.Client` now picks `transactionService` as well as `unsafe` and `withTransaction`. Every `effect/sql` client has it.
  - The `effect` peer floor rises from `^4.0.0` to `^4.0.6`, the first release with `SqlClient.BeginTransaction`.

- d950c7b: Reads and writes can be defined as classes shaped like Effect UI's. `Query.Service<Self>()(name, { args, read })` names a read with typed args: its statics `get`, `changes` (an `AsyncResult` stream), `peek`, `prefetch` and `invalidate` match Effect UI's `Query.Service`, and `answer`, `changesWithCompleteness`, `subscribe`, `unsubscribe` and `total` extend them; `success` decodes the rows and `idleTimeToLive` holds its windows. `Mutation.Service<Self>()(name, { args, error })` defines a write as Effect UI's `Command.Service` does: `toLayer` attaches the optimistic body (written with `Mutation.put`, `del` and `get`), `make(args)` issues it, and `Mutation.afterRefetch(budget)` holds `Client.mutate`'s success until the pull that covers it lands. `.definition` is the plain record the server's handlers take.

  `Client.query`, `observe`, `answer`, `observeAnswers`, `subscribe` and `unsubscribe` take a read class with its args, and `mutate`, `mutateWithAck` and `beginFormMutation` an issued mutation; their `(name, args)` forms are deprecated. `Client.make` and `Client.connect` take the classes as `mutations`, reading each body from context (`Mutation.registryFrom` builds a registry from them). `EngineAtoms` gains `query(Def, args)`, and its mutation atoms take an issued mutation. In `@thomasfosterau/legation-svelte`, `useQuery(Def, () => args)` and `useAnswer` take a read class, `useMutation(Def)` and `useMutationWithAck(Def)` return a call with `isRunning`, and `useMutationState(Def)` scopes to one class; `useNamedQuery` and the no-argument mutation hooks are deprecated.

  Breaking: the deprecated `Mutator` alias is gone from the root entry; use `Mutation`.

- c956bc5: Align the live hooks with Effect UI's component queries. `useConnection` gains `more` (shaped like Effect UI's `Query.More`: `Available`, `Loading`, `End`, or `Failed` with the `error`), `items` and `pages`; a failed `loadMore` keeps the held pages and the next `loadMore` or `reset` clears it, and a window holding exactly the total a pull reported is at its `End` without an extra empty page. `hasMore` and `loading` stay as derived getters. `loadMore` now widens a read with `include`, and one over a connected Client, which it previously left at the first page. The live hooks take `dropPrevious` (show a waiting `Initial` rather than the previous rows while new inputs load) and `debounce` (a `Duration.Input` to wait after an input change before subscribing). `createClient` passes `idleTimeToLive` to a connected Client.

### Patch Changes

- 92c8528: `useConnection` now holds a subscription for its current window when it pages a plain (non-include) read, so a pull keeps the rows of every page it has loaded. Before, the window was observed locally but never subscribed, and a pull could drop the widened rows.
- 3814a72: Hydration can check snapshot rows against the client's collections. `Hydration.hydrate`, `hydrateIfEmpty`, `hydrateUnpulled` and `makeGate` take an optional `{ collections }` (`Hydration.HydrateOptions`). Given it, every row is decoded with its collection's row codec before anything is written. A row that fails, or whose collection the client does not declare, fails the whole hydrate as a `StoreError` naming the collection, the row id and the failing paths, never the value. An engine host checks with its `registry` (or `nodes.collections`), and the SvelteKit `clientRuntime` with its `nodes.collections`.
- 50f0d0b: `Query.InfiniteService` widens and resets its window in place over an engine-backed view, instead of opening a new observation on each load more. It shares this paging with `useConnection` through the new internal `Paging` module (`@thomasfosterau/legation/internal`). A read with `include`, or a mirror-backed view, still resubscribes at each new page count. A failed widen in place now falls back to the pages held before it and reports the failure, as a resubscribing one does.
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

## 0.3.0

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

- e671751: Observed reads now carry the view's typed `ClientViewError` instead of dying with a defect. `Client.observe` and `Client.observeAnswers` (`ObserveOf`, `ObserveAnswersOf`), `Query.observe`, `Related.observe` / `observeWith`, `Related.related` / `relatedWith`, `ClientView.related` and the JSON:API `Relationships.observe` / `related` streams are now `Stream<…, ClientViewError>`. A registration the view refuses when an observed read starts, or a read of the view that fails while it runs (the root, or a foreign collection of a join), ends the stream with that error; the read's registration is released as before.

  The Svelte read hooks (`useQuery`, `useAnswer`, `useConnection`, `useNamedQuery`, `useAggregate`, `useAggregateGrouped`) are now `Live<A, ReadError>` (`ReadError` is `ClientViewError`, exported from the package root): a failed read is an `AsyncResult.Failure` whose cause carries the error, and `promise` rejects with the error itself rather than a squashed defect.

  **Migration.**

  - Code that runs an observed read in an effect with an error channel of `never` now sees `ClientViewError`: handle it (`Stream.catch`, `Effect.catchTag`) or keep the old behaviour with `Stream.orDie`.
  - A type annotated `Stream.Stream<ReadonlyArray<Related.RelatedRow>>` (or `Stream.Stream<Client.Answer>`) for one of these streams adds `ClientView.ClientViewError` as its error type.
  - A custom `ClientView` implementation's `related` may now return a stream that fails with `ClientViewError`; one that never fails still satisfies the type.
  - A Svelte annotation `Live<ResolvedRows<R>>` (or `Connection`'s rows) becomes `Live<ResolvedRows<R>, ReadError>`. A `failed` snippet or a `{:catch}` that inspected the squashed defect now receives the tagged error and can match on its `_tag`.

### Patch Changes

- a212238: A client store that fails to open is now a typed `StoreError` you can recover from, where it was a layer defect.

  **`legation-browser`.** `IndexedDbClientStore.layer` is now `Layer<ClientStore, StoreError, IndexedDb>`, and `layerWindow` and `layerNamespaced` are `Layer<ClientStore, StoreError>`: a database the browser refuses to open (storage unavailable, or quota refused) fails the layer with the `StoreError`. `ElectedHostOptions.dependencies` now takes `Layer<ClientStore | ClientTransport, StoreError>`, and `ElectedHost.run` is `Effect<ElectedHost, StoreError, Scope>`: it fails with the dependencies' error only where there is no `navigator.locks` and the tab hosts at once (an elected tab still logs the failure and keeps mirroring). Migration: where you annotate one of these layers as `Layer<ClientStore>`, add `StoreError` to its error channel, or handle it on the layer: `Layer.catch(() => ClientStore.layerMemory)` to fall back to an in-memory replica, or `Layer.orDie` to keep the old behaviour. Handle (or `Effect.orDie`) the new error channel of `ElectedHost.run`.

  **`legation-jsonapi`.** `JsonApiSyncOptions.store` now takes `Layer<ClientStore, StoreError>`, and `JsonApiSync.layer` is `Layer<ClientEngine, StoreError, HttpClient>`, failing with the error of a `store` that cannot open. Migration: handle the new error channel where you build the layer (`Layer.catch`, or `Layer.orDie` for the old behaviour).

  **`legation-svelte`.** `kit`'s `clientRuntime` accepts a fallible store (`store: Layer<ClientStore, StoreError>`), so `IndexedDbClientStore.layerWindow()` still passes as it is. A store failure the app leaves uncaught is a boot defect, as before; catch it on the layer to recover.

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

- d4ffe63: JSON is encoded and decoded through Schema's JSON codec. The text is byte-identical; a value with no JSON text (`undefined`, a function, a `BigInt`, a cycle) now fails with a `SchemaError` instead of a `TypeError` or an `undefined` result.
- Updated dependencies [caa0dfe]
- Updated dependencies [d4ffe63]
  - @thomasfosterau/legation@0.6.2

## 0.2.3

### Patch Changes

- a6cb2f0: Doc comments no longer cite issue numbers.
- Updated dependencies [a6cb2f0]
- Updated dependencies [7cd6f7f]
- Updated dependencies [cfa9b14]
- Updated dependencies [fc73997]
  - @thomasfosterau/legation@0.6.1

## 0.2.2

### Patch Changes

- Updated dependencies [a7d5a09]
  - @thomasfosterau/legation@0.6.0

## 0.2.1

### Patch Changes

- 1ce8b2b: Effects that must run at a callback edge run on a runtime the adapter owns (#562). Background Sync's listener, the Svelte undo hooks and the devtools panel use a module-level `ManagedRuntime.make(Layer.empty)` in place of the implicit-runtime `Effect.runPromise` / `runFork` / `runSync`, and the room transport's poke socket offers to its queue with `Queue.offerUnsafe`. No behaviour changes.
- dc243b9: `dist/` is one ESM module per source module instead of merged shared chunks (#678), so a consumer's bundler can tree-shake with `sideEffects: false`. The entries and their exports are unchanged.
- Updated dependencies [f1f0092]
- Updated dependencies [515a427]
- Updated dependencies [584ea1c]
- Updated dependencies [87e83f9]
  - @thomasfosterau/legation@0.5.0

## 0.2.0

### Minor Changes

- da04d41: `createClient` boots a Client over an engine hosted elsewhere, and hands it the page's SSR snapshot (#146, #147).

  - `createClient({ nodes, mutations, channel, snapshot?, subscribe?, hydrateTimeout? })` (`ConnectClientOptions`) returns a `ConnectedClientHandle`: the Client is a mirror of the engine on `channel` (a `MirrorChannel`, or the effect that opens one, such as `BroadcastMirrorChannel.make(name)`). The snapshot is offered to the host before anything is subscribed, re-sent every half second while no host answers, for at most `hydrateTimeout` (default 5 seconds); the host hydrates its store only when it is empty and has not pulled. `handle.hydration` is the host's answer (`Option` of `Hydration.HydrateOutcome`).
  - The README says when to reach for a snapshot and when for `initial` seeding.

- 82eb11e: The SvelteKit surface (`./kit`) passes the request's credentials to the server's `IdentityResolver` (ADR-0035, #219): **`requestCredentials(event)`** (new) reads a `RequestEvent`'s headers into `Option.some(Authorization.RequestCredentials)`; `loadSnapshot`'s options take `credentials` (from `Hydration.SnapshotOptions`), and `runFormMutation` takes a fifth argument, **`RunFormMutationOptions`** (`{ credentials? }`). Without them the render or mutation is anonymous to a credential-reading resolver, as before.
- 8a60f29: `useQuery` and `useConnection` type their rows from the read and the app's registered graph (#140). Register the graph once beside it (`declare module "@thomasfosterau/legation" { interface Register { readonly nodes: typeof nodes } }`), declare reads `as const satisfies Query.Read`, and `useQuery(() => allProducts)` yields rows whose `value` is the products row and whose `related` carries exactly the included edges, with no cast and no type argument. A read that names a collection, edge or field the graph does not declare fails to compile at the hook (`useAggregate` and `useAggregateGrouped` check their reads too). With no graph registered, or for a dynamic read, rows are untyped, as before.

  **Breaking** (types only): `useQuery`, `useConnection`, `useAggregate` and `useAggregateGrouped` are generic in the read (`const R extends Query.Read`); `ResolvedRows<R>`, `Connection<R>` and `ConnectionOptions<R>` gained a defaulted type parameter; with a graph registered, an `initial` seed must have the typed row shape (`Hydration.rowsFor` produces it).

- 9441aa0: Add `useAnswer(() => read)`, a live `Client.Answer` (`{ rows, completeness }`, from `Client.observeAnswers`): `useQuery`'s rows with whether they are complete or, while the read's windows are not pulled yet, partial (#653). The read is checked and its rows typed against the registered graph as `useQuery`'s are, and it opts out the same way.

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

## 0.1.3

### Patch Changes

- Updated dependencies [1760b99]
- Updated dependencies [cec6dba]
  - @thomasfosterau/legation@0.3.0

## 0.1.2

### Patch Changes

- Updated dependencies [7c93af9]
  - @thomasfosterau/legation@0.2.0

## 0.1.1

### Patch Changes

- 6856548: The `effect` peer range is now `^4.0.0` (was `^4.0.2`), and the `@thomasfosterau/effect-svelte` dependency is `^0.6.1` (was `^0.6.0`). effect-svelte 0.6.1 peers `effect ^4.0.0`, so nothing forces a higher floor any more; CI's floor job already runs this package's tests on `effect` 4.0.0.

## 0.1.0

### Minor Changes

- e9c5cac: Async Svelte support and a type-safe runtime context. Every live rune hook's
  result gains an awaitable `promise` alongside `current`: pending until the
  first data arrives (suspending a `<svelte:boundary>`'s `pending` snippet),
  then an already-resolved promise replaced per emission and on input change —
  awaiting expressions re-run with fresh rows while Svelte keeps the previous
  UI on screen; stream failures reject into the boundary's `failed` snippet.
  The runtime context is built on Svelte's `createContext`, which raises the
  package's Svelte peer requirement to `>=5.40`.
- 4709f41: One client surface over engine and mirror (ADR-0021): core gains
  `ClientView` — the narrow surface component bindings consume (query/observe,
  subscribe/unsubscribe, mutate/mutateWithAck with awaited-outcome semantics) —
  with `fromEngine` and a `layer` deriving it from the in-context engine.
  `TabMirror` satisfies it structurally, aggregates derive over any view's
  `observe` (`Aggregate.observe`/`observeGrouped`), and `Related`'s read side
  takes a `ClientView.Reader`, so joins and aggregates work over mirrors
  unchanged.

  For `@thomasfosterau/legation-svelte`, the seam is what lets the same components run over a
  main-thread engine and a service-worker-hosted mirror with zero component
  changes — the Client the hooks read from context is built over either.

- 41815c6: `useConnection` — connection-style paging over a read's root window (ADR-0024). `loadMore` widens the one window a page at a time rather than fetching detached pages, so each page's rows accumulate, the previous ones stay on screen through the widen (stale-while-revalidate), and the engine only ever syncs the current window — never the whole collection. The hook returns the live rows (`current`/`promise`) plus `loadMore()`, reactive `hasMore` and `loading`, and `reset()`, and seeds from SSR like the other `use*` hooks.

  Per-parent paging falls out of instantiating the hook per parent: scope the read's `where` to a parent id and give each parent its own `useConnection` (one per `{#each}` row), and each parent's list pages independently. The passed read's own `first`/`after` are ignored — the hook owns the window — and the read thunk stays reactive, re-basing to the first page when its base changes.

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

- a1b95d4: The rune hooks speak Query over the Client (ADR-0022 step 8). `useQuery`/`useAggregate`/`useAggregateGrouped` take declarative `Query.Read` thunks — `include`d edges resolve onto each row's `related` (windowed per the edge's declared order), so `useRelated` is removed; `useMutation`/`useMutationWithAck` run over the context Client. The hooks read a `ClientRuntime` (`ManagedRuntime<Client.Client>`) provided via `setClientRuntime`. `@thomasfosterau/legation` adds the `Client` service tag and exposes `Client.nodes` (the registry the Client was built from).
- c0ab703: Keyed reactive mutation-state surface (#116) — TanStack Query's
  `useMutationState` analogue. `ClientEngine.mutationStates` maintains a map
  keyed by `mutationId`, seeded from the journal at boot (a reload shows
  pending intents) and folded forward as mutations are journaled, acknowledged,
  or permanently rejected — regardless of whether they went through `mutate`,
  `mutateEncoded`, or `mutateWithAck` (previously only `mutateWithAck`-registered
  mutations ever settled on `mutationEvents`/`engineEvents`; this fixes that
  gap so the whole journal is observable). Terminal (acknowledged/rejected)
  entries are retained only up to a configurable `mutationStateRetention.maxTerminal`
  bound (default 200), evicted oldest-settled-first, so a mutation storm cannot
  grow the map without limit — the journal stays the durable source of truth
  for pending mutations.

  Exposed at every layer:

  - `ClientEngine.mutationStates: Stream<MutationStateMap>` and `MutationState.ts`'s
    pure fold (`seed`/`journaled`/`acknowledged`/`rejected`).
  - `ClientView`/`Client` gain `mutationStates`, so it works identically over an
    owned engine and a connected mirror (ADR-0021) — a minimal mirror-protocol
    extension (`SubscribeMutationStates`/`UnsubscribeMutationStates` mirror→host,
    `MutationStatesUpdate` host→mirrors) broadcasts the whole map, refcounted
    like a subset subscription.
  - `EngineAtoms.mutationStates` (the whole map) and `EngineAtoms.mutationsFor(mutator)`
    (a derived per-mutator selector).
  - React `useMutationState(mutator?)` — always a plain array, oldest-journaled
    first, no `AsyncResult` handling needed.
  - Svelte `useMutationState(mutator?)` rune (`@thomasfosterau/legation-svelte`), reactive
    to a `mutator` thunk like `useQuery`'s `read`.

  The todo example's journal panel is written over this surface,
  replacing its bespoke `Introspection`-based wiring, and demonstrates bounded
  terminal retention.

- 8c65627: Form actions run named Mutations (ADR-0030, amendment #215).

  `@thomasfosterau/legation-svelte/kit` adds:

  - `mintFormClient` for the page that renders a form (a fresh form client id
    with mutation id `1`, rendered in the `FORM_CLIENT_FIELD` and
    `FORM_MUTATION_FIELD` hidden fields);
  - `formMutationTarget`, which reads the client group from its cookie (never
    minted there) and the form client from the posted fields;
  - `runFormMutation`, which hands the form layer's decoded args to
    `server.mutate` and answers the receipt the action returns under
    `RECEIPT_KEY`;
  - `enhanceFormMutation`, the enhanced submit for `use:enhance`. Each submit
    mints a fresh form client, overlays the Mutation's effect, and settles on
    the receipt. SvelteKit's post-action `load` re-run is off by default.

  An action without the client-group cookie stays an out-of-band writer. The
  client-group cookie's default name is now exported as `CLIENT_GROUP_COOKIE`.

  `@thomasfosterau/legation` adds the enhanced submit's client half:

  - `ClientEngine.beginFormMutation` and `Client.beginFormMutation` apply a
    Mutation's local handler to the overlay under a form client's id without
    journaling it, and return a submission to settle on the action's receipt.
  - An `acknowledged` receipt moves the entry to the unpulled tail. The pull
    whose `lastMutationIds` covers the form client releases it, as it does a
    pushed mutation.
  - A `rejected` receipt drops the entry, and `abandon` drops it when the action
    did not answer. Either way a pull is signalled.

  The entry holds a place in the tail's bound from the start, and only in
  memory. Over a connected host (a mirror) `Client.beginFormMutation` fails with
  a `TransportError`.

- 3538a81: Depend on the engine core under its new name, `@thomasfosterau/legation` (formerly `@thomasfosterau/legation-effect`), and its engine seams at `@thomasfosterau/legation/internal`. Install `@thomasfosterau/legation` alongside these packages and import the core from it.
- c47786c: `@legation/sveltekit` is merged into `@thomasfosterau/legation-svelte` as the
  `@thomasfosterau/legation-svelte/kit` subpath, and `Hydration` moves to the public
  `@thomasfosterau/legation` surface.

  The split was never a dependency boundary: the SvelteKit package contained no
  Svelte code, and its whole `@sveltejs/kit` coupling was two `import type
  { Cookies }` statements — type-only, erased at build. `@sveltejs/kit` is now an
  **optional** peer dependency of `@thomasfosterau/legation-svelte`, so a non-Kit Svelte app
  pulls nothing extra, and only `@thomasfosterau/legation-svelte/kit` needs it.

  The bindings shrink to one surface, on one entry point. The `Readable`-store
  tier (`Query.query` / `namedQuery` / `aggregate` / `related`,
  `Mutation.getMutate`, `undoControls`, and `Runtime.setEngineRuntime`) is
  removed: it duplicated the rune hooks, and the package's own `svelte >= 5.40`
  peer already ruled out the Svelte 4 audience it existed for. The hooks move
  from the `/Runes` subpath to the package root — they are the API, so they are
  not something to reach for separately — and gain **`useUndo(manager)`**, the
  rune equivalent of the store-based `undoControls`, so nothing is lost. The
  root is now a `.svelte.js` module with a `svelte` export condition; the
  namespaces are gone, so `setClientRuntime` and the hooks are flat named
  exports.

  Hydration is now a core concept rather than a SvelteKit one. `Hydration` is
  exported from `@thomasfosterau/legation` (it was behind `/internal`) and speaks
  `Query.Read` instead of `Subset`: `snapshot({ nodes, reads })` and
  `rowsFor(snapshot, nodes, read)`. `@thomasfosterau/legation-svelte/kit` keeps only the
  framework's share — the client-group cookie, a `load`-shaped wrapper, and
  `clientRuntime`, which replaces `engineRuntime` and returns the `Client`
  runtime `setClientRuntime` expects (built on `Client.make`, so it starts the
  sync loop itself).

  Migration: `@thomasfosterau/legation-svelte/Runes` → `@thomasfosterau/legation-svelte`;
  `Runtime.setClientRuntime` → `setClientRuntime`;
  `@legation/sveltekit` → `@thomasfosterau/legation-svelte/kit`;
  `engineRuntime({ engine: {...} })` → `clientRuntime({ nodes, mutations, ... })`;
  `setEngineRuntime` → `setClientRuntime`; `query(subset)` → `useQuery(() => read)`;
  `getMutate()` → `useMutation()`; `undoControls(m)` → `useUndo(m)`;
  `Hydration.rowsFor(snapshot, subset)` → `Hydration.rowsFor(snapshot, nodes, read)`.

- 7f1efac: Named queries and auto-subscribing relational reads cross the mirror
  protocol (ADR-0021 follow-up). `ClientView` gains
  `subscribeQuery`/`unsubscribeQuery`/`queryNamed`/`observeNamed` and
  `related` — both hosts satisfy the widened seam (`ClientViewError` now
  includes `QueryError`). The tab↔host protocol adds
  `SubscribeNamed`/`UnsubscribeNamed` (the host engine owns the server
  round-trip) and `SubscribeRelated`/`UnsubscribeRelated`, where the host runs
  the reconcile loop AND the join and the tab receives resolved rows
  (`RelatedUpdate`) — data work stays off the main thread. `EngineHost` takes
  an optional `registry` for relational resolution and refcounts all
  registration kinds per tab. A new `HostReady` announcement makes
  registrations survive host restarts: a starting host broadcasts it and
  every mirror replays the registrations it holds — covering killed service
  workers and tabs that raced the worker's boot. On a mirror, observing IS
  subscribing: `TabMirror.observe`/`observeNamed`/`related` auto-register
  their subject with the host for the stream's lifetime through a per-key
  interest ledger (a mirror only carries keys some tab registered, and the
  host refcounts per tab, so the ledger posts `Subscribe` on first interest
  and `Unsubscribe` only when the last observer ends and no explicit
  `subscribe` pins the key). In `@thomasfosterau/legation-svelte`, `namedQuery`,
  `useNamedQuery`, and `useRelated({ subscribe: true })` now work over
  mirror-only runtimes (the internal engine-lookup fallback is removed).
- f54f568: Per-mutation outcome surface (#36). Callers can now await a mutation's
  authoritative backend outcome — applied, or permanently rejected with a reason
  (#35) — rather than only its journal ack.

  - `ClientEngine.mutateWithAck` returns a `MutationHandle` whose `acknowledged`
    effect resolves with the `MutationOutcome` once the backend settles the
    mutation via a push or pull acknowledgement. `ClientEngine.mutationEvents`
    streams the lifecycle (`journaled`, then `acknowledged` or `rejected`). Plain
    `mutate`/`mutateEncoded` are unchanged and register no deferred; pending
    acknowledgements are interrupted on engine scope close, so they never hang.
  - Svelte gains `useMutationWithAck` (over an additive
    `EngineAtoms.mutationWithAck` atom), returning a promise of the outcome.
  - The tab mirror forwards the outcome: `MirrorProtocol` gains an additive
    `MutateSettled` host→tab message, `EngineHost` awaits the backend verdict on a
    scoped fibre and posts it, and `TabMirror.mutateWithAck` awaits it (the
    existing journal-ack `mutate` is unchanged).

- bc76e11: Every rune hook that takes a read thunk (`useQuery`, `useConnection`, `useNamedQuery`, `useAggregate`, `useAggregateGrouped`) lets the thunk return `undefined` to opt out — "no read right now," for a read keyed on a selection that starts empty. No window is registered and no request is issued, and `current` stays at its initial state rather than becoming a `Success` over zero rows, so an opted-out read stays distinguishable from one that legitimately matched nothing. The thunk stays reactive either way: flipping the condition subscribes/unsubscribes with the same stale-while-revalidate behaviour as any other input change.

  This replaces the sentinel-argument workaround (a read keyed on `id ?? ""` to make it match nothing) — the Northwind orders screen and the Conduit editor example both drop theirs in favor of returning `undefined`.

- 9d2f21b: Rename the project to **Legation**. Every package moves to the `@legation`
  scope: the engine is now `@legation/effect` (formerly
  `@thomasfosterau/effect-sync-core`), and the adapters/bindings are
  `@legation/browser`, `@legation/node`, `@legation/jsonapi`, `@legation/sql`,
  and `@legation/svelte` (formerly `@thomasfosterau/effect-sync-*`).

  Runtime identifiers follow the brand, which is **breaking for persisted local
  state and dashboards**:

  - `Context.Service` identifiers: `@thomasfosterau/effect-sync-core/*` →
    `@legation/effect/*` (and per-package equivalents)
  - Client-store key prefix: `effect-sync/` → `legation/`; CVR store prefix:
    `effect-sync/cvr/` → `legation/cvr/`. Existing IndexedDB/KV state under the
    old prefix is orphaned — clients rehydrate via a full pull; export any
    pending journal before upgrading offline clients.
  - Metrics: `effect_sync_*` → `legation_*`; spans: `effect-sync.*` →
    `legation.*`
  - Default BroadcastChannel name: `effect-sync` → `legation`; Redis hint
    stream: `effect-sync:hints` → `legation:hints`; cache metadata header:
    `x-effect-sync-cache-meta` → `x-legation-cache-meta`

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

- f441941: SSR snapshots over a `ClientTransport`, and a Cloudflare service-binding
  carrier to take them (#211).

  `Hydration.snapshot` no longer requires an in-process `ServerHandler`: pull is
  the correctness path, so subscribe → pull → dehydrate works identically
  against a remote Server. Pass `transport` and the render needs nothing from
  context; omit it and the in-process path is unchanged — a loop-back transport
  over the in-context handler. `loadSnapshot` in `@thomasfosterau/legation-svelte/kit` takes
  the same option, so an Effect-based `load` can render against a backend in
  another Worker.

  `@thomasfosterau/legation-alchemy-cloudflare` provides `BindingTransport`: the sync protocol over a
  service binding (`env.API.fetch`), for the ordinary two-Worker shape where the
  Worker rendering the page is not the Worker holding the database. It forwards
  the inbound cookie and origin so the bound Worker resolves the same caller —
  and therefore the same room — the browser will reach on its own first pull.
  Getting that wrong is silent: the snapshot still carries the right rows while
  its cookie belongs to another room's CVR, degrading every first pull to the
  reset path. The package's tests pin both sides of it.

- 9af9947: New package `@thomasfosterau/legation-svelte`: idiomatic Svelte bindings. `setClientRuntime`
  supplies the `ManagedRuntime` carrying the `Client`; the rune hooks
  (`useQuery` / `useConnection` / `useNamedQuery` / `useAggregate` /
  `useAggregateGrouped` / `useMutation` / `useMutationWithAck` /
  `useMutationState` / `useUndo`) are the whole read/write surface, each taking
  its inputs as a thunk so a read re-subscribes when the reactive state it
  touches changes. Extends the framework-bindings coverage (#25) to Svelte.
- bd0fd8b: Boot the bindings without an Effect runtime (#147). `createClient(options)` takes `Client.make`'s options and returns a `ClientHandle` with its own `dispose`; `setClient(handle)` puts it in context and `getClient()` reads it back. `setClient(undefined)`, as on the server, renders every hook from its `initial` seed, and a hook that needs the Client fails with `ClientUnavailable`, so no stand-in runtime is needed during SSR. A runtime the app builds itself still works: `fromRuntime(runtime)`, or `setClientRuntime(runtime)`. The error for a hook used with nothing in context now names `setClient(createClient(…))`.
- a69a914: Add a `related` store: a live join over a subset's declared relationships
  (`Related.observe` bridged to a Svelte `Readable`), replacing the hand-rolled
  `relatedStore` pattern in the Svelte examples. The base and foreign
  collections must already be subscribed — the store reads the mirror.
- 5ced720: Add a rune-based API for Svelte 5 at `@thomasfosterau/legation-svelte/runes`: `useQuery`,
  `useNamedQuery`, `useAggregate`, `useAggregateGrouped`, `useRelated` (with an
  auto-subscribing `subscribe: true` variant) and `useMutation` /
  `useMutationWithAck`. Hooks take their inputs as thunks tracked by `$effect`,
  so a query re-subscribes when its reactive inputs change (e.g. a `$state`
  pagination cursor) — something the store API cannot express — and expose a
  reactive `current` `AsyncResult` with stale-while-revalidate `waiting`
  semantics, matching the engine's reactivity atoms and the React binding.
  Every live hook accepts `{ initial }` to seed a synchronous `Success` before
  the first emission — what SSR renders, and what makes the first client render
  match the server markup. The store API on the package root is unchanged and
  remains Svelte-4 compatible.
- 4b05d55: SvelteKit integration (ADR-0020), on the `@thomasfosterau/legation-svelte/kit` subpath.
  `clientGroupId` reads-or-mints the browser's client-group cookie;
  `loadSnapshot` resolves it and produces the page's SSR snapshot over a
  request-scoped engine inside any Effect-based `load`; `clientRuntime` boots the
  Client over a snapshot-hydrated durable store (`Hydration.hydrateIfEmpty`) and
  yields the runtime `setClientRuntime` consumes.

  `@sveltejs/kit` is an optional peer dependency and appears only as a `Cookies`
  type, so a non-Kit Svelte app pulls nothing.

- 0470e1c: Add a typed query surface over the existing untyped `Subset`/`LocalRow` (purely
  additive — the protocol-level and dynamic surface is unchanged).

  - `Subset.for(collection).make({ where, orderBy, limit, cursor })` builds a
    `TypedSubset<A>`: field names and literal types in `where` (via a
    field-checked `TypedPredicate<A>`) and `orderBy` are checked against the
    collection's row type. It erases to a plain `Subset` at runtime.
  - `ClientEngine.query`/`observe`, `EngineAtoms.liveQuery`, the React `useQuery`
    and the Svelte `query` store now refine their row type to `A` when handed a
    `TypedSubset<A>` (a trust-cast — the read path still never decodes, per
    ADR-0014), so the row type flows through without `row.value as T` casts. Plain
    `Subset` callers are unaffected.
  - `ClientEngine.observe(subset, { select, equals? })` returns a projected
    stream that re-emits only when the projected value changes (reference
    equality by default), so a change to a field the projection ignores no longer
    wakes the observer.
  - Named-query cache/subscription keys (`ClientEngine`'s named subscriptions and
    `EngineAtoms.namedQuery`) now key on `Hash.canonicalJson` rather than
    `JSON.stringify`, so two structurally-equal args objects with different key
    order resolve to the same subscription entry and the same Atom.

- 439f449: Add `Undo`: an optional, additive undo/redo module layered over anything that
  can `mutate(name, args)` — no engine surgery. It follows the **paired-intents**
  design (the `@rocicorp/undo` shape): the caller supplies both directions of a
  change — an `execute` intent and its reversing `undo` intent — and
  `Undo.make(handle)` returns an `UndoManager` whose `run` / `undo` / `redo`
  replay through the handle's ordinary `mutate` pipeline. A `ClientEngine` and a
  `Client` both satisfy the accepted `MutateHandle` shape structurally; because
  their `mutate` methods don't share an error channel, both `MutateHandle` and
  `UndoManager` are generic in that error type, so a failed mutation is still
  observable as whatever the supplied handle fails with. Because undo and redo
  are just mutations, they are optimistic, journaled, rebased, and offline-safe
  like any write; the module only owns the history.

  History is **in-memory and per-client** (one manager per engine, a pair of
  stacks in a `SubscriptionRef`) — it does not survive a reload, though the
  journal still carries any pending undo/redo mutations to the backend. `run`
  clears the redo stack (a new action invalidates redo); `undo` and `redo` are
  no-ops (never errors) when their stack is empty. `group(effect)` coalesces every
  `run` made while `effect` runs into a single step: one `undo` replays each
  member's `undo` in reverse order, one `redo` replays each member's `execute` in
  order. `canUndo` / `canRedo` are one-shot effects; `canUndoChanges` /
  `canRedoChanges` are `SubscriptionRef.changes`-backed streams for bindings.

  The **delete-then-undo** criterion is met by the paired-intents pattern: capture
  the row's pre-delete value from the local view at run time and pass it as the
  undo's re-create args, so an undo restores the row exactly.

  `@thomasfosterau/legation-svelte` gains `useUndo(manager)` — `canUndo` / `canRedo` as runes
  over the manager's change streams, plus `undo` / `redo` handlers. The `todo`
  example wires ⌘Z / Ctrl+Z (Shift for redo) through the manager and documents
  the recipe.

### Patch Changes

- d76b04d: Docs: add the "Coming from TanStack Query / SwiftData / SWR" capability guide
  (`docs/comparisons/coming-from-tanstack-query.md`) and link it from each package README.
- c8d9afc: Breaking: `Client.make` now returns `{ client, engine, store }` (`Client.Made`) instead of the Client alone (#142). The engine and store are the ones the Client runs over, so an app can attach devtools (`Devtools.make(engine, store, …)`) without building a `ClientEngine` by hand. Migrate with `const { client } = yield* Client.make(…)`. `Client.connect` is unchanged: a Client joined to a hosted engine owns neither. The package is 0.x, so this is a minor.
- 8995115: Engine-level reactive window retargeting (#133 item 3): `ClientEngine.
  observeWindow(subset)` returns a `WindowObservation` (`rows` + `retarget`)
  whose `retarget({ limit?, cursor? })` widens or advances the SAME open
  observation's window in place — reusing `LiveView`'s maintained order
  (`LiveView.retarget`, #112) instead of tearing the subscription down and
  rebuilding it from scratch — and keeps the engine's tracked subscription in
  step, so the next `pull` fetches the wider window from the server too.
  `ClientView.observeWindow` exposes it over the `ClientView` seam for an
  engine-backed view (present only there — a `Mirror` has no maintained
  window of its own to retarget). `Subscriptions.acquireWindow` composes the
  usual refcounted subscribe/release with it for callers that want lifecycle
  management alongside retargeting.

  `@thomasfosterau/legation-svelte`'s `useConnection` (`hooks.svelte.ts`) now retargets
  through this seam for the common case (no `include`d edges, an engine-backed
  view): `loadMore`/`reset` widen/shrink the same open observation instead of
  letting `pages` force a resubscribe. A joined read, or a mirror-backed
  connection, falls back to the original resubscribe-per-page behavior,
  unchanged. No public API changes — `useConnection`'s signature and observed
  behavior (growing window, `hasMore`, `reset`) are the same; only the
  underlying re-registration is gone.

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

- c3353dc: Depend on `@thomasfosterau/effect-svelte` `^0.6.0` (was `^0.5.0`).
- 63bc424: Require `@thomasfosterau/effect-svelte` >= 0.3.2, which ships a `svelte` export condition. Consumers no longer need the manual dual-svelte workarounds — vite-plugin-svelte now auto-detects effect-svelte as a Svelte library and shares the app's single copy of svelte. The commerce example drops its `optimizeDeps.exclude` / `ssr.noExternal` for effect-svelte accordingly (verified in a real dev-server browser run: no `lifecycle_outside_component`). Vitest still needs its `server.deps.inline` — that's a vitest node-module externalization concern, independent of the export condition.
- ebcc6aa: Carry the enhanced form submit across the mirror protocol (#536). `Client.beginFormMutation` (and `/kit`'s `enhanceFormMutation`) now works over `Client.connect`: the mirror asks its host to begin the form mutation, and settles or abandons it on the receipt. The host's engine holds the in-flight entry, so its overlay and unpulled tail serve every mirror, and the effect is still released by the pull that covers the form client, not by the action's response. A mirror that disconnects or is swept abandons the entries it held.

  `ClientEngine` gains `beginFormMutationEncoded`, the form submit's counterpart of `mutateEncoded`: the host decodes the args the mirror encoded rather than encoding them again, so a Mutation whose args schema transforms (such as `Schema.NumberFromString`) works over a mirror. When the host's store fails to park an acknowledged entry, the engine now still rebuilds its overlay and pulls, and the failure reaches the caller's `settle` as a `StoreError`.

  Wire format: the begin travels as a `Mutate` naming the reserved mutator `MirrorProtocol.FORM_MUTATION_MUTATOR`, and the new `EndFormMutation` (mirror → host) and `FormMutationBegun` / `FormMutationFailed` / `FormMutationEnded` (host → mirror) messages carry the rest. The form replies name the mirror they answer, since host messages reach every mirror and each numbers its requests from zero. A host that predates this answers the begin as an unknown mutator, and the mirror reports that as a `TransportError` saying the host must be upgraded, instead of waiting for an answer that never comes. No app mutator may use the reserved name.

- d24594e: The rune hooks and the engine runtime context are now built on `@thomasfosterau/effect-svelte` (^0.3.1): `useLiveStream` replaces the hand-rolled `$effect`/fiber plumbing behind every `use*` hook, and `createRuntimeContext` provides the typed context behind `setClientRuntime`/`getClientRuntime`. Hook APIs are unchanged. One semantics refinement: an `initial` seed now starts as a **non-waiting** `Success` (no spinner over server-rendered content) until the first live emission replaces it; re-subscription stale-while-revalidate behavior is unchanged.
- 507ccb1: Every tagged error is now a branded `Schema.TaggedError` rather than a
  `Data.TaggedError`: `StoreError`, `TransportError`, `QueryError` and the rest
  of the engine's errors, the JSON:API adapter's `SyncError` / `NetworkError` /
  `ParseError` / `ApiError` / `ConflictError` / `ResourceBridgeError`, and
  `HostNotReady`. Construction, `_tag`, `message` and `Effect.catchTag` are
  unchanged; each class now carries a schema and a nominal brand, so a
  structurally similar object no longer type-checks as one.
- a01f43b: The public surface is the six concepts (ADR-0022 step 10b). `@thomasfosterau/legation`'s root index shrinks from 43 namespaces to the resource-graph API — `Node`, `Edge`, `Collection`, `Query`, `Aggregate`, `Mutation` (with `Mutator` as a deprecated alias), `Client`, `ClientStore`, `Transport`, `Server`, `Backend`, `MemoryBackend`, `Authorization`, `Predicate`, and the error classes. Everything else — the engine, the mirror seam, plan vocabulary (`Subset`/`Related`), protocol codecs, reactivity plumbing, and server assembly parts — moves to the new `@thomasfosterau/legation/internal` subpath for adapter authors, which the sibling `@thomasfosterau/legation-*` packages now compose from.
- b1be47b: Support SvelteKit 3: the optional `@sveltejs/kit` peer widens from `^2.0.0` to
  `^2.0.0 || ^3.0.0`. `@thomasfosterau/legation-svelte/kit` uses Kit only as the `Cookies` type
  and always sets the client-group cookie's `path` explicitly (default `"/"`), so
  it behaves the same on both majors; none of the APIs Kit 3 removes or moves
  (`$app/paths` `base`/`assets`/`resolveRoute`, `$app/stores`, `$service-worker`,
  `goto` options, the navigation and form type moves) are used. Tested against
  Kit 3.0.1 (the package's dev pin, and the example apps) and Kit 2.69.1 (the
  package suite run with its dev pin moved back to Kit 2).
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
