# @thomasfosterau/legation-devtools

A devtools panel over the introspection substrate: the journal &
mutation timeline, subscriptions & collections, sync activity log, and
actions (force pull/push, a simulated-offline toggle, drop a subscription,
and a destructive clear-store behind a confirm).

Architecture: a framework-agnostic headless core (`@thomasfosterau/legation-devtools`) that
owns all data acquisition — built entirely over already-public substrate
(`@thomasfosterau/legation/internal`'s `Introspection`, `ClientEngine.mutationStates`,
`ClientEngine.engineEvents`/`syncFailures`, `ClientStore`) — plus thin,
idiomatic panels per framework — today `@thomasfosterau/legation-devtools/svelte`. A panel
just runs the core's Effects/Streams through its own framework's reactivity;
it has no data-acquisition path of its own.

This is a **functional first cut**: plain, legible, correct. Visual polish is
out of scope — a human design pass comes later.

## Install

```sh
npm install @thomasfosterau/legation-devtools @thomasfosterau/legation effect
```

Add `svelte` (an optional peer, `>=5.40`) for the `@thomasfosterau/legation-devtools/svelte` panel.

## Effect version

Peers `effect ^4.2.0`, as `@thomasfosterau/legation` does. Tested against `4.2.0`, both the version CI pins and the floor; install one copy of `effect` in your app (ADR-0003).

## Scope

Two sources, one `DevtoolsCore`:

- **An owned engine:** an app that constructs its own `ClientEngine` + `ClientStore` in-process (see `examples/northwind`) builds the core with `Devtools.make(engine, store, options)`.
- **A hosted engine, over a mirror:** a tab that reaches a service-worker-hosted engine only through a `Mirror` builds it with `Devtools.fromMirror(mirror, options)`. The reads ride core's introspection request kinds, which the host serves when given its store; the row counts and actions ride this package's own kinds (`Devtools.requests`, named `@thomasfosterau/legation-devtools/…`), which the host serves once given `Devtools.hostRequests(engine, store)`. A kind the host does not serve fails with a `HostRequestError` of reason `UnknownKind`, and a host that predates host requests leaves the reads `Unanswered`; the panel shows what it can.

Over a mirror the reads and actions can fail with a `HostRequestError`, so the core's error channels include it. `syncFailures` is a point-in-time read of the engine's recent terminal sync failures (oldest first), which the Svelte panel re-reads on every event and every few seconds. `events` follows the host's event stream again after a host restart.

## Usage

```ts
import * as Devtools from "@thomasfosterau/legation-devtools";

// `engine`/`store` are the same values you provided to `ClientEngine.make`.
const devtools = Devtools.make(engine, store, {
  // Optional: wires the "simulated offline" action. Build `offline` with
  // `Transport.simulateOffline` and wrap your real transport with it; over the
  // in-memory loopback, `setOffline: (offline) => loopback.setOnline(!offline)`
  // and `isOffline` reads `loopback.status` as "disconnected".
  offline: { setOffline, isOffline },
});
```

To see the activity log (numbered entries linked by cause, as Effect UI's
`MessageLog`), provide `ActivityLog.layerMemory()` where the engine is made, and
pass its `MemoryLog` as `log`:

```ts
import { ActivityLog } from "@thomasfosterau/legation";

const log = yield * ActivityLog.MemoryLog;
const devtools = Devtools.make(engine, store, { log });
```

Over a mirror, pass the host's log to `Devtools.hostRequests(engine, store, log)`.

### Sessions: headless clients and the sync server

A log can also stream to a devtools server (port 4775 by default) as
`ActivityLog.Wire` frames, one session per log, as Effect UI's
`DevToolsHeadless.layer` and `MessageLog.socket` do. Provide
`ActivityLog.layerHeadless()` (Node, tests, workers: the global `WebSocket`) or
`ActivityLog.layerSocket(options)` (your own `WebSocketConstructor`) where the
engine or the sync server is made. The sync server records `PushReceived`,
`PushHandled` (each mutation's outcome), `PullServed` (cookies, rows patched,
CVR size), `PokeSent`, `ClientGroupCreated` and `RequestFailed`, keyed by client
group; a client engine's session starts with `EngineStarted`.

