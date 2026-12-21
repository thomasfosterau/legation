---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Cross-room pokes can carry the write's change hints. With `FanoutBus.MakeOptions.carryHints` (the Cloudflare room's `carryHints`, or `publishOutOfBand`'s), a publish sends each poked room the write's ids and row values on the matched topics' collections, so the receiving room's fan-out matches them against its groups' predicates as it does for its own writes, instead of pulling for every group on a poked collection. Values stay server-side, and a write with more than 256 ids and values together carries none. Off by default.

Breaking for broker implementations: `FanoutBroker.publish` takes optional `hints`, and `pokes` streams `FanoutBroker.Poke` (`{ topics, hints? }`) instead of a topic array. The room's `poke` RPC and `DurableFanoutBroker`'s `poke`, `PokeSurface.poke` and `notify` take optional hints; a room decodes them (`FanoutBroker.decodeHints`) and falls back to the collection-level match for malformed ones. A room on the previous version ignores the extra argument, so rooms can roll out in any order.
