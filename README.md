# legation

A modular sync engine built on [Effect](https://effect.website): named mutations replayed by server-authoritative rebase, CVR-tracked row patches downstream, typed collections with live queries, offline-first clients and a customisable transport.

> [!CAUTION]
> Experimental and pre-1.0, largely written with Claude Code. The API may change between minor versions. ESM only; targets Effect v4.

## Install

```sh
pnpm add @thomasfosterau/legation effect
```

Add the adapter packages your runtime needs; each package README lists its peers. `effect` is a peer: install one copy.

## Usage

```ts
const { client } = yield * Client.make({ nodes, mutations, clientGroupId, transport });
yield * client.subscribe(OpenTodos, {}); // pin a read so the replica holds it
yield * client.mutate(SetTodo.make({ id: "1", title: "ship it", done: false }));
const rows = yield * client.query(OpenTodos, {});
```

A complete in-process example (server, client and loopback transport) is in [docs/overview.md](docs/overview.md#quick-start-in-process).

## Packages

| Package                                                                      | What it is                                                                                                                                                      |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@thomasfosterau/legation`](packages/effect)                                | The engine: collections, mutations, client, server, backend contract; `./internal` (adapter seams), `./sql` (SQL backend) and `./testing` (convergence harness) |
| [`@thomasfosterau/legation-browser`](packages/browser)                       | Service-worker host, elected tab host, IndexedDB store, tab mirrors, Cache API HTTP cache                                                                       |
| [`@thomasfosterau/legation-jsonapi`](packages/jsonapi)                       | JSON:API loaders, derived sync and REST handlers, the replica-served façade                                                                                     |
| [`@thomasfosterau/legation-alchemy-cloudflare`](packages/alchemy-cloudflare) | Cloudflare deployment on Alchemy: Durable Object rooms, fan-out, D1                                                                                             |
| [`@thomasfosterau/legation-auth`](packages/auth) (unpublished)               | effect-auth identities and read scopes for the sync tier                                                                                                        |
| [`@thomasfosterau/legation-domain`](packages/domain) (unpublished)           | effect-domain types, reads and commands as collections, subsets and mutations                                                                                   |
| [`@thomasfosterau/legation-query`](packages/query) (unpublished)             | effect-ext's LINQ-style `Query` as synced reads, and its differential `Dataflow` over live ones                                                                 |
| [`@thomasfosterau/legation-svelte`](packages/svelte)                         | Svelte 5 hooks and the SvelteKit surface (`./kit`)                                                                                                              |
| [`@thomasfosterau/legation-devtools`](packages/devtools)                     | Headless devtools core and an Effect UI overlay                                                                                                                 |
| [`@thomasfosterau/legation-devtools-node`](packages/devtools-node)           | The devtools MCP server for coding agents, and its Vite plugin                                                                                                  |
| [Legation for Swift](clients/swift) (prototype, SwiftPM)                     | A native Swift client: replica, journal, optimistic writes and sync over the stock carriers; SwiftUI bindings                                                   |

## Docs

- [docs/overview.md](docs/overview.md): architecture, the quick start and the example apps.
- [docs/bindings.md](docs/bindings.md): React, Vue and Solid over `EngineAtoms` and `@effect/atom-*`.
- [CONTEXT.md](CONTEXT.md): the glossary. [docs/adr/](docs/adr/): design decisions.
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md): workflow, toolchain and gates.
- [docs/native-clients.md](docs/native-clients.md): the wire a native (Kotlin, Swift, C#) client speaks, and the prototypes.
- [docs/PUBLISHING.md](docs/PUBLISHING.md), [docs/SECURITY.md](docs/SECURITY.md).

## License

[MIT](LICENSE.md)
