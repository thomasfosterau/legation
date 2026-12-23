# @thomasfosterau/legation-devtools-node

The Legation devtools server for coding agents, and a Vite plugin that runs it
beside `vite dev`. Agents connect over MCP (Streamable HTTP) and read and drive
a running app with the tools of
[`@thomasfosterau/legation-devtools`](../devtools#agents-mcp-and-webmcp), as
Effect UI's devtools MCP server does for Effect apps.

## Install

```sh
npm install -D @thomasfosterau/legation-devtools-node @thomasfosterau/effect-ext @effect/platform-node
```

It peers `effect ^4.2.0` and `@effect/platform-node ^4.2.0`; install one copy of `effect` in your app.

## Usage

In development, the Vite plugin starts the server on `127.0.0.1:4775` and tells
the page where it is (a `<meta name="legation-devtools">` tag):

```ts
// vite.config.ts
import { DevtoolsVite } from "@thomasfosterau/legation-devtools-node";

export default defineConfig({ plugins: [DevtoolsVite.plugin()] });
```

Then point the agent at `http://127.0.0.1:4775/mcp`, for example in `.mcp.json`:

```json
{ "mcpServers": { "legation": { "type": "http", "url": "http://127.0.0.1:4775/mcp" } } }
```

In the page, provide `Agent.layer(devtools, { collections, mutators })` from
`@thomasfosterau/legation-devtools`, and stream the app's activity log to the
server with `ActivityLog.layerSocket`. A headless client or the sync server
streams its log the same way (`ActivityLog.layerHeadless()`), and shows up as a
session of its own.

Without Vite, `DevtoolsServer.layer(options)` serves the same server, and
`DevtoolsServer.make(options)` gives its routes to mount on your own
`HttpRouter`.

## Options

- `port`: 4775 by default, fixed so a project can commit its MCP entry.
- `actions`: serve `force_pull`, `force_push`, `set_offline` and `mutate`. Off by default; the page answers them only when its `Agent` was also given `actions: true`.
- `size` and `keep`: entries kept per session (1,000) and closed sessions kept (5).
- `timeout`: how long a page has to answer a live read (a `Duration.Input`), 10 seconds by default.

## Security

The server listens on `127.0.0.1` only, and refuses any request (MCP, or a
WebSocket upgrade on `/log` and `/control`) whose `Origin` is not a loopback
page, so another site open in the browser cannot reach it. Row values and
mutation args reach an agent only decoded through the app's Schemas, with
`Redacted` fields hidden. Use it in development only.

## License

MIT
