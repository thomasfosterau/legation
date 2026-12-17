---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": patch
---

A push for an unknown mutator, or with args that fail their mutator's schema, is now refused as `Invalid` instead of `Unavailable`, so the client fails it at once rather than retrying. Backends mark args that fail with `InvalidArgs.make` (on `./internal`, beside `UnknownMutator.make`); the memory, SQL and JSON:API backends do. `BackendContract` adds rule 17, which checks both failures are typed and bump nothing: a third-party backend must raise them with `UnknownMutator.make` and `InvalidArgs.make`.
