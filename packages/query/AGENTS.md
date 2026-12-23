# packages/query — `@thomasfosterau/legation-query`

effect-ext's `Query` as what syncs, and its `Dataflow` over live reads. Read the root [AGENTS.md](../../AGENTS.md) and [ADR-0044](../../docs/adr/0044-effect-ext-query-and-dataflow.md) first. **Private** (`"private": true`): it is not published until the owner sets up its npm trusted publisher, and it carries no changeset.

## Boundary

- Imports from the workspace: `@thomasfosterau/legation` only (`./internal` for `Subset`). Core never imports effect-ext; legation-domain builds on this package's `Filter`.
- **Peers** (`catalogs.query-peers`): `@thomasfosterau/effect-ext >=0.6.0 <0.15.0` and `effect ^4.2.0`. The dev pin is the minor effect-domain 0.1.x depends on. Before widening the range, compare `Query` and `Dataflow` between the two versions and run this package's and legation-domain's tests on the new one.
- Three entries: `Filter` (`Query` filters, sorts and windows to `Predicate`, over a described `Source`), `Reads` (a node as a `Source`; reads and subsets), `Live` (streams of pages into a dataflow).

## Invariants

- **Exact or refused.** `Filter` admits exactly the rows `Query.toPredicate` does, or fails with `Untranslatable`; it never drops a condition. `Query` is two-valued and `Predicate` three-valued (ADR-0028), so an atom that can be unknown gets `field IS NOT NULL` **under a `Not` only**: elsewhere unknown and false both reject the row, and a plain atom is what indexes, coverage, topics and the server's `filterable` check read.
- **`null` is a value to `Query`, a missing key is not**; `Predicate` cannot tell them apart. A field that may be either refuses the tests that depend on it.
- **A client read has no `Exists` and no offset**: the server's filter policy refuses the first, and `Client.query` ignores the second.
- **`Live` never widens what syncs** (ADR-0027 §3). It holds its first batch until every source has emitted, and emits that batch even when empty.
- **`Live` compares rows by reference**, as the engine's own views do; an equal copy only costs a step.

## Tests

`src/__tests__/` (the `node` project). `reads.test.ts` checks random filters against `Query.toPredicate`, and synced reads and named queries against `Query.run`; `live.test.ts` checks random edits against a recompute, and a real client's optimistic writes. The random tests are seeded.
