# @thomasfosterau/legation

## 0.22.0

No changes in this release.

## 0.21.0

No changes in this release.

## 0.20.0

### Minor Changes

- 3a2f81b: `Attachment.makeQueue` takes `identity`, the user its context works for. A file put before the host has changed over to that user is now set aside for them. Before, it was filed under the last user: the write that named it was held with no end, and the file could be uploaded in the last user's next session. Give `identity` to any queue a page puts files in where users can change.
- 303ebb3: `ElectedHost.run` and `runAccounts` take `attachments: { queue, interval }`: the elected tab holds a write until the files it names have uploaded, and moves files put in any tab. `ElectedHost.run` also takes `keepAnonymous`, which its store and its files should share. `Attachment.runRounds` does the same work for an engine you build yourself.

### Patch Changes

- db19925: Bundlers now drop the parts of the library an app doesn't use: the calls each module makes while loading are marked pure.

## 0.19.0

### Minor Changes

- be9ed13: `legation-jsonapi` now peers `@thomasfosterau/effect-jsonapi` `^0.36.0` (was `^0.32.0`): upgrade the two together. Every package accepts `@thomasfosterau/effect-ext` 0.15 to 0.17 as a peer. A `Reads` filter with no exact predicate, such as effect-ext 0.15's `relates` and `asAt`, is refused as `Untranslatable`.

### Patch Changes

- 62d9508: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.

## 0.18.0

### Minor Changes

- f64cf67: Hold several accounts on one device where tabs share an engine. `ElectedHost.runAccounts` elects a hosting tab over `Accounts`, and `ServiceWorkerHost.openAccounts` with `ServiceWorkerHost.start({ accounts })` does it in a worker, which a tab joins with `ServiceWorkerHost.connect`. Either gives the tab one `Client` and a `TabAccounts`: `switchTo({ last })` moves the tab and its host to whoever is signed in now, `list` and `remove` are those of `Accounts`, and `undecided` says when an account that never signed out has to be kept or locked first.

  Each account has a channel of its own and only the active one is served, so a tab left on another account sees none of its rows, and a write from that tab fails rather than being taken as the next user's.

  Nothing changes for `ElectedHost.run`, or for a worker without `accounts`. The channel protocol gains no message: the new requests are host-request kinds (`accounts/list`, `accounts/remove`, `accounts/join`). `EngineHost` gains `serveRequests`, and its `Host` a `releaseAll`.

- da69161: A write made offline costs the same however many are waiting to sync. The key-value and IndexedDB stores wrote the whole list of waiting writes again for each one.

  Storage change: with more than 128 writes waiting, `journalIndex` holds the newest of them and names `journalBucket/{n}` values for the rest. Up to 128 it is the array it was. An existing store needs no step of its own: a list of any length is read, and split at its next write. **Going back to an earlier version** works while 128 or fewer writes wait. With more, that version refuses to use the waiting writes instead of sending part of them, and nothing is lost: this version reads them again.

- e683772: Keep unsent work when the signed-in user changes. The rows of local-only collections are now set aside with the unpushed journal and put back when their user returns, instead of being deleted. What a `Paced` mutation was still holding is journaled for the user who typed it before the reset, instead of being dropped; if it can't be, `Problems.BufferedWriteLost` reports it. `Client.quarantines` lists a user who has either, and `Client.discardQuarantine` is still the only thing that deletes them, local rows included.

  Storage addition: the key-value `ClientStore` writes the rows it sets aside under `localQuarantine/{fingerprint}`. The layout version is unchanged, nothing needs migrating, and an older version ignores the key.

  A custom `ClientStore` should have `quarantinePending`, `releaseQuarantine`, `discardQuarantine` and `quarantines` cover local rows; one that doesn't drops them on a reset, as before. `ClientEngine` gains `beforeReset`, for anything else that holds a user's input outside the engine.

  Also fixed: after a refused first call, `Paced.throttle` held every later call for that key and never sent it.

- 19fdd84: Let a locked account keep its synced rows, encrypted. With `Accounts.open({ lockedKeeps: "everything" })`, an unlocked account can be read offline and its next pull is a patch. The default, `"unsent"`, keeps the unsent work alone. `Account.sealed` entries say whether they hold rows (`hasRows`).

  Emptying a replica over IndexedDB, at a sign-out or an identity change, removes its rows many at a time, and is about five times as fast on a large one.

  Storage addition: an entry of the `accounts` list may hold `restoring`, and a `sealed` one `hasRows`. The rows are under `sealed/{account}/{lock}/replica/` in the shared key prefix. Nothing needs migrating.

- b72b3bf: A service worker that syncs with no page open keeps the replica, and brings it up to date. It pulled for nothing, so the server dropped every row: after a Web Push, a Background Sync, or a poke once the last tab had closed, the next visit started empty, and offline it showed nothing. An engine with nothing subscribed now pulls for the reads it was last pulled for, until something subscribes.

  An app that releases its only read therefore keeps those rows until it makes another one. A read released while others are held is dropped by the next pull, as before.

  Storage addition: a replica gains `reads`, what it was last pulled for, deleted with its cookie. Nothing needs migrating, and an earlier version ignores it. A replica from an earlier version gains it at its next pull with a page open.

- 6bbf1d7: Tell a session that ended from a sign-out, so that an expired session no longer costs a user their offline rows.

  `guardRequests` accepts a function of the request's kind (`"push"`, `"pull"` or `"read"`), so a check can hold pushes and pulls while a session is over and fail server reads, which a query then answers from the replica. `ElectedHost.run`, `ElectedHost.runAccounts` and `ServiceWorkerHost.run` take it as an option. Go on answering the last user from `identity` until someone signs out.

  **Breaking in `@thomasfosterau/legation-auth`** (not published yet): `SignOut.follow` no longer takes a missing session for a sign-out. It keeps the replica, sends nothing until the same user signs in again, and says so in `sessionEnded`. Call the new `signOut` when a person signs out: it resets the replica or locks its account, in this tab and in the others.

- 4a27644: Keep public rows once on a device, for every account on it. Declare a node `shared` and give `Accounts.open({ shared: { nodes, pull } })` the server's shared pull route: its public rows are then stored once, and each account reads them from there. `clearedByLock` has a lock delete them. Without `shared` nothing changes.

  An account keeps its own copy of a shared collection where its user may see other rows than the public, and from a write of theirs until the public copy has caught up.

  **Wire change, additive.** `PullResponse` gains an optional list, `notShared`: of the request's `sharedCollections`, those whose auth filter gives this user another scope than the public one. An older client ignores it. With an older server, which does not send it, a new client shares nothing. A client already using `sharedPulls` gets the field and needs no change.

  **Storage change, additive.** The public rows are kept under a prefix of their own, `public/`, and an account's replica stores which shared collections are its own among its pulled windows. There is no migration, and an older version passes over both. If you go back to one, the public rows stay on the device, unread.

  `Collection.make` and `Node.make` take `shared`, and `SharedPullHttp.sharedPull` takes `credentials: "omit"`.

- f5a2a12: Send what the server refused as a session expired once the same user signs in again. A push or pull refused as `Unauthorized` is not retried, so a write made just before the app learned of the expiry waited for the next write or reconnect.

  `Client.reset` (and `ClientEngine.reset`) for the user the replica already belongs to now has the sync loop renew the connection, push and pull, if one of their requests was refused. `SignOut.follow` calls it on every sign-in. An app that follows sessions itself should call it for the same user too.

- b0c6c14: Encrypt the unsent work a locked account leaves on the device. A lock seals the unsent changes, the local rows and the attachments not yet uploaded with a fresh AES-256-GCM key, and keeps nothing that opens them. `accounts.unlock(method, secret)` brings them back without a connection.

  The new `Unlock` module has the first two methods, `Unlock.recoveryCode` (with `generateRecoveryCode`) and `Unlock.passphrase`, and the `Unlock.Method` interface for an app's own. Set one up with `accounts.addMethod` while the account is active. Any one opens the account and restores the others. **Losing every method loses the unsent work of a locked account.**

  `Accounts.open`, `ElectedHost.runAccounts` and `ServiceWorkerHost.openAccounts` require `unlockWith`: the methods the app offers, or `"none"` to set unsent work aside in plain text. A lock with unsent work and no method, or without `crypto.subtle`, fails with a `SealError` and changes nothing. `sendBeforeSignOut` has a sign-out try to send first. `TabAccounts` gains `methods`, `addMethod`, `removeMethod` and `unlock`.

  Storage addition: an entry of the `accounts` list may hold `methods`, `sealed`, `locking` and `besideOwed`, and sealed records are kept under `sealed/`, in the shared key prefix and in the attachment queue's store. A list written without them is read as it is, so nothing needs migrating. The host-request kinds `accounts/methods`, `accounts/addMethod`, `accounts/removeMethod` and `accounts/unlock` are new.

- 694c9cf: Hold several accounts on one device and move one `Client` between them. `Accounts.open` keeps a replica for each, with its own client id and client group, and `Client.make({ accounts })` runs on the active one. `accounts.switchTo(identity, { last })` says whether the account it leaves is kept, so that switching back needs no pull and its unsent work is pending again, or locked, which sets its unsent work aside and drops the rest. `accounts.signOut` locks, `accounts.list` lists them, and `accounts.remove` is the only thing that deletes an account's unsent work. `IndexedDbClientStore.layerKeyValue` and `layerKeyValueWindow` give `Accounts.open` its storage.

  An app that does not use `Accounts` sees no change. One that does keeps the replica it already has, in place, whether it was kept by `ClientStore.makeKeyValue` or by `IndexedDbClientStore.layerNamespaced`.

  Storage addition: `Accounts` writes its list under `accounts` in the shared key prefix, and each further account under `identity/{fingerprint}/`. The layout version is unchanged, nothing needs migrating, and a version without `Accounts` opens the first replica as before.

  `Client.reset` and `ClientEngine.reset` take an optional `{ last }`, which matters only over several accounts.

- 2c2bd41: Keep a signed-in user's offline copy when their session expires before the app knows. Such a pull was answered as a signed-out reader's, which deleted every row but the public ones.

  **Wire change, additive.** `PushRequest`, `PullRequest` and `ReadRequest` gain an optional boolean, `signedIn`. A client sends `true` while its replica is stamped for a user (`identity`), and leaves the field out otherwise; the fingerprint is not sent. An older server ignores the field and an older client never sends it, so either can be updated first. Native clients have to send it to benefit.

  A server refuses a request with `signedIn: true` as `Unauthorized` when its `IdentityResolver` names nobody: `undefined`, `null`, an empty string, `shared.anonymousIdentity`, or an identity whose `principal` is `None`. The client keeps its rows, cookie and unsent writes, and reports the failure on `syncFailures`. A server with no `IdentityResolver` refuses nothing.

  - If your resolver has a `principal` that returns `None` for signed-in users, return their id instead, or their requests are refused.
  - If your anonymous identity is an object, give the resolver a `principal`, or the server takes it for a user.
  - A replica stamped for a user no longer makes shared pulls (`sharedPulls`), which are for signed-out readers.

- 75ae208: Sync every open account, not only the active one. `Accounts.open({ syncOpen })` takes a connection for each account, with that account's own credentials, and runs an engine for each beside the active one's. An account the server refuses stops alone: `accounts.list` gives it as `sync: "refused"`, `Problems.AccountRefused` is reported, and `accounts.resume` starts it again. Background Sync flushes each of them, and `PushPoke` pulls each. Without `syncOpen` nothing changes.

  `RpcTransport.withHeaders` sends headers, such as a bearer token, with every call of a transport.

- 5fe5633: Unlock an account with a passkey. The browser package's new `Passkey` module has the unlock method `Passkey.passkey`, over WebAuthn's PRF extension. `Passkey.ask()` prompts for one, and an app that signs in with a passkey adds `Passkey.extensions` to that request and reads the answer with `Passkey.fromCredential`, for no second prompt. A passkey whose authenticator cannot do this fails as `Unsupported` when it is set up.

  `Unlock.fromKey` makes a method from any secret that is already a strong key. A method can say it `needsAnother`, and `Accounts.open` reports the new `UnlockMethodAlone` problem when an app offers such a method, a passkey for one, by itself.

### Patch Changes

- deab4e3: Make offline writes and text ordering cheaper. With 5,000 mutations pending, a mutate takes about 0.4 ms instead of 2.9 ms, because the key-value `ClientStore` no longer decodes the journal index it last wrote, and a one-shot query over a collection with no indexed field no longer reads the journal. `Predicate.compareText` uses the runtime's own string comparison where that agrees with code point order, so sorting text that shares a prefix is two to five times faster; the order is unchanged. No stored format changes.
- f07e980: An idle pull no longer loads the group's stored view. When the backend keeps a change log and nothing the group reads was written, the server answers from the view it already holds in memory. It still reads the stored view at least every five minutes while a client pulls, so a store that expires unused entries keeps it. The stored format is unchanged.
- 36ef452: Sync a named query whose `Exists` nests in another, or crosses an `Edge.through`, on the client. Its pull was refused (`"Exists" is not allowed in a client predicate`), and every other subscription's pull with it.

  The client asks for the rows the outer `Exists` tests without the inner one, and applies both itself, so it also syncs the outer rows that only the inner one rules out: for a join, every link row the user may read. Where those are too many, leave out the query's `local` half. `Predicate.widenExists` is the rewrite it uses.

- ff97a2d: `Paced.debounce` and `Paced.throttle` journal the edit they are holding when their scope closes, so typing and then leaving the page no longer loses it. A call made after that is journaled at once.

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

- 5d5efa1: The sync server keeps what it remembers per identity, not per client group, since anyone may name a group.

  - **Breaking for custom backends:** `lastMutationIds`, `rejections` and `ledger` report only the clients that `context.principal` owns and those no one does. `BackendContract` rule 19 checks it.
  - **Breaking for custom backends:** `getRows` must return the version `evaluate` gives a row. A pull, read or shared pull leaves out a row fetched at another version than the one it evaluated, after trying again, so a row hidden in between is never sent.
  - A client id is claimed only by a push that commits a mutation, not by a replay or a failed push. `TransactionSteps.bind` is now called with no principal before the push, and with it after the first commit.
  - Another identity's pull under the same client group no longer replaces a reader's subscriptions or streamed session, or removes its stored views. A streamed patch is sent only when its pull resolves to the identity it is for, and presenting an unknown cookie never removes what is stored under it.
  - Presence members are identities. `ServerHandler.presenceFrames` takes the listener's `HandleOptions`: a carrier must pass the request's credentials. The server chooses the peer ids others see (`PresenceResponse.self`), bounds peers and state size, and forgets empty instances.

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

