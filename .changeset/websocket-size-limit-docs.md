---
"@thomasfosterau/legation": patch
---

The docs name the settings that bound a WebSocket message over `effect/rpc`: the server's `maxPayload` for a frame, and `maxBufferSize` on `RpcSerialization.layerNdjsonWith` for a message split over many. They named `maxFrameSize`, which NDJSON does not have.
