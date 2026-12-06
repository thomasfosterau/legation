---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Stream patches over sockets (#925). `SyncServerOptions.streamPatches` makes a write's fan-out run a listening client group's pull and send the response on the poke (`Poke.streamed`, a `StreamedPatch` with the cookie it was diffed from), so the client applies it without a request. The client engine applies one only when it holds that cookie and its subscriptions are unchanged since its last pull, and pulls otherwise; contentless pokes stay the fallback. Protocol: `Poke` gains the optional `streamed` field, additive per ADR-0018, so an older client reads it as a contentless poke and pulls, and no migration is needed. The sync server's `PokeSent` activity entry gains an optional `streamed` flag, and two metrics are new: `legation_streamed_patches_total` and `legation_client_streamed_patches_total{outcome}`.

The Cloudflare room streams patches by default (`Room.make`'s `streamPatches`, `false` to turn it off): a socket opened with `?clientGroupId=` is tagged with its group and gets that group's pokes from the sync server, and `RoomTransport.make` takes a `clientGroupId` to open its socket that way. A socket that names no group gets contentless poke frames, as before.
