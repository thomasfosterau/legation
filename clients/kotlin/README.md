# legation-kotlin (prototype)

A native Kotlin client for legation: a persisted replica, optimistic mutations replayed by rebase, push/pull sync over the stock `effect/rpc` NDJSON carrier, pokes over a WebSocket, and live reads bound to Compose. Unpublished and experimental. The protocol it speaks is in [docs/native-clients.md](../../docs/native-clients.md).

| Module             | What it is                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `legation`         | `LegationClient`, `MutatorDef`, `Subset` / `Predicate` (wire types and local evaluation), `RpcTransport`, `FileClientStore` |
| `legation-compose` | `rememberQuery`, `rememberPending`, `rememberStatus`: pin a subset while composed and recompose on change                   |

```kotlin
val SetTodo = MutatorDef("todo/set", Todo.serializer()) {
    put("todos", it.id, LegationJson.encodeToJsonElement(Todo.serializer(), it).jsonObject)
}
val client = LegationClient(
    RpcTransport("http://localhost:8787/sync", "ws://localhost:8787/sync-ws"),
    FileClientStore(Path.of("replica.json")),
    listOf(SetTodo),
    identity = hash(user.id), // whose replica this is
)
client.start(scope)
client.mutate(SetTodo, Todo("1", "ship it", false, now))

@Composable fun Todos() {
    val todos by client.rememberQuery(Subset("todos", Predicate.eq("done", false)), Todo.serializer())
}
```

Pass `identity` when opening the replica, and call `reset(identity, transport)` on every sign-in and sign-out. The last user's rows and cookie are deleted, and their unsent mutations are held back until they return. The next user starts under a new client id, so nothing is pushed under the wrong sign-in. Signing in deletes the signed-out replica too, where the TypeScript client can keep it. Without an `identity`, the client can't tell one user from the next.

JVM 21 and Kotlin; the core depends on kotlinx.coroutines, kotlinx.serialization and Ktor (CIO), so it runs on Android too, though only desktop is built here.

```sh
./gradlew build                                       # compile and unit tests
LEGATION_SYNC_URL=http://localhost:8787 ./gradlew :legation:test   # plus the live two-client test
```

Compose resolves from Google's Maven repository (`dl.google.com`), as well as Maven Central.
