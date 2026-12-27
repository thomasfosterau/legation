---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Let a locked account keep its synced rows, encrypted. With `Accounts.open({ lockedKeeps: "everything" })`, an unlocked account can be read offline and its next pull is a patch. The default, `"unsent"`, keeps the unsent work alone. `Account.sealed` entries say whether they hold rows (`hasRows`).

Emptying a replica over IndexedDB, at a sign-out or an identity change, removes its rows many at a time, and is about five times as fast on a large one.

Storage addition: an entry of the `accounts` list may hold `restoring`, and a `sealed` one `hasRows`. The rows are under `sealed/{account}/{lock}/replica/` in the shared key prefix. Nothing needs migrating.
