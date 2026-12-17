---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
"@thomasfosterau/legation-browser": minor
"@thomasfosterau/legation-devtools": minor
"@thomasfosterau/legation-svelte": minor
---

A server's refusal is no longer carrier trouble. **Breaking, and a wire-format change.**

- **New `SyncRejectedError`** with a `reason`: `Unauthorized` (the `IdentityResolver` refused the credentials), `Forbidden` (an auth filter or middleware denied the request), `Invalid` (an unknown query, or a filter or sort the collection does not declare), `Unavailable` (the backend or CVR store failed) or `Internal` (misconfiguration, such as a named subscription with no `QueryResolver`). `SyncServer` fails push, pull and read with it (or `VersionNotSupportedError`) instead of a `TransportError`.
- **The client branches on it.** Only `Unavailable` is retried; any other refusal surfaces on `syncFailures` at once. `Transport.withFallback` and `withInferredStatus` never treat a refusal as a carrier failure, and `RoomTransport`'s `status` stays `connected` on one. `SyncRejectedError` joins `Transport.CallError` (the new alias for what a push, pull or read can fail with), `ClientEngine.SyncFailure["error"]`, `ClientView.ClientViewError`, `StreamQuery.ReadError`, `Hydration.SnapshotError`, `Server.mutate`'s error, `BackgroundSync.flush`'s error and devtools' `forcePush`. Code that matches on these unions exhaustively needs a `SyncRejectedError` case.
- **Typed failures are redacted on the wire.** The RPC carrier and the Cloudflare room log a refusal's message and cause on the server and send a fixed message per `reason` (`Transport.publicMessage`); a handler's `TransportError` is redacted the same way. For development, `RpcTransport.layerHandlersWith({ exposeErrorMessages: true })` and `Room.make({ exposeErrorMessages: true })` send the server's own message. `RpcTransport.layerHandlers` is `layerHandlersWith()`.
- **`PgExecutor` keeps SQL out of messages.** A failed statement's `BackendError` reads `query failed` / `statement failed`; the statement's text is on the current span as `db.query.text`, and the driver's `SqlError` stays its `cause`. `Authorization.namedSet` no longer appends the backend's message; the `BackendError` is the `AuthorizationError`'s new optional `cause`.
- **Wire, RPC carrier.** The push, pull and read error union gains `SyncRejectedError` (`{ _tag, reason, message }`); `SpecExport` lists it. Native clients that decode by tag treat it as an unknown error until they learn it.
- **Wire, Cloudflare room.** A refusal is answered with its reason's status (401, 403, 400, 503, 500) and `{ _tag: "SyncRejectedError", reason, error }`; a `VersionNotSupportedError` with `409` and `{ _tag: "VersionNotSupportedError", schemaVersion, error }`, so `RoomTransport` and `BindingTransport` deliver it as itself and `onUpdateNeeded` fires; a relaying handler's `TransportError` with `502`. An undecodable body is still `400 { error }`. An older client still reads `error` as a `TransportError`, as before. `RoomProtocol` exports the body (`ErrorBody`, `errorOfBody`) and statuses (`refusalStatus`, `versionNotSupportedStatus`).
