# @thomasfosterau/legation-devtools

Devtools over the introspection substrate: the activity timeline, the
journal, subscriptions & collections, and actions (force pull/push, a
simulated-offline toggle, drop a subscription, and a destructive clear-store
behind a confirm), in an overlay built with Effect UI, as `@effect/ui-devtools` is.

Architecture: a framework-agnostic headless core (`@thomasfosterau/legation-devtools`) that
owns all data acquisition — built entirely over already-public substrate
(`@thomasfosterau/legation/internal`'s `Introspection`, `ClientEngine.mutationStates`,
`ClientEngine.engineEvents`/`syncFailures`, `ClientStore`) — plus `Overlay`, an
Effect UI component over that core, mounted in an iframe of its own. The
overlay has no data-acquisition path of its own.

This is a **functional first cut**: plain, legible, correct. Visual polish is
out of scope — a human design pass comes later.

## Install

```sh
npm install @thomasfosterau/legation-devtools @thomasfosterau/legation @thomasfosterau/effect-ext effect
```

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

Over a mirror, pass the host's log to `Devtools.hostRequests(engine, store, { log })`.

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

The server lives in
[`@thomasfosterau/legation-devtools-node`](../devtools-node), with a Vite plugin
that runs it beside `vite dev`; see its README for the setup.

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

## Overlay

`Overlay.mount(core, options)` adds a launcher to a corner of the page for the
scope's lifetime; it opens the panel. It runs in an iframe of its own, so the
page's styles and listeners never reach it, and in any framework:

```ts
import { Overlay } from "@thomasfosterau/legation-devtools";

yield * Overlay.mount(devtools, { position: "BottomRight" });
```

Or as a Layer over the `ClientEngine` and `ClientStore` in context, which reads
`ActivityLog.MemoryLog` when one is provided. Provide it only in development:

```ts
const DevtoolsLive = import.meta.env.DEV ? Overlay.layer() : Layer.empty;
```

Options: `position` (the starting corner), `size` (how many entries the
timeline keeps, 1,000 by default) and `exclude` (entry tags, or
`{ tag, collection }` rules, the timeline never shows). The panel remembers
whether it was open and which corner it was in, in `localStorage`. While it is
closed, the launcher counts the failures recorded since.

The timeline lists the activity log newest first, filtered by kind (mutations,
sync, reads, failures) or collection. Opening an entry shows its fields, the
entry that caused it and its chain (`ActivityLog.chain`): for a mutation, its
journal entry, the push that sent it, the acknowledgement or rejection, and the
pull that confirmed it, with what each of those caused. An entry that names rows
links each to the Rows tab.

The Rows tab lists a collection's rows as reads see them, with the server's
value where it differs and the pending mutations still on each row. Pass the
app's collections as `collections` (`Devtools.make(engine, store, { collections:
nodes.collections })`, or `hostRequests(engine, store, { collections })` over a mirror) so each
value is decoded by its collection's Schema: a `Schema.Redacted` field shows its
placeholder. Without them a row shows its stored form.

As a pull's or a reveal's entry arrives, the overlay reads the rows it names
(`DevtoolsCore.rowsAt`, up to 100 per entry) and keeps their values beside it,
for as long as the entry stays in the timeline. Opening the entry shows each
row as it was then, confirmed for a pull and as reads saw it for a reveal, with
the fields that changed since the last kept entry of the same kind. A row
opened in the Rows tab lists its kept values, each linking to its entry. The
values are read when the overlay receives the entry, so a pull that lands in
between can show through.

The Reads tab lists the Client's live reads (`Client.ledger`) by collection:
each read's observers and pins, whether its rows are in, and when a released
read's idle time to live ends. "Show active" keeps the reads still loading and
those held after release, and a find field matches a read's window or URL.
Opening a read lists its registrations, holds and releases from the activity
log, each opening in the timeline. Pass the app's Client as `client`; the
ledger belongs to the Client, so over a mirror pass the tab's Client to
`fromMirror`. Below are the engine's subscriptions and collections.

Over a mirror, in the worker that hosts the engine and in the tab:

```ts
import * as Devtools from "@thomasfosterau/legation-devtools";
import { Mirror } from "@thomasfosterau/legation/internal";
import { BroadcastMirrorChannel, ServiceWorkerHost } from "@thomasfosterau/legation-browser";

// Worker: serve the devtools kinds beside core's introspection kinds.
yield * ServiceWorkerHost.run({ identity, requests: Devtools.hostRequests(engine, store) });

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

The package has no side effects, so an app that never mounts the overlay
pays nothing for it in its production bundle.

## License

MIT
