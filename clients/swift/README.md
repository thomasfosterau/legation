# Legation for Swift (prototype)

A native Swift client for legation: a port of the browser client's replica, journal, optimistic overlay and sync loop that speaks the stock sync RPCs to an unchanged legation server. SwiftPM, no dependencies beyond Foundation (and Observation for the SwiftUI bindings).

> [!CAUTION]
> A prototype. It is not published, not versioned by Changesets and not in CI. ADR-0012 withdrew an earlier Swift port to keep the project web-only; this one, with the Kotlin and C# prototypes, tests the cross-platform question again ([ADR-0036](../../docs/adr/0036-native-client-prototypes.md), proposed).

## Use

```swift
import Legation

let setTodo = Mutator<Todo>("todo/set") { todo, tx in try tx.put("todos", todo.id, todo) }
let allTodos = Subset(collection: "todos", orderBy: [OrderBy("createdAt")])

let engine = try await SyncEngine(
  transport: HTTPSyncTransport(origin: URL(string: "https://sync.example.com")!),
  store: FileClientStore.applicationSupport(named: "todos"),
  mutators: [setTodo.erased],
  clientGroupId: "todos",
  identity: hash(user.id)) // whose replica this is
try await engine.subscribe(allTodos) // pin a read so the replica holds it
await engine.start()                 // pokes, polling, push after each write
try await engine.mutate(setTodo, Todo(id: "1", title: "ship it", done: false, createdAt: 0))

// SwiftUI: a live, typed read of the local replica.
let todos = LiveQuery<Todo>(engine, allTodos) // todos.rows re-renders on every change
```

The full example is [`examples/swiftui-todo`](../../examples/swiftui-todo): a SwiftUI app and a command-line client over the same domain.

### Signing in and out

Pass `identity` when opening the replica, and call `reset(identity:transport:)` on every sign-in and sign-out. The last user's rows, cookie and subscriptions are deleted, and their unsent mutations are held back until they return. The next user starts under a new client id, so nothing is pushed under the wrong sign-in. Signing in deletes the signed-out replica too, where the TypeScript client can keep it. Without an `identity`, the engine can't tell one user from the next.

## How it maps to the TypeScript client

| Browser client (`@thomasfosterau/legation`, `-browser`)    | This port                                                                              |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `ClientEngine` hosted by the service worker or elected tab | `SyncEngine`, one actor per replica: an app is one process, no mirrors                 |
| `Mutation.Service` + its optimistic layer                  | `Mutator<Args>`: a name, `Codable` args and an idempotent body                         |
| `ClientStore` over IndexedDB                               | `ClientStore` protocol; `FileClientStore` (one JSON file), `MemoryClientStore`         |
| `Subset`, `Predicate.evaluate`, `Subset.apply`             | `Subset`, `Predicate.evaluate`, `Subset.apply`: same three-valued rules and order      |
| `RpcTransport.fromOrigin` (WebSocket, HTTP fallback)       | `HTTPSyncTransport`: push/pull over HTTP POST, pokes over WebSocket or a streamed POST |
| `useQuery` / `Atom`                                        | `LiveQuery<Row>` and `LiveStatus` (`@Observable`)                                      |
| `Effect` / layers / `Ref`                                  | `async throws` / initializer injection / actor state                                   |

The sync model is the TypeScript engine's (ADR-0008): a mutation runs its body against the local view and is journaled durably; push sends the journal; pull applies the server's CVR patch to the confirmed rows and settles every pending mutation the pull's `lastMutationIds` covers (as applied, or as rejected when the pull lists it); the view is rebuilt as confirmed rows plus the remaining journal replayed on top. That rebuild is the rebase. A push that fails still pulls, so the confirmed rows move on while writes wait.

## Wire facts the port relies on

Checked against the stock carriers (`RpcServer.layerProtocolHttp` / `layerProtocolWebsocket` with `RpcSerialization.layerNdjson`, effect 4.2.0). [docs/native-clients.md](../../docs/native-clients.md), shared with the Kotlin and C# ports, carries the full list with captured lines.

- Every message is one JSON object per line. A call is `{"_tag":"Request","id":"…","tag":"push"|"pull"|"pokes","payload":…,"headers":[]}`; its answer is `{"_tag":"Exit","requestId":"…","exit":{"_tag":"Success","value":…}}` or a `Failure` whose `cause` holds `{"_tag":"Fail","error":{"_tag":"SyncRpcError"|"VersionNotSupportedError",…}}`.
- `Subset.orderBy` is required even when empty; optional fields are omitted, never `null`.
- Pokes stream as `{"_tag":"Chunk","requestId":"…","values":[{"reason":null}]}`. Over a WebSocket each chunk needs an `{"_tag":"Ack","requestId":"…"}` before the next is sent. Over HTTP the stream needs no acks, but the server sends no headers before the first poke.
- Mutation ids are sequential per client from 1. The server skips ids it has applied and fails the whole push on a gap, an unknown mutator, or args its schema refuses.

## Platforms

- **Apple** (macOS 14, iOS 17 and siblings): everything, including SwiftUI and pokes over `URLSessionWebSocketTask`.
- **Linux**: the engine, store and transport build and test. Foundation's `URLSession` on Linux has no WebSockets (libcurl is built without them), so `PokeCarrier.platformDefault` streams pokes over HTTP instead.

## Develop

```sh
swift build
swift test                                                # unit tests
LEGATION_SYNC_ORIGIN=http://127.0.0.1:8787 swift test     # plus the end-to-end suite against a running server
```

## Not yet

Named-query subscriptions and the `read` RPC, the `schemaVersion` negotiation beyond surfacing `updateNeeded`, incremental view maintenance (every change re-runs a read from scratch), a SQLite or SwiftData store, undo, multi-window coordination beyond the one actor, and recovery from a server that lost this client's mutation ledger.
