---
"@thomasfosterau/legation-alchemy-cloudflare": patch
"@thomasfosterau/legation-browser": patch
"@thomasfosterau/legation-devtools-node": patch
"@thomasfosterau/legation-devtools": patch
"@thomasfosterau/legation-domain": patch
"@thomasfosterau/legation": patch
"@thomasfosterau/legation-jsonapi": patch
"@thomasfosterau/legation-svelte": patch
---

Bundlers now drop the parts of the library an app doesn't use: the calls each module makes while loading are marked pure.
