---
"@thomasfosterau/legation": minor
---

Shared anonymous pulls, server side (ADR-0032). `ServerHandler` gains an optional `handleSharedPull`, which `SyncServer` implements: an anonymous reader pulls one public subscription from a shared cookie, and every reader at that cookie gets the same patch, computed once. A signed-in identity, or a collection whose auth filter is not a constant for the anonymous identity (`Authorization.shareableCollections`), is refused as `Forbidden`. New protocol schemas `SharedPullRequest` and `SharedPullResponse`, `SyncServerOptions.shared` (`anonymousIdentity`, `maxAge`) and `Cvr.rowsOf`. Nothing changes for per-session pulls.
