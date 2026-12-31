# ADR-0044: effect-ext's Query and Dataflow in the core

Date: 2026-12-23
Status: Accepted (owner decision 2026-12-23: inside the core, over a separate package). Supersedes ADR-0027 §4 (no operator core) for the derived tier. Amends ADR-0033: effect-ext is a dependency of the core.

## Context

ADR-0027 kept incremental maintenance per module and declined to build a multiset operator engine, because writing one would have duplicated working code. Its derived combinators, `Derive`, ran on hand-written operators (`Incremental`). Since then effect-ext has shipped such an engine, `Dataflow`, with a LINQ-style `Query` whose filter is plain data. effect-domain already declares its reads in `Query`, and legation-domain held a private translator from it to `Predicate`.

ADR-0033 would put anything that needs effect-ext in a package of its own. That was built first: it left two composition layers over live reads, one of them always a second choice. The owner chose one engine, in the core, and accepts that every app installs effect-ext.

Measured on one machine, one run, Node, median time for one changed row in 10,000:

| Operator                                    | Core (µs) | `Dataflow` (µs) |
| ------------------------------------------- | --------: | --------------: |
| Filter                                      |       0.4 |             5.7 |
| Count by group                              |      25.5 |            10.5 |
| Rows by group                               |      27.3 |            37.2 |
| First 20 in order                           |      16.2 |            47.4 |
| Join, left row changed                      |      17.6 |            31.2 |
| Join, right row changed (200 matching rows) |      1265 |             706 |

`Dataflow` is slower on filters, windows and narrow joins, and faster on counts and wide joins. All are well under a frame except the wide join.

## Decision

1. **`@thomasfosterau/effect-ext` is a required peer of the core**, `>=0.6.0 <0.18.0`, and of every package that depends on the core. The core imports its `Query` and `Dataflow` submodules only; they import nothing but `effect`, so the core still runs everywhere.
2. **`Dataflow` replaces `Derive` and `Incremental`**, which are removed. `Live` (root entry) feeds the pages of any `observe`d reads to a dataflow as signed changes.
3. **`Query` is a second way to write a read, not a second wire language.** `Reads` (root entry) translates it to `Predicate` and `Subset`, so auth filters, the filter policy, coverage and fan-out see what they always have. The translation (`QueryFilter`, on `./internal`) is exact or refused, and legation-domain uses it.
4. **The NULL guard sits only under `Not`.** Elsewhere it changes no answer, hides the plain comparison from indexes, coverage and topics, and asks for `isnull` on every filterable field.
5. **The engine's own views stay per module** (ADR-0027 §1 to §3 stand). `LiveView`, `Related`, `Aggregate` and `CollectionIndex` carry what a general dataflow does not: stable window positions, the optimistic overlay, page snapshots with included edges, query planning.

## Consequences

- Breaking for users of `Derive` and `Incremental` on `./internal`, and a new install for every app. The changeset maps each combinator.
- `Live` outputs records, where `Derive` output `{ id, value }` rows with ids of its own. It has no `observed` leaf: `Client.observe` already registers its read for as long as the stream runs.
- `Live` compares each new page with the last, so a change costs time in the size of the page as well as the dataflow's step. The table excludes that. `Derive.observed` skipped the comparison by reading `observeChanges`, though it still rebuilt the page; `observeChanges` does not report a first empty result or resolve an `Exists`, so `Live` does not use it.
- A client read cannot carry `Exists` or an offset. A named query can carry an `Exists`: the client asks for the rows it tests as reads of its own. The server refuses an `Exists` in those, so the read for an outer one leaves a nested one out, and syncs the rows that only the nested one rules out.
- effect-ext is pre-1.0, so the range covers the minors whose two modules are the same, or differ only in filters `QueryFilter` refuses, and is widened by hand.
