---
"@thomasfosterau/legation-domain": minor
---

Send commands through an Alchemy Domain aggregate's client on the server: `Commands.make` takes the aggregate as `client`, so the views and policies of a model hosted by effect-domain's `DomainPlatform` run and commit with each mutation, and the rows written are those of the state they leave.
