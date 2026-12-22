---
"@thomasfosterau/legation": minor
---

Shared anonymous pulls, client side (ADR-0032). `ClientTransport` gains an optional `sharedPull` (the in-memory carrier and the status wrappers forward it), and `ClientEngine.make` a `sharedPulls` option, off by default. With it on, an engine with an empty journal pulls each plain subscription through its shared conversation and leaves it out of the per-session pull; a row two conversations hold stays until neither does, and a subscription the server refuses to share is pulled per session from then on. An engine that starts sharing over a replica that already holds rows pulls it again from scratch, since membership is kept in memory. Nothing changes with the option off.
