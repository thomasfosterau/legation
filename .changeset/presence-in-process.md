---
"@thomasfosterau/legation": minor
---

Ephemeral presence, in process (ADR-0043, step 1). `Presence.make(name, { on, state, ttl })` declares a channel keyed by a row; `client.presence(channel, id)` joins an instance and returns `set`, `leave` and `observe` (a `Stream` of the other peers' states). The server serves the channels in `SyncServerOptions.presence`, admitting a join only when the session can read the row and re-checking every `ttl / 2`; a refusal is `PresenceRejected`, a carrier without presence `PresenceUnavailable`. States are throttled, re-sent as heartbeats and after a reconnect, and expire after `ttl`.

New protocol messages (`PresenceRequest`, `PresenceResponse`, `PresenceFrame`) and optional members: `ClientTransport.presence` / `presenceFrames` and `ServerHandler.handlePresence` / `presenceFrames`. `Transport.makeInMemory`, `withFallback`, `withInferredStatus` and the offline simulation carry them; the RPC carrier, the Cloudflare room and mirror tabs don't yet. Existing carriers and handlers keep working unchanged.
