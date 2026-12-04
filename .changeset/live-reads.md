---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-devtools": minor
---

Show a Client's live reads in the devtools.

- `Client.ledger` streams the Client's window ledger now and on every change: each read it registers, with its observers and pins, its windows and whether each is pulled, the entry that covers it, and when a released read's idle time to live ends. It never carries rows.
- `DevtoolsOptions.client` feeds the new `DevtoolsCore.reads`, and the overlay's Reads tab lists those reads by collection, with "Show active", a find field and each read's lifecycle from the activity log.
