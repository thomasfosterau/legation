# Native clients

What a client outside JavaScript (Kotlin, Swift, C#) must implement to sync with a legation server, and the wire facts the ports share. The prototypes are:

- Kotlin / Compose, on the [`feat/kotlin-client`](https://github.com/thomasfosterau/legation/tree/feat/kotlin-client) branch: `clients/kotlin` (the client and its Compose bindings) and `examples/compose-todo`.
- C# / WinUI 3: [`clients/dotnet`](../clients/dotnet): the .NET client, a WinUI 3 todo app and a CLI twin.
- Swift / SwiftUI, on the [`feat/swift-client`](https://github.com/thomasfosterau/legation/tree/feat/swift-client) branch: `clients/swift` (the client and its SwiftUI bindings) and `examples/swiftui-todo` (a SwiftUI app and `todo-cli`, which also runs on Linux).
- The server they all sync against: [`examples/native-server`](../examples/native-server), the todo domain over the stock carriers (`vp install`, then `pnpm --filter legation-native-server start`; `127.0.0.1:8787`, or `HOST` and `PORT`).

The decision to prototype them is [ADR-0036](adr/0036-native-client-prototypes.md), which revisits the withdrawn ports of ADR-0012 and ADR-0013. Terms are [CONTEXT.md](../CONTEXT.md)'s. The protocol is [`Protocol.ts`](../packages/effect/src/Protocol.ts) (ADR-0008); this page is its JSON, captured from the server.

## What a native client is

The browser client's engine reduced to its correctness path:

1. **A replica**: the confirmed rows, keyed `collection → id → value`, as of a **cookie**. Persisted, with the journal, so a restart neither loses writes nor refetches.
2. **A journal**: pending mutations (`clientId`, `mutationId`, `mutator`, `args`, `createdAt`), in order. `mutationId` starts at 1 and increases by one per mutation of that `clientId`, across restarts.
3. **Mutators, twice**: each named mutator has an optimistic body in the client's language and an authoritative handler on the server. The body must be deterministic and idempotent, since it re-runs on every rebase. Only the name and the args cross the wire, so the client and the server agree on both and nothing else.
4. **The optimistic view**: the replica with every pending mutation's body replayed on top, recomputed after each write and each pull (the **rebase**). Reads are queries over this view.
5. **A sync loop**: push the whole journal (the server skips ids it has applied, so a resend is safe), then pull with the cookie and the subscriptions; apply the patch to the replica; drop the journal entries at or below `lastMutationIds[clientId]`; store the new cookie. Run it after a write, on a poke, on a timer and with backoff after a failure. **Pull alone is correct**; pokes only make it sooner.
6. **Local query evaluation**: subsets are evaluated over the view with the engine's predicate semantics and order, so a filtered list agrees with what the server would send.

Not needed for a first port: the mirror protocol (tabs sharing a host), the JSON:API façade, named subscriptions, `read`, undo, aggregates, edges and `include`, keyed `after` cursors.

## Ids

- `clientGroupId`: one per installation (the browser uses one per profile). The server keys CVRs and ledgers by it.
- `clientId`: one per journal. A native app has one journal, so one `clientId`, persisted with it. It belongs to the first signed-in user who pushes with it, and the server refuses anyone else's push under it as `Forbidden`: when another user signs in, start a new journal with a new `clientId`.
- Both are opaque strings; the prototypes use UUIDs.

## Carrier: effect/rpc, NDJSON

The stock server serves `RpcTransport.SyncRpcs` with `RpcSerialization.layerNdjson`: HTTP `POST /sync` and a WebSocket at `/sync-ws` (the commerce example uses the same paths). Every message is one JSON object followed by `\n`.

A **request** (client → server):

```json
{"_tag":"Request","id":"1","tag":"pull","payload":{…},"headers":[]}
```

- `id` is a decimal **string** (a bigint on the server). It is unique per connection; over HTTP each POST is its own.
- `tag` is `push`, `pull`, `read` or `pokes`.
- `headers` is an array of `[name, value]` pairs, merged over the HTTP or upgrade request's own headers: `[["authorization","Bearer …"]]`. They are the credentials the server's `IdentityResolver` sees (ADR-0035).

The **answer** to a push or pull is one `Exit` line, the HTTP response body:

```json
{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":{…}}}
{"_tag":"Exit","requestId":"4","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRejectedError","reason":"Invalid","message":"the sync server refused the request as invalid"}}]}}
```

`cause` is a list; a `Fail` carries a `SyncRpcError` (carrier trouble: retry), a `SyncRejectedError` (the server refused the request: retry only when its `reason` is `Unavailable`; `Unauthorized`, `Forbidden`, `Invalid` and `Internal` fail the same way again) or a `VersionNotSupportedError` (this build's `schemaVersion` is refused: tell the user to update). A refusal's `message` is a fixed one per `reason` unless the server exposes its own (`RpcTransport.layerHandlersWith({ exposeErrorMessages: true })`). A `Die` entry is a server defect, answered generically.

### The room carrier's HTTP error answers

The Alchemy room (`packages/alchemy-cloudflare/src/RoomProtocol.ts`) answers a failed push, pull or read with a non-2xx HTTP status and a typed JSON body (`ErrorBody`) instead of an `Exit` line. Decode the body to tell a refusal from carrier trouble:

| Status | Body `_tag`                                       | Meaning                                                                                      |
| ------ | ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 401    | `SyncRejectedError` with `reason: "Unauthorized"` | The identity resolver refused the credentials, or named nobody for a request with `signedIn` |
| 403    | `SyncRejectedError` with `reason: "Forbidden"`    | An auth filter or middleware denied the request                                              |
| 400    | `SyncRejectedError` with `reason: "Invalid"`      | An unknown or malformed query                                                                |
| 503    | `SyncRejectedError` with `reason: "Unavailable"`  | The backend failed; a retry may get past it                                                  |
| 500    | `SyncRejectedError` with `reason: "Internal"`     | The server is misconfigured                                                                  |
| 409    | `VersionNotSupportedError` with `schemaVersion?`  | This build's `schemaVersion` is refused; tell the user to update                             |

```json
HTTP 403 {"_tag":"SyncRejectedError","reason":"Forbidden","error":"the sync server denied the request"}
HTTP 409 {"_tag":"VersionNotSupportedError","error":"update","schemaVersion":"v1"}
```

The body's `error` field is the message (the room sends the fixed message per `reason`). A non-2xx answer whose body has no `_tag` (or no body at all) is carrier trouble: retry it. The same retry rule applies as over the RPC carrier: only `Unavailable` is retried; `Unauthorized`, `Forbidden`, `Invalid` and `Internal` are permanent for the request as sent, and a 409 goes to the client's update-needed path.

**Pokes** are a streamed RPC, on the WebSocket:

```
→ {"_tag":"Request","id":"8","tag":"pokes","payload":{"clientGroupId":"g2"},"headers":[]}
← {"_tag":"Chunk","requestId":"8","values":[{"reason":null}]}
→ {"_tag":"Ack","requestId":"8"}
→ {"_tag":"Ping"}
← {"_tag":"Pong"}
```

- Send an `Ack` for each `Chunk`: the server sends the next chunk only after it (backpressure).
- `values` is a list of pokes; a poke means "pull soon". `reason` arrives as `null`. A server with `streamPatches` on may add `streamed: { baseCookie, response }`, the pull it ran for this group (a pull response, as below). A client may ignore it and pull. To use it, apply `response` exactly as a pull's answer, but only when the stored cookie equals `baseCookie` and the subscriptions are the ones the last pull sent, under the same lock as pulls; otherwise pull.
- `Ping` / `Pong` are liveness. When the socket drops, reconnect with backoff and pull once, since pokes may have been missed.
- Push and pull may also go over the WebSocket with their own ids; the prototypes use HTTP for them.
- Where a platform has no WebSocket client (Swift's `URLSession` on Linux), the pokes request also works as an HTTP `POST /sync`: the response streams one `Chunk` line per poke and needs no `Ack`. The server sends no response headers until the first poke, so that carrier cannot report "connected".

## Push

```json
→ {"_tag":"Request","id":"2","tag":"push","payload":{"clientGroupId":"g1","mutations":[{"clientId":"c1","mutationId":1,"mutator":"todo/set","args":{"id":"a","title":"hi","done":false,"createdAt":1},"createdAt":1}]},"headers":[]}
← {"_tag":"Exit","requestId":"2","exit":{"_tag":"Success","value":{"lastMutationIds":{"c1":1}}}}
```

- `createdAt` is client wall-clock milliseconds, informational. `schemaVersion` (a string) is optional on push, pull and read.
- `signedIn` (a boolean) is optional on push, pull and read. Send `true` while the replica belongs to a signed-in user, and leave it out otherwise. A server that finds nobody signed in then refuses the request as `Unauthorized`; without it, an expired session is answered as a signed-out reader's, and the patch deletes the user's rows. On the refusal keep the rows, the cookie and the journal, and ask the user to sign in again. The .NET prototype does not send it yet.
- A push acknowledges but does not confirm: keep the entries in the journal, and the overlay, until a pull's `lastMutationIds` covers them, since the patch carrying their effects comes with that pull.
- `rejected` (optional) lists `{clientId, mutationId, reason}` the server's handler refused permanently: the ids are acknowledged and their effects never applied.
- An id at or below the server's ledger is skipped silently; a gap (`got 3, expected 2`) fails the whole push.
- Args the server's schema refuses, or an unknown mutator, fail the **whole push** with a `SyncRejectedError` (the backend's failure, so `reason` `Unavailable`), not a rejection; the journal is stuck behind that entry. Validate args on the client against the same schema.

## Pull

```json
→ {"_tag":"Request","id":"3","tag":"pull","payload":{"clientGroupId":"g1","cookie":"cvr-6282bbda-576d-4326-b91d-8889b8145813","subscriptions":[{"collection":"todos","where":{"_tag":"True"},"orderBy":[]}]},"headers":[]}
← {"_tag":"Exit","requestId":"3","exit":{"_tag":"Success","value":{"cookie":"cvr-bc1cf156-a0ba-4c1b-a6fa-599458b0ece3","patch":[{"_tag":"Put","collection":"todos","id":"a","version":1,"value":{"id":"a","title":"hi","done":false,"createdAt":1}}],"lastMutationIds":{"c1":2},"totals":[2]}}}
```

- `sharedCollections` (optional, a list of names) and the answer's `notShared` are for a device that keeps public rows once for several accounts (ADR-0050). `notShared` lists the named collections this user must pull for themselves, and is absent from a server that cannot tell. A client that does not share rows leaves the first out and ignores the second.
- Omit `cookie` on the first pull. An unknown cookie (a restarted in-memory server, say) is answered with `[{"_tag":"Clear"}, …puts]`: drop every confirmed row, then apply the rest.
- A deletion is `{"_tag":"Del","collection":"todos","id":"a"}`.
- `subscriptions` is the full set each time; the server diffs it against the CVR and sends `Del`s for rows no subscription covers any more.
- `version` is a string or a number, opaque to the client. `value` is the whole row, id included.
- `lastMutationIds` holds the group's clients. Drop journal entries with `mutationId <= lastMutationIds[clientId]`; settle those listed in `rejected` as rejected.
- A row's strings and nesting are whatever another user wrote. JavaScript writes half a surrogate pair as an escape (`"\ud800"`), which many JSON readers refuse, and nests as deep as it is given. Read such a string with U+FFFD in its place and drop a value nested past your reader's limit, rather than fail the pull: the same patch comes back until it is applied. The sync loop outlives any failure, whatever threw it.
- `totals` (optional) is each subscription's match count, ignoring its window.

## Subsets and predicates

```json
{
  "collection": "todos",
  "where": { "_tag": "Compare", "op": "eq", "field": "done", "value": false },
  "orderBy": [{ "field": "createdAt", "direction": "asc" }],
  "limit": 10
}
```

`where` is ADR-0028's grammar: `True`; `Compare {op: eq|ne|gt|gte|lt|lte, field, value}`; `In` / `NotIn {field, values}`; `IsNull {field, negated?}`; `And` / `Or {predicates}`; `Not {predicate}`. Literals are string, number, boolean or `null`. `orderBy` is required even when empty: a subset without it fails the call with a `Die` (a decode failure), not a typed error. The server refuses a field the node did not declare filterable or sortable.

Evaluating locally has to match `Predicate.evaluate` and `Subset.comparator`:

- **Three-valued**: a `Compare` on an absent or `null` field, against a `null` literal, or across types (`"1"` vs `1`) is unknown; `And` / `Or` / `Not` follow Kleene; a row matches only when the result is true. `In []` is false and `NotIn []` true, even for a null field. `IsNull` is never unknown.
- **Order**: numbers numerically, text by Unicode **code point** (not UTF-16 unit, not locale), `false < true`; null and absent last ascending and first descending; ties broken by row id, by code point. Then legacy `cursor` (rows after that id), then `limit`. The optional keyed `after` field is not implemented in these prototypes: they must keep sending legacy `cursor` only, and must not send `after` until their local evaluation implements the same key comparison. A server that understands `after` still honours `cursor`.

## Gaps in the prototypes

- No auth headers in the example, no edges or `include`.
- Native windows are legacy-cursor-only; keyed `after` pagination is not ported.
- Storage is one JSON file per client; a real port wants SQLite with the journal and rows apart.
- The engine recomputes the whole view on each change; the browser engine maintains views incrementally (`LiveView`).
