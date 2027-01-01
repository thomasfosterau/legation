# @thomasfosterau/legation-browser

## 0.22.0

### Patch Changes

- @thomasfosterau/legation@0.22.0

## 0.21.0

### Patch Changes

- @thomasfosterau/legation@0.21.0

## 0.20.0

### Minor Changes

- 303ebb3: `ElectedHost.run` and `runAccounts` take `attachments: { queue, interval }`: the elected tab holds a write until the files it names have uploaded, and moves files put in any tab. `ElectedHost.run` also takes `keepAnonymous`, which its store and its files should share. `Attachment.runRounds` does the same work for an engine you build yourself.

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

### Minor Changes

- f64cf67: Hold several accounts on one device where tabs share an engine. `ElectedHost.runAccounts` elects a hosting tab over `Accounts`, and `ServiceWorkerHost.openAccounts` with `ServiceWorkerHost.start({ accounts })` does it in a worker, which a tab joins with `ServiceWorkerHost.connect`. Either gives the tab one `Client` and a `TabAccounts`: `switchTo({ last })` moves the tab and its host to whoever is signed in now, `list` and `remove` are those of `Accounts`, and `undecided` says when an account that never signed out has to be kept or locked first.

  Each account has a channel of its own and only the active one is served, so a tab left on another account sees none of its rows, and a write from that tab fails rather than being taken as the next user's.

  Nothing changes for `ElectedHost.run`, or for a worker without `accounts`. The channel protocol gains no message: the new requests are host-request kinds (`accounts/list`, `accounts/remove`, `accounts/join`). `EngineHost` gains `serveRequests`, and its `Host` a `releaseAll`.

- 19fdd84: Let a locked account keep its synced rows, encrypted. With `Accounts.open({ lockedKeeps: "everything" })`, an unlocked account can be read offline and its next pull is a patch. The default, `"unsent"`, keeps the unsent work alone. `Account.sealed` entries say whether they hold rows (`hasRows`).

  Emptying a replica over IndexedDB, at a sign-out or an identity change, removes its rows many at a time, and is about five times as fast on a large one.

  Storage addition: an entry of the `accounts` list may hold `restoring`, and a `sealed` one `hasRows`. The rows are under `sealed/{account}/{lock}/replica/` in the shared key prefix. Nothing needs migrating.

- 6bbf1d7: Tell a session that ended from a sign-out, so that an expired session no longer costs a user their offline rows.

  `guardRequests` accepts a function of the request's kind (`"push"`, `"pull"` or `"read"`), so a check can hold pushes and pulls while a session is over and fail server reads, which a query then answers from the replica. `ElectedHost.run`, `ElectedHost.runAccounts` and `ServiceWorkerHost.run` take it as an option. Go on answering the last user from `identity` until someone signs out.

  **Breaking in `@thomasfosterau/legation-auth`** (not published yet): `SignOut.follow` no longer takes a missing session for a sign-out. It keeps the replica, sends nothing until the same user signs in again, and says so in `sessionEnded`. Call the new `signOut` when a person signs out: it resets the replica or locks its account, in this tab and in the others.

- b0c6c14: Encrypt the unsent work a locked account leaves on the device. A lock seals the unsent changes, the local rows and the attachments not yet uploaded with a fresh AES-256-GCM key, and keeps nothing that opens them. `accounts.unlock(method, secret)` brings them back without a connection.

  The new `Unlock` module has the first two methods, `Unlock.recoveryCode` (with `generateRecoveryCode`) and `Unlock.passphrase`, and the `Unlock.Method` interface for an app's own. Set one up with `accounts.addMethod` while the account is active. Any one opens the account and restores the others. **Losing every method loses the unsent work of a locked account.**

  `Accounts.open`, `ElectedHost.runAccounts` and `ServiceWorkerHost.openAccounts` require `unlockWith`: the methods the app offers, or `"none"` to set unsent work aside in plain text. A lock with unsent work and no method, or without `crypto.subtle`, fails with a `SealError` and changes nothing. `sendBeforeSignOut` has a sign-out try to send first. `TabAccounts` gains `methods`, `addMethod`, `removeMethod` and `unlock`.

  Storage addition: an entry of the `accounts` list may hold `methods`, `sealed`, `locking` and `besideOwed`, and sealed records are kept under `sealed/`, in the shared key prefix and in the attachment queue's store. A list written without them is read as it is, so nothing needs migrating. The host-request kinds `accounts/methods`, `accounts/addMethod`, `accounts/removeMethod` and `accounts/unlock` are new.

- 694c9cf: Hold several accounts on one device and move one `Client` between them. `Accounts.open` keeps a replica for each, with its own client id and client group, and `Client.make({ accounts })` runs on the active one. `accounts.switchTo(identity, { last })` says whether the account it leaves is kept, so that switching back needs no pull and its unsent work is pending again, or locked, which sets its unsent work aside and drops the rest. `accounts.signOut` locks, `accounts.list` lists them, and `accounts.remove` is the only thing that deletes an account's unsent work. `IndexedDbClientStore.layerKeyValue` and `layerKeyValueWindow` give `Accounts.open` its storage.

  An app that does not use `Accounts` sees no change. One that does keeps the replica it already has, in place, whether it was kept by `ClientStore.makeKeyValue` or by `IndexedDbClientStore.layerNamespaced`.

  Storage addition: `Accounts` writes its list under `accounts` in the shared key prefix, and each further account under `identity/{fingerprint}/`. The layout version is unchanged, nothing needs migrating, and a version without `Accounts` opens the first replica as before.

  `Client.reset` and `ClientEngine.reset` take an optional `{ last }`, which matters only over several accounts.

- 75ae208: Sync every open account, not only the active one. `Accounts.open({ syncOpen })` takes a connection for each account, with that account's own credentials, and runs an engine for each beside the active one's. An account the server refuses stops alone: `accounts.list` gives it as `sync: "refused"`, `Problems.AccountRefused` is reported, and `accounts.resume` starts it again. Background Sync flushes each of them, and `PushPoke` pulls each. Without `syncOpen` nothing changes.

  `RpcTransport.withHeaders` sends headers, such as a bearer token, with every call of a transport.

- 5fe5633: Unlock an account with a passkey. The browser package's new `Passkey` module has the unlock method `Passkey.passkey`, over WebAuthn's PRF extension. `Passkey.ask()` prompts for one, and an app that signs in with a passkey adds `Passkey.extensions` to that request and reads the answer with `Passkey.fromCredential`, for no second prompt. A passkey whose authenticator cannot do this fails as `Unsupported` when it is set up.

  `Unlock.fromKey` makes a method from any secret that is already a strong key. A method can say it `needsAnother`, and `Accounts.open` reports the new `UnlockMethodAlone` problem when an app offers such a method, a passkey for one, by itself.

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

