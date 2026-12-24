# legation · native sync server

The todo domain (`todos`: `id`, `title`, `done`, `createdAt`; mutators `todo/set` and `todo/remove`) behind a `Server` over the in-memory backend, served by the stock carriers: `effect/rpc` NDJSON over HTTP `POST /sync` and a WebSocket at `/sync-ws`. The native client prototypes sync against it; the wire is described in [docs/native-clients.md](../../docs/native-clients.md).

```sh
pnpm --filter legation-native-server start    # PORT, default 8787
```

Anyone who can reach it may read and write, so run it on a network you trust. It takes at most 4 MiB per HTTP body or WebSocket message, and a todo's title at most 1,000 characters. State is in memory: a restart answers every client's next pull with a `Clear` patch.