- 60610fe: A client id belongs to the first signed-in user who pushes with it, and a push under it from anyone else is refused as `Forbidden`. Before, anyone who learned a client's ids could push as that client and make its next writes be skipped as already applied (ADR-0045).

  **Action required (SQL backend): the ledger table gains an `owner` column.** Run `SqlBackend.ledgerMigrations`, or add it by hand before upgrading. A ledger without it fails each push with a `BackendError` that names this migration, and writes nothing. Existing clients go to the first signed-in user who pushes with them.

  ```sql
  ALTER TABLE sync_mutations ADD COLUMN owner TEXT;
  ```

  - **A client that several people use needs an `identity`** (`Client.make({ identity })` or the store's `identity`, and `client.reset` when the session changes), so each of them gets a client id of their own. Without one, the second person's pushes are now refused.
  - `IdentityResolver` takes an optional `principal`, which returns the user's id from the identity it resolved. A string or number identity needs none. An identity object without it is not protected, and the server warns once.
  - `SyncContext.principal` carries that id. Set it if you call `Backend.applyMutations` with a context you build yourself.
  - A backend built with `Backend.transaction` should add the `bind` step, and one written without it must refuse such a push with `ClientOwner.make` (on `./internal`): `BackendContract` rule 19 checks it.
  - `JsonApiBackend`'s ledger store keeps the owners in `GroupLedger.owners`: a store you wrote must keep the field.

- 79dea71: An edge can point to rows of several types, and a row can hold a list of links.

  - `Edge.oneOf(["books", "films"], { via: "subjectId", type: "subjectType" })` reaches several node types: the row holds the target's id in `via` and its type in `type`. Each target can declare the inverse `Edge.many`.
  - `Edge.links(["people", "places"], { via: "entities" })` reads a to-many relationship from a list of `{ type, id }` on the row. It has no inverse and cannot be filtered by.
  - `Edge.one(target, { via, optional: true })` declares a key that may be `null`.
  - `NodeBridge` turns a relationship to an effect-jsonapi `Resource.family` into an edge to several types. Its new `links` and `through` options declare a many-to-many relationship as a list on the row or over a join resource, and its `edges` option takes several targets with a `type` field, for a dependent resource that names its parent by type and id.
  - JSON:API documents, includes and writes answered from the replica cover all of these.

  Breaking: `NodeBridge` gives a `Relationship.optional` a nullable key. It declared a required one before, so a row with no target failed to decode.

  Breaking, on `./internal`: `Collection.Relationship` is a union of keyed and linked relationships (`Collection.isLinked` tells them apart); a query plan's edge has `targets` instead of `target`; and `Related`'s join engine names each foreign set by a key made of its collection and field, with the collection in `ObservedTarget.collection`.

- f36ef19: effect-ext's query engine is in the core (ADR-0044). `Reads` turns a LINQ-style `Query` into a read for `client.query` and `client.observe`, or a named query's subset, and refuses a filter it cannot translate exactly (`Reads.Untranslatable`). `Live` runs a differential `Dataflow` over live reads, so joins, counts and windows are updated from the rows that changed.

  Breaking: `@thomasfosterau/effect-ext` (`>=0.6.0 <0.15.0`) is a new required peer of every package. Install it beside `effect`.

  Breaking: `Derive` and `Incremental` are removed from `@thomasfosterau/legation/internal`. Build the same view in `Live.rows({ name: stream }, ({ name }) => ...)`: `filter`, `map`, `distinct` and `join` are `Dataflow`'s; a left `join` is a `Dataflow.join` with a `Dataflow.antijoin`; `groupBy` is `Dataflow.reduce` or `count`; `orderedWindow` is `Dataflow.query` with the `order` option; `atom` is `Atom.make`; `observed` is `client.observe`. `Live` outputs records rather than `{ id, value }` rows.

- b7345c4: Switching users on one device no longer carries anything of the last user over to the next (ADR-0047).

  - **Requests in flight.** A pull or push still running when `client.reset` changes the identity is stopped, its answer is dropped, and it runs again as the new user. Before, a late answer could put the last user's rows into the new user's replica.
  - **Connections.** `ClientTransport` gains an optional `renew`, which the engine calls on every change of identity. `RpcTransport.fromOrigin` and `RoomTransport` re-dial their sockets, which were still authenticated as the last user. **If you wrote a transport that holds an authenticated connection, implement it**, or build the transport with the new `Transport.renewable`. A wrapper around another transport must forward it.
  - **Attachments.** The queue keeps the replica's identity beside its files, and gains `adopt` and `discard`. When someone else signs in, unsent uploads and deletes are set aside until their owner is back, and other files are deleted from the device. Files already stored go to whoever the replica belongs to at the next start. `Client.make({ attachments })` wires this up. **If you build the engine yourself, pass `identityScoped: Attachment.identityScoped(queue)` beside `pushGate`.**
  - **`ElectedHost.run` requires `identity`**: an Effect that reads who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. A tab opened by one user no longer mirrors another user's tab, and a tab left open since before a sign-in no longer hosts: it reports an `ElectedHost.IdentityChanged` problem and needs a reload. The channel name now ends with the identity (`ElectedHost.channelNameFor`).

  The attachment queue's stored records gain an optional `heldFor` field and an `identity` key. Existing records need no migration.

- 247522e: Keep one user's rows from stopping another user's sync.

  - `Sql.d1` binds an `In` / `NotIn` list of more than 10 values as one JSON array, so a pull whose rows other users add to never passes D1's limit of 100 parameters. A dialect of your own opts in with `Dialect.jsonList`. `SqlBackend.getRows` splits its ids to stay within the dialect's limit.
  - `SqlBackend` on PostgreSQL reads a row holding a text value of many megabytes, which used to fail every pull it was in.
  - **Changed:** `JsonApiBackend` rejects an update or delete whose row the upstream refuses for good to show (a 404 or another permanent 4xx, or a document with no resource) and goes on with the push. It used to fail the push, which held back everything the client wrote afterwards. The mutation is reported on `rejected`.
  - The derived JSON:API handlers serve a row whose id is the name of an object's own member, such as `constructor`.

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

- 555624c: The client engine keeps the confirmed rows it has loaded across pulls and applies each pull's patch to them, so the first mutation or query after a pull no longer re-reads the whole collection from the store. The in-memory `ClientStore` copies each collection once per patch instead of once per row.
- aec66c7: The docs name the settings that bound a WebSocket message over `effect/rpc`: the server's `maxPayload` for a frame, and `maxBufferSize` on `RpcSerialization.layerNdjsonWith` for a message split over many. They named `maxFrameSize`, which NDJSON does not have.

## 0.15.0

### Minor Changes

- 535a922: Attachment uploads outlive the page. `ServiceWorkerHost.start({ backgroundSync, attachments: { queue, store } })` uploads queued files in the Background Sync flush and pushes the mutations they held, and `BackgroundSync.registerOnPut(queue)` registers the sync tag on each `put`. A flush fails with `UploadsUnfinished` while an upload is still queued, so the browser reschedules it.

  Time offline no longer fails an upload: a `RemoteBlobError` marked `unreachable` (no server answered, as `Attachment.httpRemote` reports a network failure) is retried without counting towards `maxAttempts`. Before, an upload failed for good after five rounds offline, and its mutation was dropped. A queue also picks up what another context's queue over the same local store wrote (`Queue.reload`, run at the start of each round).

- 3719396: Attachments reach a server: `Attachment.httpRemote({ url })` is a `RemoteBlobStore` over `HttpClient` (`PUT`, `GET` and `DELETE` on `{url}/{id}`; a network failure, 408, 429 or 5xx is retried, any other refusal is final, and a 404 on delete is a success), and `Attachment.accepts` is exported. legation-alchemy-cloudflare adds `Attachments.make(bucket, { types, authorize })`, a Worker route that stores the bytes in R2, refusing a file over its type's `maxBytes` (413) or outside its `mediaTypes` (415).
- 8bf5fec: Cross-room pokes can carry the write's change hints. With `FanoutBus.MakeOptions.carryHints` (the Cloudflare room's `carryHints`, or `publishOutOfBand`'s), a publish sends each poked room the write's ids and row values on the matched topics' collections, so the receiving room's fan-out matches them against its groups' predicates as it does for its own writes, instead of pulling for every group on a poked collection. Values stay server-side, and a write with more than 256 ids and values together carries none. Off by default.

  Breaking for broker implementations: `FanoutBroker.publish` takes optional `hints`, and `pokes` streams `FanoutBroker.Poke` (`{ topics, hints? }`) instead of a topic array. The room's `poke` RPC and `DurableFanoutBroker`'s `poke`, `PokeSurface.poke` and `notify` take optional hints; a room decodes them (`FanoutBroker.decodeHints`) and falls back to the collection-level match for malformed ones. A room on the previous version ignores the extra argument, so rooms can roll out in any order.

- b72f951: Pulls re-evaluate only the subscriptions whose collections were written since the last pull, when the backend keeps a change log (ADR-0040). `Backend` gains an optional `changeLog` (`position`, `changedSince`), which `MemoryBackend` implements, and the backend contract a rule for it. Stored CVRs gain two optional fields (`position` and per-subscription answers); CVRs written by earlier versions still decode, and the first pull over one evaluates every subscription as before.
- efc1ddc: `Edge.many` and `Edge.through` take a `select`: a client-local selection over each parent's rows after the edge's `where` (its target rows, or a through edge's join rows), such as `Edge.preferring("rank", ["preferred", "normal"])`, which shows the preferred rows if there are any and the normal ones otherwise. The edge still syncs every row its `where` admits; `Related` reads and the replica's JSON:API linkage show what the selection keeps. A `Collection.Relationship` carries it as `select`, and `Collection.applySelect` applies one.
- 4f7c87d: `Edge.through(target, { join, from, to, where })` declares a many-to-many edge over a join node: the targets the join rows' `to` edge points at, for the join rows whose `from` edge points at the parent, in join-row order and each once. `Related` reads, the auto-subscribing read and the coverage check sync the join rows and then the targets they key; `Related.queryVia` fetches them in two batches. A `Collection.Relationship` carries the join hop as `through`.

  Breaking: `Related.windowsFor` takes a row reader (`(subset) => Effect<rows>`) and returns an `Effect`, because a through edge's target window is keyed by join rows read from the replica.

- 39aad24: `Edge.many` and `Edge.paginated` take a `where`: a static filter predicate over the target's rows, ANDed into every window the edge registers. `Related` reads and the JSON:API linkage resolve the edge from the rows that meet it. `Node.registry` refuses a `where` whose fields or operators the target's filterable set does not admit.
- e5b66de: The JSON:API façade answers reads with text conditions from the replica. A filterable `text` field may declare the text operators a façade read can apply (`filterable: { name: { operators: ["eq"], text: ["contains", "startsWith", "endsWith"] } }`, `FilterPolicy.TextOperator`); declaring one on a field of another kind throws `FilterDeclarationError`. The engine's `where` grammar is unchanged: `checkWhere` ignores them, and a subscription cannot carry one.

  `JsonApiQuery.parseRead` keeps a read's top-level text conjuncts out of its `where`, in the new `ParsedRead.residual` (always set by `parseRead`; optional, so a read built by hand needs no change). The façade answers such a read when an unwindowed subscription covers the rest of it: it matches the conjuncts over the covered rows as effect-jsonapi's SQL does (case-sensitive, by code point, `NULL` excluded), then windows the matches, with `meta.total` counted before the window and links that keep the conjuncts. A text condition under `or` or `not`, or a read only a windowed subscription covers, is forwarded to the server. `urlReads` and the derived REST handlers refuse text conditions with a 400.

  `JsonApiQuery.canonical` takes the residual as an optional fourth argument, and `foreignParameter` the node read as an optional second, so a declared text operator is not foreign.

- e837225: Add local mutations (ADR-0038 §3). `Mutation.local(name, args, handler)` declares a mutation that writes only local collections: issuing it runs the handler once against the confirmed rows and commits its writes in one batch, with no mutation id, journal entry or push. A `Mutation.Service` takes `local: true` for the same. Reads of a local collection answer its local rows, ordinary mutations may read them but not write them, and a write across the local/synced line fails with a `LocalWriteMismatch` (the `cause` of the `MutatorError`). Local collections are never subscribed or pulled, and a local mutation cannot be submitted as a form. `Client.make` takes the local collections from the graph's `local` nodes; `ClientEngine.make` takes them as `localCollections`.
- e837225: `Node.make(name, { local: true, ... })` declares a local node (ADR-0038), which `Collection.isLocal` reports on its derived collection. `Node.registry` throws `LocalCollectionError` when a synced node points an edge at a local one, and `Authorization.policy` throws it when its `filters` would serve a local collection. Local writes and reads come in a later release.
- e994879: Local rows across an identity change and in devtools (ADR-0038 §4, §6). An identity reset, and a key-value store opened under another identity, clear local rows with the synced ones. Attachment rounds keep the attachments local rows name. Devtools' `collections` lists local-only collections after the synced ones, flagged `local: true`, and `storedRows` reads a local collection's rows.
- e837225: `ClientStore` gains a local-row layer for local-only collections (ADR-0038): `getLocalRow`, `listLocalRows`, `listLocalCollections`, `applyLocalOps` and `clearLocalRows`. Local rows live under their own keys (`local/`, `localBucket/`, `localDir/`, …), apart from synced rows, so `clearRows` and a `Clear` patch leave them alone. The change only adds keys: existing stores need no migration, and the layout version stays 3. A custom `ClientStore` must implement the new members.
- 69dbdee: Offline attachments (ADR-0039). The new `Attachment` module (also the `./Attachment` subpath) declares attachment types and id fields, keeps file bytes and their states in the local `KeyValueStore`, and moves them through a `RemoteBlobStore` (`Attachment.memoryRemote` for tests). `Client.make({ attachments: { queue } })` holds a pending mutation that names a file until the file uploads, drops it when the upload fails for good, downloads the files rows reference and evicts unreferenced ones past `archivedCacheLimit`. `ClientEngine.make` takes a `pushGate` option, the seam the hold uses.
- d55c544: Ephemeral presence, in process (ADR-0043, step 1). `Presence.make(name, { on, state, ttl })` declares a channel keyed by a row; `client.presence(channel, id)` joins an instance and returns `set`, `leave` and `observe` (a `Stream` of the other peers' states). The server serves the channels in `SyncServerOptions.presence`, admitting a join only when the session can read the row and re-checking every `ttl / 2`; a refusal is `PresenceRejected`, a carrier without presence `PresenceUnavailable`. States are throttled, re-sent as heartbeats and after a reconnect, and expire after `ttl`.

  New protocol messages (`PresenceRequest`, `PresenceResponse`, `PresenceFrame`) and optional members: `ClientTransport.presence` / `presenceFrames` and `ServerHandler.handlePresence` / `presenceFrames`. `Transport.makeInMemory`, `withFallback`, `withInferredStatus` and the offline simulation carry them; the RPC carrier, the Cloudflare room and mirror tabs don't yet. Existing carriers and handlers keep working unchanged.

- ca6d711: Out-of-band writers that know which entities changed, but not their rows, can poke the rooms leased on them. `FanoutTopics.topicsForEntities` (on `./internal`) derives each entity's coarse topic and a fine topic per derivable key it names, and `DurableFanoutBroker.publishEntities` publishes them through the shard and room namespaces, as `publishOutOfBand` does for change hints.
- f998e93: Rooms can hibernate. `FanoutBus.makeLeased` builds the bus without its heartbeat timer and returns `renew` for the host to call, with `extraTopics` and `onRegistered` options. The Cloudflare room now renews its shard leases from its Durable Object `alarm` (a new member of `Room.RoomObject`, which the app's room class must expose), re-arming it only while the room has poke sockets, and persists its leased topic set under the storage key `legation:room:topics` so a woken or rebuilt instance leases it again before any client pulls. `heartbeat` is now the alarm interval.
- 7066b46: A node whose attribute schemas need services to decode or encode is now a type error where it joins a registry (`Node.registry`, `NodeBridge.fromResource`, `NodeBridge.registry`), since the replica decodes rows with nothing to provide. `Node.AnyNode` carries `Node.ServiceFreeFields`, and `NodeBridge` takes a `NodeBridge.BridgeableResource`: any effect-jsonapi resource with service-free attributes. Resources whose schemas need no services, the usual case, are unaffected.
- 88bf73c: Shared anonymous pulls, server side (ADR-0032). `ServerHandler` gains an optional `handleSharedPull`, which `SyncServer` implements: an anonymous reader pulls one public subscription from a shared cookie, and every reader at that cookie gets the same patch, computed once. A signed-in identity, or a collection whose auth filter is not a constant for the anonymous identity (`Authorization.shareableCollections`), is refused as `Forbidden`. New protocol schemas `SharedPullRequest` and `SharedPullResponse`, `SyncServerOptions.shared` (`anonymousIdentity`, `maxAge`) and `Cvr.rowsOf`. Nothing changes for per-session pulls.
- 9f422bb: Shared anonymous pulls, client side (ADR-0032). `ClientTransport` gains an optional `sharedPull` (the in-memory carrier and the status wrappers forward it), and `ClientEngine.make` a `sharedPulls` option, off by default. With it on, an engine with an empty journal pulls each plain subscription through its shared conversation and leaves it out of the per-session pull; a row two conversations hold stays until neither does, and a subscription the server refuses to share is pulled per session from then on. An engine that starts sharing over a replica that already holds rows pulls it again from scratch, since membership is kept in memory. Nothing changes with the option off.
- ce4c86c: Shared anonymous pulls travel as a cacheable `GET` (ADR-0032). `SharedPullHttp.serve` (on `./internal`) answers it from the in-context `ServerHandler`: a patch with `Cache-Control: public, max-age=…` (`maxAge`, default 1 second), and a refusal, a malformed request or anything else with `no-store`, since a refusal can depend on the caller's credentials. `SharedPullHttp.sharedPull` sends it, and `SharedPullHttp.url` gives equal subscriptions one URL, so a CDN or Workers cache answers every reader at a cookie after the first. `RpcTransport.fromOrigin` now sets `sharedPull` to the `GET` at `/sync-shared` (`sharedPullPath`); the engine sends it only when built with `sharedPulls: true`.

  The JSON error bodies and statuses the room's HTTP routes answer with move to the core as `HttpWire` (on `./internal`), which the `GET` shares. `RoomProtocol` re-exports them under the same names.

- c30143b: A client that pulls subscriptions through shared conversations is now poked when their rows change. The session pull names those collections in a new optional `PullRequest.sharedCollections` field (an additive wire change: older servers ignore it, and older clients don't send it), and the server pokes the group on any write to one of them. While shared conversations are followed, the engine pulls on a streamed patch instead of applying it.
- 8fca229: Add `@thomasfosterau/legation/testing` with `Simulation`, a model-based convergence harness for an app's mutations. `Simulation.check` generates scenarios on several in-process clients over one server (mutations, pushes, pulls, connectivity changes, restarts), checks that no handler was reported not replayable or uncovered, that every journal drains, and that every client's reads equal the server's, and reports a failure as a shrunk scenario with a replay token. `Simulation.commands` and `Simulation.run` are its two halves.
- 3162a27: `SqlBackend` keeps an optional change log (`changeLog: { table? }`): per-collection counters bumped inside the push transaction from handler hints, so pulls can skip collections nothing wrote since the client's position. `ledgerMigrations({ changeLogTable })` adds a `3_create_change_log` step that creates it. Opt-in; it needs a transactional executor and handlers whose hints name every collection they write.
- 79a9934: Rows are typed by collection, as stored (ADR-0041). `Collection.StoredOf` / `Node.StoredOf` type a row as the replica holds it: the decoded type where that is what is stored (branded ids, refined numbers) and the encoded type where the schema transforms a field. `Predicate.on<Row>()` gives field-checked constructors returning `Predicate.Of<Row>`, which compose only with predicates over the same row; `evaluate`, `test` and `fieldValue` are typed by the row. A graph read's equality `where` checks each value's literal kind.

  Breaking (types only): `Subset.for(collection)`, typed `ClientEngine` reads and graph reads (`Client.ResolvedRow`, `Client.RelatedOf`) now type rows by the stored row rather than the decoded one, so a schema that transforms a field (a `DateTime` stored as an ISO string) reads, and filters, as its stored type. `Subset.TypedPredicate` is now an alias of `Predicate.Typed`, and its composition takes typed predicates.

### Patch Changes

- 9bcf410: Drop the type assertions on raw field values. `Predicate.isLiteral` is new: whether a field value is a string, number or boolean. An `Exists` predicate's resolved values, and the `Related` join keys, now take only literal field values (a non-literal value joined nothing before either). An edge window orders its rows by `Predicate.compareLiterals` (text by code point, as the SQL backends and `evaluate` already do), and a SQL backend `versionColumn` read as a `bigint` is now the version's decimal text.
- 387a904: Name the return types that were anonymous: `Incremental.Diffed` for `diff`, `SpecExport.Document` as an interface, and `QueryMany` for `useQueryMany`. The row comparator's last-resort order for values of the same non-literal type (objects, arrays, dates) now uses their `Formatter.format` text instead of `String`, so dates order by ISO time and distinct objects no longer tie.
- 5b454c9: Wire, storage and filter schemas decode numbers with `Schema.Finite` rather than `Schema.Number`, so `NaN` and `±Infinity` are refused, as ADR-0028 already says. No version of the engine writes them (JSON and the journal carry finite numbers only), so stored data and other tabs are unaffected; a JSON:API `filter` literal of `Infinity` on a `double` field is now refused instead of passed on.

## 0.14.0

No changes in this release.

## 0.13.1

### Patch Changes

- 371075b: Add keyed cursor continuation so pagination keeps its position when the cursor row was deleted, changed, or is absent from the local replica. `Subset` additively accepts an optional `after` key (`id` plus sort values) alongside `cursor`; JSON:API `links.next` now emits versioned `~legation:after:v1:` opaque tokens carrying that key.

  Legacy bare-id cursors outside the reserved token prefix and persisted legacy subscriptions decode unchanged and retain their original behavior. Older peers ignore `after` and fall back to `cursor`; keyed behavior requires updated peers. The native client prototypes remain legacy-cursor-only.

## 0.13.0

### Minor Changes

- 693b36b: `Backend` gains an optional `ledger` method: a client group's `lastMutationIds` and `rejections` from one read. A pull's tail now reads both at once, so on `SqlBackend` it is one statement instead of two. `Backend.ledgerOf` falls back to the two methods for a backend without it, and `BackendContract` rule 13 checks that `ledger` agrees with them. A wrapper that overrides `lastMutationIds` or `rejections` should also override or drop `ledger`.
- 71c1398: `SqlBackend` evaluates a subset over only the columns it reads (the id, the version, and the `where`, `orderBy` and tombstone fields) when its mapping declares `columns` and every such field is among them, so with a `versionColumn` a pull moves a few narrow columns per row rather than whole rows. PostgreSQL's `evaluateMany` arms build that object with `json_build_object`; the `Json` variant of `Sql.UnionRows` gains an optional `columnsJson`. A mapping without `columns`, or a subset reading a field outside them, still reads every column.
- a39673c: `ClientEngine.hydrate` now writes snapshots under the engine's pull and overlay locks, then reloads its views, indexes and mutation tracking. Hosted hydration uses this path, so decorated stores cannot detach a write from its engine and hydration cannot cross an in-flight pull. `Hydration.hydrate` remains for stores without a running engine. The module-global engine registry and `ClientEngine.resyncAttachedEngines` are removed; `ClientEngine.withPullsHeld` now also supplies a hydration callback for work already holding the pull lock.
- 7dc196c: The sync server forgets a client group that has not pulled for `groupIdleTtl` (default 15 minutes) while nothing listens for its pokes: its subscriptions, last-synced view, streamed-pull session and cached named sets are dropped, and a room stops leasing its topics. Its next pull registers it again. If its poke stream reconnects first, the stream starts with a poke, so the client pulls. The activity log gains a `ClientGroupEvicted` entry, and the fan-out state is kept in persistent maps, so a pull no longer copies every group's entry.
- a3dd51c: A named query whose local subset has an `exists` filter no longer treats it as true. Each pull also asks for the rows the filter tests (its collection where its `where` holds), and `queryNamed` / `observeNamed` resolve the filter against them, as a backend does, so the local answer matches the server's once they are pulled. `Predicate.existsNodes` lists a predicate's `exists` nodes.
- 18e4ab0: A push for an unknown mutator, or with args that fail their mutator's schema, is now refused as `Invalid` instead of `Unavailable`, so the client fails it at once rather than retrying. Backends mark args that fail with `InvalidArgs.make` (on `./internal`, beside `UnknownMutator.make`); the memory, SQL and JSON:API backends do. `BackendContract` adds rule 17, which checks both failures are typed and bump nothing: a third-party backend must raise them with `UnknownMutator.make` and `InvalidArgs.make`.
- 4932ae1: A pull that lands while mutations are pending no longer rebuilds every observed query on the collections it touches. The client patches the rows the rebase can have moved (the pull's rows and the rows the optimistic overlay wrote before and after it) with their new effective values, so observers update incrementally while the user edits. It still rebuilds when the overlay before the pull was not materialized, when replaying the journal fails, and on a `Clear`.
- 05a79a0: The SQL backend keeps each statement within the database's limits. `Sql.Dialect` gains `maxParams` and `maxCompoundTerms` (SQLite: 32,766 and 500; PostgreSQL: 65,535), and the new `Sql.d1` dialect binds at most 100 parameters, for D1 and Durable Object SQLite: pass it to `SqlBackend.make` there. `evaluateMany` splits a pull's `UNION ALL` into as many statements as the limits need, and a resolved `Exists` whose values would take more than a quarter of `maxParams` stays a subquery against the mapped relation, skipping tombstoned and NULL rows, instead of a list of literals. `Sql.compileWhere` takes `relations` for those subqueries, and an `Exists` subquery's local field now takes its declared text collation, as an `In` does.

### Patch Changes

- 92d3838: `SqlBackend` folds a windowed subset's total into its page statement as `COUNT(*) OVER ()` when there is no cursor, halving the round trips from two to one; a limit below 1 still counts separately, its page returning no row to carry the total on. With a cursor, the page and the count run concurrently on a non-transactional executor (D1). The cursor-row read is unchanged; #967's keyset cursor removes it.

## 0.12.0

### Minor Changes

- 4662aac: A server's refusal is no longer carrier trouble. **Breaking, and a wire-format change.**

  - **New `SyncRejectedError`** with a `reason`: `Unauthorized` (the `IdentityResolver` refused the credentials), `Forbidden` (an auth filter or middleware denied the request), `Invalid` (an unknown query, or a filter or sort the collection does not declare), `Unavailable` (the backend or CVR store failed) or `Internal` (misconfiguration, such as a named subscription with no `QueryResolver`). `SyncServer` fails push, pull and read with it (or `VersionNotSupportedError`) instead of a `TransportError`.
  - **The client branches on it.** Only `Unavailable` is retried; any other refusal surfaces on `syncFailures` at once. `Transport.withFallback` and `withInferredStatus` never treat a refusal as a carrier failure, and `RoomTransport`'s `status` stays `connected` on one. `SyncRejectedError` joins `Transport.CallError` (the new alias for what a push, pull or read can fail with), `ClientEngine.SyncFailure["error"]`, `ClientView.ClientViewError`, `StreamQuery.ReadError`, `Hydration.SnapshotError`, `Server.mutate`'s error, `BackgroundSync.flush`'s error and devtools' `forcePush`. Code that matches on these unions exhaustively needs a `SyncRejectedError` case.
  - **Typed failures are redacted on the wire.** The RPC carrier and the Cloudflare room log a refusal's message and cause on the server and send a fixed message per `reason` (`Transport.publicMessage`); a handler's `TransportError` is redacted the same way. For development, `RpcTransport.layerHandlersWith({ exposeErrorMessages: true })` and `Room.make({ exposeErrorMessages: true })` send the server's own message. `RpcTransport.layerHandlers` is `layerHandlersWith()`.
  - **`PgExecutor` keeps SQL out of messages.** A failed statement's `BackendError` reads `query failed` / `statement failed`; the statement's text is on the current span as `db.query.text`, and the driver's `SqlError` stays its `cause`. `Authorization.namedSet` no longer appends the backend's message; the `BackendError` is the `AuthorizationError`'s new optional `cause`.
  - **Wire, RPC carrier.** The push, pull and read error union gains `SyncRejectedError` (`{ _tag, reason, message }`); `SpecExport` lists it. Native clients that decode by tag treat it as an unknown error until they learn it.
  - **Wire, Cloudflare room.** A refusal is answered with its reason's status (401, 403, 400, 503, 500) and `{ _tag: "SyncRejectedError", reason, error }`; a `VersionNotSupportedError` with `409` and `{ _tag: "VersionNotSupportedError", schemaVersion, error }`, so `RoomTransport` and `BindingTransport` deliver it as itself and `onUpdateNeeded` fires; a relaying handler's `TransportError` with `502`. An undecodable body is still `400 { error }`. An older client still reads `error` as a `TransportError`, as before. `RoomProtocol` exports the body (`ErrorBody`, `errorOfBody`) and statuses (`refusalStatus`, `versionNotSupportedStatus`).

## 0.11.0

### Minor Changes

- 2f522f8: New `checkReplayable: "always" | "never"` option on `Client.make` and `ClientEngine.make`. `"always"`, the default, keeps today's behaviour: each optimistic mutate rehearses its handler and reports `HandlerNotReplayable`. `"never"` runs each handler once per mutate, for an app with heavy handlers that has already checked them.
- 74ab080: A cursor window whose cursor names no live matching row (deleted, no longer matching, or never existing) is now empty on `MemoryBackend` and `SqlBackend`, pushed down or not, instead of restarting at the first page; its total is unchanged. The REST `list` handler therefore answers a stale or bogus `page[after]` with an empty page. New `Subset.seekWindow` / `Subset.seekCounted` give this rule over a whole relation; `Subset.window` keeps skipping an absent cursor row, as rows held for a cursor window (the client's, `JsonApiBackend`'s) never include it.
- 74ab080: `SqlBackend` decodes a column declared `instant` to ADR-0028's fixed `Date#toISOString` text: a driver's `Date` (a PostgreSQL `timestamptz`) and `row_to_json`'s offset text both. The local re-filter and sort after the `WHERE` now agree with it, so `evaluate` no longer drops the rows a `Compare` on such a column matched, nor orders them by weekday name, and `evaluateMany` no longer compares offset text by code point. `getRows` carries the same text, so a row whose `instant` column the driver gave as a `Date` gets a new content-hash version once (one re-put per client). Sub-millisecond precision is truncated: store instants as `timestamptz(3)`.
- 2f522f8: A push no longer waits for its fan-out publish. `SyncServer` forks the publish into the server's scope from inside the push's uninterruptible commit region, so the push answers as soon as its transaction commits, and a slow or hung broker no longer holds a Room's request open for `publishTimeout`. The publish still runs to its bound, and pokes stay best effort (ADR-0009). `FanoutBus.publish` now publishes first and then renews the room's lease off the publish's path, only when the leased topics changed or the last registration is older than half a heartbeat, instead of registering on every publish.

  `FanoutShard` keeps its leases in memory, loaded from storage once per instance. A publish reads no storage, and a renewal writes storage only when the stored lease would expire within two thirds of its TTL. Breaking: `FanoutShard.leases` is now a function, `leases(storage)`, returning `{ register(roomId, ttlMillis, now), live(now) }`, in place of an object whose methods took the storage as their first argument. `live` returns room ids in key order.

- 2f522f8: New `SyncServer.readSubsetsCounted` (on `./internal`): `readSubsets` with the request's total beside its rows, from one pass through the filterable check, `onRead` middleware and auth filters, and, on a backend with `evaluateCounted`, one evaluation. The REST `list` handler uses it for its root read, so `meta.total` costs no second authorisation or evaluation; the total is the same.
- 2f522f8: A pull whose view did not change (no puts, no deletes, same scope epoch) now answers with the cookie it was given, and writes no CVR and drops none. A streamed pull that would send a kept cookie with the same watermarks, rejections and totals the session last sent no longer pokes the client; it counts in `legation_pokes_suppressed_total`. Clients see the same rows; only the cookie no longer changes on an empty pull.
- 74ab080: Wire format: a `Subset`'s `limit` now decodes only as a non-negative integer, so a push or pull carrying `2.5`, `-1` or `NaN` is refused rather than windowed differently by the server (`slice`) and the client (`LiveView`). `Query.plan` / `planResult` / `tryPlan` refuse a read whose `first`, `offset` or an `include`'s `first` is not a non-negative integer with a `QueryError`.

### Patch Changes

- 2f522f8: Faster hot paths, with identical results: `Hash.contentHash` caches each object key list's sorted, quoted keys (versions are byte-identical, so stored CVRs stay valid); the PostgreSQL `evaluateMany` scanner for inexact JSON numbers is one pass and checks only number tokens that could be inexact; a push ensures each client's ledger row once per transaction rather than once per mutation; and `assemblePatch` appends ids without copying arrays. The docs of `fromCollection` and `TableMapping.versionColumn` now recommend a version column, which spares the content hash.

## 0.10.0

### Minor Changes

- 61c666d: Add `MaintainedView` on `./internal`: a public subset's ordered, capped windows, per group, kept in a `KeyValueStore` and updated from each write's change hints instead of reloaded (ADR-0037).
- c48962d: Add `ReadThroughCache` and `PageSizes` on `./internal`: a read-through cache of rows and collection pages over Effect's `KeyValueStore`, made race-safe by generation tokens and kept current as an `InvalidationSink`, and a ladder of page sizes that limits and offset windows snap onto so nearby reads share an entry, with `PageSizes.subscription` for the replica window that covers them. `legation-alchemy-cloudflare` adds `KvStore`, Effect's `KeyValueStore` over a Workers KV namespace, with `readThroughTtl` for the cache's expiries.
- 95878d7: The SQL backend sends only a collection's declared columns, and pushes windows into SQL.

  - **`TableMapping.columns`** lists the columns a mapping reads and sends. `SqlBackend.fromCollection` derives it from the collection's row schema, so a column the schema does not declare (a password hash, an internal flag) no longer leaves the server in `getRows` or a pull. A hand-written mapping without `columns` still reads every column: add the list to close it. The row's content-hash version is taken over the projected row, so rows of a mapping that gains `columns` get a new version once and are re-sent to every client on its next pull; nothing on the wire or in a client store changes shape.
  - **Windows are pushed down** on SQLite and PostgreSQL (`Dialect.pushesWindow`): a read with `first` compiles to `ORDER BY … LIMIT n`, a cursor to a keyset predicate, and its total to `COUNT(*)` (`COUNT(*) OVER ()` inside `evaluateMany`), instead of reading the whole filtered table into memory. A window is pushed only when the mapping's `kinds` declare its id as `text` and every order field as `text`, `integer`, `double` or `boolean`; otherwise it is applied in memory as before. Results are unchanged (`BackendContract`).
  - `Sql.compileSelect` takes an optional `columns` list, and `Sql.compileOrderBy` compiles a window's order with the engine's NULL ordering and id tie-break.

## 0.9.0

### Minor Changes

- 9b7c31b: The sync loop now pushes journaled mutations by default. Every mutation journaled in the same tick goes out in one push at the end of that tick, and mutations journaled while a push is in flight go out together in the next one. Before, a client without `syncLoop.pushDebounce` never pushed a mutation on its own while connected.

  `syncLoop.pushDebounce` (and `JsonApiSync`'s `pushDebounce`) still sets a debounce window, and now also takes `false` to turn auto-push off for a host that pushes by hand. Drop a `pushDebounce` you set only to get writes sent: the default sends them sooner. `Paced.coalesce` collapses only calls made in the same tick under the default, since a push claims the unpushed tail; use `Paced.debounce` or `Paced.throttle`, or set a window, to bound a burst spread over many ticks.

- 21f4c3c: Storage format change: the key-value `ClientStore` moves to layout 3, which splits each collection's row id index into hashed buckets of at most about 1 024 ids (`rowBucket/{collection}/{n}`, counted by `rowDir/{collection}`) in place of the single `rowIndex/{collection}` array. A pull now rewrites only the buckets whose membership it changes: updating rows already held writes no index at all, and adding or removing a row writes one bucket of a few KB however large the collection is (layout 2 rewrote the whole array, 429 KB at 50k rows). A layout-1 or layout-2 store is migrated forward on open, in one batch where an `AtomicKeyValue` is in context; an interrupted migration reads correctly and finishes on the next open. Rows read back in bucket order rather than insertion order. An engine older than this one cannot read a layout-3 store's rows.
- e2d4eb1: Read a collection's rows in one IndexedDB transaction on a cold start. `AtomicKeyValue` gains an optional `readPrefix(prefix)`: every entry whose key starts with `prefix`, in one read. When a host supplies it, the key-value `ClientStore` reads `listRows`, `pendingMutations` and `unpulled` with one prefix read each, after the index, instead of one read per key. The index still decides which rows and mutations exist, so results are unchanged. `IndexedDbClientStore` implements it with `getAll` over the prefix's key range, so a cold `listRows` of 10 000 rows takes 2 transactions instead of 10 001. The storage layout is unchanged, so no migration is needed.
- 17a2ce1: A restarted client counts the windows the stored cookie's pull sent as pulled (ADR-0029 amendment): a covered read is answered from the replica before the first pull, offline too, instead of being forwarded. `ClientStore` keeps those windows beside the cookie (`getPulledWindows`, `setCookie`'s new `windows`, `PullRelease.windows`) and clears them with the cookie and the rows; `PullCounts` gains `restored`. Storage layout: the key-value store adds a `pulledWindows` key and an optional `windows` in the release record, with no migration; an older engine ignores them, and a store without them restores nothing.
- f6ce341: A change to a session's named sets (its scope epoch) no longer resets the client. The server diffs the new scope's view against the presented cookie's CVR, so following someone sends only the newly visible rows and unfollowing deletes only the rows the narrowed scope drops, with no `Clear`. A cookie whose CVR was evicted still resets. The wire format is unchanged.
- c8ed473: Stream patches over sockets (#925). `SyncServerOptions.streamPatches` makes a write's fan-out run a listening client group's pull and send the response on the poke (`Poke.streamed`, a `StreamedPatch` with the cookie it was diffed from), so the client applies it without a request. The client engine applies one only when it holds that cookie and its subscriptions are unchanged since its last pull, and pulls otherwise; contentless pokes stay the fallback. Protocol: `Poke` gains the optional `streamed` field, additive per ADR-0018, so an older client reads it as a contentless poke and pulls, and no migration is needed. The sync server's `PokeSent` activity entry gains an optional `streamed` flag, and two metrics are new: `legation_streamed_patches_total` and `legation_client_streamed_patches_total{outcome}`.

  The Cloudflare room streams patches by default (`Room.make`'s `streamPatches`, `false` to turn it off): a socket opened with `?clientGroupId=` is tagged with its group and gets that group's pokes from the sync server, and `RoomTransport.make` takes a `clientGroupId` to open its socket that way. A socket that names no group gets contentless poke frames, as before.

### Patch Changes

- 8b50210: Fallthrough reads made in the same tick are sent as one `read`. `ClientEngine.readThrough` batches its calls with Effect's `RequestResolver` and splits the answer per caller, so each gets the rows its own read would have returned; a failed read fails every caller in it. No wire change.
- 69a3299: `CollectionIndex.rebuild` sorts each field's ordered runs once instead of splicing every row in, so a rebuild is `O(n log n)` (about 3× faster at 50k rows), and `CollectionIndex.plan` merges range conjuncts on the same field into one bounded scan, so `qty >= 990 and qty < 995` no longer collects every row below 995 before intersecting.

## 0.8.0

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

- c956bc5: A Client now holds a read's windows for an idle time to live once nothing observes or pins them, before unsubscribing, so moving away from a page and straight back neither re-registers nor re-downloads its rows. Set it with `idleTimeToLive` (a `Duration.Input`) on `Client.make`, `Client.connect` or `Client.fromView`, or per read on `observe`, `observeAnswers` and `unsubscribe`; it defaults to 5 minutes, as Effect UI's does, and zero releases at once. `reset` releases held windows at once.
- 448f562: Add devtools sessions for headless clients and the sync server, as Effect UI's `DevToolsHeadless.layer`.

  - `SyncServer` records to the `ActivityLog` provided where it is made: `PushReceived`, `PushHandled` (each mutation applied, rejected or skipped), `PullServed` (cookie from and to, rows patched, CVR size), `PokeSent`, `ClientGroupCreated` and `RequestFailed`, each naming its client group and never row values, mutation args or credentials. A request's entries go to the server's log even over an in-process transport.
  - A client engine's log starts with `EngineStarted` (client group and client), and `PushStarted` names its `clientId`.
  - The wire to a devtools process is now version 2 and session-aware: `ActivityLog.Wire` is a `Hello` (version, session, host) then `Frame`s (`{ session, entry }`), replacing `{ version, entry }`, with `decodeWire` / `encodeWire`.
  - `ActivityLog.socket`, `layerSocket` and `layerHeadless` stream a session to a devtools server (`DEFAULT_SERVER`, port 4775), replaying the newest frames and the session's start on each reconnection.
  - `Sessions` (`@thomasfosterau/legation-devtools/Sessions`) holds the sessions a devtools server receives and links a client's push to the server entries that handled it.

- f6b0042: New `StreamQuery` and `MutationCommand` modules connect the engine to Effect UI (`effect/ui`). `StreamQuery.Service(read)` defines an Effect UI stream query whose values are the client's answers to a read, holding back a cold, empty answer for a short grace so a component doesn't flash empty before the first pull. `MutationCommand.Service(mutation)` defines an Effect UI command that issues the mutation, optionally waiting for the server's acknowledgement (`acknowledge: true`, succeeding with `Outcome`) or for the refetch after it (`afterRefetch`). Both are on the root entry and have their own subpaths.

  The `effect` peer floor rises to `^4.2.0`, the first release with `effect/ui`.

- d0f6bb6: Report client handlers that don't replay the same way. Every optimistic `mutate` now runs the mutator's local handler a second time over the same rows into a recording writer (its writes not applied), and reports `Problems.HandlerNotReplayable` when the handler changed its args (`MutatedArgs`) or the two runs wrote differently (`DifferentWrites`), once per mutator and kind. The check is always on and costs one extra handler run per mutate.
- f1fa963: Bound every HTTP request legation sends, so a server that accepts a request and never answers fails the call instead of holding it. Each adapter takes a `requestTimeout` option (a `Duration.Input`, default 30 seconds) covering the whole exchange, from sending the request to reading its answer:

  - `JsonApiBackend` (and `JsonApiSync.layer`, which passes it through): a read, write or atomic batch past the bound fails with a `BackendError` that says it timed out.
  - `RoomTransport` and `BindingTransport` (`@thomasfosterau/legation-alchemy-cloudflare`): a push, pull or read past the bound fails with a `TransportError`.
  - `RpcTransport.fromOrigin`: each call over the HTTP fallback carrier fails with a `TransportError` past the bound. The WebSocket keeps its own `fallback.primaryTimeout`.

- 3814a72: Hydration can check snapshot rows against the client's collections. `Hydration.hydrate`, `hydrateIfEmpty`, `hydrateUnpulled` and `makeGate` take an optional `{ collections }` (`Hydration.HydrateOptions`). Given it, every row is decoded with its collection's row codec before anything is written. A row that fails, or whose collection the client does not declare, fails the whole hydrate as a `StoreError` naming the collection, the row id and the failing paths, never the value. An engine host checks with its `registry` (or `nodes.collections`), and the SvelteKit `clientRuntime` with its `nodes.collections`.
- 0927918: Paged reads can be defined as classes shaped like Effect UI's `Query.InfiniteService`. `Query.InfiniteService<Self>()(name, { args, read, pageSize })` is a read class whose success is its pages: `get`, `changes` and `peek` return the window's rows split by `pageSize`, `loadMore(args)` widens the window by a page and resolves with `{ pages, hasMore }`, `reset(args)` collapses it, and `items(pages)` flattens them. Every call at the same args on one Client shares the page count. `changesWithMore(args)` streams `{ items, pages, more }`, where `Query.More` is `End`, `Available`, `Loading` or `Failed { error }`.

  In `@thomasfosterau/legation-svelte`, `useQuery(Def, () => args)` of an infinite class returns `{ items, pages, more }` with `loadMore` and `reset`, and `useQueryMany(Def, () => argsList)` reads one class at many args as keyed results `{ args, result }` with `get(args)`, as Effect UI's `queryMany` entry does. The hooks' `More` is now `Query.More`.

- ae87b30: Show a Client's live reads in the devtools.

  - `Client.ledger` streams the Client's window ledger now and on every change: each read it registers, with its observers and pins, its windows and whether each is pulled, the entry that covers it, and when a released read's idle time to live ends. It never carries rows.
  - `DevtoolsOptions.client` feeds the new `DevtoolsCore.reads`, and the overlay's Reads tab lists those reads by collection, with "Show active", a find field and each read's lifecycle from the activity log.

- 8e66e67: Report diagnostics through a `Problems` sink shaped like Effect UI's `Query.Problems`.

  - New `Problems` module (on the root entry and the `./Problems` subpath): `Problems.Any` (`{ _tag, message }`), the `Problems.Problems` reference (`(problem) => void`, defaulting to `console.warn(problem.message)`), `Problems.report`, `Problems.layer(sink)` and `Problems.layerLog`, which logs each problem at `Warning`.
  - Developer-actionable warnings that were log lines are now problems: `Problems.RelatedWithoutRegistry` (engine host), `Problems.RejectionContradicted` (client engine), `Problems.PullViewUnsettled` (sync server), `SqlBackend.InexactJsonNumber`, `ElectedHost.LocksUnavailable`, `HttpCacheInvalidation.CacheTagBudgetExceeded` and the Svelte `SnapshotNotTaken`. Apps that read them from the log provide `Problems.layerLog`.
  - `SqlBackend.InexactJsonNumber` is now a problem class (`Schema.TaggedClass`) rather than a tagged error, and its `message` is a getter.
  - An engine host given two request handlers of one kind reports `Problems.DuplicateName`; the later handler still wins.
  - The Svelte client reports `SnapshotNotTaken` when the host never answers the snapshot within `hydrateTimeout`, as well as when the offer fails.

- c956bc5: Add `ReplicaReactivity`, which publishes each change the replica reveals (a pull, a rebase, an optimistic write or its reversal) to `effect/reactivity`'s `Reactivity` service as one invalidation keyed `{ [collection]: [rowIds] }`, so an Effect UI query or a `Reactivity.query` atom keyed on a row re-runs when the replica changes it. `ClientEngine` gains `revealedChanges`, the scoped subscription it reads.
- 02eac96: Wire change: the `push`, `pull` and `read` sync RPCs gain an error variant, `VersionNotSupportedError`, beside `SyncRpcError`. A schema-version rejection now reaches clients on the RPC carrier as itself, so `onUpdateNeeded` and the `UpdateNeeded` engine event fire over `RpcTransport.fromOrigin` and `Client.make({ transport: { url } })`, and `Transport.withFallback` no longer sidelines a healthy primary for it. `SpecExport` lists the variant. A client built before this release can't decode the variant: the rejected call fails with a defect (that call only), and the client recovers on reload, as an obsolete build is expected to.
- e82e933: `PgExecutor` starts each push's transaction with `BEGIN ISOLATION LEVEL SERIALIZABLE`, through effect's `SqlClient.BeginTransaction`, instead of following `BEGIN` with `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`: one round trip fewer per push (two through Hyperdrive or a pooler).

  - `SqlExecutor` has a new optional `serializableTransaction`. When the dialect has a `serializable` statement (`Sql.postgres`), `SqlBackend` runs each push in it if the executor provides one, and otherwise falls back to `transaction` with the statement first, as before. A wrapper that overrides `transaction` should override `serializableTransaction` too, or drop it.
  - `PgExecutor` refuses a push nested in a transaction of the same client with a `BackendError` rather than running it as a savepoint at the outer transaction's level, so a nested push still fails as it did.
  - `PgExecutor.Client` now picks `transactionService` as well as `unsafe` and `withTransaction`. Every `effect/sql` client has it.
  - The `effect` peer floor rises from `^4.0.0` to `^4.0.6`, the first release with `SqlClient.BeginTransaction`.

- d950c7b: Reads and writes can be defined as classes shaped like Effect UI's. `Query.Service<Self>()(name, { args, read })` names a read with typed args: its statics `get`, `changes` (an `AsyncResult` stream), `peek`, `prefetch` and `invalidate` match Effect UI's `Query.Service`, and `answer`, `changesWithCompleteness`, `subscribe`, `unsubscribe` and `total` extend them; `success` decodes the rows and `idleTimeToLive` holds its windows. `Mutation.Service<Self>()(name, { args, error })` defines a write as Effect UI's `Command.Service` does: `toLayer` attaches the optimistic body (written with `Mutation.put`, `del` and `get`), `make(args)` issues it, and `Mutation.afterRefetch(budget)` holds `Client.mutate`'s success until the pull that covers it lands. `.definition` is the plain record the server's handlers take.

  `Client.query`, `observe`, `answer`, `observeAnswers`, `subscribe` and `unsubscribe` take a read class with its args, and `mutate`, `mutateWithAck` and `beginFormMutation` an issued mutation; their `(name, args)` forms are deprecated. `Client.make` and `Client.connect` take the classes as `mutations`, reading each body from context (`Mutation.registryFrom` builds a registry from them). `EngineAtoms` gains `query(Def, args)`, and its mutation atoms take an issued mutation. In `@thomasfosterau/legation-svelte`, `useQuery(Def, () => args)` and `useAnswer` take a read class, `useMutation(Def)` and `useMutationWithAck(Def)` return a call with `isRunning`, and `useMutationState(Def)` scopes to one class; `useNamedQuery` and the no-argument mutation hooks are deprecated.

  Breaking: the deprecated `Mutator` alias is gone from the root entry; use `Mutation`.

- 7acc6bf: `SqlBackend.ledgerMigrations()` ships the mutation ledger's schema as an `effect/sql` `Migrator` loader. Its steps are idempotent, so a ledger created by hand from the README, with or without the `rejections` column, adopts it without error.
- c956bc5: Client pull and push spans carry a `trigger` attribute saying what started them (`poke`, `visibility`, `connectivity`, `reconnect`, `interval`, `mutation`, `push`, `subscribe` or `manual`). `Telemetry` documents the `Trigger` union and adds `CurrentTrigger` and `withTrigger`, so a caller can name the trigger of a pull or push it runs.
- 33cf396: Report `Problems.UncoveredWrite` when a mutation's optimistic write lands on a row no active subscription admits, either as the row was before the write or as written, so the write would disappear from the view once the mutation is confirmed. It names the mutator, the collection and the row id, never the value, and is reported once per mutator and collection. Deletes never report, and a paginated window counts by its predicate, not its limit.
- f47b247: Rebuild `BusBrokers.makeWebSocketBroker` on Effect's `Socket`, so a relay that closes or errors is seen and re-dialled instead of silently stopping invalidations. Breaking on `./internal`:

  - `makeWebSocketBroker(options?)` now takes the `Socket.Socket` from context (build it with `Socket.makeWebSocket(url)` and your runtime's `WebSocketConstructor`) and needs a `Scope`; `WebSocketLike` is removed.
  - A dropped connection is re-dialled on `options.retry` (default: exponential back-off from 200 ms, capped at 5 s, forever). When that schedule ends, every subscription fails with the new `WebSocketBrokerError`.
  - `publish` goes through the socket's writer and fails with a `WebSocketBrokerError` instead of dying when the relay is down past `options.timeout` (default 5 s) or the send throws.
  - `BusBroker` takes an error type, `BusBroker<E = never>`. `InvalidationBus.makeSerialized` accepts any broker: it logs and drops a failed publish, and logs a failed subscription at `Error` and ends the bus's stream, so sessions fall back to pulling.

### Patch Changes

- 4548832: Fix the Atom surface (`EngineAtoms`, `LiveQuery`):

  - `EngineAtoms.fromLayer` keeps its runtime alive, so the engine is built once per registry instead of being rebuilt (store reopened, sync restarted) each time every engine atom unmounts. Disposing the registry releases it.
  - `mutation` and `mutationWithAck` run overlapping calls concurrently instead of interrupting the call still running. The new `mutationWithAckFor(key)` gives a caller its own atom, so it gets its own authoritative outcome.
  - Live query, named query, aggregate and `mutationsFor` atoms are memoised with `Atom.family`, so an atom nothing holds can be collected instead of being cached forever.

- 8051252: The sync server now removes superseded CVRs: each lineage keeps its two newest, so memory, `KeyValueStore` and Durable Object CVR stores stay bounded per client group. Stored CVRs gain an optional `previous` cookie; CVRs stored before it still read back. The Redis Streams bus broker trims its stream on every publish (`maxLen`, default 10,000).
- 02eac96: `Transport.withFallback` takes pokes from the primary alone while its poke stream is up, and from the fallback only while it is down, so a `RpcTransport.fromOrigin` client holds one poke subscription (not a WebSocket and a held-open HTTP POST) and sees each poke once. A failed poke stream, either carrier's, is resubscribed on the new `pokeRetry` schedule instead of being dropped for good, and the combined stream no longer fails or completes because one leg did.
- 60422ea: Fix HTTP adapter bugs. `JsonApiBackend`'s per-resource `POST` and `PATCH` requests now carry `Content-Type: application/vnd.api+json` (they went out as `application/json`), and `GET` and `DELETE` requests send `Accept` only, so a cross-origin read is no longer preflighted for its content type. `JsonApiBackend` and `CollectionLoader` release every response body, read or not, so a run of error answers no longer holds connections open. `CollectionLoader.loadOne` URL-encodes the resource id. `RpcTransport.fromOrigin`'s HTTP fallback no longer sends `b3` / `traceparent` headers, so a cross-origin sync server needs no CORS allowance for them; `JsonApiSync.layer` and `JsonApiBackend.make` document what a cross-origin REST API needs.
- b6a0249: Resolve a nested `Exists` (one inside another's `where`) innermost first, in every backend (ADR-0028 §3):

  - `Predicate.resolveExists` resolves the inner `where` before handing a node to its resolver, so `MemoryBackend` and `Related.resolveExistsLocally` no longer treat a nested `Exists` as always true.
  - `SqlBackend` reads each level through its own mapping (`readRelation ?? table`, tombstone, NULL foreign values dropped) instead of compiling it against a table named after the collection.
  - `SqlBackend` now reads a foreign mapping's tombstone columns when it resolves an `Exists`, so a tombstoned foreign row no longer satisfies a correlation when the tombstone tests a column other than the foreign field.
  - `Sql.compileWhere` leaves NULL foreign values out of an `Exists` subquery (`foreignField IS NOT NULL`).
  - `BackendContract` adds rule 16: a backend resolves a nested `Exists` innermost first, or refuses it.

- 8051252: The sync protocol now rejects numeric values JSON can't carry: `mutationId` and `lastMutationIds` values must be non-negative integers, and `createdAt` and numeric row versions must be finite. No stored data changes, since JSON never carried these values.
- 02eac96: A sync RPC handler that dies no longer leaks its defect to clients or ends their poke stream. `RpcTransport.layerHandlers` logs the defect and fails only that call (or poke stream) with a generic `SyncRpcError`; the `pokes` RPC now declares `SyncRpcError` as its error. `RpcTransport.fromRpcClient` maps any defect that still crosses the wire to a `TransportError`, so `withFallback`, the engine's retry and `surfaceFailure` handle it. Serve the group with `RpcServer.layer(SyncRpcs, { disableFatalDefects: true })` so a defect outside the handlers fails only its own call.
- 38a941f: `RpcTransport.layerHandlers` documents that a typed failure (a `TransportError` from the handler, the backend or the identity resolver) reaches the client with its message, unlike a defect, which stays in the server's log.
- 50f0d0b: `Query.InfiniteService` widens and resets its window in place over an engine-backed view, instead of opening a new observation on each load more. It shares this paging with `useConnection` through the new internal `Paging` module (`@thomasfosterau/legation/internal`). A read with `include`, or a mirror-backed view, still resubscribes at each new page count. A failed widen in place now falls back to the pages held before it and reports the failure, as a resubscribing one does.
- 7acc6bf: `SqlBackend` sends no `SAVEPOINT`, `ROLLBACK TO SAVEPOINT` or `RELEASE SAVEPOINT` to an executor with `transactional: false` (D1), where a savepoint would open a transaction the backend doesn't control or be refused. A rejected mutation's writes then stay committed on D1, as `D1Executor` and `SqlBackend` now document: on D1, reject before writing.
- 7acc6bf: `PollingHintSource` takes a `dialect` option and quotes its detector query with it (it was always SQLite's quoting). A failed poll is now logged at `Warning`, once per collection until a later poll of it succeeds, instead of being skipped silently, and a defect in the poll loop is logged and reported.

## 0.7.0

### Minor Changes

- a212238: `BackendContract`'s rule 11 parks its `contract/count-up` handler through a `ParkGates` service instead of a process-global gate map, so a backend whose handlers run outside the harness's process (a Worker, a remote room) can provide gates that reach the harness. The backend under test provides the service to its handlers, and `verifyBackendContract` opens its gates on the same instance: it now requires `ParkGates` (`Effect<void, ContractViolation, ParkGates>`). `layerParkGates` and `makeParkGates` are the in-memory implementation.

  **Migration** (all on `@thomasfosterau/legation/internal`):

  - `BackendContract.park(gate)` is gone. A `contract/count-up` handler takes the service when it is built and calls `gates.park(args.gate)` between its read and its write: `const gates = yield* BackendContract.ParkGates`.
  - `BackendContract.memoryHandlers` is now `BackendContract.makeMemoryHandlers`, an effect that needs `ParkGates`: `MemoryBackend.make(yield* BackendContract.makeMemoryHandlers)`.
  - Provide one `ParkGates` to both the backend's construction and `verifyBackendContract`, for example with `layer(BackendContract.layerParkGates)(...)` from `@effect/vitest`, or `Layer.provideMerge(BackendContract.layerParkGates)` under a backend layer.

- a212238: Mutation ids, client group ids and row ids are now branded types, so the compiler rejects one where another is expected: `MutationId` (a branded `number`), `ClientGroupId` and `RowId` (branded `string`s). They are defined in `Protocol` (`@thomasfosterau/legation/internal`) and re-exported where apps use them: `Client.ClientGroupId`, `Client.MutationId`, `Backend.ClientGroupId`, `Backend.MutationId` and `Collection.RowId`. A node's `Node.Id` is now a `RowId` too, so every node id works wherever a row id does.

  The brands are compile-time only: the wire format, the stored formats and the runtime values don't change, and no migration of data is needed.

  **Migration.** Each brand's schema has a `make` constructor for literals and values you mint yourself:

  - `Client.make`, `ClientEngine.make` / `layer`, `Transport.makeInMemory`, `RpcTransport`, `ElectedHost.run`, `JsonApiSync.layer` and `Hydration` snapshots take a `ClientGroupId`: replace `clientGroupId: "g1"` with `clientGroupId: Client.ClientGroupId.make("g1")`. SvelteKit's `clientGroupId(cookies)` already returns one.
  - A `Backend.SyncContext` (from an identity resolver, a `RestHandlers` `context`, or a direct `backend.applyMutations` call) carries a `ClientGroupId`: use `Backend.ClientGroupId.make(...)`.
  - A `Protocol.Mutation` built by hand (seeding a backend with `applyMutations`, `Server.mutate`) needs `mutationId: Client.MutationId.make(n)`. `lastMutationIds` maps are `Record<string, MutationId>`.
  - Row ids read from the engine (`row.id` from a query, patches, CVRs, `ChangeHint.ids`, `SeedRow.id`, `Backend.getRows`) are `RowId`. A backend or handler that returns `ChangeHint`s builds their ids with `Collection.RowId.make(id)`; a row id mapped from your own data (a JSON:API resource id, a SQL column) needs the same.
  - Write inputs still take plain strings: `LocalWriter` and `BackendWriter` (`put` / `del` / `get`) and `Server.broadcast`'s `ids` accept a `string` id, so handlers that mint ids from their args don't change.
  - Code generic over a schema's codec, such as `Schema.Codec<A>`, should take the encoded type too (`Schema.Codec<A, I>`) so a branded type isn't widened back to its unbranded encoding.

- a212238: **Breaking:** `Edge.one`, `Edge.many` and `Edge.paginated` now discriminate on `_tag` instead of `kind`, and so do the `Incremental` / `Derive` join options (`JoinOptions._tag: "inner" | "left"`). Edges and join options work with `P.isTagged`, `Match.tag` and the other `_tag`-based helpers. The tag values are unchanged, and no wire or storage format carries an edge's discriminant, so nothing persisted needs a migration. `Collection.Relationship.kind` and `Query.EdgePlan.kind` are unchanged.

  `@thomasfosterau/legation-jsonapi`: the edges `NodeBridge.fromResource` derives carry `_tag`, as above.

  Migration:

  - Read an edge's variant with `edge._tag` (or `P.isTagged(edge, "one")`, `Match.tag("one", …)`) where you read `edge.kind`.
  - Pass `_tag: "inner"` / `_tag: "left"` to `Derive.join`, `Incremental.makeJoin` and `Incremental.joinFromScratch` where you passed `kind`.
  - An edge written as a literal object (`{ kind: "one", target, via }`) becomes `{ _tag: "one", target, via }`; one built with `Edge.one` / `many` / `paginated` needs no change.

- e671751: Observed reads now carry the view's typed `ClientViewError` instead of dying with a defect. `Client.observe` and `Client.observeAnswers` (`ObserveOf`, `ObserveAnswersOf`), `Query.observe`, `Related.observe` / `observeWith`, `Related.related` / `relatedWith`, `ClientView.related` and the JSON:API `Relationships.observe` / `related` streams are now `Stream<…, ClientViewError>`. A registration the view refuses when an observed read starts, or a read of the view that fails while it runs (the root, or a foreign collection of a join), ends the stream with that error; the read's registration is released as before.

  The Svelte read hooks (`useQuery`, `useAnswer`, `useConnection`, `useNamedQuery`, `useAggregate`, `useAggregateGrouped`) are now `Live<A, ReadError>` (`ReadError` is `ClientViewError`, exported from the package root): a failed read is an `AsyncResult.Failure` whose cause carries the error, and `promise` rejects with the error itself rather than a squashed defect.

  **Migration.**

  - Code that runs an observed read in an effect with an error channel of `never` now sees `ClientViewError`: handle it (`Stream.catch`, `Effect.catchTag`) or keep the old behaviour with `Stream.orDie`.
  - A type annotated `Stream.Stream<ReadonlyArray<Related.RelatedRow>>` (or `Stream.Stream<Client.Answer>`) for one of these streams adds `ClientView.ClientViewError` as its error type.
  - A custom `ClientView` implementation's `related` may now return a stream that fails with `ClientViewError`; one that never fails still satisfies the type.
  - A Svelte annotation `Live<ResolvedRows<R>>` (or `Connection`'s rows) becomes `Live<ResolvedRows<R>, ReadError>`. A `failed` snippet or a `{:catch}` that inspected the squashed defect now receives the tagged error and can match on its `_tag`.

- 5b65c8f: Each module the root entry re-exports as a namespace is now also its own subpath, named after the namespace, as Effect's own packages are laid out: `import * as Node from "@thomasfosterau/legation/Node"` is the root's `Node`. The engine seams stay on `@thomasfosterau/legation/internal` only, and the deprecated `Mutator` alias has no subpath (use `/Mutation`). Nothing is removed: imports from the root entry keep working.
- e671751: The carrier seams' subscriptions are now streams instead of pull-style `{ take }` handles. `MirrorChannel.subscribe`, `BusBroker.subscribe`, `InvalidationBus.subscribe` and `FanoutBroker.pokes` return `Effect<Stream<A>, never, Scope>`: the subscription is still open once the effect completes, so nothing published afterwards is missed however late the stream runs, and it still closes with the scope. The stream is single-use, keeps arrival order, and ends when the scope closes. Buffering is unchanged: the in-process bus, the memory broker and the in-process fan-out broker stay bounded and dropping; the listener-backed carriers stay unbounded. `MirrorChannel.MirrorInbox`, `InvalidationBus.HintSubscription` and `FanoutBroker.TopicPokes` are removed.

  **Migration.**

  - A consumer that looped on `take` runs the stream: replace `const sub = yield* bus.subscribe; yield* Effect.forkScoped(Effect.forever(sub.take.pipe(Effect.flatMap(handle))))` with `const hints = yield* bus.subscribe; yield* Effect.forkScoped(Stream.runForEach(hints, handle))`. The same goes for `channel.subscribe` and `broker.pokes(roomId)`.
  - A custom `BusBroker` or `MirrorChannel` over an event source no longer feeds a queue by hand: build the stream with `Stream.fromEventListener` (or `Stream.callback`) and open it with `MirrorChannel.subscribeNow`, as in `subscribe: MirrorChannel.subscribeNow(Stream.fromEventListener(socket, "message").pipe(Stream.map((event) => event.data)))`. A broker over a `PubSub` returns `Effect.map(PubSub.subscribe(hub), Stream.fromSubscription)`. A custom `FanoutBroker.pokes` returns a stream the same way.

- 99d89bb: The client sync loop records three more metrics (on `Telemetry` in `@thomasfosterau/legation/internal`): `legation_client_sync_retries_total`, one per retry a push, pull or poke-stream policy schedules, with an `operation` attribute (`Telemetry.syncRetries(operation)` is one operation's series); `legation_client_pokes_received_total`; and `legation_client_poke_latency_ms`, the time from a poke arriving to the pull it started settling. The in-process `FanoutBroker` counts the poke batches a behind room's full hub drops (`legation_fanout_pokes_dropped_total`). Retry and fan-out behaviour are unchanged. `verifyBackendContract`'s doc comment shows it run from `@effect/vitest`'s `layer(...)`.
- e671751: `ClientEngine.EngineEvent` and `RowChange` gain `$is` / `$match` tag helpers beside their plain tagged unions: `ClientEngine.EngineEvent.$is("PullCompleted")` narrows an event and `ClientEngine.EngineEvent.$match(event, { … })` matches every tag; `RowChange.$is("exit")` and `RowChange.$match({ … })` do the same for a row change, keeping its row type. The unions, and how their values are built, are unchanged.
- 3ea8640: Failures that a caller can act on are now typed errors or `Result`s instead of throws and defects, and background work reports how it stopped.

  **Sync loop.** `ClientEngine.runSync` is now `Effect<void, never, Scope>`: it never failed (each leg retries and then surfaces its failures on `syncFailures`), and its type now says so. A leg that dies (a defect in a transport stream, for example) is logged at `Error` with its cause and handed to any installed `ErrorReporter` (`Effect.withErrorReporting`), where before it stopped without a trace. `Client.make` and `JsonApiSync.start` no longer wrap the loop in `Effect.orDie`. Migration: drop any `Effect.orDie`, `Effect.ignore` or `catchTag` you applied to `runSync`; a `catchTag` on it no longer type-checks.

  **One-shot reads fail with the view's error.** `Query.run`, `Query.runRows`, `Related.query`, `Related.queryRows`, `Related.queryWith`, `Related.resolveExistsLocally` and `legation-jsonapi`'s `Relationships.query` now fail with `ClientViewError` when the view cannot be read (a store error, or a mirror that lost its host), where they died before. `Client.query` and `Client.answer` already declared that error and now fail with it. Migration: handle (or `Effect.orDie`) the new error channel where you call these directly.

  **Live joins end instead of hanging.** A `Related.observe` join (and every observed read with `include`) whose base or foreign observer dies now ends with that defect; before, the join stopped emitting and never ended. The auto-subscribing relational read (`Related.related`, `Related.trackEdges`) logs a failed read of its base rows and reconciles again on the next change, rather than dying.

  **Reads are compiled when the effect runs.** `Client.query`, `Client.answer`, `Client.observe`, `Client.observeAnswers`, `Client.coverageOf`, `Query.run`, `Query.runRows` and `Query.observe` compile the read when the effect or stream runs, so an unknown collection or edge (a read that bypassed `Query.Validate`) is a defect of the effect, not an exception thrown at the call. `Query.planResult` is new: the `Result` that `Query.plan` throws from and `Query.tryPlan` fails with.

  **`FractionalIndex` (`/internal`).** `generateBetween` and `generateNBetween` return `Result<…, InvalidBounds>` instead of throwing, and `InvalidBounds` is exported. `generateNBetween` now checks its bounds even for a count of 0. Migration: unwrap with `Result.match` (or `Result.getOrThrowWith(result, identity)` where your bounds are ordered by construction).

  **`FilterCorpus` (`/internal`).** `resolveSeed` returns `Result<number, InvalidCorpusInput>`; `generateRows` and `generateCorpus` fail with `InvalidCorpusInput` for a row count below `minimumRows`, where they threw (a defect) before. `InvalidCorpusInput` is exported. Migration: `Result.getOrThrowWith(FilterCorpus.resolveSeed(env), identity)` at a test's module top level, and handle or `orDie` the new error channel.

  **`legation-jsonapi` URL encoding.** `JsonApiQuery.canonical`, `toRequestOptions`, `buildQueryString` and `flatFilter` keep their signatures and still throw a `QueryError` for input they refuse; internally each is now a `Result`, so `urlReads(…).canonical` and the `defaultEncoder` fail with that `QueryError` directly. A filter tree that the flat codec cannot encode is now a `QueryError` from `flatFilter` and `buildQueryString`, where it was a `SchemaError`.

  **`legation-alchemy-cloudflare`.** `BindingTransport` reads a failed call's error body without throwing inside its promise; the `TransportError` it fails with is unchanged.

### Patch Changes

- 39b395c: `Client.subscribe` now fails with the view's typed `ClientViewError` when the view refuses a window's registration (a mirror or store failure), instead of dying with a defect. The refused pin is not counted, so a later `subscribe` registers the window afresh. An observed read whose registration is refused fails its stream the same way, with the ledger rolled back.
- 4b84a47: `ClientStore.makeMemory`, `Cvr.makeMemoryStore`, `FanoutBroker.makeInProcess`, `Introspection.fromServices`, `MirrorChannel.makeLoopbackPair` and `JsonApiSync.start` now run under a named span (`legation/ClientStore.makeMemory`, …). They are still `Effect` values, so callers don't change.
- 6a87c19: Reusable operations are now `Effect.fn` / `Effect.fnUntraced` functions instead of arrows returning `Effect.gen`. Operation-level calls now emit a tracing span named `<package>/<Module>.<op>`: in `@thomasfosterau/legation`, for example `legation/Client.make`, `legation/Client.connect`, `legation/ClientEngine.pushClaimed`, `legation/ClientEngine.applyPull`, `legation/ClientEngine.seed`, `legation/ClientEngine.ensureSubset`, `legation/SyncServer.readPullOnce`, `legation/Server.mutate`, `legation/Mirror.read`, the `legation/Hydration.*`, `legation/Transport.*` and `legation/Paced.*` constructors, and the `legation/BackendContract.rule*` conformance steps; in `@thomasfosterau/legation-browser`, `legation-browser/BackgroundSync.flush` (renamed from `legation.backgroundSync.flush`), `legation-browser/ServiceWorkerHost.start`, `legation-browser/ElectedHost.run` and others; in `@thomasfosterau/legation-jsonapi`, `legation-jsonapi/JsonApiBackend.getRows`, `.sendAtomic`, `.applyAtomic`, `.applyMutations` and the `CollectionLoader` / `JsonApiFacade` handlers; in `@thomasfosterau/legation-alchemy-cloudflare`, `legation-alchemy-cloudflare/Worker.routeSync` and `legation-alchemy-cloudflare/DurableFanoutBroker.make`. Per-row, per-poke and per-change internals (overlay replay, patch apply, live views, the store's journal, the join engine, CVR diffs, fan-out) stay untraced. Types and behaviour are unchanged; a trace that filtered on `legation.backgroundSync.flush` should match the new name.
- 0ece363: `EngineHost` keeps its in-flight host requests in a `FiberMap`. A second `HostRequest` a mirror sends under a request id still in flight now interrupts the first and answers the second, where both used to run and a cancel reached only the newer one. Paced mutations, `Subscriptions`' grace timers and the related-rows join's foreign observers now run their keyed background fibers on `FiberMap` too, with no change in behaviour.
- a212238: The Redis Streams broker's reader (`BusBrokers.makeRedisBroker`) retries a failed step with `Effect.retry` over a capped exponential `Schedule` instead of a hand-rolled back-off loop. The back-off (200 ms, doubling, capped at 5 s), the outage logging (a warning on the first failure, debug per further retry, info on recovery) and the resume-from-last-ID behaviour are unchanged.
- 5b65c8f: `SqlBackend` decodes the mutation ledger's `rejections` column with a schema (a JSON object of mutation id → reason string). A stored value of any other shape, such as a JSON array or a non-string reason, now fails the push with a `BackendError` instead of being read loosely. The column's format is unchanged.

  `JsonApiBackend` decodes each member of a write's `relationships` before deriving the hint's linkage. A member that is not a JSON:API relationship object is left out of the linkage, as one without `data` already was, instead of failing with a defect.

## 0.6.2

### Patch Changes

- caa0dfe: A few reads of untyped values use guards instead of casts. Valid data behaves as before; on malformed data, `BackendContract` reads a non-numeric counter row as absent, and the Durable Object binding transport falls back to its default message for a non-string error body.
- d4ffe63: JSON is encoded and decoded through Schema's JSON codec. The text is byte-identical; a value with no JSON text (`undefined`, a function, a `BigInt`, a cycle) now fails with a `SchemaError` instead of a `TypeError` or an `undefined` result.

## 0.6.1

### Patch Changes

- a6cb2f0: Doc comments no longer cite issue numbers.
- 7cd6f7f: Doc comments no longer cite tracker issues; each now says what it meant in its own words. No behaviour changes.
- cfa9b14: A streaming host request no longer waits forever on a host that never answers (#628). The host now replies `Started` as soon as it accepts a streaming request, and `Mirror.stream` fails with `Unanswered` when no first reply arrives within `requestTimeout`; after that a stream may stay quiet as long as it likes. `HostResponseOutcome` gains the additive `Started` case: a host that predates it is acknowledged by its first `Item`, `End` or `Failure`, and a mirror that predates it ignores the reply.
- fc73997: A tab mirroring a host engine no longer calls an answer complete before the rows of the pull that covers it have reached the tab (#672). The host now sends a registration's current rows, and restarts its broadcast from a fresh observation, before it sends the mark that calls the registration pulled. A mirror also ignores a key's mark until that key's rows have arrived since it took an interest in it, so a mark broadcast for another tab's registration, or one from an older host, can't make it answer early. The mirror protocol is unchanged.

## 0.6.0

### Minor Changes

- a7d5a09: **Breaking:** `Transport.makePokeHub` is no longer exported. The poke hub was always the sync server's internal piece, and it now lives in a private `PokeHub` module that is on no entry. Nothing replaces it on the public surface: a carrier reads a client group's pokes through `ServerHandler.pokes`, as before.

  `Transport.layerInMemory` takes an optional second argument, `makeInMemory`'s `InMemoryOptions`, so the credentials each call presents can be set on the layer too. `Hydration.snapshot` now builds its request-scoped store and its in-process transport from fresh layers (`Layer.fresh`). Its requirements are unchanged, and no two renders share a store or a carrier.

  Some declarations now live in private modules and are re-exported or imported back under their old names, so their names, entries and types are unchanged: `Predicate.holds`, `Predicate.fieldValue`, `Incremental.deltaFromChanges`, `Node.make`'s default for `Edges` (still `{}`), and the `hydrated` and `pulled` wire fields.

## 0.5.0

### Minor Changes

- f1f0092: Per-request backends (#681). `Backend.perRequest(acquire)` builds a `Backend` whose store is acquired in a request's `Scope` and released when it closes, for a store whose connection is valid only within the current invocation (Hyperdrive) or must not be shared across requests; the services `acquire` needs beside its `Scope` are captured where the returned effect runs. `Backend.forRequest(backend)` is the backend one request runs against: one acquisition for a per-request backend, the backend itself otherwise. The sync server (`Server.make`, `SyncServer.make*`), `SyncServer.readSubsets`, `SyncServer.readTotal` and `Authorization.namedSet` now run each push, pull and read against one `forRequest` acquisition, so a push's `applyMutations` transaction, mutation-id claims included, stays on the connection that acquisition holds (Backend guarantee 1), while the server's CVRs, bus and named-set cache stay per server. Called directly, a per-request backend acquires once per call.
- 584ea1c: The incremental operator algebra on `./internal` is typed by its row (#562). **Breaking for adapter authors**, at the type level and in one runtime shape.

  - **`Incremental`**: `Row<A>`, `Delta<A>`, `Operator<A, B>`, `Group<A>`, `OrderedWindow<A>` and `JoinOperator<L, R, C>` carry their value types. `makeFilter<A>` returns `Operator<A, A>`, `makeMap<A, B>(f: (value: A) => B)` returns `Operator<A, B>`, `makeGroupBy<A>` returns `Operator<A, Group<A>>`, and the `*FromScratch` references follow. `JoinOptions<L, R, K, C>` types `leftKey: (value: L) => K` and `rightKey: (value: R) => K` with one shared key type `K` (so the two sides' keys are checked against each other) and `combine?: JoinCombine<L, R, C>`. `makeJoin` and `joinFromScratch` are overloaded: with a `combine` (`CombinedJoinOptions`) the joined value is its `C`; without one it is the new `Joined<L, R>` (`{ left, right }`).
  - **`Derive`**: `Source<A, E>` (was `Source<E>`), `Row<A>` and `DerivedResult<A, E>` take the row type. `map<A, B, E>(source: Source<A, E>, f: (value: A) => B): Source<B, E>` (and `select`), `filter`, `distinct` and `orderedWindow` keep `A`, `groupBy` yields `Source<Group<A>, E>`, and `join` yields `Source<C, E | F>` or `Source<Joined<L, R>, E | F>` as above. `observed` yields `Source<unknown, ClientViewError>`: its rows are the store's untyped `LocalRow`s.
  - **`LiveView`**: `LiveView<A>`, `PositionedRow<A>` and the new `ValueRow<A>` carry the row value type, through `make`, `makeIndexed`, `put`, `del`, `result` and `retarget`. Both default to `unknown`, so existing `LiveView.LiveView` annotations are unchanged.
  - **Runtime change: a left join's unmatched right is now an `Option`.** `combine` receives `right: Option.Option<R>` (was `R | null`), and the default joined value's `right` is `Option.Option<R>` (`Option.none()` when unmatched, was `null`).

  Migrating: replace `Derive.Source<E>` with `Derive.Source<A, E>` (`Source<unknown, E>` for untyped rows), `Incremental.Row`/`Delta`/`Operator` with their parameterised forms, and drop the `as` casts in projections, predicates and key functions, which now receive the source's row type. In a left join, read the right side as an `Option` (`Option.match(right, { onNone, onSome })`, `Option.map`, `Option.getOrNull`) instead of testing it for `null`.

- 87e83f9: `Subset.TypedPredicate`'s (on `@thomasfosterau/legation/internal`) `isNull` and `isNotNull` take `field: keyof A & string` instead of an unused type parameter `K`. Calls are unchanged; only a call that passed the type argument explicitly (`isNull<"x">("x")`) needs it dropped.

### Patch Changes

- 515a427: `PgExecutor.make` accepts a driver's own client as well as the `SqlClient` service (#687). It now takes `PgExecutor.Client`, the two members it uses (`Pick<SqlClient, "unsafe" | "withTransaction">`), so an `@effect/sql-pg` `PgClient` (a `db.$client`, say) type-checks on effect 4.1.3 and later, where a driver's client extends `SqlClient`'s `Base` without the `SqlClient` type id, as well as on 4.0.0 – 4.1.2.

## 0.4.0

### Minor Changes

- da296dc: Out-of-band hints for the Cloudflare rooms (#679). `DurableFanoutBroker.publishOutOfBand({ shards, rooms, nodes, timeout? })` lets a cron or queue Worker that writes rows without a mutation poke every room leased on the write's topics, with each shard and room call bounded and fire-and-forget as in a room's own publish. `Room.make` takes a `hints` option, a `HintSource` the room runs on its bus; its doc comment and the README say that a polling source keeps the room from hibernating. `RoomObject` now extends `DurableFanoutBroker.PokeSurface`. In `@thomasfosterau/legation/internal`, `FanoutTopics.topicsForHints` derives the topics of a batch of change hints, the derivation `FanoutBus` publishes with.
- 9441aa0: Add `Client.answer(read)` and `Client.observeAnswers(read)`, which give a read's rows with their completeness beside them (#653): a `Client.Answer<R, G>`, `{ rows, completeness }`, where `completeness` (`Client.Completeness`) is `"complete"` when a pulled subscription covered the read or the server answered it, and `"partial"` when an uncovered read was answered from the replica (offline, or over a transport without `read`), which may hold fewer rows than the server. Both are checked and typed as `query` and `observe` are (`AnswerOf<G>`, `ObserveAnswersOf<G>`), so `answer.rows` holds the read's typed rows. An `observeAnswers` stream is partial until the read's windows are pulled, then emits the rows again as complete. Rows are called complete only when they were read after the pull marks that cover them: on each emission and each pull the Client reads the read's rows again rather than relabelling rows that may predate the pull. `query` and `observe` are unchanged. `ClientView` gains an optional `pulledChanges` stream, which the Client uses to judge a live read again after a pull, and an optional `queryRelated`, which reads a held relational read's current rows (a `Mirror` answers it from its host's rows). An engine-backed view's relational read now records pull marks under its relational key, as a pin with `include` does.
- 520e1c8: **Breaking:** `DuplicateNameError`'s `name` field is renamed `duplicate`. The old field shadowed `Error.name`, so `error.name` returned the duplicated name instead of `"DuplicateNameError"`; it now returns the error's own name.
- 20d9793: `HttpCache` (on `./internal`) follows the Option conventions, and `dist/` is emitted one module per source module, so a bundler drops every module an app doesn't reach: the error classes no longer share a chunk with the whole MemoryBackend graph (#678).

  Breaking, in `HttpCache`:

  - `ResponseCacheStore.match` answers `Option<CachedResponse>` (the new `CachedResponse` interface) instead of the hit or `undefined`.
  - `CachedResponseMeta` is a schema (`HttpCache.CachedResponseMeta`) as well as its type; `expiresAt` is optional rather than a required `number | undefined`.
  - `HttpCachePolicy`'s `timeToLive` and `tags` no longer accept an explicit `undefined`; omit them instead.

  New: `HttpCachePolicy.cacheable(response)` decides whether a network response is stored (by default `response.ok`).

- da04d41: A server-rendered snapshot can be hydrated into a store the tab does not own (#146, ADR-0021 amendment §6): the `hydrate` host-request kind.

  - **`Hydration.requests.hydrate`** (single-reply): the request is a `Hydration.Snapshot`, the response a `Hydration.HydrateOutcome`, `{ hydrated: boolean, reason?: "NotEmpty" | "AlreadyPulling" }` (`Hydration.HydrateDeclined`). A tab asks `mirror.request(Hydration.requests.hydrate, snapshot)`.
  - **`Hydration.hydrateUnpulled(engine, store, snapshot)`**, the empty-store gate: with the engine's pulls held it hydrates iff the store is empty (`Hydration.isEmpty`) and no pull has started since the engine was built; otherwise it answers `hydrated: false` with the reason and leaves the store untouched. The first of concurrent snapshots wins.
  - **`Hydration.makeGate(engine, store, { hold })`** and **`Hydration.handler(gate)`**: the gate a host serves the kind through. With `hold`, a gate made over an empty, unpulled store holds the engine's pulls until the first snapshot arrives or `hold` elapses.
  - **`EngineHost.run`** serves `hydrate` whenever it is given its `store` (as it serves the introspection kinds), and takes **`hydrationWindow`**, the `hold` for a cold host, so a first visit's snapshot is not beaten by the sync loop's connect pull. A store that is not empty is never held.
  - **`ClientEngine.withPullsHeld(body)`** runs `body` under the engine's pull lock, given the pull counters: a required member, so a hand-written `ClientEngine` must add it (one that spreads an engine, `{ ...engine }`, already has it).

- 82eb11e: **Breaking:** `Authorization.IdentityResolver.resolve` now receives the request's credentials (ADR-0035, #219). Its signature is `(request: IdentityRequest) => Effect<unknown, AuthorizationError>`, where `IdentityRequest` is `{ clientGroupId, credentials }`; a resolver written as `(clientGroupId) => …` becomes `({ clientGroupId }) => …`.

  - **`Authorization.RequestCredentials`** (new): an opaque, read-only view of the transport request's headers, with `header(name): Option<string>` (case-insensitive) and nothing that lists them; it prints as `RequestCredentials(<redacted>)`. Build one with **`Authorization.credentialsFromHeaders(headers)`** (a WHATWG `Headers`, any iterable of `[name, value]` pairs, or a plain record); **`Authorization.noCredentials`** has every header absent. **`Authorization.IdentityRequest`** and **`Authorization.CredentialHeaders`** are new types.
  - Only the resolver sees the credentials: `SyncContext`, middleware, auth filters, logs, spans and errors are unchanged and never carry them. A failing `resolve` still fails the request; to fail closed to anonymous, return the anonymous identity instead.
  - **`Transport.ServerHandler`**: `handlePush`, `handlePull` and `handleRead` take an optional second argument, **`Transport.HandleOptions`** (`{ credentials?: Option<RequestCredentials> }`); absent or `None` presents `noCredentials`. Existing callers compile unchanged.
  - **`RpcTransport.layerHandlers`** presents each RPC call's headers (the HTTP request's, or the WebSocket upgrade request's, merged with headers the RPC client attached to the call) as its credentials.
  - **`Transport.makeInMemory(handler, clientGroupId, options?)`** takes `{ credentials? }` (**`Transport.InMemoryOptions`**); without it the loopback presents `noCredentials`. **`Hydration.snapshot`** takes `credentials` for its in-process render, and **`Server.mutate`**'s `MutateRequest` takes `credentials` too.

- b0f51d9: **`Transport.makeInMemory`** gains per-call credentials and a failing offline mode (#649):

  - **`InMemoryOptions.credentials`** also accepts an `Effect<Option<RequestCredentials>>`, evaluated on every push, pull and read, so a loopback client whose session changes (a cookie jar a sign-in or sign-out writes) presents the current session's credentials.
  - **`setOnline(online)`** on the returned transport: offline, every push, pull and read fails with a `TransportError` and the status reads `"disconnected"`, until `setOnline(true)` (status `"connected"`). `setStatus` still changes only the reported status.
  - The returned transport is typed as the new **`Transport.InMemoryTransport`** (a `ClientTransport` with `setStatus` and `setOnline`).

- ed8dd92: **`Authorization.namedSet(backend, { source, where, member, maxAge })`** (new, with **`Authorization.NamedSetOptions`**): a `NamedSet` whose members are read through the `Backend` (#647). Its members are the distinct scalar `member` values of the `source` rows `where(context)` selects; `where` returning `None` (an anonymous viewer) binds the empty set without a read, and a `BackendError` becomes an `AuthorizationError` naming `source`, which binds the set to nothing.
- aab6099: **`Authorization.resolveContext(resolver, request)`** (new) builds the `SyncContext` a request runs under: the client group it names and the identity an optional `IdentityResolver` resolves from its credentials (ADR-0035). The sync server builds every push, pull and read context with it, and so does `RestHandlers` (#645).
- 3ca13de: `Sql.Dialect.boolean` (on `@thomasfosterau/legation/sql`) is typed `(value: boolean) => boolean | number` instead of returning `unknown`: the bind value is a boolean (PostgreSQL) or `0`/`1` (SQLite), as the two shipped dialects already return.
- 8a60f29: Typed query results from the node graph (#140). A read declared `as const satisfies Query.Read` (or written inline) keeps its literal collection, `include` keys and `order` tokens, and `Client.query` / `Client.observe` type its rows from the graph: `row.value` is the node's row (`Node.RowOf`), `row.related` carries exactly the included edges — a `one` edge's row or `null`, a `many` / `paginated` edge's rows — and reading an edge the read did not include is a compile error. The read is checked against the graph where it is used (`Query.Validate`): a collection, edge, `where` field or `order` token the graph does not declare fails to compile, naming the key. A dynamic read (`collection` typed `string`) is unchecked and resolves to untyped rows, as before.

  - `Node.registry` returns `Node.NodeRegistry<Nodes>`, carrying the union of its nodes' types; `Node.NodesOf`, `Node.NodeOf`, `Node.TypeOf`, `Node.FieldOf`, `Node.EdgeOf` and `Node.IsTyped` read it.
  - `Client.Client<Graph>`; `Client.make`, `Client.connect` and `Client.fromView` return a Client typed by the `nodes` they are given (`Client.Made<Graph>`, `MakeOptions<Graph>`, `ConnectOptions<Graph>`). `Client.Client` alone is a Client over any graph, and a typed Client is assignable to it.
  - `Client.ResolvedRow<R, Graph>` is the typed row (`Client.ResolvedRow` alone is the untyped one); `Client.QueryOf` / `Client.ObserveOf` / `Client.RelatedOf` spell the method and edge types.
  - `Register` (root entry): the app registers its graph once by declaration merging (`declare module "@thomasfosterau/legation" { interface Register { readonly nodes: typeof nodes } }`) for the framework hooks that find the Client in context; `Client.Registered` reads it.
  - `Query.make` keeps the read's literal type; `Query.Read`'s `where` and `include` are spelled as readonly index signatures (the same shape).
  - `Hydration.rowsFor(snapshot, nodes, read)` checks the read and types its seed rows (`Hydration.SeedRow`), which now carry an empty `related`, so they seed a typed hook's `initial` directly.

  **Breaking** (types only; no runtime or wire change): `Client.query` / `observe` on a typed Client reject a read that misnames a collection, edge or field, and return typed rows where they returned `ResolvedRow` (code that cast `row.value` keeps compiling; code that indexed `row.related["edge"]` for an edge the read does not include no longer does). A helper that forwards a checked read takes `read: R & Query.Validate<Graph, R>` and passes `R` on explicitly (`client.query<R>(read)`). `Node.NodeRegistry`, `Client.Client`, `Client.Made`, `Client.MakeOptions` and `Client.ConnectOptions` gained a type parameter (defaulted).

### Patch Changes

- 9b22e38: `Predicate.evaluate` now dispatches through a per-tag evaluator table instead of a `switch` (#497). Its behaviour is unchanged.
- 3c83004: A push now marks the named sets (#205) over the collections it wrote stale before it answers, so the next pull re-resolves them. Before, the fan-out did this on a forked fiber, and a pull issued straight after an unfollow could still bind the set's old members and deliver rows the viewer no longer had access to, once (#652). The fan-out still records the same writes from the hints, which is how another server's writes reach this one.
- e8e3419: Optional option-bag members are forwarded without conditional empty-object spreads (#562); behaviour is unchanged.

  `@thomasfosterau/legation/internal` gains `Defined.fields`, which copies an object's defined members so a caller holding `undefined` omits the key.

- 0e102c0: Adds `Predicate.typeName`, the name `typeof` gives a value, read through `effect/Predicate`'s refinements. The engine's comparator tie-break, `Coverage`'s literal keys, the SQL compiler's literal check and `@thomasfosterau/legation-jsonapi`'s flat filter codec use it (or `effect/Predicate` directly) in place of a runtime `typeof`; behaviour is unchanged.
- d5b8f8b: The defects thrown for invalid arguments or definitions (`ClientEngine.make`'s `unpulledLimit`, `FractionalIndex.generateBetween`, the filter corpus and the JSON:API linkage checks) are now tagged errors with the same messages, not bare `Error`s.
- 20d9793: `dist/` is emitted one module per source module rather than as merged chunks, so a bundler drops every module an app doesn't reach (#678). The entries and their exports are unchanged; the other packages keep their bundled `dist/` for now.
- 89eef12: Internal: a failure built from a yieldable error is yielded directly instead of wrapped in `Effect.fail` (#562). Behaviour is unchanged.
- 2afcd9f: `Transport.withFallback` forwards the fallthrough `read` (ADR-0025): with both carriers offering it, a read tries the primary and falls back on a `TransportError` with the same sideline as push and pull; with one, that carrier serves it; with neither, the combined transport has none. `RpcTransport.fromOrigin`, and so `Client.make({ transport: { url } })`, now serves uncovered `Client.query` reads from the server instead of answering locally (#632).

  `Transport.withInferredStatus` dropped `read` the same way; it now forwards it and infers status from it like push and pull.

## 0.3.0

### Minor Changes

- 1760b99: The mirror protocol gains one generic host-request envelope (ADR-0021 amendment, #136), and introspection rides it, so a tab reads a service-worker-hosted engine through its `Mirror`.

  - **Wire (additive):** `MirrorMessage` gains `HostRequest { mirrorId, requestId, kind, payload }` and `HostRequestCancel { mirrorId, requestId }`; `HostMessage` gains `HostResponse { mirrorId, requestId, outcome }`, the outcome a `Value`, an `Item`, an `End` or a `Failure` (`UnknownKind`, `InvalidRequest`, `Failed`). Nothing existing changes. A host that predates the envelope drops a request as foreign traffic; a mirror that predates it never sends one.
  - **`HostRequest`** (new, `./internal`): declare a kind with `single` / `streaming` (name, request schema, response schema), serve it with `handler` / `streamHandler`, and fail as `HostRequestError` (`kind`, `reason`, `message`; reasons `UnknownKind`, `InvalidRequest`, `Failed`, `Unanswered`). `NoInput` and `Done` are the empty request and response.
  - **`Mirror.request(kind, input)`** and **`Mirror.stream(kind, input)`**: typed single-reply and streaming requests. `MirrorOptions.requestTimeout` (default 10 seconds) fails an unanswered request with `Unanswered`; a host restart (`HostReady`) fails every request in flight the same way. A stream stopped or interrupted sends `HostRequestCancel`. Replies to another mirror are ignored.
  - **`EngineHost.run`** gains `store` (serve the introspection kinds) and `requests` (serve your own handlers). It routes each request on a fiber of its own, keeps a per-mirror request table, and cancels a mirror's requests on its `Disconnect` or liveness sweep.
  - **Introspection over a mirror:** `Introspection.requests` (the `introspect/subscriptions`, `introspect/journal`, `introspect/cookie`, `introspect/collections`, `introspect/syncFailures` and streaming `introspect/events` kinds), `Introspection.handlers(view)`, `Introspection.fromMirror(mirror)`, and the wire codecs `Introspection.EngineEvent` and `Introspection.SyncFailure`.
  - `EngineIntrospection` takes an extra-error type parameter (`EngineIntrospection<E = never>`; `fromMirror`'s is `HostRequestError`) and gains `syncFailures`, the engine's recent terminal sync failures.
  - `ClientEngine` gains `recentSyncFailures` (the last `ClientEngine.RECENT_SYNC_FAILURES`, 50, oldest first), a required member: a hand-written `ClientEngine` must add it.

### Patch Changes

- cec6dba: Internal: the remaining `switch` statements are exhaustive `Match`es (#497), so an input outside a case union now throws instead of silently yielding `undefined`, which no typed or decoded input reaches. The per-row evaluators (`Predicate.evaluate`, `Incremental`, `Aggregate`) keep their `switch` for speed. `Coverage.structuralKey` is now declared as a typed `const`, which shifts its emitted declaration; its type is unchanged.

## 0.2.0

### Minor Changes

- 7c93af9: Each pull now reports every subscription's **total** (#210): how many rows its filter matches under the server's auth filter, whatever its order, limit and cursor. So a windowed subscription's total is the collection's count, not the window's.

  - `PullResponse.totals` (wire, additive and optional) holds one number per `PullRequest.subscriptions` entry, in order. An older client ignores it, and an older server sends none. It is omitted when the backend cannot count, or when the pull middleware changed the number of subscriptions.
  - `Backend.evaluateCounted` (optional) answers a pull's subsets with `evaluate`'s entries and each subset's total. `MemoryBackend` and `SqlBackend` provide it from the rows they already read: on SQL it is the same single `UNION ALL` statement as `evaluateMany`. `Backend.evaluateCountedAll` and `Backend.totalsOf` are the helpers. `BackendContract` gains rule 15, which checks the entries against `evaluate` and each total against the unwindowed subset.
  - `ClientEngine.totalOf(subset)`, `ClientView.totalOf` (engine-backed views) and `Client.totalOf` read the last applied pull's total for a subscription with the same collection and filter. The totals are kept in memory only, and an identity reset clears them.
  - `SyncServer.readTotal` counts a read's root subset through the read path's filterable check, middleware and auth filters. It is what the derived REST handler writes as `meta.total`.
  - `Subset.applyCounted` and `Subset.unwindowed` are new helpers.

  `ClientEngine` gains a required member, `totalOf`, so a hand-written `ClientEngine` must add it. A backend wrapper that overrides `evaluate` but spreads the inner backend now also inherits its `evaluateCounted`. Override it too (or set it to `undefined`) if the wrapper must see every pull's reads.

## 0.1.0

### Minor Changes

- 2a1f63c: Add `Aggregate`: serialisable aggregate descriptors (`Count`, `Sum`, `Min`,
  `Max`, `Avg`) over a subset's rows, as plain data plus an Effect `Schema` (so a
  future server tier can carry them). `compute` / `computeGrouped` evaluate them
  purely over already-filtered/sorted rows — `Sum` of an empty set is `0`, `Avg`
  of an empty set is `undefined`, `Min`/`Max` are `undefined` when there are no
  numeric values, and non-numeric field values are skipped.

  The `ClientEngine` grows `queryAggregate` / `queryAggregateGrouped` (one-shot
  over the current local view) and `observeAggregate` / `observeAggregateGrouped`
  (live, re-emitting only when the value changes), with a matching `aggregate` /
  `aggregateGrouped` atom surface in `EngineAtoms` and an `aggregate` /
  `aggregateGrouped` store in `@thomasfosterau/legation-svelte`.

  These are local-tier aggregates: they fold the rows a client has already
  synced. A server-evaluated tier that folds the whole collection is explicit
  future work.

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

- d09dc65: `BackendContract.verifyBackendContract` checks that `getRows` reflects a backend's own writes to rows a listing has cached (rule 12, #444). The rule lists a collection so it caches a row, applies an update through the backend, then checks that `getRows` returns the post-write value without a re-list. It then applies a delete and checks that `getRows` omits the row. A backend that caches listed rows and does not bring its cache into line with its own writes now fails `verifyBackendContract`, where it passed before. `MemoryBackend`, `SqlBackend` (SQLite and PostgreSQL) and the atomic `JsonApiBackend` pass the rule unchanged. The rule uses the existing `putRow` and `delRow` contract mutators and the contract's evaluation collection, so a backend registers nothing new. A third-party backend that caches rows must update or evict its cache when it applies its own writes.
- db2366a: `BackendContract.verifyBackendContract` gains two optional options, `restoredLedger` and `restoredPeerLedger`, for a run over a backend restarted on a ledger that already acknowledges the contract's client. They carry the ledger ids the restart expects for the contract client and for rule 11's peer group. The contract first checks that the backend reports exactly the restored id, and fails with a rule that names a forgotten or differing ledger when it does not. It then numbers every rule's mutations from that id. A backend that forgets its ledger on restart now fails the contract when the run passes `restoredLedger`.

  Without the options the run expects a fresh client group, as before: every rule and its expectations are unchanged. Two checks are new on that path: the contract client must report 0 before the first rule runs, and rule 11's peer group must report 0 before it parks its handler. A backend that reports a non-zero ledger for either group on a fresh group now fails with the matching rule.

- 97db489: Backend guarantee 1 now states that mutations from different client groups are serialisable (#353): a handler's reads see a state equivalent to some serial order of the committed mutations, so no committed write is lost to another group's concurrent commit of a row it read.

  `MemoryBackend` meets this. Every row a handler reads from committed state is recorded with its version, and the commit re-checks those versions inside the same state update that applies the writes. If another group changed a row since the read, nothing is written and the handler runs again on the new state. Overlapping calls for one client group behave as before (#346, #355). A handler can therefore run more than once, so its effects outside its writer must be safe to repeat.

  **Action required for custom `Backend` implementations:** `applyMutations` must meet guarantee 1, by a store-wide lock, a commit that re-checks each row the handler read and runs the handler again when one changed, or serialisable isolation on a database. A backend that does not meet it does not conform. The `BackendHandler` contract also now allows a handler to run more than once, so handler effects outside the writer must be safe to repeat. A handler still stale after 16 runs fails with a transient `BackendError` and writes nothing, so the client's retry takes over.

- cc67999: Add `Backend.transaction(steps)`. It builds a backend's `applyMutations` from its storage steps (`begin`, `open`, `run`, `commit`, `release`, `finish`, `atomically` — `Backend.withoutTransaction` for a store without one — and `maxAttempts`), and owns the mutation-id ledger rules: in-order application, idempotent skip, gap rejection, the bump travelling with each outcome (a permanent rejection commits no effects), and reporting a replay's committed rejection. `MemoryBackend` and `SqlBackend` now apply mutations through it, with no change in behaviour. A hand-assembled backend still type-checks, and `verifyBackendContract` still checks every backend (ADR-0009's #177 amendment).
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

- 6f53fb1: Change data capture for out-of-band writes (ADR-0019). Writes that bypass the
  mutators — a cron job, an admin tool, another service, `psql` — can now poke
  subscribed clients through a new `HintSource` seam.

  `@thomasfosterau/legation` gains `HintSource`: a small, dependency-free seam that
  publishes `ChangeHint`s to the `InvalidationBus` on a scoped fibre alongside the
  SyncServer. `HintSource.fromStream` lifts a stream of hint batches and
  `HintSource.run` forks a source for the caller's scope. A source that publishes
  value-less hints is matched at the collection level by the existing fan-out
  matcher — sound, because over-matching a poke only costs an empty pull.

  `@thomasfosterau/legation/sql` gains `PollingHintSource`: a tier-2 polling source over the
  existing `SqlExecutor` seam (no new dependency). It polls each table on an
  interval for a cheap change-detector — `COUNT(*)` plus `MAX(versionColumn)` when
  a version column is mapped — and pokes a collection whose detector moved.
  Bounded staleness equals the interval; without a monotonic version column it
  detects only row-count changes, so map a `versionColumn` (or `updated_at`) for
  full coverage.

  Tiers shipped: tier 1 (app publishes `InvalidationBus.publish`) documented as
  the baseline, tier 2 (polling) shipped here. Tier 3 (Postgres `LISTEN`/`NOTIFY`)
  ships as a documented recipe — bring your own pg client — and tier 4 (logical
  replication) is rejected (ADR-0019, citing ADR-0009). See
  `docs/change-data-capture.md`.

- d675d2e: A push never takes the acknowledged-but-unpulled tail past its bound, and no overlay entry is released early. A push that carries more than half the bound goes out in chunks of half the bound, with a pull before each chunk after the first, and each chunk takes only the room the tail leaves. Overlapping pushes share that room, so the bound holds across them. A push whose tail has no room pulls first, and fails if that pull fails or releases no room. The cost is extra round trips for a large flush, and a push that waits on the pulls between chunks. A pull between chunks that fails or is refused fails the push with a transient `TransportError`, and a chunk that fails fails the push with its own error; the unsent mutations stay journaled for the next push.

  This removes the overflow release, and with it the optional `ClientStore.commitTailRelease` member and its release-record path. Pulls still release the tail through `releaseUnpulled` and the pull's release record. Delete the member: a literal typed as `ClientStore` that still sets it fails to compile (excess property), and one that spreads it has it ignored. That is a breaking change for the interface, so this is a minor bump before 1.0.

- 1c56914: The Client facade (ADR-0022, program step 4): the one-per-thread object
  that runs many Query reads and mutations, with where a read is answered
  being configuration the UI never sees. `Client.make` owns the engine
  (store + transport from context; the sync loop starts automatically —
  the forgotten-runSync bug class ends here); `Client.connect` joins an
  engine hosted elsewhere (service worker, Electron main, a daemon) over a
  `MirrorChannel`. Observing subscribes: live reads register their windows
  for the stream's lifetime through a per-window ledger (one voice per
  window, however many observers), `subscribe` pins a read beyond
  observers, and includes resolve through the view's auto-subscribing
  relational read with the plan's edge windows applied. `Client.fromView`
  builds the facade over any `ClientView`. Additive; the
  server-fallthrough tier is a later step.
- 615e792: `Client.make` gains sensible defaults with full extensibility. Zero wiring works: `Client.make({ nodes, mutations })` is a purely local Client — in-memory store, offline transport (reads and optimistic writes work, the journal retains every intent), sync loop off. `transport: { url }` builds the standard remote setup (sync RPCs over WebSocket with HTTP fallback, via the new `RpcTransport.fromOrigin`); `store`/`transport` accept full implementations; a `ClientStore`/`ClientTransport` in context is still honoured (options win over context, context over defaults), so existing layer-composed apps are unchanged. `clientId`/`clientGroupId` default to random ids — pass stable ones alongside a persistent store. Also adds `Transport.offline`, and `Client.make` no longer _requires_ the store/transport services in its environment type.
- c8d9afc: Breaking: `Client.make` now returns `{ client, engine, store }` (`Client.Made`) instead of the Client alone (#142). The engine and store are the ones the Client runs over, so an app can attach devtools (`Devtools.make(engine, store, …)`) without building a `ClientEngine` by hand. Migrate with `const { client } = yield* Client.make(…)`. `Client.connect` is unchanged: a Client joined to a hosted engine owns neither. The package is 0.x, so this is a minor.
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

- f0348b4: `BackendContract.verifyBackendContract` probes cross-group lost updates (guarantee 1, #353). A new rule 11 parks a handler in one client group after it reads a counter, lets another group increment the same row and commit, then resumes the parked handler. Both increments must land, so the counter must read 2. A backend whose handler read is not validated at commit writes the stale count over the other group's commit and fails the rule. A backend that serialises the two (a lock, or serialisable isolation) passes, whether it orders them or refuses one with a transient `BackendError`, which the harness retries. A backend whose peer call waits behind the parked one passes too: the rule releases the parked handler after a bounded number of scheduler turns, so it does not deadlock.

  The probe runs through a new contract mutator, `BackendContract.countUp` (`contract/count-up`), with args `{ collection, id, gate }`. Its handler reads the counter, calls `BackendContract.park(gate)` between the read and the write, then writes the counter plus one. `park` is a no-op unless the harness has registered `gate`, so a registered handler that never calls it fails rule 11: the probe then has nothing to test. `park` is exported from `@thomasfosterau/legation/internal`, and the gate is named by a string in the args, so the mutation stays serialisable.

  **Action required:** backend authors who run `verifyBackendContract` must register `BackendContract.countUp`, with a handler that reads, calls `park(gate)`, then writes. An unregistered mutator fails rule 11. `BackendContract.memoryHandlers` already includes it. A non-transactional executor (D1-style) does not meet guarantee 1 (#342), so it is not run through this contract.

- a053736: `BackendContract.verifyBackendContract` probes write-then-`BackendError` (#343).
  A new contract mutator, `BackendContract.writeThenFail` (`contract/write-then-fail`),
  writes a row and then fails transiently. The new rule 10 checks that the row keeps
  its value and version, no new row appears, and `lastMutationId` is not bumped, so
  the client's retry applies the mutation again. Guarantee 1 (`Backend.ts`) requires
  this, and `failAlways` does not probe it because it writes nothing first.

  Visibility before the bump is documented in `BackendContract` as a per-backend
  obligation, not a generic rule: the harness cannot observe a backend mid-mutation.

  The unknown-mutator `BackendError` that `MemoryBackend`, `SqlBackend` and
  `JsonApiBackend` raise now carries a typed cause, built by `UnknownMutator.make`
  (`@thomasfosterau/legation/internal`). Rule 10 and rule 4 (`contract/fail`, #382)
  recognise an unregistered mutator by that cause, so a backend that words the message
  differently is still caught. The exact message `Unknown mutator: <name>` stays as a
  fallback for a third-party backend that does not use the helper yet. Rule 4 now also
  needs the probe to fail with a `BackendError`: a `failAlways` that dies with a defect
  fails the rule instead of passing it.

  **Action required:** backend authors who run `verifyBackendContract` (imported from
  `@thomasfosterau/legation/internal`) must register `BackendContract.failAlways`
  and `BackendContract.writeThenFail`. The second is a handler that writes a row and then
  fails with `BackendError`, called with args `{ collection, id }`. An unregistered mutator
  fails rule 4 or rule 10. `BackendContract.memoryHandlers` already includes both. A
  non-transactional executor (D1-style) fails rule 10 by design, since each statement
  commits on its own (#342), so it is not run through this contract.

- 8a8adfc: Add `BusBrokers.makeBroadcastChannelBroker`: a concrete `BusBroker` over a
  `BroadcastChannel` for same-machine cross-context fan-out (browser tabs, Node
  worker threads), joining the existing Redis Streams and WebSocket/Durable-Object
  brokers. It honors the bus contract's self-delivery (a `BroadcastChannel` omits
  the sender, so `publish` also offers to this broker's own subscribers).
- 87fa7a5: Add `LiveView`: a modular, incrementally-maintained materialized view — a
  subset's result (filtered, sorted, windowed) kept current by row deltas instead
  of re-scanning the collection. `put`/`del` place or remove a single row at its
  sorted position and the visible page is sliced from the maintained order, so a
  change outside the page never re-sorts it and pagination boundaries are handled
  (an insert pushes a row out of the page; a delete pulls the next one in).

  `ClientEngine.observe` now maintains a `LiveView` per query: on the read path
  (empty journal) it applies the pull's per-row patch deltas incrementally and
  drops re-emits when the page didn't move; it falls back to a full rebuild only
  when the optimistic overlay shifts. `Subset` gains reusable `comparator`,
  `sortFiltered`, and `window` helpers (with `apply` composed from them).

- 822001c: Add **named queries** (`Query`): a read defined once and resolved twice, like a
  mutator. The client resolves a name + args to a `Subset` it renders locally; the
  server resolves the same name + args to the _authoritative_ subset it syncs,
  with the request's identity in hand — so query shaping and permission move to
  the server (it can narrow, scope to a tenant, or add a filter the client can't
  override) while the client still renders from the rows it was sent.

  - `Query.make` + `Query.registry` (client subset factories) + `Query.resolver` /
    `Query.QueryResolver` service (server, context-aware, args-validated).
  - `PullRequest` gains an optional `namedSubscriptions` field; `SyncServer`
    resolves each via the `QueryResolver`, then authorizes and evaluates it
    identically to a client-authored subscription.
  - `ClientEngine` gains `subscribeQuery` / `unsubscribeQuery` / `queryNamed` /
    `observeNamed` and an optional `queries` registry. Backward compatible —
    engines without named queries are unchanged.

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

- 961e604: Delta-maintain the optimistic overlay instead of rebuilding it on every
  mutate. `mutate` now runs the mutator's local handler through a tracked
  writer that patches the cached overlay in place and publishes exactly the
  `put`/`del` ops it performed, so observers fold the delta the same way
  `LiveView` already folds confirmed-row patches — no journal replay, and no
  full re-materialization, per mutation. A pull with pending mutations no
  longer forces a global `Rebuild`: rebase now scopes to the union of the
  patch's collections and whatever the pending-before-this-pull mutations
  touch, falling back to a full rebuild only on a reset (`Clear`) or an
  unrecognized mutator. This is the write-path follow-through anticipated by
  the read-path selective re-evaluation work: per-mutation cost is now
  proportional to the rows a mutation touches, not collection size × journal
  length.
- 5937efe: Add the relational `Predicate.exists` node: a correlated relationship test
  (this row matches if a row exists in another collection whose `where` holds and
  whose `foreignField` equals this row's `localField`). Backends resolve it to an
  allow-set with `Predicate.resolveExists` before evaluation — MemoryBackend over
  its rows, the SQL backend via a `SELECT DISTINCT` subquery (the `Sql` translator
  also compiles `Exists` to a correlated `IN (SELECT …)`). This closes the deeper
  parts of the relational-query and relationship-scoped-auth gaps: server-side
  joins and "visible if you're a member of the project" auth **without
  denormalizing** the join key onto the row. The JSON:API backend can't resolve
  correlated joins over REST and fails closed on `Exists`.
- 08ac9cd: Relationship-scoped read authorization. Add an `IdentityResolver` seam: an
  optional service `(clientGroupId) => Effect<identity>` that `SyncServer` uses to
  populate `SyncContext.identity` on every push and pull, so auth filters and
  middleware see a real, server-resolved principal (completing the auth-token
  story). With identity in hand, relationship-scoped visibility ("an issue is
  visible if you're a member of its project") is expressed as an allow-set
  predicate: the auth filter resolves the principal's permitted keys and returns
  `Predicate.isIn(key, allowed)` over a denormalized key on the row. ADR-0015
  documents the pattern and the deferred join-without-denormalization seam.
- 1fc3725: Add relationship declarations to collections and a protocol-agnostic `Related`
  read over the mirror. A collection can now declare `one`/`many` relationships by
  field mapping (`localField`/`foreignField`); `Collection.registry` rejects a
  duplicate relationship name within a collection and a relationship pointing at an
  unknown collection at build time. The new core `Related` module resolves and
  incrementally maintains those joins over any `ClientEngine` mirror —
  `query`/`observe` (a write to a related row re-hydrates without re-resolving the
  base) and `related` (auto-subscribes the narrowed `foreignField IN (...)` foreign
  subsets and tears them down with the scope). The incremental-join plumbing is
  exposed as a strategy seam (`queryWith`/`observeWith`/`relatedWith` plus
  `fieldMappingStrategy`), and the JSON:API `Relationships` module now delegates to
  it with a linkage-based strategy — no behaviour change for existing users.
  `Related.resolveExistsLocally` renders `Predicate.exists` on the client by
  rewriting each node to an `In` over the synced foreign collection.
- 8995115: `RowChange` (#115) gains `move` and a `position` field on `enter`/`update`
  (#133 item 2, #112's follow-through): `LiveView`'s stable fractional-index
  position, present whenever the source can compute one. A row whose value is
  unchanged but whose neighbors shifted enough to move it — a sibling
  entering/leaving the window re-ranks it — now emits `move` (`position` +
  `previousPosition`) instead of being silently dropped as "unchanged," so a
  keyed-list consumer can place `enter`s and re-sort on `move` rather than
  only appending.

  `ClientEngine.observeChanges` (backed by `LiveView`'s incrementally-
  maintained window) emits `position`/`move`; `Mirror.observeChanges` does
  not — a mirror has no maintained window of its own, only whole-page
  broadcasts to diff, so it can't derive a stable position from a snapshot
  alone. Documented, not silent (`docs/observing-row-changes.md`), which also
  gains an updated Svelte 5 keyed-list example ordering by `position`.

  Purely additive: existing `enter`/`update`/`exit`/`reset` consumers that
  don't read `position` are unaffected.

- 8a8adfc: Live queries re-evaluate selectively: a change event now names the collections
  it touched, so an observer re-runs only when its collection changed, instead of
  on every local change. Pulls publish collection-scoped changes when the journal
  is empty; overlay-shifting events (a mutation, push, or pull with pending
  mutations) still re-evaluate everywhere. A first step toward incremental view
  maintenance — full per-row delta maintenance remains a follow-up.
- 025fabb: Add **`SpecExport`**: emit OpenAPI 3.1 and AsyncAPI 3.0 descriptions of an app's
  sync surface so bespoke clients can be generated in any language (ADR-0017). The
  schema-defined protocol (push/pull/poke) is value-agnostic by design, so a
  generic spec would describe an opaque envelope; `SpecExport` instead
  **specializes** it from the app's own definitions — a `Mutation` variant per
  mutator (its `args` schema), a patch `Put` per collection (its row schema), a
  named subscription per query — so a generated client gets concrete, per-name
  types instead of `any`.

  The pipeline is two steps so new formats are cheap: `build(api)` produces a
  format-neutral `SyncSpec` (a shared JSON-Schema component pool plus each
  message's component name), and `toOpenApi` / `toAsyncApi` (or your own `toX`)
  project it. `openApi(api)` / `asyncApi(api)` do both in one call. OpenAPI emits
  push/pull as the logical `POST {path}/push` and `POST {path}/pull`; AsyncAPI adds
  the streamed poke channel. The emitted schemas are the encoded (wire) form, and
  the documents are plain JSON-serializable values. Needs nothing beyond `effect`,
  so it lives in core (ADR-0006).

- 0b8fccb: Add `Subscriptions`: subscription lifecycle on top of `ClientEngine` —
  reference-counted `acquire`/`release`, a TTL grace period before an unused
  subscription is dropped (default 5 minutes), and `preload`/`preloadQuery` to
  pin a subscription for the session. Releasing keeps the rows for the grace
  window so a quick re-subscribe reuses them; if the grace elapses the engine
  unsubscribes and the next pull drops the rows. This is the read-side lifecycle
  Zero expresses as query `ttl` and `preload()`, built on named queries or raw
  subsets.
- e7369e1: Add Effect-native observability (`Telemetry`): `legation_*` metrics and
  `legation.*` spans wired into the engine's hot paths — client push/pull,
  server push/pull, and fan-out. Counters (pulls, pushes, mutations pushed,
  server pulls, pokes) and a patch-size histogram surface through whatever
  `MetricRegistry`/`Tracer` exporter the host installs (OpenTelemetry,
  Prometheus, …) with no extra dependency. Closes the observability gap from the
  Zero feature-parity audit.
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

- c856d66: A covered read is judged and answered from one snapshot of its root rows, so a
  pull between the coverage judgment and the answer can no longer serve a root row
  whose edge windows are not pulled yet (#426). `Client.query` and the façade read
  the root once. `Client.coverageOf` takes an optional `{ snapshot }` (the root rows
  already read, with their subset) that the verdict is judged over for that subset;
  `Query.runRows` answers a read from rows already read. A mirror that predates
  `PulledRegistrations` still judges coverage from its registrations alone, so the
  #422 race persists for it until it is upgraded.
- 01a8c64: Coverage by conjunct subsumption with strict windows (ADR-0029 section 3, issue #162). `Client.query` no longer requires an exact subset-hash match to answer from the replica: a read is served locally when some subscription in the Client's ledger covers it. A subscription covers a read when it is on the same collection; its window is absent (neither limit nor cursor), or the read asks for a prefix of the identical window (same order, same cursor, and a limit at most the subscription's when it has one); and, canonicalised to sets of top-level conjuncts, the subscription's set is a subset of the read's (an unwindowed subscription) or the same set (a windowed one, which holds only a window of its own predicate's rows). Every `include`d edge must be among the subscription's edge selects, with a paginated edge's `first` at most the subscription's. `Or` and `Not` subtrees compare structurally as whole conjuncts; nothing is inferred through them, and full implication is not built.

  Behaviour change for the mirror and the owned engine alike: more reads are answered locally. A `Client.query` for a filtered page under an unwindowed subscription of the collection now stays local instead of falling through; under a windowed subscription (the commerce shell's `{ collection: "products", order: ["id"], first: 100 }`) a narrower read still falls through, because the strict window never covers a different predicate, a different sort, a different cursor or an unwindowed read. An explicit pin registers only its root window, so a read with `include` is not covered by it until #159 registers a pin's edge windows. Explicit pins are now counted, so two pins of one root release one at a time. The rule lives in `Coverage` (`@thomasfosterau/legation/internal`), and `Client.coverageOf(read)` reports which subscription covers a read, for devtools.

- 3362c37: Add `CrudMutation`: the graph-derived CRUD mutations (ADR-0030 §5). For every
  node, `{type}/create`, `{type}/update` and `{type}/delete` with args in the
  graph row form (`{ type, id, attributes }`, `one` edges as their `via` keys)
  and the client handler that writes them; `update` is a no-op when the row is
  absent, so a patch behind a rejected create leaves no phantom row.
  `CrudMutation.entries(nodes, { writes })` spreads into `Mutation.registry`.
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

- be4be06: Add `Derive`: client-local **derived live queries** as bare, composable
  combinators over observed sources — `filter` (arbitrary JS predicate),
  `map`/`select`, `join` (arbitrary key equality, inner + left), `groupBy`
  returning grouped rows, `distinct`, and `orderedWindow` (orderBy + limit). This
  is the client-side expressiveness tier (#114): the arbitrary joins, DISTINCT,
  row-level GROUP BY, and computed/cross-field predicates the serializable
  `Subset`/`Predicate` wire language deliberately does not carry, done in memory
  over already-synced rows.

  Each combinator takes any source satisfying the `ClientView.observe` shape — an
  owned engine, a mirror, or **another combinator**, so queries compose from
  queries — and is maintained **incrementally** from keyed row deltas by pure
  engines (`Incremental`), never refolded per change. Per ADR-0027 these are
  #114's combinator engines, not a separate operator core: each mirrors a proven
  seam's technique — `orderedWindow` the `LiveView`/`OrderedTree` order, `join`
  `Related.makeJoinEngine`'s keyed buckets + reverse index, `groupBy`
  `Aggregate`'s running-fold-plus-`byId`. Each carries a delta-in/delta-out
  property test against a naive from-scratch recompute.

  Results are an Effect `Stream` and, via `Derive.atom`, an Atom on the standard
  reactivity surface, so framework bindings need nothing new. Leaf subscriptions
  compose through the refcounted `Subscriptions` manager (`Derive.observed`) and
  release on scope close, tearing the whole chain down together.

  **The boundary rule (ADR-0027): derived combinators never widen what syncs.**
  They see only the rows a client already holds; the serializable Query/Subset
  tier alone decides what the server ships. Both `Incremental` and `Derive` live
  behind `@thomasfosterau/legation/internal` (read-layer machinery, no new public noun).
  ADR-0027 (client-local IVM delta model) records the two-tier read model and the
  never-widens-sync rule these consume.

- be0a44d: Make the acknowledged-but-unpulled tail durable in `ClientStore` (#336). A push acknowledgement parks the applied mutations in the store, out of the pending journal, so they are never pushed again. Their effects stay overlaid until a pull reports them, and now also across a restart, a hydration snapshot and the BackgroundSync push-only flush. A restart between a push acknowledgement and the next pull no longer shows the confirmed rows without the mutation.

  - **Pull release.** A pull records its whole release in the store before it writes its rows: the watermark, the cookie and the patch. An open that finds the record finishes the pull (it re-applies the patch, which is idempotent, writes the cookie, trims the journal and releases the tail), so a crash at any point shows the pull's effects, never the rows without them. A release that fails part-way is finished in the same process, including one whose record write reports failure after it landed. If that roll-forward also fails after its read of the record, the store seals itself until it is reopened; a failed read alone fails that call and the next write or pull finishes the record.
  - **Row writes during a release.** While a release is outstanding, `putRow`, `delRow` and `clearRows` finish it first, under the same store lock, and fail if they cannot. A failed read of the record fails only that write and seals nothing. Any failure after that read seals the store until it is reopened, and the next open finishes the release. That includes a failed journal trim with no record outstanding: a parked copy left in both the journal and the tail would be double-counted by reads and pushed again. The engine's `seed`, its `clearRows` and its identity reset hold the overlay lock for their row writes. A hydration snapshot finishes an outstanding release before it writes.
  - **Journal and tail.** `appendMutation` refuses an entry the unpulled tail already holds, with a `StoreError` and nothing written: a journal copy of a parked entry would be double-counted and pushed again. `Hydration.hydrate` skips the snapshot's journal entries the store's tail holds, so a hydration never makes that copy. `beginRelease` finishes an outstanding release before it records its own, so a pull is not refused by a release a failed roll-forward left behind.
  - **Identity reset.** The tail is cleared with the rows it was overlaid on, in the store's open-time reset and in the engine's runtime reset. The store drops any release record with it.
  - **Trim.** A push whose journal trim fails leaves the parked entries out of the journal in the same process, as an open does, so they are not pushed again or replayed twice.
  - **Hydration.** `Hydration.Snapshot` gains an optional `unpulled` field. `dehydrate` writes it when the tail is not empty; `hydrate` parks it. A snapshot without the field loads with an empty tail.
  - **Engine option.** `ClientEngine.make` takes an internal `unpulledLimit` (default 1024): the most acknowledged-but-unpulled mutations the overlay keeps (#286); a push never takes the tail past it (#429). Tests lower it to reach the bound quickly.
  - **IndexedDB.** The tail uses the existing key-value layout, so there is no new object store or index and the database version does not change.

  Action required: a custom `ClientStore` must implement six new members: `unpulled`, `parkUnpulled`, `beginRelease`, `releaseUnpulled`, `finishRelease` and `clearUnpulled`. `ClientStore.makeMemory`, `ClientStore.makeKeyValue` and `IndexedDbClientStore` already do. `beginRelease` finishes an outstanding release first, whichever engine on the store began it, and fails when that finish or its read of the record fails. `finishRelease` rolls an outstanding release forward from the record `beginRelease` stored, and a store that cannot do so must fail its later calls, as a sealed store does. `beginRelease` may be a no-op only for a store that cannot survive a restart. In a store that does survive a restart, a no-op `beginRelease` double-counts after a crash mid-release, rather than reverting. Implementing the tail members as no-ops in such a store silently reverts the overlay after a restart: the tail is lost and the confirmed rows lack the acknowledged mutations until the next pull.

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

- 52c614f: Batch a pull's subsets (#505). `Backend` gains an optional `evaluateMany(context, subsets)`,
  one entry list per subset, each equal to what `evaluate` gives for it. The sync server's pull
  evaluates its subsets through the new `Backend.evaluateAll`, which calls `evaluateMany` when the
  backend has it and `evaluate` per subset otherwise, so `MemoryBackend`, `JsonApiBackend` and any
  backend of your own work unchanged. `BackendContract` gains rule 14: a backend's `evaluateMany`
  must equal its per-subset `evaluate` over the contract's subsets, the generated corpus included.

  `SqlBackend` implements `evaluateMany` as one `UNION ALL` statement per pull, plus one per `exists`
  node. `Sql.Dialect` gains the optional `unionRows` member (`Sql.UnionRows`) saying how each arm
  carries its row: `Sql.sqlite` carries the relation's own columns by position (looked up once per read
  relation), so values reach the backend exactly as `evaluate` reads them; `Sql.postgres` carries the
  row as JSON (`row_to_json`), and a pull whose rows hold an integer past 2^53 falls back to
  `evaluate` per subset. A hand-written dialect without `unionRows` keeps one statement per subset.
  See the README for the PostgreSQL column types JSON does not carry as the driver reads them.

- 94d6327: Server-fallthrough reads (ADR-0025, ADR-0022 program step 6): a third protocol operation, `read` — a point-in-time batch subset evaluation under the same deny-by-default auth filters as pull, with no CVR involvement. `Client.query` now answers from the replica when the read's root window is in the Client's ledger and falls through to the server otherwise (degrading back to the local answer when the transport offers no `read` or the server is unreachable); results never enter the replica. Includes resolve through the fallthrough in at most two round trips with the same plan and windows as local reads. The hosted tier forwards reads over the mirror protocol (`Read`/`ReadResult`). `ServerHandler.handleRead` is required; `ClientTransport.read` and the new `SyncMiddleware.onRead` hook are optional.
- 91f07db: ADR-0023's topic-derived fan-out lands as a core seam (internal tier): `FanoutTopics` (the pure topic algebra — coarse `collection` topics plus fine `collection/field=value` topics restricted to the node's derivable set, with write derivation over old and new values), `FanoutBroker` (topic pub/sub with leased registrations; in-process reference implementation), and `FanoutBus` (an `InvalidationBus` over a broker, so `Server.make({ bus })` gets topic-precise cross-room fan-out unchanged). `ChangeHint` gains an additive `oldValues` field — the memory backend supplies it, so an update that moves a row between parents pokes both edge windows and a delete derives from the old row.
- 6c2c802: Close the sync tier's filter surface with a per-node **filterable set** (ADR-0028
  rule d, #154).

  - `Node.make` gains `filterable` (per attribute: the operators a client may use
    — `eq ne lt lte gt gte in nin isnull` — optionally with an explicit literal
    kind) and `sortable`. The resolved declaration is on `Node.filterable` /
    `Node.sortable` and travels onto the derived `Collection` like `indexes`, so
    the server enforces it without Node definitions.
  - Defaults: `id` and every `one`-edge `via` field are filterable by `eq` / `in`
    (kind `text`; a declaration naming a key field widens it, never replaces
    it); `sortable` always includes `id`, and `Node.registry` adds every
    paginated edge's `order` fields to its target's `sortable`, since the
    per-parent edge windows sort by them. The literal kind of a declared
    attribute is derived from its schema's encoded form (`String` → `text`,
    `Number` → `double`, `Schema.Int` → `integer`, `Boolean` → `boolean`); an
    `instant` must be declared explicitly. A declaration naming a field the row
    does not carry, or an attribute whose kind cannot be derived, throws a
    `FilterDeclarationError` at definition time.
  - `Authorization.policy(filters, { collections })` carries the declarations;
    `authorize` checks every client-authored `where` / `orderBy` against them
    **before** the auth filter is AND-ed in and before `Backend.evaluate` runs:
    an undeclared field, a declared field with an undeclared operator, a literal
    of the wrong kind, a client-supplied `Exists`, or an unsortable `orderBy`
    fails the pull or read with an `AuthorizationError` naming the collection,
    field and operator. Today's wire forms `Not(In)` and a null-literal
    `Compare` are checked as `nin` and `isnull`. The check runs on the request
    as the client sent it: the auth filter's own predicate, what a
    `SyncMiddleware` rewrites in, and named-query resolver output are
    server-authored and exempt. A policy built without `collections` keeps the
    previous open behaviour.
  - `NodeBridge.fromResource` / `registry` accept `filterable` / `sortable` per
    resource until effect-jsonapi carries the per-attribute annotation.

- ebcc6aa: Carry the enhanced form submit across the mirror protocol (#536). `Client.beginFormMutation` (and `/kit`'s `enhanceFormMutation`) now works over `Client.connect`: the mirror asks its host to begin the form mutation, and settles or abandons it on the receipt. The host's engine holds the in-flight entry, so its overlay and unpulled tail serve every mirror, and the effect is still released by the pull that covers the form client, not by the action's response. A mirror that disconnects or is swept abandons the entries it held.

  `ClientEngine` gains `beginFormMutationEncoded`, the form submit's counterpart of `mutateEncoded`: the host decodes the args the mirror encoded rather than encoding them again, so a Mutation whose args schema transforms (such as `Schema.NumberFromString`) works over a mirror. When the host's store fails to park an acknowledged entry, the engine now still rebuilds its overlay and pulls, and the failure reaches the caller's `settle` as a `StoreError`.

  Wire format: the begin travels as a `Mutate` naming the reserved mutator `MirrorProtocol.FORM_MUTATION_MUTATOR`, and the new `EndFormMutation` (mirror → host) and `FormMutationBegun` / `FormMutationFailed` / `FormMutationEnded` (host → mirror) messages carry the rest. The form replies name the mirror they answer, since host messages reach every mirror and each numbers its requests from zero. A host that predates this answers the begin as an unknown mutator, and the mirror reports that as a `TransportError` saying the host must be upgraded, instead of waiting for an answer that never comes. No app mutator may use the reserved name.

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

- 9260efb: Carry each client's mutation id counter in a hydration snapshot (#271). Once
  acknowledgements had drained the journal, a `Hydration.Snapshot` held no record
  of the ids the backend had already applied, so a store hydrated from it and used
  under the same `clientId` issued those ids again; the backend skipped them as
  duplicates and the client acknowledged them, losing the writes silently.

  `Hydration.dehydrate` now writes an optional `counters` field (each client's
  highest issued id, left out when there are none), and `Hydration.hydrate` raises
  the store's counters to it, never lowering one, so a reused `clientId` continues
  above its acknowledged ids. A snapshot without `counters` still loads as before.

  `ClientStore` (on `./internal`) grows two required members, `mutationCounters`
  and `raiseMutationCounters`, and `ReplicaState` a `counters` field; the memory
  and key-value stores implement them. A custom `ClientStore` must add both.

- 0644af5: SSR hydration, engine seeding, and subset prefetch (#41). A client's durable
  state can now cross a serialisation boundary, and the local view can be warmed
  before the first network round-trip.

  - `Hydration.dehydrate` reads a `ClientStore` into a plain `Snapshot` (confirmed
    rows flattened with their collection, the pull cookie, and the journal);
    `Hydration.hydrate` writes one back, validating it through `Snapshot` on
    the way in so a `dehydrate → JSON → hydrate` round-trip is schema-checked and a
    malformed snapshot fails as a `StoreError`. `SnapshotFromJson` folds the JSON
    step into the decode. The module doc walks the SSR flow (server pulls once,
    `dehydrate`s; client `hydrate`s and continues from the same cookie — no
    refetch) and the seeded-versions caveat.
  - `ClientEngine.seed` writes confirmed rows and reveals them with a single rebuild
    scoped to the seeded collections, so observers render synchronously before any
    transport call. Versions must be genuine backend versions for CVR diffing to
    converge on the next pull; self-invented versions are safe but degrade to the
    reset path.
  - `ClientEngine.ensureSubset` prefetches a subset: it subscribes, and if the
    subset yields no local rows, pulls once. Concurrent calls for the same subset
    dedupe on `Subset.hash`, so a burst of prefetches triggers at most one pull.
  - `ClientStore` gains `listCollections` (the enumeration `dehydrate` walks),
    implemented for both the in-memory and KeyValueStore-backed stores.

- 4b05d55: SSR primitives in `Hydration` (ADR-0020): `snapshot` produces a page snapshot
  over a request-scoped engine (in-memory store + in-process transport to the
  in-context `ServerHandler`, subscribe → pull → dehydrate) under the browser's
  client group id, so the snapshot cookie continues that group's CVR
  conversation on the client's first pull; `isEmpty` / `hydrateIfEmpty` gate
  client boot so a stale snapshot never regresses a durable store's cookie or
  journalled offline mutations; `rowsFor` projects a snapshot onto a subset
  with `Subset.apply` — the synchronous initial value for component hooks
  during SSR and first client render.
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

- 82911cc: `observeAggregate` / `observeAggregateGrouped` now maintain their fold
  incrementally from row-level deltas instead of re-scanning the subset on
  every emission (#110). `Count`/`Sum`/`Avg` update in O(1) per row delta
  (`Avg` as a running `{sum, count}`); `Min`/`Max` update in O(1) except when
  the row removed or updated away held the current extremum, in which case
  only the surviving values are refolded. Grouped aggregates touch only a
  changed row's old and new group — every other group's value is left
  untouched, both in cost and by reference.

  This applies to unwindowed subsets (no `limit`/`cursor` — the common case:
  aggregating over everything a client has synced) whenever a `Patch` view
  change is available — a confirmed pull's per-row deltas, or (now that #109
  has landed) a `mutate`'s optimistic overlay deltas. A windowed subset, or a
  change too large to diff safely (`Rebuild` — resets, an unrecognized
  mutator, seq-gap collapses), still refolds from scratch, as before. Public
  API and dedup guarantees ("streams do not re-emit when a change leaves the
  aggregate unchanged") are unchanged.

  A benchmark (`bun run bench`) exercises three live aggregates over a 10k-row
  collection under single-row churn.

- 7b21d11: Keep a secondary index in step with the confirmed-row writes that bypass a pull.

  - `reset` (the identity `Reset`) now drops the built indexes along with the rows it clears. An indexed query after a reset could previously consult an index that still named the dropped rows.
  - `Hydration.hydrate` into a store a running `ClientEngine` is built over now tells that engine to re-read: it drops its built indexes and its materialized view, and reveals the result. The re-read runs even when a write fails partway, and it reaches an engine attached while the hydrate was writing. It reaches only engines built over that exact store object. Before, an indexed query could return a row whose indexed field the hydrate had changed, while the row stayed present.
  - A new `ClientEngine.clearRows` (on the `/internal` seam) drops every confirmed row, then the view and the built indexes with them. Use it on a running engine instead of `ClientStore.clearRows`, which left the engine showing the cleared rows.
  - The re-read behind `hydrate` is `ClientEngine.resyncAttachedEngines` on the `/internal` seam. It is internal: app code calls `Hydration.hydrate`, not this.

- 6f54de8: Add engine and server introspection (#45).

  - **Unified `EngineEvent` stream**: `ClientEngine.engineEvents` emits the whole
    sync lifecycle from a single internal hub — `MutationJournaled` /
    `MutationAcknowledged` / `MutationRejected` (the #36 events), `PushStarted` /
    `PushCompleted`, `PullStarted` / `PullCompleted`, `PokeReceived`, and
    `ViewRebuilt` (carrying the scoped collections). `mutationEvents` (#36) is now
    a filtered projection of this one hub, so there is a single source of truth;
    its behaviour is unchanged. The hub stays unbounded for the reason #44 kept
    the mutation hub unbounded — lifecycle events are low-volume, consumer-driven,
    and lossless (observability, not reconstructable via pull).

  - **`EngineIntrospection`** (`Introspection.ts`): a read-only view over a
    `ClientEngine` and its `ClientStore` — `subscriptions` (active subsets,
    including resolved named subscriptions), `journal`, `cookie`, `collections`,
    and `events`. Built over the engine's public read accessors (new
    `activeSubscriptions` / `engineEvents` members) and the store's public reads,
    so it never touches private state. Every member is a plain `Effect`/`Stream`,
    so it drives cleanly through `PromiseFacade`.

  - **Server introspection** (`SyncServer.makeWithIntrospection`): a read-only
    `ServerIntrospection` over the live fan-out state — active client groups with
    their authorised subsets and CVR sizes, plus poke counters. Fan-out behaviour
    is unchanged.

  - **New `legation_*` metrics**: `legation_journal_depth` (gauge, sampled on
    append/acknowledge), `legation_rebase_duration_ms` (histogram, around the
    overlay rebuild), `legation_fanout_latency_ms` (histogram, the server fan-out
    leg), `legation_pull_patch_ops` and `legation_push_mutations` (histograms).

- 792d8f5: Sampling the journal-depth gauge no longer reads the whole journal (#260).
  `ClientStore` gains `pendingCount`, the number of pending journal entries
  without reading them: the memory store takes its journal's length, and the
  key-value store (and so `@thomasfosterau/legation-browser`'s IndexedDB store) counts its
  journal index, reading no mutation bodies. The engine samples
  `legation_journal_depth` from it on every append, acknowledgement and paced
  compaction, where it used to load every pending body to take
  `pendingMutations.length`. A `mutate` also stops reading the journal when the
  overlay cache is warm: the pending snapshot it took is needed only to rebuild
  a cold cache. Custom `ClientStore` implementations must provide
  `pendingCount`, and should count without loading the entries.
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

- d7cafd2: Add the `@thomasfosterau/legation/sql` entry point: the driver-agnostic SQL reference backend (`Sql`, `SqlBackend`, `PgExecutor`, `PollingHintSource`), merged in from the former `@thomasfosterau/legation-sql` package, which was never published (ADR-0033). It needs only `effect`, and the root and `./internal` entries don't load it. Import these modules from `@thomasfosterau/legation/sql`.

  `@thomasfosterau/legation-node` is gone (also never published): no consumer runs a Node server. Its `HttpSyncServer` layers were `effect/rpc`'s `RpcServer.layer(RpcTransport.SyncRpcs)` over `RpcTransport.layerHandlers` and an HTTP or WebSocket protocol with NDJSON framing; an app serving the sync RPCs from Node composes those itself (`examples/commerce/server/carriers.ts`).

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
- ddb1fda: Restructure the repository into a monorepo of sync-engine packages, with package boundaries drawn by dependency footprint:

  - `@thomasfosterau/legation` — the Effect-native sync engine. Everything that needs only a dependency on `effect`: sync keys, cache stores, the write-through cache engine (read-through, dedupe, stale-while-revalidate, invalidation, events), queries, pagination, mutations with optimistic updates, a durable offline outbox, the client/server sync protocol, transports, conflict resolution, the TanStack-Query-style client (queries/mutations/subscriptions/offline sync), the service-worker/edge HTTP cache engine with KeyValueStore persistence, the server-side sync hub with fan-out, and promise facades for non-Effect consumers.
  - `@thomasfosterau/legation-jsonapi` — the previous `@thomasfosterau/effect-chancery` JSON:API helpers, migrated into the monorepo as a protocol adapter with Effect tagged errors and query/mutation descriptor builders that plug into the core engine.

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

- fc880dc: Fix a gap in `ClientEngine.mutationStates` (#116): a mutation compacted out of
  the journal by a paced strategy (`Paced.ts`'s debounce/throttle/coalesce, via
  `dropIfPending`) never transitioned off `"pending"` — the entry stayed stuck
  showing an in-flight mutation forever, even though the journal no longer had
  it. `MutationPhase` gains a `"dropped"` phase (and a matching
  `MutationDropped` `EngineEvent`/`MutationEvent`), and `dropIfPending` now folds
  every compacted id to it, so a mutation-timeline consumer (a devtools journal
  panel, #120) never shows a phantom pending entry for a compacted mutation.
- 9cbd160: The Node/Edge resource model lands (ADR-0022, program step 2): `Node.make`
  defines a typed resource — attributes plus edges (`Edge.one` with its
  foreign-key `via`, `Edge.many`/`Edge.paginated` naming their `inverse`,
  order as part of a paginated edge's identity) — with per-type branded ids
  (one-edge fields carry the target's brand) and declared `hintKeys`.
  `Node.registry` closes and validates the graph (targets exist, inverses
  resolve to a matching one-edge) and derives the engine's
  `CollectionRegistry`, so existing engines, `Related` joins, and auth
  filters consume Node definitions today; `Node.derivableSet` exposes the
  ADR-0023 fan-out fields. Additive — nothing existing changes.
- 0bebedf: `LiveView` (the incrementally-maintained live-query result behind paginated
  queries) no longer rebuilds its ordered set as a copied array on every change
  (issue #112). The maintained order and its id index are now persistent
  weight-balanced trees (`OrderedTree`, a new internal module): `put`/`del` cost
  O(log n) instead of O(n), and reslicing a window is O(log n + window) — a
  100k-row maintained set with steady single-row churn no longer pays for a
  full array copy on every unrelated-row update (see the new
  `live-view-churn.bench.ts`).

  In-window rows now carry a stable `FractionalIndex` `position`:
  assigned when a row enters the window, dropped when it leaves, and left
  untouched when the row didn't move relative to its neighbors — the primitive
  a future row-level delta feed needs to express a reorder as a move instead of
  a page diff. `LiveView.retarget` widens a `limit` or advances a `cursor` over
  the _same_ maintained order, with no re-materialization — the pure half of
  the "load more widens one window" story (`useConnection`, ADR-0024); wiring
  this into an open `ClientEngine` subscription so the client never
  re-registers on "load more" is flagged as future work in `LiveView.ts`.

  `Subset.comparator` now tie-breaks on row id, making it a genuine total order
  even with an empty `orderBy` (previously every row tied, and `LiveView`'s
  delta-location degraded to a full scan). Because every backend
  (`MemoryBackend`, `@thomasfosterau/legation/sql`'s `SqlBackend`,
  `@thomasfosterau/legation-jsonapi`'s `JsonApiBackend`) already finalizes order/limit/cursor
  locally via `Subset.apply`, this same comparator is the sole ordering
  authority for both client and server — a subset with no declared `orderBy`
  now sorts by id ascending everywhere instead of an unspecified order. The
  collation decision (why this rules out a client-local collation option, and
  what a real one would require) is recorded in
  `docs/adr/0026-subset-ordering-and-collation.md`.

- b4d2b80: Paced mutations (#117): `Paced.debounce`/`Paced.throttle`/`Paced.coalesce`
  (`@thomasfosterau/legation/internal`) pace rapid mutation intents — a text field
  autosaving per keystroke, a slider, a cart-quantity stepper — into a handful
  of journal entries instead of one per call, built entirely on
  `ClientEngine.mutateWithAck` and Effect's own timing primitives (no new
  dependency, no general-purpose pacer module).

  Design: every call always journals immediately through the ordinary
  `mutateWithAck` path (full durability, the usual optimistic overlay render),
  then a compaction step drops the caller's own previous still-pending entry
  for the same key via the new `ClientEngine.dropIfPending`. `debounce`/
  `throttle` additionally buffer intermediate calls in memory between a leading
  and a trailing/periodic flush, so a 50-call burst produces at most a couple of
  journal writes — the tradeoff being that the buffered args between flushes
  are lost on a crash inside the window (`coalesce` has no such window: every
  call is durable, at the cost of short-lived extra entries before the next
  call's compaction).

  `dropIfPending` never touches an entry a `push` may already have sent:
  `ClientStore.compactPending` (a new store primitive, symmetric to
  `acknowledge` but by explicit id set) only ever removes ids the engine has confirmed are
  still in its pending set with no push currently in flight — the ADR-0008 hard
  boundary (never mutate or reorder a pushed journal entry) is enforced inside
  the engine, not trusted to callers.

- 2201b4c: Paginated-edge sync windows (ADR-0024, ADR-0022 program step 5): an included paginated edge's `first` now registers one windowed subset per parent row — `(foreignField = parent, edge order, limit)` — so the replica syncs the window instead of the whole dependent collection. `Collection.Relationship` gains the `"paginated"` kind with its declared order (derived from `Edge.paginated` by `Node.registry`), relational reads select edges as `{ name, first? }` (bare names still accepted), and the mirror protocol's related registrations carry the window (`SubscribeRelated.edges` replaces `names`). Windows follow parents entering and leaving the root window; displaced rows leave the replica through ordinary CVR union diffs.
- 0cdefe7: Per-row and per-mutation durable storage for the KeyValueStore-backed `ClientStore`. Confirmed rows now persist one key each at `row/{collection}/{id}` behind a small `rowIndex/{collection}` id-array, and pending mutations one key each at `journal/{clientId}/{mutationId}` behind a compact ordered `journalIndex`. A `putRow`/`appendMutation` rewrites a single value plus a tiny index instead of the whole collection or journal, and `acknowledge` drops acked mutation bodies without rewriting the survivors.

  `ClientStore` gains a batched `applyRowOps`, through which the engine's pull path now routes: a patch is grouped by collection so each collection's id-index is rewritten at most once per patch and each row value written once — patch-apply value I/O scales with patch size, not collection size (a checked-in `bun run bench` counts the KVS writes to demonstrate it).

  A store opened at the previous whole-blob layout is migrated forward transparently on first open (rows, journal, counters, cookie split losslessly), stamped with a `__layout` version key; a corrupt legacy blob falls back to clearing rows and the cookie so the client re-pulls. A new `journalHighWater` option (KVS-only) makes `appendMutation` fail with a clear `StoreError` rather than ever silently dropping a mutation intent; the failure surfaces through `mutate`.

- 66f3b5b: Add `PgExecutor`, the `SqlExecutor` for PostgreSQL (#203). `PgExecutor.make(sql)`
  runs `SqlBackend` over any PostgreSQL `SqlClient` from `effect/sql` (provided by
  a driver such as `@effect/sql-pg`), with `dialect: Sql.postgres`. Each push is one
  `withTransaction` at SERIALIZABLE, so a mutation's id claim commits with its
  handler's writes; statements run unprepared, so nothing depends on a named
  prepared statement surviving behind a transaction-mode pooler; and a failure is a
  `BackendError` carrying the driver's `SqlError`. The package gains no dependency:
  `effect/sql` ships in the `effect` peer. The README's new PostgreSQL section
  covers the executor's round trips and what it needs from a pooler such as
  Hyperdrive.
- 7e11e61: Permanent mutation rejection semantics (#35). A mutator handler can now fail
  with the new `MutationRejected` error to mark a failure permanent (failed
  validation, revoked permission, violated business rule). The backend records
  the mutation as processed — bumps `lastMutationId` atomically **without**
  applying effects — so a poison mutation is acknowledged and skipped rather than
  wedging the queue: mutations behind it still apply, and the client drops the
  optimistic effect on the next rebase with no app code. A `BackendError` keeps
  today's transient behaviour (abort the batch, client retries).

  - `Backend.ApplyResult` gains an optional `rejected` list; `PushResponse`
    gains an additive optional `rejected` field (older clients ignore it, and the
    per-mutation outcome surface #36 reads it).
  - `MemoryBackend` rolls a rejected mutation's staged writes back (snapshot),
    `SqlBackend` via a per-mutation `SAVEPOINT`/`ROLLBACK TO SAVEPOINT`, and
    `JsonApiBackend` classifies HTTP 4xx (except 408/429) as permanent rejections.
  - `BackendContract.verifyBackendContract` gains a rule covering both failure
    classes.
  - `CONTEXT.md` documents the "transient failure" vs "permanent rejection"
    glossary entries.

- 6175e38: Predicate-aware fan-out matching. A committed write now pokes a client group
  only when some hinted change plausibly affects one of its subscriptions,
  rather than every group whose subscriptions touch the hinted collection.

  Change hints gain an optional, wire-compatible `values` field carrying the
  current row values of the PUTs in a change (`MemoryBackend`, `SqlBackend` and
  `JsonApiBackend` populate it best-effort; a backend that can't cheaply produce
  a value omits it). An old, value-less hint decodes and behaves exactly as
  before. The `SyncServer` fan-out loop matches a value-carrying PUT against the
  subscription's predicate, a delete against the group's last-synced CVR, and
  falls back to the collection-level match for value-less hints and `Exists`
  predicates (soundness first — over-matching is safe, under-matching would
  delay convergence). A new `legation_pokes_suppressed_total` metric counts the
  pokes predicate matching avoids.

- caf4761: `Predicate` evaluates under Postgres's three-valued semantics (ADR-0028,
  #155). This is a behaviour change for rows whose filtered field is `null` or
  absent.

  - `Predicate.evaluate(predicate, row)` returns `Option<boolean>`: `Some(true)`,
    `Some(false)`, or `None` for unknown, with Kleene `And`/`Or`/`Not`. An
    absent attribute is NULL. `Predicate.test` is now
    `Option.getOrElse(evaluate(...), () => false)`, so every caller keeps its
    boolean signature but a row matches only when the result is definitely
    true. Rows with a NULL or absent field therefore stop matching `ne`,
    `Not(eq)`, a `Not(In)` miss and `NotIn`, exactly as they do in SQL. An app
    that relied on `ne` returning NULL rows must add an explicit `isNull`
    disjunct.
  - Two wire-additive nodes: `IsNull { field, negated? }` and
    `NotIn { field, values }`, with constructors `Predicate.isNull`,
    `Predicate.isNotNull` and `Predicate.notIn` (also on the typed
    `Subset.for` builder). `Predicate.eq(f, null)` desugars to `isNull(f)` and
    `Predicate.ne(f, null)` to `isNotNull(f)`, so existing call sites keep
    their meaning — and `eq(f, null)` now also selects rows where the field is
    absent. A wire `Compare` or `In` carrying a `null` literal evaluates to
    unknown, as in Postgres; that form is deprecated.
  - Text compares by Unicode code point (`Predicate.compareText`), the order of
    Postgres `COLLATE "C"` and SQLite `BINARY`, instead of UTF-16 code unit;
    the two differ only where astral characters meet U+E000–U+FFFF. Booleans
    order `false < true` under `lt`/`lte`/`gt`/`gte`.
  - `Subset.comparator` sorts NULL and absent values after every non-null
    value ascending and before them descending (Postgres's default); it used
    to sort them first in both directions. The row-id tie-break is a code-point
    comparison. Existing cursor pages over text or nullable sort keys may
    re-order once on upgrade.
  - `CollectionIndex` keeps one bucket for NULL-or-absent that `eq`/`In`/range
    lookups never return and `IsNull` reads directly; `ne`, `NotIn` and
    `IS NOT NULL` stay residual conjuncts. Sorted runs use the code-point
    comparator. The index is proven equal to the full scan over the
    differential corpus.
  - `@thomasfosterau/legation/sql`: `Sql.compileWhere` compiles `IsNull` to `IS NULL` /
    `IS NOT NULL` and `NotIn` to `NOT IN (…)` (empty list → `1 = 1`). The
    `BackendContract` corpus now generates NULL, absent and astral text.

- 49fd066: A pull now carries the permanent rejections its watermark covers, so a client whose push response was lost settles the rejected mutation as rejected, not applied (#365). Before, the pull's watermark acknowledged the rejected id as applied, and its effect was dropped with no way to learn the outcome.

  `PullResponse` gains an optional `rejected` list (`{ clientId, mutationId, reason }`), as `PushResponse` already has (#355). The client settles those entries before the watermark acknowledges them. The field is additive: an older client ignores it, and a pull from an older server omits it, so no protocol version changes.

  `Backend` gains a required `rejections(context)` method, which lists the group's remembered rejections with their reasons (Backend guarantee 4). A custom backend must implement it before it upgrades. `MemoryBackend`, `SqlBackend` and `JsonApiBackend` already remember their rejections and implement it. `BackendContract` rule 13 checks that the list agrees with the reported outcome.

- 06405ed: A covered read is answered from the replica only once the windows its rows link to have been pulled (#426). A window is pulled once a pull that started after it was held has applied, or once an already-pulled window covers it. Each window is marked on its own, so a new edge window does not reset the windows already pulled. A read needs the edge windows its root rows link to, and an unpulled window of a sibling key does not uncover a read that links only to other keys. A relational registration whose root is pulled but whose edge windows are not yet held covers nothing. Before its windows are pulled, `Client.query` falls through to the server (offline, it answers locally, as for any uncovered read), and the JSON:API façade forwards the request online and answers `503` offline.

  The pull state is recomputed, not persisted: after a restart each window starts unpulled until a pull lands. `ClientEngine` gains a read-only `pullCounts`; `ClientView.pulled(key)` answers with a per-window summary (`Coverage.Pulled`); `Coverage` gains `pulledFor` and `windowKey`; the mirror protocol gains a host message, `PulledRegistrations`, which an older mirror ignores (it is an addition, and replaces no message). A host now pulls promptly after a plain subscribe, as it already did for named queries.

- a1cea1c: Share the rejection-memory forgetting bound. `floorsOf` (a push's lowest mutation
  id per client) and `forgetBelow` (drop a client's remembered rejections below its
  floor) now live in a new `RejectionMemory` module, exported on
  `@thomasfosterau/legation/internal` for adapter authors. `MemoryBackend` and
  `JsonApiBackend` bound their rejection memory with `forgetBelow`; `SqlBackend` shares
  only `floorsOf` and keeps its own forgetting loop. No behaviour changes.
- 7e94abc: `Related.observeWith` now propagates row deltas through the join instead of
  re-grouping whole collections (issue #111, part of the #108 IVM umbrella): a
  foreign-row change updates only the one or two `fk → rows` buckets its old and
  new key select and re-hydrates only the base rows keyed to those buckets,
  instead of rebuilding the collection's whole group index and re-hydrating the
  full base page. A base-row change re-hydrates only that row. A linkage shift
  (which foreign collections are targeted) diffs the targeted set against the
  previous one — the same diff-and-release shape `reconcile` already uses for
  subscriptions — and starts/stops only the newly (un)targeted collections'
  observers, instead of tearing every observer down and re-priming from scratch.
  The public API (`related`/`observeWith`/`relatedWith`) and ADR-0024
  auto-subscription reconciliation are unchanged. The new `Related.makeJoinEngine`
  is the pure, Effect-free incremental engine behind this, exported so its
  equivalence to a from-scratch hydrate (`Related.hydrateFromScratch`) can be
  property-tested directly.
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

- 3016170: Retry/backoff policies for the sync loop (#34). `ClientEngineOptions.retry`
  takes per-leg `Schedule`s for `push`, `pull`, and the `pokes` stream; unset
  legs use `defaultRetryPolicy` (exponential from 1s, factor 2, delay capped at
  30s, bounded to 5 retries — mirroring TanStack Query's 1s→30s, no jitter so it
  composes predictably).

  `runSync` now applies the policy instead of swallowing failures: only
  `TransportError` is retried (`StoreError`/`MutatorError` are not transient and
  propagate immediately), and the poke stream re-establishes with backoff via
  `Stream.retry`. Terminal failures after policy exhaustion are surfaced on a new
  `ClientEngine.syncFailures` stream and counted in
  `Telemetry.syncFailuresTotal`, so bindings can show a "sync degraded" state.

  The retry policy composes with the #33 scheduler: the scheduler decides when to
  attempt, the policy decides how an attempt survives transient failure.

- f4a1a60: Schema constants are named after the domain type they decode, with a
  same-named type beside each: `Protocol.MutationSchema` is now
  `Protocol.Mutation` (value and type), and likewise `PushRequest`,
  `PushResponse`, `RejectedMutation`, `PatchOp`, `NamedSubscription`,
  `PullRequest`, `PullResponse`, `ReadRequest`, `ReadResponse` and `Poke`;
  `Subset.Subset` and `Subset.OrderBy`; `ClientStore.StoredRow`;
  `Hydration.Snapshot` and `Hydration.SnapshotRow`; `Cvr.WireCvr`;
  `MirrorProtocol.EdgeSelect` and `MirrorProtocol.MutationStateEntry` (was
  `MutationStateSchema`); the JSON:API `JsonApiSchema.Links`, `LinkObject`,
  `ResourceIdentifier`, `Relationship`, `ResourceObject`, `JsonApiError` and
  `JsonApiDocument`; and the Cloudflare `RoomProtocol.ShardPoke`, `Register` and
  `Publish`. `Derive.CreateArgs` / `UpdateArgs` / `DeleteArgs`, the room
  protocol's bodies and `Hydration.SnapshotFromJson` gain their matching types.
- c671ccf: Schema-version negotiation and fleet cookie-reset (#48) — the runtime mechanism
  for ADR-0014's schema-evolution policy (ADR-0018). ADR-0014 stays the policy;
  this ships the hooks.

  - **Protocol.** `PushRequest`/`PullRequest` gain an optional `schemaVersion`.
    Additive and wire-compatible: an old client omits it and still decodes, a new
    server tolerates its absence.
  - **Server acceptor.** `SyncServer.makeWith` / `layerWith` take
    `acceptSchemaVersion?`; a rejected version fails `handlePush`/`handlePull` up
    front with a typed `VersionNotSupportedError` — before any mutation is applied
    or patch computed, so the journal is never poisoned. Distinct from a
    `TransportError` across the in-memory transport seam (the RPC carrier degrades
    it to a `TransportError`, noted).
  - **Client hook.** `ClientEngineOptions` gain `schemaVersion?` (sent on every
    push/pull) and `onUpdateNeeded?`, fired exactly once per ongoing rejection (a
    latch that resets on the next successful request), alongside an `UpdateNeeded`
    engine event. Pending mutations are retained across a rejection.
  - **Local `storeVersion` buster.** `KeyValueOptions.storeVersion?` clears
    confirmed rows + the cookie on a mismatch (so the next pull rehydrates fully)
    while preserving the pending journal.
  - **Fleet reset.** `SyncServer` takes `cookieNamespace?`; bumping it on deploy
    makes every previously-issued cookie unknown, so each client's next pull is a
    reset patch (`Clear` + full puts) — one place to reset the fleet.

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

- fb2a992: Add secondary field-value indexes over the local store (#113): `eq`/`In`
  predicates resolve via an in-memory hash index and range `Compare`s via an
  ordered index, instead of a full collection scan, in `ClientEngine.query`,
  live-query rebuilds (`observe`, seq-gap collapse), and `Related`'s foreign-index
  priming (which now also narrows its query to the pinned `foreignField IN (...)`
  values instead of reading the whole foreign collection).

  Declare indexed fields on a `Node`/`Collection` (`indexes: ["done", "authorId"]`,
  mirroring `hintKeys`), or pass `autoIndex: true` to `Client.make`/
  `ClientEngine.make` to auto-discover indexable fields from registered subsets'
  predicates. Both are opt-in — zero-config behavior is unchanged, and any
  predicate the index can't narrow (`Or`, `Not`, `ne`, non-indexed fields) falls
  back to today's full scan. Indexes are in-memory only, maintained from
  confirmed-row patch deltas and rebuilt lazily from the store; they are used
  only while a collection's journal is empty (a pending optimistic mutation
  falls back to a full scan for correctness).

  A benchmark (`secondary-index.bench.ts`) shows a ~25-30x speedup for a
  selective point predicate (1/100th match rate) over a 50k-row collection.
  Memory overhead is roughly 300-400 bytes per indexed row per declared field
  (measured via heap snapshots), i.e. ~15-20MB for a 50k-row collection with one
  declared index.

- 652ae7b: The publish of a push's change hints is bounded for every broker now. `makeSerialized` (and `layerSerialized`) bounds a custom `BusBroker`'s `publish` with a new `timeout` option, default 5 seconds, so a hung broker can no longer hold a push's commit-and-publish region open. A timed-out publish is logged and dropped, like the other bus failures. The `FanoutBus` `timeout` option now also documents that a `publish` makes two bounded calls (the broker publish, then a lease registration), and that, on Durable Objects, one broker publish is many shard calls under one bound. The Cloudflare `Room` gains a `publishTimeout` option (default 5 seconds) that bounds its shard calls and lease registrations.
- 83bcf76: The Server facade (ADR-0022, program step 7): `Server.make({ backend,
  auth, queries?, middleware?, cvr?, bus? })` builds the one server-side
  object — the protocol handler (push/pull with CVR diffing, mount it on
  any router or carrier) plus `server.broadcast({ collection, ids? })`, the
  single verb for "these resources changed". Pushed mutations broadcast
  implicitly through the push path's hints; `broadcast` covers out-of-band
  writers (cron, admin tools, anything bypassing mutations — ADR-0019 in
  one line). CVR storage and the fan-out bus default to in-memory /
  in-process and swap for scale-out (ADR-0011) without app-code changes;
  ADR-0023's topic-derived fan-out lands behind `broadcast` without
  changing its signature. Additive.
- 20e57d3: Add `server.mutate` (ADR-0030, amendment #215): run one named Mutation
  server-side as one of a client group's mutations, the entry point a form
  action calls. It takes the client group, a form client id with its mutation id
  (`1` for a freshly rendered form), the Mutation and its decoded args, and takes
  the push path minus the transport: identity is resolved through the
  `IdentityResolver`, the middleware's `onPush` runs, the backend applies the
  mutation with its id bumped in the same transaction as its effects, and the
  write is broadcast. It answers a `Server.Receipt`,
  `{ clientId, mutationId, phase, reason? }`, with `phase` `acknowledged` or
  `rejected` with the backend's reason. A resubmission of the same
  `(clientId, mutationId)` is skipped by the ledger and answers the original
  ruling. Args that do not encode against the Mutation's schema are a defect of
  the form layer's hand-over, not a field error.
- f010749: Breaking: an auth filter now returns a `ReadScope` (ADR-0015's #205 amendment). The three outcomes are `Authorization.AllowAll`, `Authorization.Deny` and `Authorization.filter(predicate, sets)`. A bare `Predicate` is still accepted and means a filter with no named sets. `Authorization.allowAll` now returns `AllowAll` rather than an always-true predicate. Code that calls an `AuthFilter` itself must handle the wider return type (`Authorization.scopeOf` normalises it).

  New: named, session-resolved sets. A predicate refers to one by name with `Predicate.inSet(field, name)`. The set is declared as an `Authorization.NamedSet` with a `source` collection, a `resolve` function and a `maxAge`. The sync server binds each set per session and caches it. A write to the set's source marks it stale and pokes the session, and a set older than its `maxAge` is resolved again on the next pull. Each per-session cookie carries a scope epoch, a hash of the bound sets, so a session whose set changed resets on its next pull. A set that cannot be resolved binds to nothing: it narrows, and never widens. An undeclared collection stays denied.

- e40c73a: `@thomasfosterau/legation/sql`'s compilers are exact on Postgres and SQLite (ADR-0028 §4 and
  §6, #156): every predicate node compiles to a SQL boolean expression whose
  three-valued result per row equals `Predicate.evaluate`, so the `WHERE`
  returns precisely the rows the JS evaluator returns `Some(true)` for. The
  differential harness proves it against a real Postgres (PGlite) and SQLite
  over the whole generated corpus, set and per-row verdict both. `Sql.ts` no
  longer describes itself as a superset pre-filter.

  - **Literal kinds.** `Sql.compileWhere` and `Sql.compileSelect` take an
    optional `kinds` map (field → `Predicate.LiteralKind`: `text`, `integer`,
    `double`, `boolean`, `instant`) and a `foreignKinds` map (collection →
    kinds) for the inner `where` of an `Exists`. `Dialect` gains
    `textCollation` and `boolean`.
  - **Collation clause.** A `Compare`, `In` or `NotIn` on a field declared
    `text` carries an explicit code-point collation on the column side:
    `"col" COLLATE "C" = $1` on Postgres, `"col" COLLATE BINARY = ?` on
    SQLite. The clause requires the declaration — a string literal alone never
    collates, since it may be bound against a `uuid`, `date`, enum or
    `timestamptz` column. The schema rule stands: declare filterable and
    sortable text columns `COLLATE "C"` (Postgres) or leave them `BINARY`
    (SQLite).
  - **Typed binds.** A literal binds by the declared kind: strings for `text`
    and `instant`, numbers for `integer` and `double`, booleans per dialect. A
    literal of another JS type is a cross-type comparison (rule (d)) and binds
    as `NULL`, so its verdict is unknown exactly as in `Predicate.evaluate`
    and SQLite's affinity coercion never sees it; in a list such literals are
    dropped.
  - **SQLite booleans are `0`/`1`.** The SQLite dialect binds boolean literals
    as `1`/`0` (the `node:sqlite` driver refuses a raw boolean), and
    `SqlBackend` decodes `0`/`1` back to booleans for columns whose new
    `TableMapping.kinds` entry says `boolean`; other columns stay exactly as
    the driver returns them. `SqlBackend` resolves an `Exists` like
    `MemoryBackend` does: NULL foreign values are left out and the rest are
    decoded by kind.
  - `@thomasfosterau/legation`: `Predicate.LiteralKind` is the one home of the kind
    vocabulary; `FilterCorpus.Column.kind` uses it and the corpus's `"string"`
    kind is renamed `"text"` to match ADR-0028.

- ca38874: `evaluateMany` on PostgreSQL now recognises every number its JSON rows cannot
  carry exactly, not only integers past ±(2^53 − 1): a `numeric` with more digits
  than a double holds, and such a number inside a `json` / `jsonb` column. A pull
  holding one falls back to one `evaluate` per subset, as a wide integer already
  did, and the backend logs a warning once per collection and column, whose cause
  is the new `SqlBackend.InexactJsonNumber` (it names the collection and column,
  never the value). The README now says integer, double and text values belong
  in typed columns (`integer`, `double precision`, `text`) rather than JSON.
- 27e1040: Action required: an executor without transactions must set `transactional: false`. The new optional `SqlExecutor.transactional` flag defaults to `true`, and with it `SqlBackend` now claims each mutation in the client's ledger row before its handler runs. An executor without transactions that leaves the default gets that claim-first order, where a crash can leave an id claimed and unapplied and the retry skips it. Set `transactional: false` to keep the handler-then-bump order.

  `SqlBackend` claims each mutation with a conditional update from `id - 1` to `id`, instead of reading the ledger, running the handler and then bumping it unconditionally. Overlapping calls for one mutation now apply it once, and the watermark can no longer move backwards under READ COMMITTED (PostgreSQL's default). A permanent rejection still keeps the claim, and a transient failure gives it back. On the handler-then-bump order the bump takes the larger id, so a late call cannot move the watermark back. `Sql.Dialect` gains `greatest` for that bump. See the module docs for each dialect.

- e68eb3e: New subpath `@thomasfosterau/legation/sql`: a driver-agnostic SQL reference
  backend. `Sql` translates a `Subset` predicate to a parameterized `WHERE`
  (SQLite `?` and PostgreSQL `$n` dialects); `SqlBackend` implements the core
  `Backend` contract over a minimal `SqlExecutor` seam (`query`/`run`/
  `transaction`) — subset evaluation, row fetching by id, and a transactional,
  idempotent, gap-checked mutation-id ledger — leaving the driver (`bun:sqlite`,
  `effect/sql`, `pg`, …) to the app. Addresses the audit's turnkey-backend
  gap (#23).
- 3be5abc: `SqlBackend` now reports a committed rejection to every copy of the mutation, as Backend guarantee 1 requires (#366). A replayed copy of a rejected mutation lists it in `rejected` with the stored reason, and so does a copy that a concurrent call committed first: on SQLite that copy is listed directly, and on PostgreSQL it is refused with a transient `BackendError` whose retry lists it. Before, such a copy reported nothing, so a client whose push response was lost settled the rejected mutation as applied. The rejection is remembered in the ledger row, in the same transaction as the claim (or, on an executor without transactions, before the bump). A push forgets the rejections below its lowest id per client, as `MemoryBackend` does.

  Action required: this changes the `sync_mutations` ledger table. Run the `ALTER TABLE` for your database before upgrading. A ledger without the column fails each push with a `BackendError` that names this migration, and writes nothing.

  ```sql
  -- SQLite
  ALTER TABLE sync_mutations ADD COLUMN rejections TEXT;

  -- PostgreSQL
  ALTER TABLE sync_mutations ADD COLUMN IF NOT EXISTS rejections TEXT;
  ```

  The sql README's "Ledger without the `rejections` column" section gives a check for the column, the same DDL, and the table a new install creates.

- 97db489: `SqlBackend` now guarantees serialisable isolation across client groups (Backend guarantee 1, #353). Two behaviour changes follow, and the `Sql.Dialect` interface gains an optional field.

  - **PostgreSQL** (`Sql.postgres`): each `applyMutations` transaction runs `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE` before its first read. A handler that read a row another transaction changed first is refused with SQLSTATE 40001, rolls back, and reports a transient `BackendError`, so the client's retry re-runs it on the committed state. Overlapping calls for one client group that READ COMMITTED would have let through now produce the same serialization failure, then skip on retry. **Action required** for PostgreSQL apps: a serialization failure must reach `SqlBackend` as a `BackendError`, as an executor built over `@effect/sql-pg` does. The client's retry of that batch is expected, not an error to report.
  - **SQLite** is unchanged. Its writers already serialise (`BEGIN IMMEDIATE`), and it conforms.
  - **D1** (`transactional: false`) does not conform, since it has no transactions to isolate. The README and the `D1Executor` docs now say so (#342).

  `Sql.Dialect` gains an optional `serializable` statement, which `Sql.postgres` sets. The `SqlExecutor` seam docs state the isolation a third-party executor must provide.

  **PostgreSQL apps must pass `dialect: Sql.postgres` to `SqlBackend.make`.** Without it the backend uses the SQLite dialect, which runs no isolation statement and raises no error, so batches run at READ COMMITTED. A hand-written dialect without a `serializable` statement gets no isolation statement either. Also, the executor's `transaction` must open a top-level transaction: PostgreSQL refuses `SET TRANSACTION` inside a nested one (a savepoint), and `applyMutations` then fails with a `BackendError` rather than running at a weaker isolation.

- 4a23603: `TableMapping` can be derived from a `Collection` and can separate the
  relation reads evaluate against from the table mutator handlers write to,
  and can mark a row a tombstone (#204):

  - **`SqlBackend.fromCollection(collection, options)`** derives a mapping's
    `kinds` from the collection's declared filterable set
    (`Collection.filterDeclarationOf`, #154) instead of restating column names
    and kinds by hand. `table`, and optionally `readRelation` / `idColumn` /
    `versionColumn` / `tombstone`, are still given explicitly; the existing
    hand-written record shape remains the override path.
  - **`TableMapping.readRelation`** names the relation `evaluate`, `getRows`
    and `Exists` resolution read from when it differs from `table` — the real
    shape of an app whose current-state relation is a Postgres view over a
    root version table and a leaf, joined at exactly the leaf's current
    version. `SqlBackend` never writes rows itself, so `table` stays the
    write target mutator handlers address.
  - **`TableMapping.tombstone`** is a `Predicate` (the engine's own filter
    vocabulary, not a bespoke shape): a row matching it is dropped from
    `evaluate`'s returned entries, so it is simply absent from the next CVR
    view and `Cvr.diff` reports it as a delete, exactly like a row that
    vanished from the relation outright (the fail-closed case the model
    already relied on, now pinned by a test).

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

- a01f43b: The public surface is the six concepts (ADR-0022 step 10b). `@thomasfosterau/legation`'s root index shrinks from 43 namespaces to the resource-graph API — `Node`, `Edge`, `Collection`, `Query`, `Aggregate`, `Mutation` (with `Mutator` as a deprecated alias), `Client`, `ClientStore`, `Transport`, `Server`, `Backend`, `MemoryBackend`, `Authorization`, `Predicate`, and the error classes. Everything else — the engine, the mirror seam, plan vocabulary (`Subset`/`Related`), protocol codecs, reactivity plumbing, and server assembly parts — moves to the new `@thomasfosterau/legation/internal` subpath for adapter authors, which the sibling `@thomasfosterau/legation-*` packages now compose from.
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

- fc880dc: Add `Transport.simulateOffline`: a decorator wrapping any `ClientTransport`
  with a toggleable offline gate (push/pull/read fail with a `TransportError`
  while toggled offline, mirroring a real network drop, so the engine keeps
  mutations in the journal and its sync loop flushes them on reconnect).
  Generalises the offline-gate transport the demo examples each hand-rolled
  into reusable substrate — it now
  backs both examples' offline toggle, and `@thomasfosterau/legation-devtools`' actions panel
  (#120) offline-toggle action.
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

- 3a88118: The unified Query read (ADR-0022, program step 3): `Query.make({
  collection, where, include, order, first, after })` declares a read shaped
  like the data — an equality-map `where` (full `Predicate` as the escape
  hatch), edges by name in `include` (with per-edge `first` windows), order
  tokens, cursor pagination — and `Query.plan` compiles it against the node
  graph to a root `Subset` plus edge plans (`Subset`/`Predicate` become the
  plan's internal representation). `Query.run`/`Query.observe` execute reads
  over any `ClientView.Reader`, resolving includes through the existing
  `Related` machinery and applying paginated-edge order + `first` windows to
  the resolved join (true per-edge sync windows land with the
  paginated-edge step). Named queries are the same concept with a name —
  `Query.named` (the old `(name, args)` form of `Query.make` still works via
  overload).
- 1b8b120: URL-keyed subscriptions over the mirror channel (ADR-0029 section 2, issue #159).

  - `Client.subscribe` / `Client.unsubscribe` accept a JSON:API URL as well as a `Query.Read`. A Client built with the new `urls` option (`Client.UrlReads`: `parse(url)` and `canonical(read)`) parses the URL, plans the read and canonicalises it, so `subscribe(url)` and `subscribe(read)` of one query — and any non-canonical spelling of the URL (parameter order, a repeated `include` key, an API prefix, a `fields[]` projection) — share one ledger entry keyed by the canonical URL beside the subset hash. A URL the bridge refuses (an unknown collection, an unparsable filter, an undeclared edge) fails with a `QueryError` naming the offending parameter and registers nothing; a Client built without `urls` fails a URL call with a `QueryError`, never a defect. `Client.subscriptions` lists the canonical URLs of the explicit pins for devtools, and `Client.coverageOf` names the covering subscription's canonical URL (`Verdict.url`) while a pin holds it. `Client.make`, `Client.connect` and `Client.fromView` take `urls`; `@thomasfosterau/legation` itself does not know the URL grammar (ADR-0006), so `@thomasfosterau/legation-jsonapi` builds the seam from the node graph: `JsonApiQuery.urlReads(nodes)`.
  - An explicit pin now registers its edge windows. `Client.subscribe(read)` with `include` holds the foreign windows the read's edges select — `ClientView.pinEdges`, a new member of the view: `Related.trackEdges` (the relational read's reconcile loop without its join) over an owned engine, the relational registration with the host over a connected one — until the last pin releases, and records the edge selects on the ledger entry, so a read with `include` is covered by a pin that declared the edge (ADR-0029 rule 4). The commerce shell's `myCartItems` pin (`include: { variant: true }`) now syncs its edge window. Release stays symmetric with the pin count; the ledger update and the registration it decides are one critical section.
  - A relational registration no longer waits on the network: `Related.relatedWith` (behind `observe` with `include`, `related` and now pins) runs its pulls in the background, one at a time with one queued, so a stalled transport delays rows and never blocks the caller; a failed pull only delays rows (an offline `Client.make` no longer dies).
  - Engine subscriptions are counted where two registrations can hold one window: `ClientView.fromEngine` and `EngineHost` register through `Subscriptions.counted(engine)` — idempotent, so a tab hosting for others (`ElectedHost`) counts once for both fronts — and a relational read's own root subscription ending beside an explicit pin, or one relational read's foreign window beside another's, no longer drops the window from the engine's set-based subscription list.
  - The mirror protocol gains `SubscribeUrl` / `UnsubscribeUrl` (`{ mirrorId, url }`): a page with no `Client` posts them on the channel, and an `EngineHost` built with `nodes` and `urls` parses, plans and registers the URL's root and edge windows under that `mirrorId` — a thin adapter over the existing `Subscribe` and `SubscribeRelated`, refcounted and swept like any mirror's registrations. `EngineHost`'s `registry` defaults to `nodes.collections`. `ServiceWorkerHost.run` and `ElectedHost.run` forward `nodes` / `urls`; `ElectedHost`'s Client takes `urls` too.
  - `Query.tryPlan(nodes, read)` is `Query.plan` with its `QueryError` as a typed failure.

- cf48723: Web Push as a poke carrier, to converge a client with no open tab (#214). `PushPoke.sink` (on `@thomasfosterau/legation/internal`) is an `InvalidationSink` that sends a contentless marker, `PushPoke.payload`, to the push subscriptions the app's registry names for a change, through the app's own sender: the library holds no credential and stores no subscription. The coalescing window and the per-target budget are required options with no default. In `@thomasfosterau/legation-browser`, `PushPoke.listen` is the worker's `push` listener: the library's push registers the Background Sync tag by default, or pulls with `action: "pull"`, only when the replica is stamped for whoever is signed in now, and every other push is left to the app's own handler. `ServiceWorkerHost.start` takes it as `pushPoke`.
- b4489c5: Write-path incremental view maintenance. A `mutate` and a push acknowledgement now carry the collections they touch, so a live query observing a different collection no longer re-materialises when an unrelated collection changes; the collections are discovered by running the mutator's local handler through a lightweight collection-tracking writer. The materialised optimistic overlay is cached and shared across observers (invalidated on every journal append/trim and pull), so a single change costs one journal replay rather than one per observer. `LiveView.put`/`del` gain an id index: an absent id is now an O(1) no-op and an existing row is located by binary search on its sort key (O(log n) for distinct sort keys, O(log n + equal-key run) on ties) instead of a linear scan. A checked-in benchmark (`bun run bench`) exercises a mutation burst over a large collection with many observers.

  Targeted overlay-delta recomputation on pull-with-pending remains staged: a pull while the journal is non-empty still falls back to a global rebuild, preserving rebase correctness.

### Patch Changes

- 56a2e51: With `syncLoop.pushDebounce` set, `ClientEngine.runSync` now auto-pushes a
  mutation journaled at any point after it starts. Previously the push-debounce
  fibre subscribed to the push trigger only once it first ran, a few scheduler
  turns after `runSync` returned. A mutation journaled in that gap, after the
  connect leg had already read the journal, stayed pending until something else
  pushed: another mutation, a reconnect or an explicit `push`. A mutation made
  right after start-up could hit this whether `runSync` is forked (`Client.make`,
  the browser package's `ElectedHost`) or awaited (`ServiceWorkerHost`, the
  JSON:API package's `JsonApiSync`). `runSync` now subscribes before it forks any
  of its fibres.
- d76b04d: Docs: add the "Coming from TanStack Query / SwiftData / SWR" capability guide
  (`docs/comparisons/coming-from-tanstack-query.md`) and link it from each package README.
- 1743c2b: `ClientEngine` settles each mutation once. A push response that repeats a
  permanent rejection the client already holds (the response of a copy that
  loses a race, #355) no longer emits a second `MutationRejected` event or
  resolves a `mutateWithAck` handle twice. A rejection reported for a mutation
  the client has already acknowledged no longer overwrites its `acknowledged`
  state. The first committed outcome the client observed stands: a later,
  contradictory report is logged at debug and ignored.
- 3e29e1b: `BackendContract.verifyBackendContract` gains an optional `awaitPeer` on `@thomasfosterau/legation/internal`. Rule 11 holds a parked handler while the peer group's call runs. A backend whose peer does real I/O (PostgreSQL) can now supply `awaitPeer`, which returns once the peer has finished or is blocked on a lock the parked call holds, so the overlap is reached on every run instead of by scheduler luck (#416). Without it the rule keeps its bounded turn count, so existing callers are unchanged.

  **For third-party backends:** the rule 11 handler is registered under `BackendContract.countUp.name` (`contract/count-up`). It passes `gate` unchanged to `park` between its read and its write, and writes the counter plus one. A handler that omits `park` fails rule 11 with "finished without reaching park()". Only the contract's own handler calls `park`.

- 8995115: `Derive`'s combinators (#114) now consume `observeChanges` directly when a
  leaf is built from a full `ClientView` via `Derive.observed`, instead of
  diffing consecutive `observe()` pages to recover a delta `LiveView` already
  computed (#133 item 1, ADR-0027 §4's flagged follow-up). `Incremental.
  deltaFromChanges` reads an `observeChanges` batch's enter/update/exit/move
  decision directly; `observed`'s returned source carries this feed invisibly
  alongside its ordinary page stream, so `filter`/`map`/`join`/`groupBy`/
  `distinct`/`orderedWindow` built on top of it pick it up automatically. A
  source built any other way — a raw `Stream`, `view.observe(subset)` called
  directly, or another combinator's own output — still diffs pages, unchanged.

  No public API changes: `Derive.observed`'s parameter type widens from
  `ClientView.Reader` to accept a full `ClientView.ClientView` too, and every
  combinator's signature is untouched.

- 8995115: `CollectionIndex` acceleration (#113) is no longer bypassed for every
  collection whenever any mutation is pending (#133 item 4): since #109 the
  engine already computes exactly which collections a batch of pending
  mutations touches for the rebase path, and `indexForCollection` now reuses
  that to scope the bypass — a pending mutation on collection A leaves
  collection B's declared/auto-discovered index usable. An unscoped result
  (an unknown mutator, undecodable args) still conservatively falls back to a
  full scan for every collection, same as before. No public API changes —
  `indexes`/`autoIndex` options and query results are unaffected; this only
  changes when the full-scan fallback kicks in.
- ae18cb3: Add a one-sentence doc comment to every exported declaration that had none, so editor hovers on the published `.d.ts` say what each export is for. This covers the root `@thomasfosterau/legation` surface (`Backend`, `Server`, `ClientStore`, the `Predicate` and `Aggregate` constructors, …), its `/internal` seams, and the options and config interfaces of the other packages. The `@thomasfosterau/legation` module header now counts seven concepts (Hydration joined ADR-0022's six). Documentation only; no API or behaviour changes.
- cc2f5b7: Observers subscribe to their change hub BEFORE taking the initial
  snapshot (#84). A hub only delivers to live subscribers, so a change
  published while an observer materialized its first page was silently
  lost — and because seq-gap recovery needs a _next_ item to notice the
  gap, a quiet collection never re-emitted: `Related` joins missed foreign
  writes, live queries slept through a mutation that landed in the
  subscribe window. `ClientEngine`'s subset observers and `TabMirror`'s
  key observers now hold the subscription first; a buffered change the
  snapshot already reflects steps as a stale seq or an idempotent
  re-apply.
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

- 454e75c: ADR-0025's read path is reusable outside the protocol carrier (#163).
  `SyncServer.readSubsets(deps, context, request)` is `handleRead` without the
  identity resolution: the filterable check, `SyncMiddleware.onRead`, the
  deny-by-default auth filters, then `Backend.evaluate` + `getRows` per subset;
  `handleRead` calls it, and the derived REST handlers in `@thomasfosterau/legation-jsonapi`
  call it behind an HTTP request's identity. Every subset of a batch is
  authorized before any is evaluated, as `handleRead` always did, and the rows
  of each subset now come back in the evaluated order (`getRows` promises
  none), so a fallthrough read over a SQL backend is windowed exactly as
  `Subset.apply` orders it. `Query.runVia(fetch, nodes, read)` runs a read over
  an external row source — the plan, `Related.queryVia`'s two phases, and the
  edge windows — and `Query.runPlanVia(fetch, nodes, plan)` does the same over
  an already-compiled plan; `Client.query`'s server fallthrough compiles once
  and uses the latter.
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

- 6e9e119: Differential filter harness (issue #153, ADR-0028).

  - `BackendContract` rule 6 (reference subset semantics) now also runs a small
    generated corpus of predicates, order terms and limits over the contract's
    `rank`/`tag` columns, so every backend inherits the check for every operator
    in the core. This is stricter than before: text order is code-point order,
    so a backend whose text columns carry a locale collation fails the contract
    by design — ADR-0028 requires `COLLATE "C"` (Postgres) or `BINARY` (SQLite).
  - `FilterCorpus` is a new `@thomasfosterau/legation/internal` export: seeded corpus
    generators over Effect's `Random` service (`Random.withSeed`), a minimiser
    that shrinks a disagreeing predicate/row pair, and a disagreement reporter.
  - `@thomasfosterau/legation/sql`'s tests gain the differential harness itself: `Predicate.test`
    and `Sql.compileWhere` on SQLite are compared against a Postgres oracle
    running in-process via PGlite, with the known JS divergences pinned until
    #155 closes them.

- a1b95d4: The rune hooks speak Query over the Client (ADR-0022 step 8). `useQuery`/`useAggregate`/`useAggregateGrouped` take declarative `Query.Read` thunks — `include`d edges resolve onto each row's `related` (windowed per the edge's declared order), so `useRelated` is removed; `useMutation`/`useMutationWithAck` run over the context Client. The hooks read a `ClientRuntime` (`ManagedRuntime<Client.Client>`) provided via `setClientRuntime`. `@thomasfosterau/legation` adds the `Client` service tag and exposes `Client.nodes` (the registry the Client was built from).
- dfb8759: `ClientEngine` now tracks every journal entry it pushes in `mutationStates`, including entries a direct store write put there (`Hydration.hydrate` into a running engine) and entries whose boot-time journal read failed. Each one settles to `"acknowledged"` or `"rejected"` like a locally journaled mutation, so a server rejection of a hydrated entry now emits `MutationRejected`. Before, the entry was pushed but untracked, and a rejection for an untracked id was silently ignored (no event, no state change).

  A hydrated entry is announced like a local one: it emits `MutationJournaled` once, when it is adopted, so its outcome event follows an opening event as it does for a local mutation. The payload is the same `clientId` and `mutationId` the outcome events carry. Re-reading the journal does not announce an entry twice. This adds an event to the stream for hydrated entries, so `registerOnJournal` in `@thomasfosterau/legation-browser` (which listens for `MutationJournaled` while offline) now also registers a background sync for them; it is a consequence of this change, not a change to that package.

  An entry the engine already tracks keeps its phase, and a rejection that contradicts an outcome already observed is logged at warning level and ignored. The journal read that adopts entries now runs under the engine's overlay lock, so a pull's trim cannot land between the read and the adoption.

- 9c9f2b0: Fix a secondary index that could keep pre-pull rows. An index build reads a
  collection's confirmed rows, yields, then installs; a pull whose patch changed
  an indexed field of that collection could land in that window, and the stale
  index was installed and kept until the next rebuild, so indexed queries could
  return rows that no longer match (or miss rows that now do). Each collection now
  carries a generation that every confirmed-row write (and every field-set change)
  bumps; a build discards its result and retries when the generation moved during
  its read, and falls back to a full scan after repeated races.
- ab1fb4e: A refused or failed journal append no longer burns a mutation id (#258).
  `journalHighWater` refusals, quota errors and aborted transactions used to leave
  the id counter one ahead of the journal, so the next mutation carried
  `lastId + 2`, every backend rejected the gap, and the journal never drained.
  `ClientStore` gains `appendNext(draft)`, which allocates the id and appends as
  one store step (the key-value store checks the high-water mark first and
  persists the counter last, healing it from the journal's highest id after a
  crash); the engine journals through it. Custom `ClientStore` implementations
  must provide `appendNext`; `nextMutationId` stays for low-level use but an id
  reserved without an append is a gap.

  An id that has left the journal is never issued again: `acknowledge` and
  `quarantinePending` raise the client's counter to the highest id they remove (in
  the key-value store, before deleting anything), and the key-value `appendNext`
  is uninterruptible. Previously a lost counter write (or an interrupt between the
  index and counter writes) let the next append reissue an acknowledged id, which
  the backend skipped as an idempotent duplicate, silently losing the write. The
  in-memory store's journal writers are now mutually exclusive: `appendMutation`,
  `appendNext`, `acknowledge`, `compactPending`, `nextMutationId`,
  `quarantinePending`, `releaseQuarantine` and `discardQuarantine` all hold one
  permit, so a read-then-write operation can no longer overwrite a concurrent
  append or a released quarantine. `appendNext` heals its counter from the journal
  exactly as the key-value store does, and so does `nextMutationId` on both
  stores.

- eb9555a: The filter-grammar bridge (ADR-0028 §5, #161): `@thomasfosterau/legation-jsonapi` now
  translates both ways between effect-jsonapi's filter AST and the engine's
  `Predicate`, parses a JSON:API URL into a `Query.Read`, and encodes the whole
  predicate exactly. Bumps `@thomasfosterau/effect-jsonapi` to ^0.13.0, which
  carries the grammar (`Filter`, `Sort`, `Query.Filter`, `Query.canonical`,
  `Resource.filterable` / `Resource.sortable`).

  - `JsonApiQuery.fromFilterAst(ast)` is total — every grammar node has an
    engine node — and `toFilterAst(predicate)` is partial: `Exists`, an empty
    `In` / `NotIn` list and a `null` literal have no URL form and return `None`,
    so callers fail closed. `foldConstants` folds the two definite cases away
    exactly (an empty `In` is false, an empty `NotIn` true under ADR-0028).
  - `JsonApiQuery.parseRead(nodes, url)` / `parseParams(nodes, collection,
    params)` decode `include`, `fields`, `sort`, `page` and `filter` with
    effect-jsonapi's `Query.schema` derived from the **node graph** (each node's
    filterable set — operators and literal kinds — and edges become the codec's
    declaration; `resourcesOf(nodes)` exposes the synthesised resources) and map
    them onto the read: `filter` → `where`, `sort` → `order`, `page[limit]` /
    `page[after]` → `first` / `after`, `include` → edge selects. Include paths
    are single level (ADR-0028 D1). `fields[]` is carried beside the read as a
    projection, never into the plan. Every rejection is a `QueryError` whose new
    `parameter` field names the offending query key (the 400's
    `source.parameter`). A `/{type}/{id}` URL reads as `filter[id]`, first 1.
  - `JsonApiQuery.canonical(nodes, read)` compiles the read and encodes its plan
    through effect-jsonapi's canonical encoder — one string per plan, the
    subscription identity of ADR-0029 — and `parseRead` accepts it back.
  - The encoder is exact: `defaultEncoder` pushes the whole predicate as the
    grammar's canonical `filter[...]` form (operators, `or`, `not`, `isnull`,
    `nin` included — nothing is dropped any more); `safeFilters` is gone. A
    subset whose predicate folds to false is answered without a request, and one
    with no URL form fails closed. `QueryEncoder.encode` now returns
    `Effect<Option<string>, QueryError>`; `JsonApiRequestOptions.filter` is a
    filter AST (`Filter.eq("status", "open")`) instead of a `Record<string,
    string>`; query strings are serialised through `Query.serialise` (readable
    `[`/`]` in keys). `buildQueryString` lives in `JsonApiQuery` and stays
    re-exported from `CollectionLoader`.
  - `NodeBridge.fromResource` / `registry` read the filterable set off the
    resource's own declaration (`Resource.filterable` / `Resource.sortable`): an
    attribute keeps its name and derives its kind from its schema; a to-one
    relationship's declaration lands on the edge's key field (`author` →
    `authorId`, kind `text`). The `filterable` / `sortable` options remain as
    per-field overrides (the way to give an `instant` its kind).

- 26ad3f3: `ClientStore.makeKeyValue` now drops, when it opens, any journal index entry
  whose body is missing. A crash (or a failed write) part-way through
  `acknowledge` removed the acknowledged bodies but left their index entries,
  which inflated `pendingCount` and the journal-depth gauge, could make the
  `journalHighWater` check refuse appends early, and made `compactPending` refuse
  to renumber over the gap until the next acknowledgement trimmed them. The
  dropped ids stay reserved, so none is reissued, and `pendingCount` still reads
  the index alone.
- cb0a33d: The in-memory `ClientStore` now takes the atomic batch path that the key-value store takes when it has an `AtomicKeyValue`: a pull's release and a push acknowledgement's park and trim each run as one step under the store's lock, with no release record. A release the store refuses now writes nothing, so the unpulled tail keeps its entries and can sit above its bound until the next push acknowledgement or pull releases them, rather than being finished from a record.
- 912d95d: `MemoryBackend` now meets Backend guarantee 1. Each mutation's writes are staged
  until its handler returns, and the staged writes commit with the client's
  `lastMutationId` bump in one state update. A pull or `evaluate` that runs while
  a handler is mid-flight no longer sees its writes ahead of the bump. A handler
  that fails with `BackendError` after a write leaves no write behind, and a
  `MutationRejected` still discards the writes while bumping the id. Handlers
  still read their own staged writes, and row versions are assigned as before.
- 7290d2b: `MemoryBackend` no longer double-applies a mutation when two `applyMutations`
  calls for one client group overlap (a client retry while the first push is
  still in flight). The commit re-checks the client's `lastMutationId`, so a copy
  whose mutation another call already committed is dropped, reported as a replay
  skip, and no longer moves the watermark backwards. The bump also takes the max,
  so `lastMutationId` never falls. `Backend` guarantee 1 now states that calls for
  one client group may overlap and what must hold when they do.
- 41c33e3: `MemoryBackend` now reports the committed outcome from every copy of a mutation. A copy that loses a race to another copy, or replays a mutation already committed, lists it in `rejected` when it was committed as permanently rejected, with the same reason. Before, such a copy reported nothing, so a client could settle a rejected mutation as applied, or show its optimistic effects until the next pull, depending on which push response arrived first. A committed rejection is remembered until the client's next push starts past it, so the backend holds at most that push's unacknowledged rejections per client.
- a77261c: `MemoryBackend` no longer emits a stale value in a push's change hint for a row
  that a later mutation of the same push deleted. A put in an earlier mutation
  left its value in the batch's hint values after a later mutation deleted the
  row, so the hint carried a row that no longer exists and fine-grained fan-out
  routed by it. The delete now removes the row from the batch's values, as a
  delete within one mutation already did.
- a04918b: A mirror's `mutate`, `mutateWithAck` and server-fallthrough `read` now get their own answer when another tab on the same host has a request of the same number in flight. `Mutate` and `Read` carry the mirror's id, and the host echoes it on `MutateAck`, `MutateError`, `MutateSettled` and `ReadResult`; a mirror ignores a reply addressed to another. The field is optional both ways, so a mirror and a host from before this change still work together, as they did before.
- bc4c599: Fix a lost-write window in paced compaction (#249 follow-up). Once
  `ClientStore.compactPending` had made a compaction durable (the write-ahead
  intent), a failure applying it (an IndexedDB quota error, an aborted
  transaction) or an interrupt before the engine caught up left the store
  renumbered while the engine, `Paced` trackers and `mutateWithAck` handles kept
  the old ids, so the next paced call dropped the user's newest write. Now
  `compactPending` returns the committed renumbering as soon as the intent is
  durable (the next journal operation, or the next open, rolls the rest
  forward), the store commit and the engine's re-key run uninterruptibly, the
  memory store updates journal and counter together, and `Paced` journals and
  remembers an id in one uninterruptible step.

  Also: a journal found at engine boot or hydrated from a snapshot is frozen
  (never renumbered), since it may already have been pushed; a durable
  compaction reads only the journal index and the bodies it moves instead of the
  whole journal; `dropped` is now a valid phase on the mirror wire (a dropped
  state used to make the whole `MutationStatesUpdate` undecodable); and the
  compaction events are emitted inside the journal lock.

- 20a6e18: Fix paced compaction stranding the journal behind a mutation-id gap (#249).
  `Paced.coalesce`/`debounce`/`throttle` drop superseded unpushed entries, which
  left holes in the client's mutation ids. Both reference backends reject a gap
  (ADR-0008's exactly-once ledger), so every push failed and the journal never
  drained. The client now renumbers: `ClientEngine.dropIfPending` drops the
  entries and renumbers the surviving unpushed ones contiguously, in order, from
  the last entry a push may have sent (or from the first pending id), rewinding
  the id counter to match. The backends are unchanged and still reject gaps.

  - `dropIfPending` now returns `{ dropped, renumbered }` (was the dropped ids),
    and `Paced` applies the moves to every paced instance on the engine so none
    acts on an id that now names a different entry.
  - Safety: compaction never touches an entry a push attempt may have sent. The
    engine records a durable per-client "sent" watermark (`ClientStore.markSent`)
    before each push leaves, so a push whose response was lost keeps its ids
    (renumbering an applied write would get a later one skipped as a duplicate).
    It still refuses while a push is in flight, and runs under the journal lock so
    it is atomic with `mutate` and with a push claiming the pending set.
  - `ClientStore.dropPending` (unreleased) is replaced by `compactPending`
    (drop + renumber + counter rewind, as one step) and `markSent`. The
    KeyValue store does this through a write-ahead intent that is rolled forward
    on the next open, so a crash never leaves a gap, a duplicate or a stale
    counter. Custom `ClientStore` implementations must provide both.
  - `mutateWithAck` handles and `mutationStates` follow renumbered entries, a
    dropped entry's `acknowledged` effect is interrupted instead of leaking, and
    `engineEvents` gains `MutationRenumbered`. `MutationHandle.mutationId` is the
    id at journal time and can change while the entry is unpushed.

- 821b10d: The publish of a push's change hints is bounded by a timeout now that it runs
  inside the uninterruptible commit-and-publish region. A hung broker used to hold
  that region open indefinitely, so a push could never finish. Each broker call the
  bus makes is now bounded: `FanoutBus` (its publish and lease registration, option
  `timeout`), the Redis broker's `XADD` (option `timeout`), and the Durable Object
  `DurableFanoutBroker` (its shard calls, option `timeout`, which aborts the request).
  All three default to 5 seconds. A timed-out call is logged and dropped, the same as
  any other bus failure: a lost poke only delays the next pull, so correctness never
  depends on the bus.
- 9e74a83: A push that takes the acknowledged-but-unpulled tail to half its bound now starts
  a pull ahead of the overflow, so a healthy transport never reaches the bound
  (#337). Before, with no pokes and no `pullInterval`, nothing pulled on its own,
  so a long run of pushes could fill the tail and release its oldest overlay
  entries early, reverting the view until a pull landed. The pull runs in the
  engine's scope and the push does not wait for it; at most one such pull is in
  flight, and a failed one does not block the next.
- e7f4871: A push acknowledgement no longer reverts the view before the pull lands (#286). The push used to trim a mutation's optimistic effects from the overlay as soon as the backend acknowledged it, so an observer saw the pre-mutation value until the next pull. The applied entries now stay overlaid until a pull reports them, and the pull reveals the confirmed row in one change. A permanently rejected mutation still leaves the view at its push, since the backend applied nothing.

  The acknowledged entries are held in memory and bounded at 1024: past that, the oldest are released with a warning. An identity reset clears them. A pull's confirmed rows and its `lastMutationIds` are read as one snapshot, re-reading (up to three passes) when a push commits mid-pull, so, on a backend whose mutations commit their `lastMutationId` with their effects, a pull never leaves out a push its rows carry and an acknowledged mutation is never counted twice. `MemoryBackend` and `SqlBackend` on D1 do not commit them together yet, so a mutation can still be counted twice there until the next pull (#341, #342). Only when a push lands on every pass does a pull report a push its rows lack, which reverts that mutation until the next pull.

- 916d91b: `SyncServer`'s push handler no longer loses a fan-out when it is interrupted.
  The backend commit and the publish of its change hints now run as one
  uninterruptible region, so an interrupt that lands after the commit still
  publishes the hints. Before, an interrupt between the two (a client dropping
  mid-push, say) left the change committed but never poked the other client
  groups, and a replayed retry carries no hints to repair it. The trade-off: a
  slow `applyMutations` can no longer be cancelled mid-push; an interrupt waits
  for the commit and its publish to finish.
- 47f4e15: `SyncServer.readSubsets`, the read behind `handleRead` and the derived REST handlers, evaluates its subsets through `Backend.evaluateAll` (one `evaluateMany` call on a backend that has it, such as `SqlBackend`'s single `UNION ALL`) and fetches their rows with one `getRows` per collection, instead of an `evaluate` and a `getRows` per subset (#534). Each subset's rows still come back in its evaluated order.
- f829146: Rewrite the `@thomasfosterau/legation` and `@thomasfosterau/legation-browser` READMEs against the current API. The stubs are replaced by install, usage and API sections with examples that compile against the published entry points: the root `Node`, `Query`, `Mutation`, `Client` and `Server` surface and the browser host, store, cache and Background Sync modules. The `@thomasfosterau/legation` package description now names the ADR-0022 surface instead of the v1 vocabulary. Documentation only; no API or behaviour changes.
- 13658a7: The Redis Streams broker (`makeRedisBroker`) resolves each subscription's start position once it succeeds, then reads on from the last entry it saw. A hint published between a block timeout and the next read is delivered: the read continues from a fixed ID (`XREVRANGE ... COUNT 1`, or `0-0` for an empty stream), not from `$`, which would move forward on each read. The `"$"` option keeps its meaning: a subscriber reads only hints published after its start position.

  `subscribe` makes one start-position attempt and waits at most 500 ms for it, then returns either way. So `SyncServer` construction, which subscribes to the bus, waits at most 500 ms when Redis is unreachable. While Redis answers in time, a hint published once `subscribe` returns is never missed. If the attempt fails or times out, the subscription's reader makes the attempt on its first step, and retries each failed step with a back-off of 200 ms, doubling, capped at 5 s, until Redis answers. While Redis is unreachable, a publish that races the start can be missed; delivery stays best-effort (ADR-0009).

  Each outage logs a warning on its first failed step, a debug line for each further retry, and an info line when Redis answers again.

- 31cfb2c: The Redis Streams broker (`makeRedisBroker`) bounds each reader `XREAD BLOCK` at its `block` time plus 2 seconds. A read with no reply by then is logged, backed off and retried from the last ID seen, as a failed start lookup already was, so a connection that accepts a read and never answers no longer parks the subscriber silently. A normal BLOCK timeout (a null reply) is still a success, and `block: 0` is not bounded.
- 4fbd0b7: Fix a race in `Related.observeWith` that could leave a live join permanently
  stale: a foreign-row write landing between the join's index priming and its
  foreign observers subscribing was swallowed by the observers'
  initial-emission drop, and nothing re-emitted until the next foreign write.
  The observers' initial current-rows emission is no longer dropped — an
  unchanged rebuild re-hydrates to the same join and dedups away via
  `changesWith`, while a racing write now correctly re-emits.
- 507ccb1: Every tagged error is now a branded `Schema.TaggedError` rather than a
  `Data.TaggedError`: `StoreError`, `TransportError`, `QueryError` and the rest
  of the engine's errors, the JSON:API adapter's `SyncError` / `NetworkError` /
  `ParseError` / `ApiError` / `ConflictError` / `ResourceBridgeError`, and
  `HostNotReady`. Construction, `_tag`, `message` and `Effect.catchTag` are
  unchanged; each class now carries a schema and a nominal brand, so a
  structurally similar object no longer type-checks as one.
- 22f320d: `ClientEngine` runs pulls one at a time. Before, a pull issued while another was in flight did not wait for it, so two pulls could leave with the same cookie and an older response applied last could revert rows and the cookie. Now a pull waits for the pull in flight, and an explicit `pull` resolves once a pull that started after the call has been applied, so a call is never answered from data older than itself. Pokes that arrive during a pull share one follow-up pull. Pulls still run in the caller's fibre, so the caller's context and interruption behave as before.
- 8d02113: Fix the mutation-id bump on executors without transactions (`transactional: false`) failing on PostgreSQL. The upsert's `GREATEST` named the ledger's `last_mutation_id` unqualified, which PostgreSQL reads as ambiguous with `excluded`, so every push on such an executor was refused. The column is now qualified with the ledger table's name.
- bf9054d: Two fixes surfaced by running `verifyBackendContract` over a real SQLite
  executor (the commerce example): `SqlBackend`'s mutation-ledger upsert
  re-bound a placeholder index, which renders an extra unmatched `?` under the
  sqlite dialect (the fake-executor tests never bound params positionally) —
  now `excluded.`-based and dialect-safe. And `verifyBackendContract` no longer
  imposes a value-encoding convention the engine itself doesn't require
  (ADR-0014 keeps values opaque): the idempotency rule checks the
  discriminating field instead of exact value equality, and the evaluation rows
  use a string discriminator instead of a boolean (SQLite has no boolean type).
- 985c4d5: `SqlBackend` on an executor without transactions forgets a rejection that an earlier push recorded before its bump failed, once a retry applies the same mutation. Before, the stale rejection outlived the retry, so every later replay reported a rejection for a mutation that had applied (#425).
- 97cc5f9: Build with `vp pack` (tsdown) instead of `tsc --build`. Each entry point is now one ESM bundle with one declaration file (the two `@thomasfosterau/legation` entries share a chunk, so a value reached through `.` and `./internal` is still one instance). The `exports` map, entry file names and published dependency and peer ranges are unchanged, and nothing from npm is bundled. The source also moved to the Effect lint presets' idioms (namespace imports from `effect/*` submodules, `effect/Predicate` guards, tag-exact error recovery); behaviour is unchanged.