The server holds them in a `Sessions` store, which links a client's
`PushStarted` to the server entries that handled it by the push's mutation ids:

```ts
import { Sessions } from "@thomasfosterau/legation-devtools";

const sessions = yield * Sessions.make();
// from each socket: Option.map(ActivityLog.decodeWire(text), sessions.ingest)
const handled = yield * sessions.handledBy(clientSession, push.seq);
```

### Agents: MCP and WebMCP

Coding agents can read and drive a running app through the same tools, as
Effect UI's devtools MCP server does. Read tools: `list_sessions`,
`list_entries` (by kind, collection or mutation), `get_entry`, `get_chain` (an
entry's causes and effects, and the server entries that handled its push),
`list_mutations`, `list_reads`, `get_rows`, `list_problems` and `wait` (for a pull, or for the journal to settle). Action tools, only with `actions: true` on
both sides: `force_pull`, `force_push`, `set_offline` and `mutate`. Large
results come back as an outline with a `path` to drill into.

In development, the Vite plugin (in `./node`, which needs the optional peer
`@effect/platform-node`) starts the devtools server on `127.0.0.1:4775` and
tells the page where it is:

```ts
// vite.config.ts
import { DevtoolsVite } from "@thomasfosterau/legation-devtools/node";

export default defineConfig({ plugins: [DevtoolsVite.plugin()] });
```

Point the agent at `http://127.0.0.1:4775/mcp`, for example in `.mcp.json`:
`{ "mcpServers": { "legation": { "type": "http", "url": "http://127.0.0.1:4775/mcp" } } }`.
Without Vite, `DevtoolsServer.layer(options)` serves the same server.

In the page, `Agent.layer` answers the server's live reads (rows, mutations,
reads) and registers the tools over WebMCP, prefixed `legation_` and marked
`debugging`, when the browser offers `document.modelContext`. Pass the app's
collections and mutators so rows and args are decoded through their Schemas and
`Redacted` fields stay hidden:

```ts
import { Agent } from "@thomasfosterau/legation-devtools";

const agent = Agent.layer(devtools, { collections: nodes.collections, mutators });
```

Log reads (`list_entries`, `get_chain`) come from the sessions the server
receives: stream the page's log with `ActivityLog.layerSocket` as above. The
server listens on loopback only and refuses requests from a non-loopback
`Origin`.

Svelte:

```svelte
<script lang="ts">
  import { DevtoolsPanel } from "@thomasfosterau/legation-devtools/svelte";
</script>

<DevtoolsPanel core={devtools} />
```

Over a mirror, in the worker that hosts the engine and in the tab:

```ts
import * as Devtools from "@thomasfosterau/legation-devtools";
import { Mirror } from "@thomasfosterau/legation/internal";
import { BroadcastMirrorChannel, ServiceWorkerHost } from "@thomasfosterau/legation-browser";

// Worker: serve the devtools kinds beside core's introspection kinds.
yield * ServiceWorkerHost.run({ requests: Devtools.hostRequests(engine, store) });

// Tab: the same core shape, over a `Mirror` on the host's channel. A tab whose
// `Client` connected to the worker can open one of its own for devtools.
const mirror =
  yield *
  Mirror.make({
    channel: yield * BroadcastMirrorChannel.make("legation"),
    mutators,
  });
const devtools = Devtools.fromMirror(mirror);
```

The `/svelte` entry point is a separate export so an app that never imports
it pays nothing for the panel in its production bundle. The headless core is
framework-agnostic — a binding for another framework is a component over the
same `DevtoolsCore`.

Note: `@thomasfosterau/legation-devtools/svelte` ships raw `.svelte`/`.ts` source (not a
pre-compiled bundle) — any Svelte 5 app already has a bundler that compiles
`.svelte` files, so this composes directly with your app's own build.

## License

MIT
