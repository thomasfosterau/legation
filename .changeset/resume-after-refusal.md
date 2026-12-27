---
"@thomasfosterau/legation": minor
---

Send what the server refused as a session expired once the same user signs in again. A push or pull refused as `Unauthorized` is not retried, so a write made just before the app learned of the expiry waited for the next write or reconnect.

`Client.reset` (and `ClientEngine.reset`) for the user the replica already belongs to now has the sync loop renew the connection, push and pull, if one of their requests was refused. `SignOut.follow` calls it on every sign-in. An app that follows sessions itself should call it for the same user too.
