---
"@thomasfosterau/legation": patch
---

A sync RPC handler that dies no longer leaks its defect to clients or ends their poke stream. `RpcTransport.layerHandlers` logs the defect and fails only that call (or poke stream) with a generic `SyncRpcError`; the `pokes` RPC now declares `SyncRpcError` as its error. `RpcTransport.fromRpcClient` maps any defect that still crosses the wire to a `TransportError`, so `withFallback`, the engine's retry and `surfaceFailure` handle it. Serve the group with `RpcServer.layer(SyncRpcs, { disableFatalDefects: true })` so a defect outside the handlers fails only its own call.
