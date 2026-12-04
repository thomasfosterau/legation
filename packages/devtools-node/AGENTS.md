# packages/devtools-node — `@thomasfosterau/legation-devtools-node`

The devtools server agents connect to over MCP, and the Vite plugin that runs it. Read the root [AGENTS.md](../../AGENTS.md) and [packages/devtools/AGENTS.md](../devtools/AGENTS.md) first.

## Boundary

- **Only the Node edge lives here**: listening (`@effect/platform-node`, `node:http`) and the Vite hook. The tools, the `/control` frames and the `Sessions` store are `@thomasfosterau/legation-devtools`'s (its `./internal` entry for `AgentTools` and `AgentControl`), so the page's WebMCP tools and this server stay one toolkit.
- Imports from the workspace: `@thomasfosterau/legation` and `@thomasfosterau/legation-devtools`.
- **Peers:** `effect` and `@effect/platform-node` (`catalogs.peers`). The plugin is typed without importing `vite`.

## Invariants

- **Loopback only.** The server binds `127.0.0.1` and refuses a non-loopback `Origin` on `/mcp` (`McpServer.layerHttp`'s `allowedOrigins`) and on the `/log` and `/control` upgrades (`isLoopbackOrigin`). Keep both, with their tests.
- **Action tools are not registered unless `actions: true`**, so an agent cannot list them.

## Tests

`src/__tests__/` (Vitest project `node`). `DevtoolsServer.test.ts` starts the server on an ephemeral port, connects an engine's `ActivityLog` socket sink and an `Agent`, and calls every tool over raw Streamable HTTP (`rawHttp.ts`).
