---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Sync every open account, not only the active one. `Accounts.open({ syncOpen })` takes a connection for each account, with that account's own credentials, and runs an engine for each beside the active one's. An account the server refuses stops alone: `accounts.list` gives it as `sync: "refused"`, `Problems.AccountRefused` is reported, and `accounts.resume` starts it again. Background Sync flushes each of them, and `PushPoke` pulls each. Without `syncOpen` nothing changes.

`RpcTransport.withHeaders` sends headers, such as a bearer token, with every call of a transport.

Storage addition: with `syncOpen`, an account's key prefix gains `reads`, what it was last pulled for. Nothing needs migrating.
