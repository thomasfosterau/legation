---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Hold several accounts on one device and move one `Client` between them. `Accounts.open` keeps a replica for each, with its own client id and client group, and `Client.make({ accounts })` runs on the active one. `accounts.switchTo(identity, { last })` says whether the account it leaves is kept, so that switching back needs no pull and its unsent work is pending again, or locked, which sets its unsent work aside and drops the rest. `accounts.signOut` locks, `accounts.list` lists them, and `accounts.remove` is the only thing that deletes an account's unsent work. `IndexedDbClientStore.layerKeyValue` and `layerKeyValueWindow` give `Accounts.open` its storage.

An app that does not use `Accounts` sees no change. One that does keeps the replica it already has, in place, whether it was kept by `ClientStore.makeKeyValue` or by `IndexedDbClientStore.layerNamespaced`. `ElectedHost` and `ServiceWorkerHost` still run on one replica.

Storage addition: `Accounts` writes its list under `accounts` in the shared key prefix, and each further account under `identity/{fingerprint}/`. The layout version is unchanged, nothing needs migrating, and a version without `Accounts` opens the first replica as before.

`Client.reset` and `ClientEngine.reset` take an optional `{ last }`, which matters only over several accounts.