- 307bd50: What one user leaves on a shared browser no longer reaches the next.

  **Breaking, `legation`:**

  - A `reset` that fails shuts the Client or engine until one succeeds: reads are empty, mutations fail with a `StoreError`, and pushes and pulls wait. Before, it went on with a half-reset replica. Call `reset` again; `SignOut.follow` does so by itself.
  - A mutation made while a reset runs fails with a `StoreError` rather than being journaled for the next user.
  - `HttpCache.ResponseCacheStore` gains `clear` and `watch`, which a custom store must implement.
  - A tab and an engine host of different versions no longer agree on the key of a named query (`MirrorProtocol.namedKey`), so its rows stay empty until both run this version. Reload the tabs when the worker updates.

  **Breaking, `legation-browser`:**

  - `ServiceWorkerHost.run` / `start` require `identity`: who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. The host sends nothing while its replica belongs to someone else.
  - `CacheApiHttpCache.fetchHandler` no longer stores, by default, a response marked `private` or `no-store`, or one to a request with `Authorization` that isn't `public`. Pass `cacheable` to decide for yourself. A response whose entry is removed while the network answers is not stored either.

  **New:**

  - `keepAnonymous: false`, on the store, `Client.make` and the engine, makes a sign-in reset the signed-out replica and quarantine its unsent writes, for browsers strangers share. By default whoever signs in still keeps both.
  - `CacheApiHttpCache.identityScoped(name)` empties a response cache when another user takes over. Pass it as `identityScoped`, which `Client.make` now takes and which may be a list.
  - `identityEpoch` counts a replica's changes of identity, `guardRequests` stops its requests while a check fails, and `transitionTo` says what a reset would do. `UndoManager.clear` forgets the history.

  **Fixed:**

  - `Paced` drops what it had buffered, and `Undo` its history, when another user takes over.
  - A mirror drops the rows nobody in its tab reads any more, and ignores rows only another tab asked for.
  - A row write, or a journal compaction, interrupted by a crash no longer leaves data that a reset misses, and a half-finished reset no longer leaves a pull cookie for rows that are gone.
  - The OPFS SQLite store overwrites deleted rows on disk (`secure_delete`).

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

- b7345c4: Switching users on one device no longer carries anything of the last user over to the next (ADR-0047).

  - **Requests in flight.** A pull or push still running when `client.reset` changes the identity is stopped, its answer is dropped, and it runs again as the new user. Before, a late answer could put the last user's rows into the new user's replica.
  - **Connections.** `ClientTransport` gains an optional `renew`, which the engine calls on every change of identity. `RpcTransport.fromOrigin` and `RoomTransport` re-dial their sockets, which were still authenticated as the last user. **If you wrote a transport that holds an authenticated connection, implement it**, or build the transport with the new `Transport.renewable`. A wrapper around another transport must forward it.
  - **Attachments.** The queue keeps the replica's identity beside its files, and gains `adopt` and `discard`. When someone else signs in, unsent uploads and deletes are set aside until their owner is back, and other files are deleted from the device. Files already stored go to whoever the replica belongs to at the next start. `Client.make({ attachments })` wires this up. **If you build the engine yourself, pass `identityScoped: Attachment.identityScoped(queue)` beside `pushGate`.**
  - **`ElectedHost.run` requires `identity`**: an Effect that reads who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. A tab opened by one user no longer mirrors another user's tab, and a tab left open since before a sign-in no longer hosts: it reports an `ElectedHost.IdentityChanged` problem and needs a reload. The channel name now ends with the identity (`ElectedHost.channelNameFor`).

  The attachment queue's stored records gain an optional `heldFor` field and an `identity` key. Existing records need no migration.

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

- 535a922: Attachment uploads outlive the page. `ServiceWorkerHost.start({ backgroundSync, attachments: { queue, store } })` uploads queued files in the Background Sync flush and pushes the mutations they held, and `BackgroundSync.registerOnPut(queue)` registers the sync tag on each `put`. A flush fails with `UploadsUnfinished` while an upload is still queued, so the browser reschedules it.

  Time offline no longer fails an upload: a `RemoteBlobError` marked `unreachable` (no server answered, as `Attachment.httpRemote` reports a network failure) is retried without counting towards `maxAttempts`. Before, an upload failed for good after five rounds offline, and its mutation was dropped. A queue also picks up what another context's queue over the same local store wrote (`Queue.reload`, run at the start of each round).

- 52e8b27: A prototype `ClientStore` on SQLite in the Origin Private File System (ADR-0042): `./OpfsSqliteWorker` runs the database in a dedicated worker a page spawns, and `./OpfsSqliteClientStore` reaches it over a `MessagePort` from the page or the service worker. It keeps core's key-value layout in one table and commits each pull as one transaction. `@journeyapps/wa-sqlite` is a new optional peer, needed only by these two subpaths. `IndexedDbClientStore` stays the default.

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

## 0.5.1

### Patch Changes

- e2d4eb1: Read a collection's rows in one IndexedDB transaction on a cold start. `AtomicKeyValue` gains an optional `readPrefix(prefix)`: every entry whose key starts with `prefix`, in one read. When a host supplies it, the key-value `ClientStore` reads `listRows`, `pendingMutations` and `unpulled` with one prefix read each, after the index, instead of one read per key. The index still decides which rows and mutations exist, so results are unchanged. `IndexedDbClientStore` implements it with `getAll` over the prefix's key range, so a cold `listRows` of 10 000 rows takes 2 transactions instead of 10 001. The storage layout is unchanged, so no migration is needed.
- Updated dependencies [9b7c31b]
- Updated dependencies [8b50210]
- Updated dependencies [21f4c3c]
- Updated dependencies [69a3299]
- Updated dependencies [e2d4eb1]
- Updated dependencies [17a2ce1]
- Updated dependencies [f6ce341]
- Updated dependencies [c8ed473]
  - @thomasfosterau/legation@0.9.0

## 0.5.0

### Minor Changes

- fe777ea: `withBrowserConnectivity` follows Effect UI's `Query.Connectivity` and `Query.Visibility` when the context provides them, so the engine and Effect UI's query cache agree on when the page is online and visible. The `online` and `visible` options pass a `Query.Signal` directly instead. A signal replaces the navigator's `online`/`offline` events or probe, or the `visibilitychange` listener; without one nothing changes.

  The `effect` peer floor rises to `^4.2.0`, the first release with `effect/ui`.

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

### Patch Changes

- 8051252: `ElectedHost.run` now releases a mirroring tab's channel and heartbeat when the caller's scope closes.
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

## 0.4.0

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
- e671751: The carrier seams' subscriptions are now streams instead of pull-style `{ take }` handles. `MirrorChannel.subscribe`, `BusBroker.subscribe`, `InvalidationBus.subscribe` and `FanoutBroker.pokes` return `Effect<Stream<A>, never, Scope>`: the subscription is still open once the effect completes, so nothing published afterwards is missed however late the stream runs, and it still closes with the scope. The stream is single-use, keeps arrival order, and ends when the scope closes. Buffering is unchanged: the in-process bus, the memory broker and the in-process fan-out broker stay bounded and dropping; the listener-backed carriers stay unbounded. `MirrorChannel.MirrorInbox`, `InvalidationBus.HintSubscription` and `FanoutBroker.TopicPokes` are removed.

  **Migration.**

  - A consumer that looped on `take` runs the stream: replace `const sub = yield* bus.subscribe; yield* Effect.forkScoped(Effect.forever(sub.take.pipe(Effect.flatMap(handle))))` with `const hints = yield* bus.subscribe; yield* Effect.forkScoped(Stream.runForEach(hints, handle))`. The same goes for `channel.subscribe` and `broker.pokes(roomId)`.
  - A custom `BusBroker` or `MirrorChannel` over an event source no longer feeds a queue by hand: build the stream with `Stream.fromEventListener` (or `Stream.callback`) and open it with `MirrorChannel.subscribeNow`, as in `subscribe: MirrorChannel.subscribeNow(Stream.fromEventListener(socket, "message").pipe(Stream.map((event) => event.data)))`. A broker over a `PubSub` returns `Effect.map(PubSub.subscribe(hub), Stream.fromSubscription)`. A custom `FanoutBroker.pokes` returns a stream the same way.

