# packages/jsonapi — `@thomasfosterau/legation-jsonapi`

JSON:API loaders, derived sync and the replica-served façade. Read the root [AGENTS.md](../../AGENTS.md) first.

## Boundary

- The JSON:API wire types, schemas and query encoding come from `@thomasfosterau/effect-jsonapi` (ADR-0016); never re-implement them here. Imports from the workspace: `@thomasfosterau/legation` only.
- In the engine's model a JSON:API `type` is a collection, a resource `id` a row id, a resource a row value (ADR-0008).
- **Peers:** `@thomasfosterau/effect-jsonapi ^0.32.0` (the app passes its own resources, documents and errors in, so there must be one copy) and `effect ^4.2.0` (`catalogs.jsonapi-peers`), the core's floor and effect-jsonapi 0.32.x's. This package's `effect` floor is 4.2.0; its tests are their own Vitest project (`jsonapi`) so `FLOOR=jsonapi vp run ci:floor` runs them at it (not in CI before 1.0). Legation tracks every effect-jsonapi minor: moving it moves the dev catalog entry and `catalogs.jsonapi-peers` together, with a `minor` changeset.

## Invariants

- **Read-side**: reads come from JSON:API documents; writes are the engine's named mutators, replayed as `POST` / `PATCH` / `DELETE` or one `atomic:operations` request (ADR-0030), never ad-hoc REST calls.
- **The filter bridge is exact** against the engine's filter grammar (ADR-0028); `FilterCorpus` cases pin it.
- **The façade answers only covered reads** from the replica (ADR-0029); an uncovered `GET` is forwarded, never answered from a partial replica.
- **A façade write is a receipt, never a ruling** (ADR-0030): a journaled write is answered `202` with `meta.legation.status: "pending"`; `201` / `200` / `204` only ever come from the server. Online and unasked, writes forward unchanged.

## Tests

`src/__tests__/` (Vitest project `jsonapi`, with its own `effect` floor). The commerce example's tests (`examples/commerce/tests`) exercise the façade end to end: in the `jsonapi` project, and in Chromium in `commerce-browser`, both at this package's floor.
