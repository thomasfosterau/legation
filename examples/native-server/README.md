# legation · native sync server

The todo domain (`todos`: `id`, `title`, `done`, `createdAt`; mutators `todo/set` and `todo/remove`) behind a `Server` over the in-memory backend, served by the stock carriers: `effect/rpc` NDJSON over HTTP `POST /sync` and a WebSocket at `/sync-ws`. The native client prototypes sync against it; the wire is described in [docs/native-clients.md](../../docs/native-clients.md).

```sh
pnpm --filter legation-native-server start    # HOST and PORT, default 127.0.0.1:8787
```

It has no authentication: anyone who can reach it may read and write. So it listens on this machine only. For a client on another device set `HOST=0.0.0.0`, on a network you trust; give the server an `IdentityResolver` and a policy before you expose it further. It takes at most 4 MiB per HTTP body or WebSocket message, and a todo's title at most 1,000 characters. State is in memory: a restart answers every client's next pull with a `Clear` patch.
