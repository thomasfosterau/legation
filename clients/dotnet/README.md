# legation · .NET client (prototype)

A native .NET client for the Legation sync protocol, and a WinUI 3 todo app on it. It works like the browser client: a persisted local replica, optimistic mutations that show at once, push/pull sync with server-authoritative rebase, pokes for live updates, and reactive reads bound to the UI.

> [!CAUTION]
> A prototype. Not published, no API stability, and only the todo example exercises it.

## Layout

| Path                           | What it is                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `src/Legation.Client`          | The engine (`net10.0`, cross-platform): protocol, RPC transport, SQLite replica, sync loop, `LiveQuery<T>`   |
| `examples/Legation.Todo.Core`  | The todo domain's client half: the `Todo` row, the `todo/set` / `todo/remove` optimistic handlers, `Open`    |
| `examples/Legation.Todo.Cli`   | A terminal twin of the app, so the sync path runs anywhere .NET does                                         |
| `examples/Legation.Todo.WinUI` | The WinUI 3 app (Windows App SDK 1.8, unpackaged): list, add, toggle, delete, filter, offline and pending UI |
| `tests/Legation.Client.Tests`  | xUnit v3 tests over an in-memory server with the protocol's ledger rules                                     |

`Legation.slnx` holds what builds on any OS; `Legation.Windows.slnx` adds the WinUI app.

## Run

Start the shared todo sync server ([`examples/native-server`](../../examples/native-server): `vp install`, then `pnpm --filter legation-native-server start`, port 8787). The wire it speaks is in [docs/native-clients.md](../../docs/native-clients.md). Then:

```sh
cd clients/dotnet
dotnet test Legation.slnx

# Two replicas: watch one while writing through the other.
LEGATION_DB=b.db dotnet run --project examples/Legation.Todo.Cli -- watch
LEGATION_DB=a.db dotnet run --project examples/Legation.Todo.Cli -- add buy milk
LEGATION_DB=a.db dotnet run --project examples/Legation.Todo.Cli -- toggle <id prefix>
```

On Windows, open `Legation.Windows.slnx` in Visual Studio 2026 (with the WinUI workload) and run `Legation.Todo.WinUI`, or `dotnet run --project examples/Legation.Todo.WinUI -p:Platform=x64`. `LEGATION_ORIGIN` points either app at another server; the WinUI replica lives in `%LOCALAPPDATA%\Legation\Todo\replica.db`.

## Signing in and out

Set `SyncEngineOptions.Identity` to a hash of the signed-in user's id when opening the replica, and call `SyncEngine.Reset(identity, transport)` on every sign-in and sign-out. The last user's rows and cookie are deleted, and their unsent mutations are held back until they return. The next user starts under a new client id, so nothing is pushed under the wrong sign-in. Signing in deletes the signed-out replica too, where the TypeScript client can keep it. Without an `Identity`, the engine can't tell one user from the next. The todo example has no sign-in and sets none.

## How it maps to the TypeScript engine

| Here                                | packages/effect                                 |
| ----------------------------------- | ----------------------------------------------- |
| `SyncEngine`                        | `ClientEngine` (journal, overlay, push, pull)   |
| `IClientStore`, `SqliteClientStore` | `ClientStore`, `IndexedDbClientStore` (browser) |
| `ISyncTransport`, `RpcTransport`    | `ClientTransport`, `RpcTransport.fromOrigin`    |
| `MutatorRegistry`                   | the `Mutation`s' optimistic handlers            |
| `LiveQuery<T>`                      | `client.query` / `useQuery`                     |
| `Subset`, `Where`                   | `Subset`, `Predicate` (the JSON grammar)        |

The view is rebuilt as the confirmed rows with every pending mutation replayed in journal order, after each local write and each pull. A pull's `lastMutationIds[clientId]` drops the acknowledged journal entries in the same SQLite transaction that applies its patch, so a crash never leaves a patch applied with its mutations still pending. Rejections come from the pull (it repeats the push's), so a push whose answer was lost still reports each rejection once.

## Wire facts (shared with the Swift and Kotlin ports)

- **Carrier**: `effect/rpc` with NDJSON serialization. Push and pull are one `POST /sync` each (`content-type: application/x-ndjson`), body one line `{"_tag":"Request","id":"1","tag":"pull","payload":{…},"headers":[]}`; the answer is NDJSON whose `{"_tag":"Exit","requestId":"1","exit":{…}}` line carries `{"_tag":"Success","value":…}` or `{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRpcError"|"VersionNotSupportedError",…}}]}`.
- **Pokes**: a WebSocket at `/sync-ws`, the same envelope per text frame: send a `pokes` request with `{"clientGroupId":…}`, receive `{"_tag":"Chunk","requestId":…,"values":[{}]}` and answer each with `{"_tag":"Ack","requestId":…}` (the server holds the next chunk until then). A poke carries nothing: pull.
- **Ids**: mutation ids start at 1 per client id and must arrive without gaps; repeats are skipped, so re-pushing the journal after a lost answer is safe.
- **Optionals are absent, not null** (`cookie` on the first pull, `rejected`, `schemaVersion`), and patch ops are `{"_tag":"Put"|"Del"|"Clear",…}` with the tag anywhere in the object.
- **Subscriptions**: `{"collection":"todos","where":{"_tag":"True"},"orderBy":[]}`; predicates are `packages/effect/src/Predicate.ts`'s tagged JSON.

## Not built or run here

The container is Linux. The core, the CLI and the tests build and pass here, and the CLI was run end to end against a local sync server built from `packages/effect` (two replicas, pokes, an offline write flushed later). The WinUI app's XAML compiler only runs on Windows: the `.NET client` workflow builds it on `windows-latest`, but nobody has launched it yet.

## Next

- Rebase on a typed row cache instead of re-deserializing each `LiveQuery` per change.
- Windowed and filtered subscriptions (the `Subset` JSON is there; the todo app pins everything).
- `Mutation` names and arg schemas generated from the TypeScript definitions (`SpecExport`) rather than hand-mirrored.
- Auth headers through `RpcTransport.Headers` against `legation-auth`.
- A shared conformance suite all native clients run against one server.