- a212238: A client store that fails to open is now a typed `StoreError` you can recover from, where it was a layer defect.

  **`legation-browser`.** `IndexedDbClientStore.layer` is now `Layer<ClientStore, StoreError, IndexedDb>`, and `layerWindow` and `layerNamespaced` are `Layer<ClientStore, StoreError>`: a database the browser refuses to open (storage unavailable, or quota refused) fails the layer with the `StoreError`. `ElectedHostOptions.dependencies` now takes `Layer<ClientStore | ClientTransport, StoreError>`, and `ElectedHost.run` is `Effect<ElectedHost, StoreError, Scope>`: it fails with the dependencies' error only where there is no `navigator.locks` and the tab hosts at once (an elected tab still logs the failure and keeps mirroring). Migration: where you annotate one of these layers as `Layer<ClientStore>`, add `StoreError` to its error channel, or handle it on the layer: `Layer.catch(() => ClientStore.layerMemory)` to fall back to an in-memory replica, or `Layer.orDie` to keep the old behaviour. Handle (or `Effect.orDie`) the new error channel of `ElectedHost.run`.

  **`legation-jsonapi`.** `JsonApiSyncOptions.store` now takes `Layer<ClientStore, StoreError>`, and `JsonApiSync.layer` is `Layer<ClientEngine, StoreError, HttpClient>`, failing with the error of a `store` that cannot open. Migration: handle the new error channel where you build the layer (`Layer.catch`, or `Layer.orDie` for the old behaviour).

  **`legation-svelte`.** `kit`'s `clientRuntime` accepts a fallible store (`store: Layer<ClientStore, StoreError>`), so `IndexedDbClientStore.layerWindow()` still passes as it is. A store failure the app leaves uncaught is a boot defect, as before; catch it on the layer to recover.

### Patch Changes

