---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Encrypt the unsent work a locked account leaves on the device. A lock seals the unsent changes, the local rows and the attachments not yet uploaded with a fresh AES-256-GCM key, and keeps nothing that opens them. `accounts.unlock(method, secret)` brings them back without a connection.

The new `Unlock` module has the first two methods, `Unlock.recoveryCode` (with `generateRecoveryCode`) and `Unlock.passphrase`, and the `Unlock.Method` interface for an app's own. Set one up with `accounts.addMethod` while the account is active. Any one opens the account and restores the others. **Losing every method loses the unsent work of a locked account.**

`Accounts.open`, `ElectedHost.runAccounts` and `ServiceWorkerHost.openAccounts` require `unlockWith`: the methods the app offers, or `"none"` to set unsent work aside in plain text. A lock with unsent work and no method, or without `crypto.subtle`, fails with a `SealError` and changes nothing. `sendBeforeSignOut` has a sign-out try to send first. `TabAccounts` gains `methods`, `addMethod`, `removeMethod` and `unlock`.

Storage addition: an entry of the `accounts` list may hold `methods`, `sealed`, `locking` and `besideOwed`, and sealed records are kept under `sealed/`, in the shared key prefix and in the attachment queue's store. A list written without them is read as it is, so nothing needs migrating. The host-request kinds `accounts/methods`, `accounts/addMethod`, `accounts/removeMethod` and `accounts/unlock` are new.
