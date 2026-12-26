# ADR-0038: Local-only collections

Date: 2026-12-21
Status: Accepted (issue #950, 2026-12-22). Amends [ADR-0022](0022-resource-graph-public-api.md) (every node is synced) and the `ClientStore` layout (ADR-0007, layout 3).

## Context

Every collection comes from a Node and syncs through subscriptions (ADR-0022). A client mutator writes through `LocalWriter` into the optimistic overlay, and the engine replays it on every rebase (ADR-0008). Apps also keep state that sits beside synced rows but must never leave the device: unsent drafts, per-device view settings, "last opened" markers, selection. Today that state lives in a separate store, so:

- a live query can't join it with synced rows;
- the engine host doesn't share it across tabs;
- the identity reset doesn't clear it.

## Decision

### 1. A local node is declared, not configured per call

`Node.make(name, { local: true, ... })` declares a **local node**. Its collection has:

- no subscriptions, auth filter, fan-out topics or `filterable` policy;
- no CVR entries.

It never appears in a pull, a push, a `Hydration` snapshot or server-rendered state. `Server.make` and `SyncServer` refuse a local node in their registry when they are built, so a server can never serve one.

The server takes its registry through `Authorization.policy`'s `collections`, so that is where the refusal sits: a policy whose `filters` name a local collection throws `LocalCollectionError`, and local collections get no filter declaration. Sharing one `Node.registry` between client and server stays possible.

### 2. Edges point from local to synced, never the other way

A local node may declare `one` edges to synced nodes, and `many` edges whose inverse is on another local node. A synced node may not declare an edge whose target, or whose dependent collection, is local. The server must be able to evaluate every synced edge, and it has no local rows. `NodeRegistry` checks this when it is built and throws, like the other declaration errors. `Query`, `Related`, `Derive` and `Aggregate` read local and synced collections alike, since all of them read the replica.

### 3. Local writes go through local mutations, which are not journaled

`Mutation.local(name, args, handler)` declares a mutation whose handler writes only local collections. Issuing one:

1. runs the handler once against the confirmed rows, through the same `LocalWriter` seam;
2. commits its puts and deletes to the store in one atomic batch;
3. publishes the change.

It gets no mutation id, no journal entry and no push. A rebase never replays it, so it needn't be idempotent or deterministic.

**The single-writer rule.** A handler writes either only local collections (a local mutation) or only synced ones (an ordinary mutation). `LocalWriter.put` and `del` fail with a typed `LocalWriteMismatch` error when a handler crosses the line. A synced mutation may still _read_ local rows; on replay it reads their current values, as it reads any other row. The error reaches the caller as the `cause` of a `MutatorError`. A local mutation that crosses the line fails at the call; an ordinary one is journaled before its handler runs, so, like any failing optimistic handler, its failure surfaces on the reads that replay it.

The rule exists because a mixed write can't be made consistent. A synced write that is later rejected would roll back its synced half on rebase, while its local half (applied once, never replayed) would stand. To turn a draft into a post, a synced mutation reads the draft and creates the post, and a local mutation deletes the draft once the synced one is confirmed (`MutationState`). That handoff is left to the app.

### 4. Storage: a reserved key prefix in the same store

Local rows live in the same `ClientStore`, under `local/{collection}/{id}`. Each collection's id index is `localBucket/{collection}/{n}`, counted by `localDir/{collection}`, laid out as `row/` is in layout 3. Because they share the store, a local write and a pull's release can share one atomic batch where the store offers one (`AtomicKeyValue`).

- **The layout stays 3.** The prefix is purely additive: an older engine that opens the store never reads `local/` keys and never writes them. Downgrading keeps the local rows on disk without serving them, and they come back on the next upgrade.
- **What clears them, and what doesn't.**
  - `clearRows` (a cookie or namespace reset, ADR-0015) does not touch local rows. Those resets discard _server_ state, and the device's own state is still valid.
  - An identity change (`Identity` reset, legation-auth's sign-out) clears them, through a new `ClientStore.clearLocalRows`. Local rows belong to the identity that wrote them, as the journal does, so they are dropped rather than quarantined. (Amended: they are quarantined, see below.)
- The memory store keeps them in a separate map with the same semantics.

### 5. Tabs see one copy

The engine host owns the store (ADR-0010), so mirrors receive local rows and their changes over `MirrorProtocol` like synced rows. Every tab sees the same drafts. TanStack DB's per-tab local-only collections can't do this.

The mirror protocol marks a local collection's rows only through the collection name, which the mirror already knows from the shared registry, so **the wire format doesn't change**.

### 6. Devtools

Devtools list local collections separately from synced ones, with their row counts, and show local mutations in the activity log as `local` with no mutation id.

## Amendment (2026-12-27): local rows are quarantined

An identity change sets local rows aside instead of dropping them, as [ADR-0050](0050-several-accounts-on-one-device.md) asks: losing a draft is losing unsent work, whatever it was stored as.

- **With the journal, under the same fingerprint.** `ClientStore.quarantinePending` moves both, `releaseQuarantine` puts both back, and `discardQuarantine` is still the only thing that deletes either. `quarantines` lists a fingerprint that holds local rows alone. The counts these answer are still of mutations.
- **Storage.** `localQuarantine/{fingerprint}` holds the rows as one body beside `quarantine/{fingerprint}`, and the two share an index. It is purely additive, so the layout stays 3. An older engine never reads it; if it releases or discards that quarantine it drops the fingerprint from the index and leaves the rows on disk, unlisted, until the user it belongs to signs in again on a newer engine.
- **A release never overwrites silently.** A sign-in that keeps the signed-out replica can find a signed-out row under the id of one being released. The released row takes its place, and the signed-out one is set aside under `Identity.anonymous`.
- `clearLocalRows` still runs on a reset, after the rows are set aside, so a custom store that quarantines only the journal loses them rather than showing them to the next user.

## Consequences

- A local node costs nothing on the server or the wire, and a declaration error catches any attempt to serve or sync one.
- Local rows survive resets that discard server state and are set aside on sign-out. That matches how a user thinks about drafts: they belong to the account on this device.
- The `ClientStore` interface gains `getLocalRow`, `listLocalRows`, `applyLocalOps` and `clearLocalRows`. Every store implementation (memory, key-value, IndexedDB) implements them, and the shared `ClientStore` conformance suite tests them.
- An app that needs a local row to become a synced one writes that handoff itself (out of scope, #950).

## Rejected

- **A separate store per local collection.** This was TanStack DB's localStorage collections. It loses the atomic batch with pulls, the engine host's single writer and the identity reset.
- **Journaling local mutations and filtering them out of push.** Rebase would replay them, so a local mutation would have to be idempotent, for no benefit: nothing on the server can reject one.
- **Allowing mixed handlers.** See the single-writer rule above: a rejected synced write could not take its local half with it.
- **Quarantining local rows on an identity change, as the journal is.** A quarantined journal can be released to the same identity later. Local rows would need the same machinery, and drafts are cheap to lose compared with unpushed writes. If that turns out wrong, quarantine can be added without changing the layout. (It was: see the amendment.)
