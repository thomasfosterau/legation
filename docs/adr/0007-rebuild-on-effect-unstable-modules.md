# ADR-0007: Rebuild the engine on Effect v4 unstable modules

Date: 2026-06-12
Status: Accepted — amends ADR-0003's isolation stance

## Context

Effect v4 beta has absorbed most of this library's problem space into `effect/unstable/*`: `rpc` (typed, schema-serialized, streaming RPC over HTTP/WebSocket/worker/in-memory transports), `reactivity` (Reactivity key invalidation, Atom/AtomRegistry, AtomRpc/AtomHttpApi — effectively TanStack Query for Effect), `eventlog` (local-first event journal with remote sync over RPC), `persistence` (KeyValueStore, PersistedCache), and `httpapi`. The existing engine hand-rolls parallel versions of several of these (bespoke wire protocol, bespoke transports, bespoke query client). ADR-0003 isolated unstable imports to adapter edges; continuing that policy means competing with the ecosystem this library exists to integrate with.

## Decision

Rebuild the engine assuming the unstable modules as foundations rather than edges:

- The default sync transport is built on `effect/unstable/rpc` (ADR-0008 keeps the protocol seam customisable).
- Read-side observation integrates with `effect/unstable/reactivity` (Reactivity invalidation; Atom bindings as the UI surface).
- Persistence layers build on `effect/unstable/persistence` KeyValueStore and the platform-browser IndexedDB stack.
- The journal design follows `effect/unstable/eventlog`'s journal shape where it fits, without adopting whole-log replication as the sync model (ADR-0008 chooses CVR state patches downstream).

The exact-pin policy from ADR-0003 stays: `effect` is pinned exactly and bumped deliberately, package-wide, in one PR.

## Consequences

- Deep, native integration with Effect RPC/HttpApi/Atom instead of a parallel ecosystem; dramatically less transport and query-client code to maintain.
- Double-beta exposure: unstable APIs can break on any beta bump. The exact pin plus the weekly beta-canary workflow contain this; bumps may now require real migration work rather than mechanical fixes.
- The "is this core?" packaging test (ADR-0006) is unchanged — unstable modules ship inside `effect` itself, so they add no dependency footprint.

## Amendment (2026-11-26): EventLog is neither the sync model nor the client journal

The Decision says the journal design "follows `effect/unstable/eventlog`'s journal shape where it fits". Reviewed against `effect/eventlog` as shipped in effect 4.1 (journal, remotes, `EventRow`, IndexedDB and SQL journals, remote compaction), it fits in neither place, and the engine does not build on it.

- **Sync model.** EventLog replicates one identity's whole log between that identity's devices, through a server that stores and relays entries (and, encrypted, cannot read them). Every device applies every event, ordered by the writer's UUID v7 clock, and handlers resolve conflicts. ADR-0008 instead makes the backend authoritative, syncs CVR row patches per subscription, authorizes reads per subscription (ADR-0015) and sits over an existing REST backend (ADR-0016, ADR-0029). Whole-log replication gives up all four.
- **Client journal.** `ClientStore` keeps per-client contiguous mutation ids with renumbering of the unpushed tail, `markSent`, the bounded acknowledged tail released only by a pull, pull release records and quarantine by identity, and commits rows, cookie, journal trim and tail release in one atomic batch. `EventJournal` acknowledges per-remote sequences over UUID v7 entries, and commits its entry separately from the handler's projection unless both share a connection, so a crash can keep a local write's projection while losing the entry. Adopting it would weaken the store and change a storage format that is protocol.
- **Multi-tab.** EventLog's browser journal serializes tabs with Web Locks around one IndexedDB database. ADR-0010's single host with tab mirrors already covers this, and `ElectedHost` uses the same Web Locks.

What remains open is a separate, optional use: an end-to-end-encrypted EventLog for data private to one person across their devices (drafts, preferences), projected into a client-local collection beside the synced ones. It is not planned, and needs its own ADR if an app asks for it.

## Amendment (2026-12-03): the Atom surface is an alternative, and reads re-emit from engine streams

The modules this ADR names under `effect/unstable/*` have moved to top-level entries (`effect/reactivity`, `effect/rpc`, `effect/http`, …), and the engine imports them from there. Their APIs are still marked unstable.

The Decision lists `Reactivity` key invalidation as the read-side integration and Atom bindings as the UI surface. Neither holds as written.

- **Reads re-emit from engine streams.** Every live read (`ClientEngine.observe`, named queries, aggregates, mutation states) is a stream the engine pushes on each local change: a patch applied, the overlay changed. Nothing invalidates `Reactivity` keys and nothing refetches, because the local view is the one source of truth and the engine already knows what changed.
- **The Atom surface is one integration among several.** `EngineAtoms`, `LiveQuery` and `Derive.atom` wrap those streams as Atoms for apps that use Effect's own Atom bindings, and for future bindings. The framework packages do not build on them: `@thomasfosterau/legation-svelte` runs the Client's streams through a `ManagedRuntime` and uses only `AsyncResult`. The Atom surface is kept and tested on its own (`engine-atoms.test.ts`) so it doesn't drift while no binding exercises it: the engine lives as long as the registry, overlapping mutations all complete, and atoms are memoised with `Atom.family` so an unused one can be collected.

## Amendment (2026-12-03): Reactivity is how replica changes reach everything else

The amendment above keeps live reads on engine streams: nothing in a read invalidates `Reactivity` keys. `Reactivity` instead carries the replica's changes outward. It reaches data an app still loads outside the replica: `ReplicaReactivity.publish(engine)` (or its `layer`) publishes each change the engine reveals (a pull, a rebase, an optimistic write or its reversal) as one `Reactivity.invalidate`, keyed `{ [collection]: [rowIds] }` as the HTTP cache tags are. Optimistic and confirmed changes publish alike, as live reads see both. An Effect UI query with `reactivityKeys`, or a `Reactivity.query` atom, then re-runs when the replica changes its rows. The bridge runs where the engine runs, so a Client connected to a hosted engine publishes beside the host.
