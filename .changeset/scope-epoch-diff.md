---
"@thomasfosterau/legation": minor
---

A change to a session's named sets (its scope epoch) no longer resets the client. The server diffs the new scope's view against the presented cookie's CVR, so following someone sends only the newly visible rows and unfollowing deletes only the rows the narrowed scope drops, with no `Clear`. A cookie whose CVR was evicted still resets. The wire format is unchanged.
