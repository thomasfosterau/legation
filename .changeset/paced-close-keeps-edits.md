---
"@thomasfosterau/legation": patch
---

`Paced.debounce` and `Paced.throttle` journal the edit they are holding when their scope closes, so typing and then leaving the page no longer loses it. A call made after that is journaled at once.
