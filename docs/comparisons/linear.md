# legation vs Linear's sync engine

[Linear](https://linear.app)'s web client is the best-known local-first app
in production: an object graph held in memory and IndexedDB, written to
optimistically and kept current by a server-ordered stream of changes. It is
an in-house engine, not a library, so this comparison is about ideas, not a
choice between products. Research done on 2026-12-06 for the epic
[#928](https://github.com/thomasfosterau/legation/issues/928).

Vocabulary note: terms in **bold** are defined in [`CONTEXT.md`](../../CONTEXT.md).

## Sources

Linear publishes little about the engine. What this document relies on:

- Tuomas Artman's talks: "Real-time sync for web apps" (React Helsinki,
  February 2020) and "Scaling the Linear Sync Engine" (2023, introduced on
  [Linear's blog](https://linear.app/now/scaling-the-linear-sync-engine)).
  The videos could not be read for this research; only their introductions
  and third-party notes on them
  ([Fujimoto](https://www.fujimon.com/blog/linear-sync-engine)).
- [wzhudev/reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine),
  a reverse engineering of the shipped client. Artman called it "a pretty
  awesome (and correct) write-up of our sync engine" and, on Hacker News,
  "correct and more complete than what Linear publishes internally". Most
  client details below come from it, with its caveat that names are inferred
  from minified code and may have changed since.
- [Rebuilding the delta sync read path](https://linear.app/now/rebuilding-delta-sync-read-path)
  (Linear, August 2026), the most detailed first-party account of the server.
- [localfirst.fm #15](https://localfirst-fm.vercel.app/15/transcript) with
  Artman (motivation, not mechanism), and
  [marknotfound's traffic analysis](https://marknotfound.com/posts/reverse-engineering-linears-sync-magic/).

## How Linear's engine works

**Models.** Each model is a class with decorators (`@ClientModel`,
`@Property`, `@Reference`, `@OneToMany`, back references, many-to-many
arrays). A registry hashes every model's metadata into a schema hash; when it
changes, the IndexedDB database migrates. Each model declares a **load
strategy**: `instant` (loaded at bootstrap, the default), `lazy` (loaded whole
on first use), `partial` (loaded by index on demand), `explicitlyRequested`
and `local`.

**Object pool.** Every loaded model lives once in memory, keyed by its UUID,
with properties made observable by MobX; React components re-render through
MobX `observer` when a property they read changes. References resolve
through the pool, so there is one instance per id.

**Storage.** One IndexedDB database per user and workspace, one object store
per model, and a `_meta` store holding `lastSyncId`, the subscribed sync
groups, a `persisted` flag per model and the schema hash. Partial models get
an extra database recording each **partial index** fetched (for example
`assigneeId-<user>`), so a query that index covers is answered locally.
Pending transactions are persisted in their own store. Model tables only
ever hold server-confirmed data.

**Bootstrap.** A first start (or an outdated cache) does a **full
bootstrap**: one streamed, newline-delimited response with every `instant`
model, ending in metadata (`lastSyncId`, sync groups, a model count to
validate against). Later, heavier models come from partial bootstraps. A
**local bootstrap** reads the IndexedDB stores, hydrates `instant` models,
then asks for the deltas since `lastSyncId`. Bootstrap responses are cached
server side and at the CDN.

**Lazy loading.** A miss on a lazy reference or a partial index goes to a
batch loader, which collects the misses of one tick into one `/sync/batch`
request (by indexed key) or a partial bootstrap (by sync group), and records
the fetched index so it is never fetched again.

**Writes.** `issue.title = "…"; issue.save()` sets the property in memory at
once and enqueues an update transaction carrying the changed properties and
their old values. Transactions created in one tick share a batch; at the next
microtask the batch is persisted and sent as one GraphQL request with aliased
mutations, size-capped. Each response returns the `lastSyncId` that contains
its effects, and the transaction stays "completed but unsynced" until a delta
at or past that id arrives. A rejection rolls the property back.

**Deltas.** Every change on the server is written once as an immutable
**sync action** (id, model, model id, action `I`/`U`/`D`/`A`/`V`, data) with
an id from one global sequence. Clients receive **delta packets** of sync
actions over a WebSocket, including the server's side effects (history
entries, activity) and their own writes. A client applies a packet under one
lock: sync-group joins first (each triggers a partial bootstrap of the new
group), then IndexedDB, then the object pool, then it rebases pending
transactions and advances `lastSyncId`. A reconnecting client asks for
`/sync/delta?lastSyncId=n`.

**Conflicts.** Last writer wins per property, decided by the server's order.
A pending update is rebased onto an incoming one by taking the server value
as its new "original" and keeping the local value on top. Artman says
conflicts "are actually not that common"; issue descriptions use a CRDT.

**Undo.** Each transaction can produce its inverse; an undo queue records the
transactions a user action created and replays their inverses as new
transactions.

**Sync groups.** Access is by sync group (a team, a user, a role). A client
gets the sync actions of the groups it belongs to. Joining a group fetches
that group's models; leaving deletes them. Nothing else is re-downloaded.

**Server read path.** Each workspace's sync action log is append-only. Linear
first served deltas from Postgres with `id > n` and array-overlap filters, and
tail latency grew with workspace size (some produce close to a million sync
actions a day). It now keeps an inverted index per workspace (posting lists
per sync group and per subscription), unions and intersects them for the id
range, then fetches payloads from Postgres in id order. The newest slice of
the log is read from Postgres to cover replication lag.

## Shared skeleton

Much of this is already legation, under other names:

| Linear                                     | legation                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Model, property, reference, back reference | **Node**, attribute, `one` **edge**, `many` edge (one foreign key, named both ways)        |
| Object pool (one instance per id)          | The normalized replica: a row lives once in its **collection** (CONTEXT.md)                |
| Model tables hold only confirmed data      | Confirmed rows in `ClientStore`; local effects only in the **optimistic overlay**          |
| Persisted transaction queue                | The **journal**                                                                            |
| "Completed but unsynced" transactions      | The **unpulled tail**                                                                      |
| `lastSyncId` in the mutation response      | The pull's `lastMutationIds` releasing the tail                                            |
| Rebase of pending updates                  | **Rebase**: replay pending mutations on the new confirmed rows                             |
| Rejection rolls back                       | **Permanent rejection**: acknowledged and skipped, the overlay drops it                    |
| Partial index, sync group                  | **Subscription** windows, edge windows (ADR-0024), **auth filters** and **named sets**     |
| Undo queue of inverse transactions         | `Undo` over the mutation log                                                               |
| Schema hash migration                      | `storeVersion`, schema version negotiation (ADR-0018)                                      |
| Last writer wins per property              | Mutator replay against newer state (ADR-0008): intent, not values, so no clobbered counter |

Where legation is ahead: named mutations keep intent under concurrency
(Linear's property-level last-writer-wins can't express "increment"); reads
are declarative queries with server-side windows and per-row auth rather than
whole sync groups; and the server is a library over the app's own backend
rather than a bespoke service.

## Where they diverge, and what to adopt

### Cold start reads from disk in bulk

Linear reads each model store whole on a local bootstrap. legation's
IndexedDB store reads a collection one key at a time, one IndexedDB
transaction per row ([indexeddb-native-store.md](../indexeddb-native-store.md),
section C). **Adopt:** a prefix read on the `AtomicKeyValue` seam, so a
collection loads in one transaction (#919). Two more measured costs on the
same path need no protocol change: the index rebuild is quadratic and
two-sided ranges are slower indexed than scanned (#920), and every pull
rewrites the whole per-collection id index (#923 chunks it).

### The replica remembers what it is complete for

Linear persists `lastSyncId`, its sync groups and every partial index it has
fetched, so after a restart it trusts the replica and renders at once.
legation used to keep the cookie and the rows but recompute its pull marks
from nothing (`PullMarks`), so until the first pull a restarted client
answered reads as **partial** and the façade forwarded covered requests, or
answered 503 offline. **Adopted (#924):** the store keeps the windows the last
pull sent beside the cookie, and a restarted client counts them as pulled
(ADR-0029 amendment).

### Scope changes fetch only the difference

Joining a Linear team fetches that team's models; nothing else moves. In
legation a change to any named set moves the **scope epoch**, and the next
pull resets: `Clear` and every row again. The previous CVR still says exactly
what the client holds, so a diff is as safe as the reset. **Adopt:** diff on
an epoch change (#921).

### Changes arrive as data, not as a hint

Linear's delta packets carry the changes; legation sends a **poke** and the
client pulls, which is a round trip per change and a subscription evaluation
when the pull arrives. ADR-0008 already allows streamed patches as an
optimization. **Proposed:** rooms send the computed patch over the socket,
applied only when its base cookie matches, with pull still the correctness
path (#925, a decision for Thomas).

### Writes leave at the end of the tick

Linear batches the writes of one tick and sends them at the next microtask.
legation does the same by default: the sync loop pushes what one tick
journaled as one push once the tick ends, and `pushDebounce` sets a window
instead or turns auto-push off (#926).

### Lazy misses are batched

Linear's batch loader turns one tick's misses into one request. legation's
uncovered reads each send their own `ReadRequest`, though the message already
takes many subsets. **Adopt:** batch them with Effect's `RequestResolver`
(#922).

### The server's per-pull cost

Linear's server answers "what changed since n" from an append-only log, now
through an inverted index. legation re-evaluates every subscription of a
session on each pull and diffs against the CVR, which keeps arbitrary
predicates and windows correct but costs the same when nothing changed.
**Not now:** recorded as the scaling direction, to revisit with the CDC path
(ADR-0019) when a measurement asks for it (#927).

## Not adopted

- **Property-level last-writer-wins and model `save()`.** ADR-0008 chose named
  intents over state diffs; Linear's design is the one ADR-0005 left.
  `CrudMutation` already gives the `save()` ergonomics where an app wants them.
- **MobX-style observable models.** legation's reactivity is query-level and
  incremental (ADR-0027), which works without a class per row and across the
  service-worker boundary. Per-row reads (`useQuery` on one id) cover the
  fine-grained case.
- **Load strategies on the model.** In legation what syncs is decided by
  subscriptions, not by the node, which is already Linear's `partial` strategy
  for everything. `preload` is the `instant` equivalent.
- **A global sync id.** legation's cookie is per client group and opaque, so a
  backend never needs one global sequence; that is what lets it sit over an
  app's existing database.
- **A schema hash that drops the cache.** ADR-0014 keeps row values untouched
  across schema changes and ADR-0018 negotiates versions, which is gentler
  than re-bootstrapping on every model change.
