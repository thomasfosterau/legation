# ADR-0044: effect-ext's Query and Dataflow, in a package beside the core

Date: 2026-12-23
Status: Accepted. Amends ADR-0027 §4 (no operator core): the core's decision stands, and an operator engine is available outside it.

## Context

ADR-0027 kept the core's incremental maintenance per module and declined to build a multiset operator engine: writing one would have duplicated working code for no new capability. Since then effect-ext has shipped one, `Dataflow` (inputs of signed changes through `map`, `filter`, `join`, `reduce`, `count`, `distinct` and windowed queries), with a LINQ-style `Query` whose filter is plain data. effect-domain already declares its reads in `Query`, and legation-domain held a private translator from it to `Predicate`.

Two questions follow: whether an app should be able to write its legation reads in `Query`, and whether `Dataflow` should replace the core's own machinery (`Derive`, `Aggregate`, `Related`, `LiveView`).

Measured on one machine, one run, Node, the core's `Incremental` operators against `Dataflow`, median time for one changed row in 10,000:

| Operator                                    | Core (µs) | `Dataflow` (µs) |
| ------------------------------------------- | --------: | --------------: |
| Filter                                      |       0.4 |             5.7 |
| Count by group                              |      25.5 |            10.5 |
| Rows by group                               |      27.3 |            37.2 |
| First 20 in order                           |      16.2 |            47.4 |
| Join, left row changed                      |      17.6 |            31.2 |
| Join, right row changed (200 matching rows) |      1265 |             706 |

Neither is faster throughout.

## Decision

1. **A package, `@thomasfosterau/legation-query`, holds both.** `effect` stays the core's only peer (ADR-0006, ADR-0033), and an app that does not use effect-ext does not install it.
2. **`Query` is a second way to write a read, not a second wire language.** `Reads` translates it to `Predicate` and `Subset`, so the server's auth filter, filter policy, coverage and fan-out see what they always have. A translation is exact or refused.
3. **`Dataflow` runs above `Client.observe`.** `Live` feeds each read's pages to a dataflow as changes. It is a derived tier like `Derive`: client-local, never on the wire, never widening what syncs (ADR-0027 §3).
4. **The core's machinery stays.** Its views carry things a general dataflow does not: stable window positions, the optimistic overlay, page snapshots with included edges. `Derive` stays too, for an app without effect-ext.
5. **legation-domain uses the shared translator.** One implementation of the NULL rules serves both packages.
6. **The guard sits only under `Not`.** legation-domain guarded every atom with `IS NOT NULL`. Outside a `Not` the guard changes no answer, and it hides the plain comparison from indexes, coverage and topics, and asks for `isnull` on every filterable field.

## Consequences

- There are two composition layers over live reads. `Derive` needs no other package; `Live` has the richer operators and the shared language. Merging them would make effect-ext a dependency of the core, which is a separate decision.
- `Live` compares each new page with the last, so a change costs time in the size of the page as well as the dataflow's step. The table above excludes that cost. A source of row changes instead of pages would remove it, but `observeChanges` does not report a first empty result or resolve an `Exists`.
- A client read cannot carry `Exists` or an offset. A named query can carry an `Exists`, but not a nested one on its client half: the client asks for the rows an `Exists` tests as reads of its own, and the server refuses an `Exists` in those.
- effect-ext is pre-1.0. The peer range covers the minors whose `Query` and `Dataflow` are the same.
- The package is private until its npm trusted publisher is set up.
