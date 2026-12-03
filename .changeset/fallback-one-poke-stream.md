---
"@thomasfosterau/legation": patch
---

`Transport.withFallback` takes pokes from the primary alone while its poke stream is up, and from the fallback only while it is down, so a `RpcTransport.fromOrigin` client holds one poke subscription (not a WebSocket and a held-open HTTP POST) and sees each poke once. A failed poke stream, either carrier's, is resubscribed on the new `pokeRetry` schedule instead of being dropped for good, and the combined stream no longer fails or completes because one leg did.
