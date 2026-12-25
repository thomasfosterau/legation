---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
---

The sync server keeps what it remembers per identity, not per client group, since anyone may name a group.

- **Breaking for custom backends:** `lastMutationIds`, `rejections` and `ledger` report only the clients that `context.principal` owns and those no one does. `BackendContract` rule 19 checks it.
- **Breaking for custom backends:** `getRows` must return the version `evaluate` gives a row. A pull, read or shared pull leaves out a row fetched at another version than the one it evaluated, after trying again, so a row hidden in between is never sent.
- A client id is claimed only by a push that commits a mutation, not by a replay or a failed push. `TransactionSteps.bind` is now called with no principal before the push, and with it after the first commit.
- Another identity's pull under the same client group no longer replaces a reader's subscriptions or streamed session, or removes its stored views. A streamed patch is sent only when its pull resolves to the identity it is for, and presenting an unknown cookie never removes what is stored under it.
- Presence members are identities. `ServerHandler.presenceFrames` takes the listener's `HandleOptions`: a carrier must pass the request's credentials. The server chooses the peer ids others see (`PresenceResponse.self`), bounds peers and state size, and forgets empty instances.
