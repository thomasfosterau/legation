---
"@thomasfosterau/legation": patch
---

`RpcTransport.layerHandlers` documents that a typed failure (a `TransportError` from the handler, the backend or the identity resolver) reaches the client with its message, unlike a defect, which stays in the server's log.
