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
)
client.start(scope)
client.mutate(SetTodo, Todo("1", "ship it", false, now))

@Composable fun Todos() {
    val todos by client.rememberQuery(Subset("todos", Predicate.eq("done", false)), Todo.serializer())
}
```

JVM 21 and Kotlin; the core depends on kotlinx.coroutines, kotlinx.serialization and Ktor (CIO), so it runs on Android too, though only desktop is built here.

```sh
./gradlew build                                       # compile and unit tests
LEGATION_SYNC_URL=http://localhost:8787 ./gradlew :legation:test   # plus the live two-client test
```

Compose resolves from Google's Maven repository (`dl.google.com`), as well as Maven Central.
