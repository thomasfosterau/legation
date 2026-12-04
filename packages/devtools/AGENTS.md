# packages/devtools — `@thomasfosterau/legation-devtools`

A devtools core over the engine's introspection substrate, with a Svelte panel. Read the root [AGENTS.md](../../AGENTS.md) first.

## Boundary

- **The headless core (`src/`, entry `.`) owns all data acquisition**, built only over public substrate (`@thomasfosterau/legation/internal`'s `Introspection`, `ClientEngine` streams, `ClientStore`). A panel just runs the core's Effects/Streams through its framework's reactivity.
- **`./svelte` ships raw source** (`svelte/index.ts`, `store.ts`, `DevtoolsPanel.svelte`), compiled by the consuming app: it is in `files`, not built by `vp pack`, and `vp run pack:check` checks the `svelte` condition's targets are packed. `svelte.config.js` exists only so svelte-check finds a Svelte config next to the panel.
- **`Sessions` is a devtools server's store**, fed by `ActivityLog.Wire` frames: pure, no socket or server code. The server that owns the sockets is `./node`'s `DevtoolsServer`.
- **`Agent` and the MCP tools are runtime-neutral** (`src/internal/tools.ts` is the one toolkit, over a `Backend`): the page side (`/control`, WebMCP) runs anywhere. Only `./node` (`DevtoolsServer`, `DevtoolsVite`) imports `node:*` and `@effect/platform-node`, an optional peer. The server listens on loopback and refuses non-loopback origins; keep both.
- **Row values and mutation args reach an agent only decoded through the app's Schemas** and then `internal/json.ts`'s `toJson`, which hides `Redacted` values. Never send them raw.
- Imports from the workspace: `@thomasfosterau/legation` only. `svelte` and `@effect/platform-node` are optional peers.

## Tests

`src/__tests__/` (Vitest project `node`). `examples/northwind` type-checks the panel with svelte-check (`vp run check:examples`).
