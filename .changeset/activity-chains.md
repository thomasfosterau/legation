---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-devtools": minor
---

Follow an activity entry's chain.

- `ActivityLog.chain(entries, seq)` returns the chain an entry belongs to, oldest first: what caused it, what it caused, and each mutation it is about with its journal entry, the push that sent it, its acknowledgement or rejection, and the pull that confirmed it, with what each of those caused. Other mutations' entries are left out.
- A `PullCompleted` entry names the pushed mutations it confirmed (`confirmed`), taking them out of the overlay, and the rows a mutation reveals when it is journaled are caused by its `MutationJournaled` entry.
- The overlay lists the selected entry's chain, each entry a link.
