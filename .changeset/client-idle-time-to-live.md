---
"@thomasfosterau/legation": minor
---

A Client now holds a read's windows for an idle time to live once nothing observes or pins them, before unsubscribing, so moving away from a page and straight back neither re-registers nor re-downloads its rows. Set it with `idleTimeToLive` (a `Duration.Input`) on `Client.make`, `Client.connect` or `Client.fromView`, or per read on `observe`, `observeAnswers` and `unsubscribe`; it defaults to 5 minutes, as Effect UI's does, and zero releases at once. `reset` releases held windows at once.
