---
"@thomasfosterau/legation": minor
---

Wire change: the `push`, `pull` and `read` sync RPCs gain an error variant, `VersionNotSupportedError`, beside `SyncRpcError`. A schema-version rejection now reaches clients on the RPC carrier as itself, so `onUpdateNeeded` and the `UpdateNeeded` engine event fire over `RpcTransport.fromOrigin` and `Client.make({ transport: { url } })`, and `Transport.withFallback` no longer sidelines a healthy primary for it. `SpecExport` lists the variant. A client built before this release can't decode the variant: the rejected call fails with a defect (that call only), and the client recovers on reload, as an obsolete build is expected to.
