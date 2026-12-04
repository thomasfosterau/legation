---
"@thomasfosterau/legation-devtools": minor
"@thomasfosterau/legation-devtools-node": minor
---

Add tools for coding agents, modelled on Effect UI's devtools MCP server.

- New package `@thomasfosterau/legation-devtools-node`: `DevtoolsServer`, an MCP server on `127.0.0.1:4775` that also receives `ActivityLog` sessions, and `DevtoolsVite.plugin()`, which starts it in `vite dev` and tells the page where it is. It peers `@effect/platform-node`.
- `Agent.layer(core, options)` answers the server's live reads from the page and registers the same tools over WebMCP, prefixed `legation_` and marked `debugging`.
- Read tools: `list_sessions`, `list_entries`, `get_entry`, `get_chain`, `list_mutations`, `list_reads`, `get_rows`, `list_problems`, `wait`. The action tools (`force_pull`, `force_push`, `set_offline`, `mutate`) are served only with `actions: true`. Rows and args are decoded through the app's Schemas, so `Redacted` fields stay hidden.
- `DevtoolsCore` gains `storedRows(collection)` (a collection's confirmed rows as stored) and `mutate(mutator, args)`, also served over a mirror by `Devtools.hostRequests`. A new `./internal` entry holds the seams the server is built from.
