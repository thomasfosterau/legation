---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Unlock an account with a passkey. The browser package's new `Passkey` module has the unlock method `Passkey.passkey`, over WebAuthn's PRF extension. `Passkey.ask()` prompts for one, and an app that signs in with a passkey adds `Passkey.extensions` to that request and reads the answer with `Passkey.fromCredential`, for no second prompt. A passkey whose authenticator cannot do this fails as `Unsupported` when it is set up.

`Unlock.fromKey` makes a method from any secret that is already a strong key. A method can say it `needsAnother`, and `Accounts.open` reports the new `UnlockMethodAlone` problem when an app offers such a method, a passkey for one, by itself.
