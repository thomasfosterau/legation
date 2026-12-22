---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

A node whose attribute schemas need services to decode or encode is now a type error where it joins a registry (`Node.registry`, `NodeBridge.fromResource`, `NodeBridge.registry`), since the replica decodes rows with nothing to provide. `Node.AnyNode` carries `Node.ServiceFreeFields`, and `NodeBridge` takes a `NodeBridge.BridgeableResource`: any effect-jsonapi resource with service-free attributes. Resources whose schemas need no services, the usual case, are unaffected.
