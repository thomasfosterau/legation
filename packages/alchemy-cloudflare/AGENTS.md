# packages/alchemy-cloudflare — `@thomasfosterau/legation-alchemy-cloudflare`

The reference deployment on Cloudflare (ADR-0022 topology, ADR-0023 topic-derived fan-out), built on Alchemy's Effect-native Cloudflare provider (ADR-0034). Read the root [AGENTS.md](../../AGENTS.md) first.

## Boundary

- The room Durable Object implementation (`Room.make`), the topic fan-out shard (`FanoutShard.make`), the stateless Worker router (`Worker.routeSync`), the D1 executor, the CVR store over DO storage, and the transports and edge-invalidation sinks. Imports from the workspace: `@thomasfosterau/legation` only (its `./internal` and `./sql` entries included).
- **Required peers:** `alchemy` and `@alchemy.run/cloudflare`, exact `2.0.0-beta.87` (`catalogs.alchemy-peers`; each `@alchemy.run/*` release pins `alchemy` exactly, and beta.87 is the release the apps deploy with), and `effect ^4.1.4`, because Alchemy requires it. This package's `effect` floor is 4.1.4; the rest of legation stays on `^4.0.0`. Moving the Alchemy pin moves the dev catalog entries and `catalogs.alchemy-peers` together, with a `minor` changeset.
- **Write against the provider's services, never raw workerd types:** `Workers.DurableObjectState` / `DurableObjectStorage` / `WebSocket` / `upgrade`, `Workers.DurableObject<…>` namespaces and their typed RPC stubs, `D1.QueryDatabaseClient`. `@cloudflare/workers-types` is a devDependency only (the provider's declarations import it); the source imports nothing from it, so it is not a peer.
- **The app declares the Durable Object classes**, not this package: `class LegationRoom extends Cloudflare.DurableObject<LegationRoom, Room.RoomObject>()("LegationRoom") {}` and its shard sibling. A class declaration is a top-level call, which `"sideEffects": false` forbids in `dist/`. The package exports the implementations (`Room.make`, `FanoutShard.make`) and the surfaces they satisfy (`Room.RoomObject`, `FanoutShard.ShardObject`); `alchemy-classes.test.ts` type-checks them against the real classes.
- **The shard holds no binding.** A shard answers its leased rooms and the publishing room pokes them (through its own namespace, `Workers.DurableObjectScope`). Two Alchemy Durable Object layers cannot each require the other's class, so a shard that called rooms would make the layers cyclic.

## Invariants

- **WebSockets carry only contentless poke frames** (plus the client's liveness `ping`, answered `pong` by the room's WebSocket auto-response); data moves over stateless HTTP, so an evicted room loses nothing a pull cannot recover.
- **A room does not hibernate.** `FanoutBus`'s lease heartbeat keeps a timer pending from the room's construction, and a pending timer stops a Durable Object hibernating; the room stays resident (and billed) until evicted. Don't describe the room as hibernation-friendly. Moving the refresh onto a Durable Object alarm is #736.
- **Every shard call, room poke and lease registration is bounded** by `publishTimeout`: a hung shard drops its poke, it never holds a push open. Alchemy's RPC stubs take no abort signal, so a call past the bound is abandoned, not aborted.
- **A stub's RPC can fail with `RpcCallError` although its types say `never`**: every call through a stub is fire-and-forget (`DurableFanoutBroker`'s `call`), never trusted to succeed.
- **The provider reports a failed storage or D1 call as a defect**; `DurableCvrStore` and `D1Executor` turn it into `StoreError` / `BackendError`.
- **D1 has no interactive transactions**: the executor reports `transactional: false`, so the SQL backend runs each handler and then bumps its mutation id, not atomically. This does not meet Backend guarantee 1; the `D1Executor.ts` header says what that costs. Don't document D1 as transactional.
- **`RoomTransport`'s `status` follows HTTP, not the poke socket.** A socket that can't open (header auth, a proxy blocking upgrades) must not stop the sync loop's connect push and pull, so `status` is inferred from push, pull and read as `Transport.withFallback` infers it, and the socket reports separately on `socketStatus`. This replaces the earlier choice to drive `status` from the socket. The poke stream emits a poke on subscription and on each socket open, so the first pull settles `status` and a re-open catches up missed pokes.
- **A room answers a route by the request path's last segment** (`RoomProtocol.routeOf`): `routeSync` forwards the request unchanged, base path included, because Alchemy's stub forwards the platform request as it is.

## Tests

`src/__tests__/` (Vitest project `alchemy-cloudflare`, kept apart so `vp run ci:floor` can run it at this package's own `effect` floor). One suite, `d1-miniflare.test.ts`, runs `D1Executor` and `SqlBackend` against Miniflare's local D1 (workerd), so statements D1 refuses fail there. Everything else runs without workerd: `harness.ts` stubs Alchemy at the service seam — the provider's own state and storage adapters (`Workers.fromDurableObjectState`) over in-memory raw fakes, namespaces as in-process RPC dispatch, each call given the object's state and a `RuntimeContext` as the Durable Object bridge gives them.
