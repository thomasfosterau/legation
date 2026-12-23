# packages/domain — `@thomasfosterau/legation-domain`

The effect-domain adapter: an ontology's types as collections, its declared reads as subsets, its aggregates' commands as named mutations. Read the root [AGENTS.md](../../AGENTS.md) first. **Private** (`"private": true`): it is not published until the owner sets up its npm trusted publisher, and it carries no changeset.

## Boundary

- Imports from the workspace: `@thomasfosterau/legation` only (its `./internal` entry for `QueryFilter`, `Subset`, `Backend` and `MemoryBackend`, and `./sql` for types only). Core never imports effect-domain.
- **Peers** (`catalogs.domain-peers`): `@thomasfosterau/effect-domain ^0.2.0`, `@thomasfosterau/effect-ext >=0.6.0 <0.15.0` (its `Query`; the core's range, `catalogs.peers`) and `effect ^4.2.0`. Never guess their API: read `node_modules/@thomasfosterau/effect-domain/dist/*.d.ts`.
- Three entries: `Collections` (a collection per type, rows from instances and back), `Reads` (`Query` to `Predicate`, reads as subsets and named queries), `Commands` (commands as mutations, and their server handlers). `src/internal/JsonCodec.ts` holds every service-erasing cast; keep casts there.

## Invariants

- **A collection per type, holding its extent.** A `Note` that extends `Work` has a row in both collections. A row is `{ id, type, ...fields }` in JSON: `Option` fields are nullable, `type` is the instance's own type, and a sensitive field (`FIELD-003` in effect-domain) is never in a row.
- **Every locale in the replica** (effect-domain ADR-0012). A type with translatable fields adds a `localisation` field to its rows: the instance's base locale, revisions, lineage and every facet, each narrowed to the translatable fields that row holds. Declared fields stay in the base locale, so filters test the base text. `Collections.resolve(row, preferences)` serves a row in the first preferred locale it carries (RFC 4647 lookup, then the base), from the replica alone; `instanceOf` restores the localisation, so a client decides a translation offline. A type may not declare a field named `localisation` (`Collections.make` throws).
- **Exact or refused.** `Reads` translates a filter exactly or fails with `Untranslatable`: text tests, nested paths, ordering on bigints, `exists` over a to-many relationship, unknown, computed and sensitive fields are refused, never dropped. Query is two-valued (an absent value matches no comparison) and `Predicate` three-valued (ADR-0028), so the core's `QueryFilter` guards each atom under a `Not` with `field IS NOT NULL`. `reads.test.ts` checks the translation against `Read.evaluate` row by row.
- **The server decides.** A client decides a command offline with `Aggregate.decide` over its replica row and writes what it accepts; it writes nothing on a rejection, and decides nothing for a type with a sensitive field (its row lacks the field). The server handler runs `Aggregate.execute` in `Transaction.atomically` on the application's services, then writes the rows. A domain rejection is `MutationRejected` with the error's tag as `reason`; a version conflict or transient failure is a `BackendError`, retried. The handler never reads through the `LocalWriter`.
- **One transaction on SQL.** `sqlHandlers` (for `SqlBackend`) needs the application's effect-domain services on the same `SqlClient` as the backend's executor (`SqlTransaction.layer`, `SqlRepository`, `SqlOutbox`): the command's `Transaction.atomically` is then a savepoint of the push's transaction, and its rows are upserted on the same connection, so the domain write, the rows and the mutation-id ledger commit together and a replay is skipped (`sql-commands.test.ts`). It imports `./sql` for types only; the caller passes the dialect. `handlers` (for `MemoryBackend`) is not atomic across the two stores: the rows are written after the command's transaction commits.

## Tests

`src/__tests__/` (the `node` project). `fixtures.ts` declares a small ontology (`Person`, `Work`, `Note extends Work`) with reads and two aggregates; `harness.ts` runs a server over `MemoryBackend` and `Testing` services, with in-memory clients.
