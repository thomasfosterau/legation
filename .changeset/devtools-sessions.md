---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-devtools": minor
---

Add devtools sessions for headless clients and the sync server, as Effect UI's `DevToolsHeadless.layer`.

- `SyncServer` records to the `ActivityLog` provided where it is made: `PushReceived`, `PushHandled` (each mutation applied, rejected or skipped), `PullServed` (cookie from and to, rows patched, CVR size), `PokeSent`, `ClientGroupCreated` and `RequestFailed`, each naming its client group and never row values, mutation args or credentials. A request's entries go to the server's log even over an in-process transport.
- A client engine's log starts with `EngineStarted` (client group and client), and `PushStarted` names its `clientId`.
- The wire to a devtools process is now version 2 and session-aware: `ActivityLog.Wire` is a `Hello` (version, session, host) then `Frame`s (`{ session, entry }`), replacing `{ version, entry }`, with `decodeWire` / `encodeWire`.
- `ActivityLog.socket`, `layerSocket` and `layerHeadless` stream a session to a devtools server (`DEFAULT_SERVER`, port 4775), replaying the newest frames and the session's start on each reconnection.
- `Sessions` (`@thomasfosterau/legation-devtools/Sessions`) holds the sessions a devtools server receives and links a client's push to the server entries that handled it.
