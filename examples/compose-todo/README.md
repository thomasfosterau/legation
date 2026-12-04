# legation · Compose todo (prototype)

A Compose Multiplatform desktop todo app on [`packages/kotlin`](../../packages/kotlin), syncing with [`examples/native-server`](../native-server): optimistic writes, a persisted replica and journal, live filtered lists, an offline switch and the pending journal on screen.

```sh
pnpm --filter legation-native-server start     # the sync server, :8787
./gradlew run                                  # the app; SYNC_URL overrides the server
./gradlew run --args=/tmp/second.json          # a second client with its own replica
./gradlew screenshot                           # headless: sync, render build/screenshot*.png
```

The replica lives in `~/.legation-compose-todo/replica.json` unless a path is given. Writes made offline stay in the journal across restarts and push when the switch is back on.
