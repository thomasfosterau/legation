---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

`legation-jsonapi` now peers `@thomasfosterau/effect-jsonapi` `^0.36.0` (was `^0.32.0`): upgrade the two together. Every package accepts `@thomasfosterau/effect-ext` 0.15 to 0.17 as a peer. A `Reads` filter with no exact predicate, such as effect-ext 0.15's `relates` and `asAt`, is refused as `Untranslatable`.
