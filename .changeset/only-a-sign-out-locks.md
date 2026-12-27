---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Tell a session that ended from a sign-out, so that an expired session no longer costs a user their offline rows.

`guardRequests` accepts a function of the request's kind (`"push"`, `"pull"` or `"read"`), so a check can hold pushes and pulls while a session is over and fail server reads, which a query then answers from the replica. `ElectedHost.run`, `ElectedHost.runAccounts` and `ServiceWorkerHost.run` take it as an option. Go on answering the last user from `identity` until someone signs out.

**Breaking in `@thomasfosterau/legation-auth`** (not published yet): `SignOut.follow` no longer takes a missing session for a sign-out. It keeps the replica, sends nothing until the same user signs in again, and says so in `sessionEnded`. Call the new `signOut` when a person signs out: it resets the replica or locks its account, in this tab and in the others.
