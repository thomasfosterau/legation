# packages/effect-ui — `@thomasfosterau/legation-effect-ui`

Legation for [Effect UI](https://effect.website) (`effect/ui`): read classes as stream queries, mutation classes as Commands, and Effect UI's host signals for the browser transport. Read the root [AGENTS.md](../../AGENTS.md) first. **Private** (`"private": true`) until the owner sets up its npm trusted publisher; it carries no changeset.

## Boundary

- Imports from the workspace: `@thomasfosterau/legation` only. Core never imports `effect/ui`.
- **Peer: `effect ~4.2.0`** (`catalogs.ui-peers`): `effect/ui` first ships in 4.2.0 and is `@stability unstable`, so the range stays on one minor until it settles. Its tests are their own Vitest project (`effect-ui`), so the core floor never selects them; `FLOOR=effect-ui vp run ci:floor` runs them at 4.2.0.
- Read Effect UI's API in `node_modules/effect/dist/ui/*.d.ts` and `node_modules/effect/ai-docs/src/90_ui/`; never guess it.

## Invariants

- **The replica is the optimistic layer.** A `MutationCommand` declares no `optimistic` patches, `invalidates` or `writes`: the mutation's client body writes the overlay, and every `StreamQuery` shows it through `Client.observeAnswers`. Adding Effect UI patches would show a write twice.
- **A cold replica never replaces a rendered result.** `StreamQuery`'s stream holds back answers that are `partial` and empty until one is complete or holds rows, or `coldGrace` passes.
- **Names never collide in context.** A Command is a `Context.Service` keyed by its name, so it never takes the mutation class's key (which names the client body).

## Tests

`src/__tests__/` (Vitest project `effect-ui`), over an in-memory server and Effect UI's `Query.layer()`.
