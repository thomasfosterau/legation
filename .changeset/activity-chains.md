---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-devtools": minor
---

Follow an activity entry's chain.

- `ActivityLog.chain(entries, seq)` returns the chain an entry belongs to, oldest first: what caused it, what it caused, and each mutation it is about with its journal entry, the push that sent it, its acknowledgement or rejection, and the pull that confirmed it, with what each of those caused. Other mutations' entries are left out.
- A `PullCompleted` entry names the pushed mutations it confirmed (`confirmed`), taking them out of the overlay, and the rows a mutation reveals when it is journaled are caused by its `MutationJournaled` entry.
- The overlay lists the selected entry's chain, each entry a link, and links the rows an entry names to a new Rows tab.
- `DevtoolsCore.rows(collection)` lists a collection's rows as reads see them and as the server last confirmed them, as JSON text. Pass `collections` to `Devtools.make` (or to `hostRequests`, whose third argument is now an options object with `log` and `collections`, over a mirror) to decode each value by its collection's Schema, so a `Schema.Redacted` field shows its placeholder. The Rows tab marks the pending mutations still on each row.