- 866eaa2: `BrowserConnectivity.withBrowserConnectivity` listens with `Stream.fromEventListener`. The `visibilitychange` listener is now on while the wrapped transport's `pokes` stream is read, rather than for the whole scope: a return-to-visible before anything reads `pokes` is no longer queued for later, and each reader of `pokes` gets its own poke. `PushPoke.listen` waits for a host on the same `SubscriptionRef` slot as `BackgroundSync.listen`, bounded by `Effect.timeoutOption`; its outcomes are unchanged.
- 6a87c19: Reusable operations are now `Effect.fn` / `Effect.fnUntraced` functions instead of arrows returning `Effect.gen`. Operation-level calls now emit a tracing span named `<package>/<Module>.<op>`: in `@thomasfosterau/legation`, for example `legation/Client.make`, `legation/Client.connect`, `legation/ClientEngine.pushClaimed`, `legation/ClientEngine.applyPull`, `legation/ClientEngine.seed`, `legation/ClientEngine.ensureSubset`, `legation/SyncServer.readPullOnce`, `legation/Server.mutate`, `legation/Mirror.read`, the `legation/Hydration.*`, `legation/Transport.*` and `legation/Paced.*` constructors, and the `legation/BackendContract.rule*` conformance steps; in `@thomasfosterau/legation-browser`, `legation-browser/BackgroundSync.flush` (renamed from `legation.backgroundSync.flush`), `legation-browser/ServiceWorkerHost.start`, `legation-browser/ElectedHost.run` and others; in `@thomasfosterau/legation-jsonapi`, `legation-jsonapi/JsonApiBackend.getRows`, `.sendAtomic`, `.applyAtomic`, `.applyMutations` and the `CollectionLoader` / `JsonApiFacade` handlers; in `@thomasfosterau/legation-alchemy-cloudflare`, `legation-alchemy-cloudflare/Worker.routeSync` and `legation-alchemy-cloudflare/DurableFanoutBroker.make`. Per-row, per-poke and per-change internals (overlay replay, patch apply, live views, the store's journal, the join engine, CVR diffs, fan-out) stay untraced. Types and behaviour are unchanged; a trace that filtered on `legation.backgroundSync.flush` should match the new name.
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

## 0.3.3

### Patch Changes

- ae17206: The IndexedDB store now type-checks against `effect` 4.0.x, the floor of its `^4.0.0` peer: it passed `keys` to `KeyValueStore.make` as an object literal, which only `effect` 4.1's options declare (#691). The store's behaviour is unchanged on both lines.
- a6cb2f0: Doc comments no longer cite issue numbers.
- 7cd6f7f: Doc comments no longer cite tracker issues; each now says what it meant in its own words. No behaviour changes.
- Updated dependencies [a6cb2f0]
- Updated dependencies [7cd6f7f]
- Updated dependencies [cfa9b14]
- Updated dependencies [fc73997]
  - @thomasfosterau/legation@0.6.1

## 0.3.2

### Patch Changes

- Updated dependencies [a7d5a09]
  - @thomasfosterau/legation@0.6.0

## 0.3.1

### Patch Changes

- 1ce8b2b: Effects that must run at a callback edge run on a runtime the adapter owns (#562). Background Sync's listener, the Svelte undo hooks and the devtools panel use a module-level `ManagedRuntime.make(Layer.empty)` in place of the implicit-runtime `Effect.runPromise` / `runFork` / `runSync`, and the room transport's poke socket offers to its queue with `Queue.offerUnsafe`. No behaviour changes.
- 2478811: Name the failures of the promises these packages await. A rejected KV delete, cache purge or forwarded invalidation (`EdgeInvalidation`), a rejected Background Sync registration lookup or registration (`BackgroundSync`) and an unreadable write-request body (`JsonApiFacade`) now carry a module-private tagged error with the rejection as its `cause`, where they were the generic `UnknownError`. Behaviour is unchanged; only the error a log line shows differs.
- Updated dependencies [f1f0092]
- Updated dependencies [515a427]
- Updated dependencies [584ea1c]
- Updated dependencies [87e83f9]
  - @thomasfosterau/legation@0.5.0

## 0.3.0

### Minor Changes

- 20d9793: The Cache API HTTP cache has an entry of its own, `@thomasfosterau/legation-browser/http-cache` (#678): `CacheApiHttpCache` and core's `HttpCache`, reaching nothing of the engine, so a service worker that only caches HTTP no longer bundles the sync engine. `CacheApiHttpCache` alone now bundles to about 3.7 KB gzip over the `effect/Schema` its error classes need, down from about 42 KB (from either entry). `dist/` is emitted one module per source module, so a bundler drops every module an app doesn't reach.

  Breaking, in `CacheApiHttpCache`:

  - `fetchHandler`'s `policy` returns `Option<HttpCachePolicy>` (`Option.none()` bypasses the cache), and `FetchHandlerResult.revalidate` is an `Option` (`Some` when a stale entry was served).
  - The store's `match` answers an `Option` (core's `ResponseCacheStore`).
  - The stored metadata header is decoded with `HttpCache.CachedResponseMeta`'s schema; an entry whose header doesn't decode is a miss. The header's format is unchanged, so existing entries still match.

  New: a policy's `cacheable(response)` decides what is stored (by default `response.ok`), and `CacheApiHttpCache.isPublic(response)` reads `Cache-Control: public`, for routes cached only when the origin marks them public. `fetchHandler` returns the new `FetchHandler` type.

- da04d41: The worker and elected hosts serve SSR hydration (#146).

  - `ServiceWorkerHost.start` / `run` serve the `hydrate` request kind whenever the engine's `ClientStore` is in the context, and take `hydrationWindow`: a worker started over an empty replica holds its first pull until the first tab's snapshot arrives or the window ends.
  - `ElectedHost.run` hands its host the store it builds from `dependencies`, so the elected tab serves the introspection and `hydrate` kinds too, and takes `requests` and `hydrationWindow`, forwarded as `ServiceWorkerHost` forwards them.

- 8a60f29: `ElectedHost.run` returns a Client typed by the `nodes` it is given (#140): `ElectedHost.ElectedHost<Graph>` and `ElectedHostOptions<Graph>` carry the graph, so the tab's `client.query` / `client.observe` type their rows from it. Both type parameters default to an untyped graph.

### Patch Changes

- 9441aa0: The elected host's view forwards `pulledChanges` and `queryRelated` from whichever tier currently serves it, and ticks on every tier switch, so a `Client.observeAnswers` stream over it turns complete once a pull lands (#653).
- e8e3419: Optional option-bag members are forwarded without conditional empty-object spreads (#562); behaviour is unchanged.
- 20d9793: `dist/` is emitted one module per source module rather than as merged chunks, so a bundler drops every module an app doesn't reach (#678). The entries and their exports are unchanged; the other packages keep their bundled `dist/` for now.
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

- 1760b99: `ServiceWorkerHost.start` / `run` serve the introspection request kinds (#136) whenever the engine's `ClientStore` is in the context, so a tab reads the worker's engine with `Introspection.fromMirror(mirror)`, and take `requests`: further host-request handlers to serve, such as `Devtools.hostRequests(engine, store)`.

### Patch Changes

- cec6dba: Internal: the remaining `switch` statements are exhaustive `Match`es (#497), so an input outside a case union now throws instead of silently yielding `undefined`, which no typed or decoded input reaches. The per-row evaluators (`Predicate.evaluate`, `Incremental`, `Aggregate`) keep their `switch` for speed. `Coverage.structuralKey` is now declared as a typed `const`, which shifts its emitted declaration; its type is unchanged.
- Updated dependencies [1760b99]
- Updated dependencies [cec6dba]
  - @thomasfosterau/legation@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [7c93af9]
  - @thomasfosterau/legation@0.2.0

## 0.1.0

### Minor Changes

- d356db4: Flush the journal after the tab has closed (#213, #246). `BrowserConnectivity`
  flushes on reconnect and return-to-visible, but only while a page is open;
  `BackgroundSync` covers the rest by answering a Background Sync `sync` event
  in the service worker.

  - **`BackgroundSync.listen`** installs the worker's `sync` listener. Call it at
    the top level of the worker script: a worker woken for `sync` dispatches the
    event straight after evaluating the script, so the listener holds the event
    open (up to `readyTimeout`) until a host attaches, then flushes. Its
    `identity` option is **required** (see below).
  - **`ServiceWorkerHost.start({ backgroundSync })`** attaches the host's engine
    to the listener for as long as it serves, and registers the tag only when
    the journal cannot drain now: a mutation journaled while the worker is
    offline (`navigator.onLine === false`, or the `offline` option), or a push
    that failed terminally (`syncFailures`). Never on an online write — online,
    Chromium fires a fresh registration's `sync` at once, which would push each
    write on its own and bypass `pushDebounce` and paced compaction.
    `registerOnJournal: false` turns host-side registration off.
  - **`BackgroundSync.register`** is the page-side registration helper. It never
    fails: `"Registered"`, `"Unsupported"` (no `SyncManager` — Safari, Firefox)
    or `"Refused"`, logged at debug level only. Absent Background Sync, the
    journal flushes on the next connectivity signal.
  - **`BackgroundSync.flush`** is the flush itself: `ClientEngine.push`, not a
    replay loop, so exactly-once comes from the backend's ledger and a refused
    write is surfaced as `rejected` rather than discarded. A transport failure
    rejects the event so the browser reschedules it. `"Flushed"` means the push
    completed (possibly with nothing pending).

  Only the library's own tag (`BackgroundSync.defaultTag`, or `tag`) is
  answered. The identity boundary (#212) applies: quarantined entries are
  unreachable from push, and `identity` — the fingerprint of whoever is signed
  in now, as the app resolves it in the worker — is required, so a flush skips
  (`"IdentityChanged"`) whenever the store is not stamped for that identity,
  which catches a tab closed before `Client.reset` ran. An app with no sign-in
  passes `BackgroundSync.identityUnchecked` to opt out explicitly.

  `ServiceWorkerHost`'s docs no longer say Background Sync registration stays
  app code. Periodic Background Sync is still app code, deliberately.

- a94df19: Bound every in-process message hub so a stalled or slow consumer can no longer
  grow a queue without limit (#44). Because pull is the correctness path, each hub
  sheds load under pressure without threatening convergence:

  - **Poke hub** (`Transport.makePokeHub`): now `sliding(1)` per client group with
    replay 1. A poke storm collapses to one queued poke per group — an outstanding
    poke absorbs the rest — and a late/reconnecting subscriber still sees the most
    recent poke.
  - **Invalidation bus** (`InvalidationBus.makeInProcess` and the memory broker):
    now bounded with a `dropping` strategy at a configurable capacity. A dropped
    hint only delays the next pull (ADR-0009); drops are counted in
    `legation_hints_dropped_total`. New `makeInProcessWith` / `layerInProcessWith`
    / `makeMemoryBrokerWith` take a `capacity` option.
  - **Engine change hub** (`ClientEngine`): now bounded `dropping` at a
    configurable capacity (`ClientEngineOptions.changeHubCapacity`, default 1024).
    Each view-change carries a monotonic sequence number; a consumer that sees a
    seq gap collapses it into a full `Rebuild` that subsumes the dropped `Patch`es,
    so the view stays correct under pressure and behaves identically under none.
    Collapses are counted in `legation_change_collapses_total`.
  - **Mirror change hub** (`TabMirror`): now bounded `dropping` at a configurable
    capacity (`TabMirrorOptions.changeHubCapacity`, default 1024). A seq gap makes
    the observer re-read its subset from the mirror's `Ref` (a full refresh,
    lossless because the `Ref` holds the latest rows), counted in
    `legation_mirror_refreshes_total`.

  A `Patch` is never silently dropped: it is only ever shed behind a seq gap that
  forces a `Rebuild` before the view is next read.

- 2ff573c: `BrowserConnectivity.withBrowserConnectivity` now reports connectivity from a
  service worker. A worker has no `window`, so it gets no `online`/`offline`
  events; there the wrapper probes `navigator.onLine` on a timer and emits a
  status change when it flips. When the navigator goes back online, `statusChanges`
  emits `connected` once, even if the transport still reports `disconnected`, so
  the sync loop's push and pull run at once for a worker-hosted engine instead of
  waiting on the push retry backoff (#328). `status` still reads the worse of the
  two signals. Where a `window` exists the `online`/`offline` listeners are
  unchanged, but the reconnect edge applies there too: an `online` event emits
  `connected` once whatever the transport reports. `statusChanges` is therefore
  an edge trigger for the sync loop, not a mirror of `status`; a connection label
  should read `status`.

  The new optional `pollInterval` option sets the probe interval (default
  `"5 seconds"`); it bounds how long a reconnect takes to reach the sync loop.

  Auto-push still does not consult connectivity status: a push attempted while
  the status is `disconnected` goes out anyway, because `navigator.onLine` can be
  wrong and a failed push already backs off. This is documented on the module.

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

- 19eb4b0: Bump the pinned Effect version from `4.0.0-beta.65` to `4.0.0-beta.75` across all packages.

  `@thomasfosterau/legation-browser` now builds its IndexedDB cache store on
  `@effect/platform-browser` (`BrowserKeyValueStore.layerIndexedDb` + core's
  `KeyValueStoreAdapter`) instead of a hand-rolled IndexedDB wrapper.
  `@effect/platform-browser` is a new peer dependency of the browser package, and
  `IndexedDbCacheStore.make` is now a scoped resource (requires `Scope`); the
  `storeName` option was removed (the underlying object store is managed by
  platform-browser).

- 38c3147: Effect-idiomatic API refactor:

  - Protocol messages (`ClientMessage`, `ServerMessage`, `PushResult`, `WireKeyFilter`), cache
    events (`CacheEvent`), and outbox events (`OutboxEvent`) are now `Data.TaggedEnum`s with
    generated constructors, `$is` guards, and exhaustive `$match` matchers
    (e.g. `Protocol.ClientMessage.Subscribe({...})`). The types are structurally unchanged, so
    existing object-literal construction still compiles.
  - `SyncCacheDefaults` `Context.Reference` for ambient cache timing defaults
    (staleTime / timeToLive / staleWhileRevalidate).
  - The cache's in-flight dedupe map uses `MutableHashMap`; background stale-while-revalidate
    refresh failures are now logged instead of silently swallowed.
  - The WebSocket transports validate incoming frames with `ProtocolSchema` codecs instead of
    unchecked `JSON.parse` casts, and bridge socket events into Effect without `Effect.runFork`
    inside callbacks.
  - All tests use `@effect/vitest` (`it.effect` / `it.live` / `it.layer`, `TestClock`).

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

- 2003cd6: Built-in multi-tab leader election for the no-service-worker degraded
  topology (#119): `@thomasfosterau/legation-browser`'s `ElectedHost.run` wraps
  `navigator.locks` (held for the tab's whole lifetime, no voluntary
  step-down) around `ServiceWorkerHost.run`'s main-thread host composition —
  `ClientEngine` + durable store + transports + `BroadcastMirrorChannel`
  serving while elected, a `Client.connect` mirror over the same channel
  while not. It hands back one `Client` that keeps working unchanged across
  the mirror→host promotion (a switching `ClientView` swaps the underlying
  tier, replaying explicit subscriptions and re-hydrating live
  `observe`/`related` streams) and a `role: Stream<"host" | "mirror">` for
  devtools/debug UI. A promoted tab boots against the SAME durable store —
  same journal, rows, and cookie — so the CVR conversation resumes rather
  than restarting. Environments without `navigator.locks` get a documented
  fallback (becomes host immediately), not a polyfill.

  `@thomasfosterau/legation`'s `Mirror` now fails any request still in flight when
  the host it was talking to is gone — either because the mirror's own scope
  closed, or because a second `HostReady` announces the host restarted — with
  a clear `TransportError` instead of leaving the caller's `mutate` /
  `mutateWithAck` / server-fallthrough `read` call hanging forever. A
  mutation already journaled by the old host before it died is never lost:
  it's durable in the shared store and the next host's sync loop picks it up
  regardless of what this caller was told.

- c105fbf: Drive HTTP-cache invalidation from collection changes (#49).

  - **`PullCompleted` enrichment** (`@thomasfosterau/legation`): the `PullCompleted`
    `EngineEvent` now carries `collections` — the distinct collections the pulled
    patch touched (a `Clear` stands for every collection the client currently
    holds, since it resets the whole view). The field is always present. This lets
    a collection-scoped reaction fire even on a client with an empty journal (the
    common case, where a pull emits a `Patch` change and no `ViewRebuilt`).

  - **`HttpCacheInvalidation`** (`@thomasfosterau/legation-browser`): `invalidateOnChanges` forks
    a scoped fibre that evicts every cached response tagged for a changed
    collection via the store's `invalidateTags`; a store error is logged and
    swallowed, never fatal. `collectionChanges` derives the change feed from an
    engine's `engineEvents` (mapping `PullCompleted.collections` and scoped
    `ViewRebuilt.collections`, dropping empties). Wire it in a service worker by
    forking `invalidateOnChanges` alongside `ServiceWorkerHost.run` (recipe in the
    host's doc comment).

  The tag convention is `collection:{name}` (the default `tagFor`): a response
  tagged `collection:todos` is evicted whenever `todos` changes. This is a
  collection-level granularity ceiling — every response tagged for a changed
  collection is evicted; a per-row `collection:{name}:{id}` convention could
  follow once patch-op row ids are plumbed through to the change feed (not
  implemented here).

- e1a028a: Per-row HTTP-cache tags (#207): row-granular cache invalidation, closing the
  collection-level ceiling noted in `.changeset/http-cache-invalidation.md`.

  - **Change feed carries row ids** (`@thomasfosterau/legation`): the `PullCompleted`
    `EngineEvent` now also carries `rows` — the `(collection, id)` pairs the
    pulled patch's `Put`/`Del` ops touched (a `Clear` contributes to
    `collections` only, since it has no finite row list). Always present,
    possibly empty.

  - **Fine tag convention** (`@thomasfosterau/legation-browser`): `HttpCacheInvalidation` gains
    `defaultFineTagFor` — `collection:{name}:{id}`, one level finer than the
    existing `collection:{name}` (`defaultTagFor`). `collectionChanges` now
    yields `Touched` (`{ collections, rows }`) and `invalidateOnChanges` evicts
    the union of both tag sets on every change. The coarse eviction is kept
    deliberately even though every touched row's collection is already implied:
    an aggregate document can be staled by a row it does not yet contain, which
    has no fine tag to match.

  - **Response tagging + budget** (`@thomasfosterau/legation-browser`): `tagsFor(collection,
    rowIds)` builds a response's tags — coarse plus one fine tag per row, up to
    `FINE_TAG_ROW_BUDGET` (43, derived in a comment against the real ceiling on
    the `x-legation-cache-meta` header these tags ride on). Beyond the budget, a
    response is tagged coarse-only with `budgetExceeded: true` on the result.
    `tagsForObserved` pairs the same computation with a logged warning and the
    new `legation_cache_tag_budget_exceeded_total` counter
    (`Telemetry.cacheTagBudgetExceededTotal`), so the fallback is observable
    rather than silent.

  Both granularities share one tag spelling across the client-side
  invalidation path and response tagging, so the edge/KV invalidation sink
  (#206) can reuse it unchanged.

- Scope the durable replica to a resolved identity (#212), closing the gap where
  adopting legation would make a multi-tenant app on a shared device _less_ safe
  than what it replaced. The invariant, now in `CONTEXT.md` beside the HTTP-cache
  section: **a durable replica belongs to exactly one resolved identity, and an
  identity change is a reset, not a rebase.**

  Identity is resolved server-side per pull, which is what makes the auth filter
  trustworthy — but the replica the authorised rows land in outlives the session
  that authorised them. A signs out, B signs in, and B's Client boots onto A's
  rows because they are the freshest thing on the device and nothing recorded
  which identity authorised them. A's unpushed journal made it worse: durable,
  causally ordered, and about to go out under B's cookies.

  - **`Identity` (`@thomasfosterau/legation`, new)**: `Fingerprint`, the opaque
    app-supplied token a replica is stamped with — a session-subject hash, **never
    PII and never a credential**, as the type's own docs say. `anonymous` is the
    signed-out principal; `unstamped` is a replica that has never been scoped, and
    equals nothing. `transitionOf` is the whole rule, in one place so boot and
    runtime cannot disagree: `Unchanged`, `Upgrade` (anonymous → signed in, the
    one benign transition), or `Reset`.

  - **`ClientStore` identity boundary**: a new `identity` option stamps the
    fingerprint and compares it on open. A mismatch quarantines the unpushed
    journal under the **superseded** fingerprint, then drops confirmed rows and
    the pull cookie. New surface: `getIdentity` / `setIdentity`,
    `quarantinePending` / `quarantinedMutations` / `quarantines` /
    `releaseQuarantine` / `discardQuarantine`, and `clearCookie`. A boundary that
    cannot be established **seals** the store — every operation fails loudly,
    nothing is served, nothing is destroyed, and the next open retries — rather
    than reporting a boundary that isn't there.

  - **Quarantine is its own keyspace**, which is the security property rather than
    an implementation detail: `pendingMutations` reads the journal and `push`
    reads `pendingMutations`, so a quarantined entry is structurally unreachable
    from any push path — a background flush included — under any identity but the
    one it is keyed by. Mutation ids are preserved rather than renumbered, so an
    entry that was in flight at reset is at worst acknowledged and skipped by the
    backend's exactly-once ledger, never applied twice. Only
    `discardQuarantine` destroys one: no reset and no boot does.

  - **`Client.reset(fingerprint)`** applies the same rule at runtime, dropping the
    Client's window ledger along with the rows so coverage cannot answer the new
    principal from the old replica. `Client.make` takes an `identity` and adopts
    it before the sync loop starts. `identity`, `quarantines`,
    `quarantinedMutations` and `discardQuarantine` round out the surface; a
    Client built with `connect` says the host owns the replica rather than faking
    a reset.

  - **The sync client id is scoped to the principal** while the boundary is on
    (derived from the configured `clientId` plus the fingerprint). Mutation ids
    are a per-client sequence the backend requires to be contiguous, so a second
    principal continuing the first's numbering would push a gap and restarting it
    would collide with ids already applied; scoping gives each principal its own
    sequence, and gives a returning one back exactly the sequence they left.

  - **`IndexedDbClientStore` (`@thomasfosterau/legation-browser`)** takes an `identity`, and
    `layerNamespaced` offers the per-identity replica as the alternative to
    resetting — namespace for a device with a few regular users who switch back
    and forth, reset where sign-ins are one-off or unbounded.

  Opt-in: with no `identity` configured, nothing is stamped, nothing is compared,
  and behaviour is unchanged. Turning it on resets an unstamped replica once,
  which is the safe direction — an unstamped replica is exactly the state this
  boundary exists to distrust.

- a3b2ee4: The JSON:API façade (ADR-0029, issue #166): a fetch handler that answers a
  covered JSON:API `GET` from the replica and stays out of the way otherwise.

  - `JsonApiFacade.fetchHandler({ nodes, api, view, coverageOf, cookie?, resources?, baseUrl?, prefix?, online? })`
    in `@thomasfosterau/legation-jsonapi` builds the façade from the app's `HttpApi`
    (`Convention.reflectResources` gives the `list` / `getOne` routes it
    recognises; those whose type is no node are left to the server), the
    node graph, the replica's view and a coverage source. It presumes the
    api's read endpoints are declared with the graph's codec
    (`JsonApiQuery.querySchema` / `singleRowSchema`) and served by the
    derived handlers, which is what lets a parse failure be answered locally.
    `matches(request)` says whether a request is its business — a `GET` whose
    `Accept` names `application/vnd.api+json` on a reflected route under
    `baseUrl` — and `handle(request)` answers: a covered request gets `200`
    with the document the one writer produces (byte-equal in content to the
    derived REST handler's for the same declarations, the optimistic overlay
    visible as `Client.query` sees it), `Cache-Control: no-store` and
    `x-legation-served-at` set to the replica's CVR cookie (the store's,
    empty until the first pull); a URL the grammar rejects gets the codec's
    `400` document (`RestHandlers.queryErrorDocument`), except an `include`
    the graph does not declare, which the server rules on; an uncovered
    request while offline gets the `503` `offline` error document of
    ADR-0029 §4 (`handler.offline`, with the cookie, also for a forward that
    rejected at the transport). Everything else is `undefined` for the caller
    to forward unchanged: a non-candidate, an uncovered request while online,
    a collection no bound resource declares, and a single-resource request
    whose row the replica does not hold (the 404 is the endpoint's own).
    Coverage is every read `ReplicaDocuments.toCover` names, each judged by
    `coverageOf` — `client.coverageOf`, or the host's registrations below.
    The module lives in `@thomasfosterau/legation-jsonapi` by ADR-0006: it needs this
    package's codec, writer and route reflection plus the standard
    `Request` / `Response` globals, and `navigator.onLine` is an option with a
    guarded default, so `@thomasfosterau/legation-browser` stays free of effect-jsonapi.
  - `EngineHost.run` returns a `Host` whose `registrations` lists what the
    host holds on its mirrors' behalf — root windows, relational registrations
    with their edge selects, both halves of a `SubscribeUrl` with its canonical
    URL while a party holds it by URL — as `Coverage.Subscription`s: the
    ledger a façade's coverage check scans in a worker, where no `Client`'s
    own ledger sees the tabs' pins. A registration is listed once its engine
    registration exists (a relational one once its reconcile loop has
    started; one naming an edge the registry does not declare registers
    nothing) and dropped when the last mirror releases it or is swept.
    `Coverage.verdictOf` and
    `Coverage.coverageOf(nodes, subscriptions)` give the same `Verdict` as
    `Client.coverageOf` over any such ledger; `Client` uses the former.
  - `ServiceWorkerHost.start` serves exactly as `run` does and returns the
    `Host` — the engine and its registrations — for the worker to build the
    façade from; `run` is `start` then serve forever.
  - The commerce worker composes façade, then its unchanged HTTP cache, then
    the network (`examples/commerce/src/service-worker.ts`,
    `src/lib/facade.ts`, `src/lib/host.ts`); the api's shape moves to
    `server/api.ts` so the worker reflects the routes the server serves; and
    the replica test runs the façade over the same seed: every URL the
    shell's pins cover is answered with the served document's bytes, and the
    rest go to the network. `Convention.segmentsOf` and `Convention.isParam`
    are exported.

- 3538a81: Depend on the engine core under its new name, `@thomasfosterau/legation` (formerly `@thomasfosterau/legation-effect`), and its engine seams at `@thomasfosterau/legation/internal`. Install `@thomasfosterau/legation` alongside these packages and import the core from it.
- 501b12c: The mirror seam sheds its browser-tab coupling: the party served by
  `EngineHost` is any client context — a browser tab, an Electron window,
  an extension, a CLI instance — so the vocabulary now says what the
  contract means. `TabMirror` is `Mirror` (module, namespace, and type),
  `tabId` is `mirrorId` (wire field included), `TabMessage` is
  `MirrorMessage` (`decodeTabMessage` → `decodeMirrorMessage`), the host's
  liveness option `tabTimeout` is `mirrorTimeout`, and
  `MirrorChannel.makeLoopbackPair` returns `{ host, mirror }`. Clean
  break, no aliases; `@thomasfosterau/legation-browser` re-exports the new names.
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
- cf0b26c: The mirror seam moves to core, where ADR-0006's dependency rule places it:
  `MirrorProtocol`, the `MirrorChannel` interface + loopback pair,
  `EngineHost`, and `TabMirror` are exported from `@thomasfosterau/legation` — none
  of them needs a browser global, so Electron windows, extensions, and CLI
  processes can host or consume mirrors without `@thomasfosterau/legation-browser`. The
  browser package keeps what is actually browser-coupled — the new
  `BroadcastMirrorChannel.make(name)` binding (formerly
  `MirrorChannel.makeBroadcastChannel`) and `ServiceWorkerHost` — and
  re-exports the moved modules for compatibility.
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

- 06405ed: A covered read is answered from the replica only once the windows its rows link to have been pulled (#426). A window is pulled once a pull that started after it was held has applied, or once an already-pulled window covers it. Each window is marked on its own, so a new edge window does not reset the windows already pulled. A read needs the edge windows its root rows link to, and an unpulled window of a sibling key does not uncover a read that links only to other keys. A relational registration whose root is pulled but whose edge windows are not yet held covers nothing. Before its windows are pulled, `Client.query` falls through to the server (offline, it answers locally, as for any uncovered read), and the JSON:API façade forwards the request online and answers `503` offline.

  The pull state is recomputed, not persisted: after a restart each window starts unpulled until a pull lands. `ClientEngine` gains a read-only `pullCounts`; `ClientView.pulled(key)` answers with a per-window summary (`Coverage.Pulled`); `Coverage` gains `pulledFor` and `windowKey`; the mirror protocol gains a host message, `PulledRegistrations`, which an older mirror ignores (it is an addition, and replaces no message). A host now pulls promptly after a plain subscribe, as it already did for named queries.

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

- c189ae7: Add a runtime-specific adapter package:

  - `@thomasfosterau/legation-browser` — WebSocket client transport (`ClientTransport` over the browser `WebSocket` global) and IndexedDB-backed `CacheStore` persistence for offline-first apps.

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

- 9a6426b: Sync-loop scheduling (#33). `ClientEngine` grows a configurable scheduler on
  `runSync`, driven by `Effect.Schedule` and the existing `statusChanges` seam:

  - `syncLoop.pushDebounce` auto-pushes after `mutate`/`mutateEncoded`, debounced
    so a burst of mutations coalesces into a single push.
  - `syncLoop.pullInterval` pulls periodically as the correctness backstop, so a
    client converges over pull alone even without pokes.
  - The baseline triggers (pull on poke, push+pull on reconnect) are retained,
    and every scheduling fibre is scoped — interrupted when the engine scope
    closes.

  `@thomasfosterau/legation-browser` adds `BrowserConnectivity.withBrowserConnectivity`, which
  layers `navigator.onLine` + `online`/`offline` + `visibilitychange` onto any
  `ClientTransport` so `statusChanges` becomes truthful for carriers (like the RPC
  transport) that otherwise report themselves permanently connected, and a
  return-to-visible surfaces a poke.

  `@thomasfosterau/legation-jsonapi` `JsonApiSync` now configures the core loop (`pullInterval`,
  `pushDebounce` options, 5-second default interval) instead of running its own
  `Effect.forever` poll; `JsonApiSync.start` just runs `runSync`.

- e34bc24: Connection-status realism at the transport seam: `Transport.withInferredStatus`
  derives real connectivity from observed push/pull behaviour ("connecting"
  until the first call settles, "connected" on success, "disconnected" on a
  `TransportError`) — wrapping the default RPC carrier, which reports itself
  permanently "connected". `Transport.withFallback(primary, fallback)` layers a
  fallback carrier (e.g. plain HTTP under WebSockets) with a sideline cooldown
  (`restoreAfter`, default 30s), an optional per-call primary time budget
  (`primaryTimeout` — a hanging primary is interrupted, sidelined, and the call
  falls to the fallback instead of stalling sync), merged pokes that survive a
  failing primary poke stream, inferred status ("connected" while either
  carrier serves), and version rejections propagating without falling back.
  `BrowserConnectivity.withBrowserConnectivity` now combines `navigator.onLine`
  with the wrapped transport's own status (worst of the two wins) instead of
  replacing it.
- 1b8b120: URL-keyed subscriptions over the mirror channel (ADR-0029 section 2, issue #159).

  - `Client.subscribe` / `Client.unsubscribe` accept a JSON:API URL as well as a `Query.Read`. A Client built with the new `urls` option (`Client.UrlReads`: `parse(url)` and `canonical(read)`) parses the URL, plans the read and canonicalises it, so `subscribe(url)` and `subscribe(read)` of one query — and any non-canonical spelling of the URL (parameter order, a repeated `include` key, an API prefix, a `fields[]` projection) — share one ledger entry keyed by the canonical URL beside the subset hash. A URL the bridge refuses (an unknown collection, an unparsable filter, an undeclared edge) fails with a `QueryError` naming the offending parameter and registers nothing; a Client built without `urls` fails a URL call with a `QueryError`, never a defect. `Client.subscriptions` lists the canonical URLs of the explicit pins for devtools, and `Client.coverageOf` names the covering subscription's canonical URL (`Verdict.url`) while a pin holds it. `Client.make`, `Client.connect` and `Client.fromView` take `urls`; `@thomasfosterau/legation` itself does not know the URL grammar (ADR-0006), so `@thomasfosterau/legation-jsonapi` builds the seam from the node graph: `JsonApiQuery.urlReads(nodes)`.
  - An explicit pin now registers its edge windows. `Client.subscribe(read)` with `include` holds the foreign windows the read's edges select — `ClientView.pinEdges`, a new member of the view: `Related.trackEdges` (the relational read's reconcile loop without its join) over an owned engine, the relational registration with the host over a connected one — until the last pin releases, and records the edge selects on the ledger entry, so a read with `include` is covered by a pin that declared the edge (ADR-0029 rule 4). The commerce shell's `myCartItems` pin (`include: { variant: true }`) now syncs its edge window. Release stays symmetric with the pin count; the ledger update and the registration it decides are one critical section.
  - A relational registration no longer waits on the network: `Related.relatedWith` (behind `observe` with `include`, `related` and now pins) runs its pulls in the background, one at a time with one queued, so a stalled transport delays rows and never blocks the caller; a failed pull only delays rows (an offline `Client.make` no longer dies).
  - Engine subscriptions are counted where two registrations can hold one window: `ClientView.fromEngine` and `EngineHost` register through `Subscriptions.counted(engine)` — idempotent, so a tab hosting for others (`ElectedHost`) counts once for both fronts — and a relational read's own root subscription ending beside an explicit pin, or one relational read's foreign window beside another's, no longer drops the window from the engine's set-based subscription list.
  - The mirror protocol gains `SubscribeUrl` / `UnsubscribeUrl` (`{ mirrorId, url }`): a page with no `Client` posts them on the channel, and an `EngineHost` built with `nodes` and `urls` parses, plans and registers the URL's root and edge windows under that `mirrorId` — a thin adapter over the existing `Subscribe` and `SubscribeRelated`, refcounted and swept like any mirror's registrations. `EngineHost`'s `registry` defaults to `nodes.collections`. `ServiceWorkerHost.run` and `ElectedHost.run` forward `nodes` / `urls`; `ElectedHost`'s Client takes `urls` too.
  - `Query.tryPlan(nodes, read)` is `Query.plan` with its `QueryError` as a typed failure.

- cf48723: Web Push as a poke carrier, to converge a client with no open tab (#214). `PushPoke.sink` (on `@thomasfosterau/legation/internal`) is an `InvalidationSink` that sends a contentless marker, `PushPoke.payload`, to the push subscriptions the app's registry names for a change, through the app's own sender: the library holds no credential and stores no subscription. The coalescing window and the per-target budget are required options with no default. In `@thomasfosterau/legation-browser`, `PushPoke.listen` is the worker's `push` listener: the library's push registers the Background Sync tag by default, or pulls with `action: "pull"`, only when the replica is stamped for whoever is signed in now, and every other push is left to the app's own handler. `ServiceWorkerHost.start` takes it as `pushPoke`.

### Patch Changes

- ef59fa7: A durable pull now writes once, and an interrupted pull is never recorded. The
  key-value seam gains an optional `AtomicKeyValue` service on
  `@thomasfosterau/legation/internal`: an all-or-nothing `apply` over
  `set` and `remove` operations. When a host supplies it, `ClientStore` commits a
  pull's rows, cookie, journal trim and unpulled-tail release as one batch, with
  no release record, and a push acknowledgement's park and trim as one batch. A
  store without the service keeps the release-record path from #387, unchanged,
  and an open still finishes a leftover record either way.

  `@thomasfosterau/legation-browser` supplies the service over IndexedDB: one
  `readwrite` transaction on the database and object store the platform
  `KeyValueStore` already uses, so existing databases need no migration. The
  database is opened without a version, so one a later version created still
  opens; the browser store's `KeyValueStore` opens it the same way, in place of
  the platform's, which pins version 1 and fails on a newer database.

  If another connection upgrades that database, or deletes it, the store's
  connections close, since they would otherwise block the change. From then on
  every call fails with "the IndexedDB database was upgraded by another
  connection; reload to continue", and the store does not reopen itself. A
  database without the `entries` store fails its calls with a message that names
  that store, and a sealed store's message now carries the reason from its cause.

- 309f682: Background Sync's flush can now pull between chunks when the journal is larger than half the unpulled bound (see the `@thomasfosterau/legation` changeset). A flush whose pull between chunks fails now rejects its `sync` event with a transport error instead of reporting `Flushed`, so the browser reschedules it and the journal waits for the next flush.
- 4c59860: Add `observeChanges(subset, options?)`: a public row-level change feed
  (`RowChange`, #115) on `ClientEngine`, `ClientView`, and `Mirror` alike
  (ADR-0021), for keyed-list bindings, side-effect subscriptions, and delta
  pipelines that today have to diff `observe()`'s pages by hand. Batched per
  view-step:

  - `enter`/`exit` are anchored to the subset's windowed result — a predicate
    or limit-boundary crossing (an insert pushing the last visible row out, a
    delete pulling the next one in) produces the pair a consumer diffing two
    pages would derive; `update` marks a same-membership value change.
  - A `Rebuild` (the optimistic overlay shifted) or a seq-gap collapse (a
    bounded change hub dropped one or more changes) emits a `reset` marker
    followed by fresh `enter`s for the current window, rather than a diff
    against unknown prior state.
  - `{ includeInitial: true }` emits the current window as `enter`s in the
    first batch, with the same subscribe-before-snapshot guard `observe`
    already uses (#84) — a late subscriber sees exactly one batch, no gap or
    duplicate row.

  `ClientEngine` derives batches from the same incrementally-maintained
  `LiveView` window `observe` already keeps (surfaced, not recomputed);
  `Mirror` — which has no local `LiveView` — diffs the whole-page updates its
  host already broadcasts, so both hosts emit identical batches for identical
  page transitions. `@thomasfosterau/legation-browser`'s `ElectedHost` switches an observer
  onto whichever `ClientView` (mirror or owned engine) is currently active, so
  `observeChanges` works unchanged across a leader-election transition too.

  A confirmed-row pull and a plain local mutation (#109's delta-maintained
  overlay tracks a mutator's local handler directly and publishes exactly what
  it did) both diff precisely; `Rebuild` is reserved for cases the overlay
  genuinely can't diff — a pull racing a still-pending mutation, an unknown
  mutator, a reset (`Clear`) patch — or a seq-gap collapse.

  Move events are not yet part of the contract: `LiveView` rows carry a stable
  position (#112) at runtime, but a row repositioned by a neighbor's
  insert/delete without its own value changing isn't distinguished from
  "unchanged" here — a consumer that needs order re-derives it from a paired
  `observe()` or the position of `enter`s within a batch, pending that
  follow-up. See `docs/observing-row-changes.md` for the framework-binding
  guide (a Svelte 5 keyed-list example) and the `runOnChanges`-style
  side-effect pattern.

- 62dcb1c: `Hydration.dehydrate` now reads the store as one state. It used to read the
  confirmed rows, the cookie, the journal and the unpulled tail in four separate
  calls, so a pull or a push acknowledgement that landed between them could leave
  a snapshot whose rows lacked an acknowledged mutation's effect, while that
  mutation sat in neither the journal nor the tail. `ClientStore` gains an
  optional `snapshot` member that reads all four together: under the store's lock
  for the memory and key-value stores, and in one read transaction on IndexedDB.
  `dehydrate` uses it when the store offers it and reads member by member
  otherwise, so a third-party store behaves as before.

  The `AtomicKeyValue` seam on `@thomasfosterau/legation/internal` gains an
  optional `readAll`, which the browser's IndexedDB binding supplies as one
  `readonly` transaction over the entries store. A key-value store with that seam
  decodes its snapshot from that single read.

- ae18cb3: Add a one-sentence doc comment to every exported declaration that had none, so editor hovers on the published `.d.ts` say what each export is for. This covers the root `@thomasfosterau/legation` surface (`Backend`, `Server`, `ClientStore`, the `Predicate` and `Aggregate` constructors, …), its `/internal` seams, and the options and config interfaces of the other packages. The `@thomasfosterau/legation` module header now counts seven concepts (Hydration joined ADR-0022's six). Documentation only; no API or behaviour changes.
- e818dc4: Server-side cache eviction from committed writes (#206). `InvalidationSink` (on `@thomasfosterau/legation/internal`) subscribes a sink to the `InvalidationBus` and passes it the collections and rows each hint batch touched, on a fibre of its own, so an eviction can neither fail nor delay the write. `EdgeInvalidation` in `@thomasfosterau/legation-alchemy-cloudflare` provides the sinks: KV deletes of `{collection}:{id}`, Workers cache purges by tag, and `forward` / `receive` to carry an invalidation from the API Worker to the front-door Worker that holds the cache over a service binding's RPC method. Failures, including a purge that resolves `{ success: false }`, are logged. The `collection:{name}` / `collection:{name}:{id}` tag spelling moves to `HttpCache` (`tagFor`, `fineTagFor`, `evictionTags`) in the core; `HttpCacheInvalidation.defaultTagFor`, `defaultFineTagFor` and `Touched` in `@thomasfosterau/legation-browser` now refer to it, unchanged.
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

- a874acb: Bump the pinned Effect version from `4.0.0-beta.75` to `4.0.0-beta.83` across all
  packages (no engine API changes; build, typecheck, and the full test suite pass
  unchanged).

  The version is now centralised in a root **Bun catalog**
  (`package.json` → `workspaces.catalog`): every package's `devDependencies`
  reference `effect`/`@effect/platform-*`/`@effect/vitest` as `catalog:`, while the
  published `peerDependencies` keep the concrete `4.0.0-beta.83` string. The
  Every example is a workspace member so they share the same `effect` version
  as the engine instead of pinning its own.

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

- 604ffd3: The IndexedDB-backed `KeyValueStore` implements `keys`, which `KeyValueStore.make` requires from Effect 4.1. On Effect 4.0 the member is unused.
- f829146: Rewrite the `@thomasfosterau/legation` and `@thomasfosterau/legation-browser` READMEs against the current API. The stubs are replaced by install, usage and API sections with examples that compile against the published entry points: the root `Node`, `Query`, `Mutation`, `Client` and `Server` surface and the browser host, store, cache and Background Sync modules. The `@thomasfosterau/legation` package description now names the ADR-0022 surface instead of the v1 vocabulary. Documentation only; no API or behaviour changes.
- 507ccb1: Every tagged error is now a branded `Schema.TaggedError` rather than a
  `Data.TaggedError`: `StoreError`, `TransportError`, `QueryError` and the rest
  of the engine's errors, the JSON:API adapter's `SyncError` / `NetworkError` /
  `ParseError` / `ApiError` / `ConflictError` / `ResourceBridgeError`, and
  `HostNotReady`. Construction, `_tag`, `message` and `Effect.catchTag` are
  unchanged; each class now carries a schema and a nominal brand, so a
  structurally similar object no longer type-checks as one.
- a01f43b: The public surface is the six concepts (ADR-0022 step 10b). `@thomasfosterau/legation`'s root index shrinks from 43 namespaces to the resource-graph API — `Node`, `Edge`, `Collection`, `Query`, `Aggregate`, `Mutation` (with `Mutator` as a deprecated alias), `Client`, `ClientStore`, `Transport`, `Server`, `Backend`, `MemoryBackend`, `Authorization`, `Predicate`, and the error classes. Everything else — the engine, the mirror seam, plan vocabulary (`Subset`/`Related`), protocol codecs, reactivity plumbing, and server assembly parts — moves to the new `@thomasfosterau/legation/internal` subpath for adapter authors, which the sibling `@thomasfosterau/legation-*` packages now compose from.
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
