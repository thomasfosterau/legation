---
"@thomasfosterau/legation": minor
---

Keep unsent work when the signed-in user changes. The rows of local-only collections are now set aside with the unpushed journal and put back when their user returns, instead of being deleted. What a `Paced` mutation was still holding is journaled for the user who typed it before the reset, instead of being dropped; if it can't be, `Problems.BufferedWriteLost` reports it. `Client.quarantines` lists a user who has either, and `Client.discardQuarantine` is still the only thing that deletes them, local rows included.

Storage addition: the key-value `ClientStore` writes the rows it sets aside under `localQuarantine/{fingerprint}`. The layout version is unchanged, nothing needs migrating, and an older version ignores the key.

A custom `ClientStore` should have `quarantinePending`, `releaseQuarantine`, `discardQuarantine` and `quarantines` cover local rows; one that doesn't drops them on a reset, as before. `ClientEngine` gains `beforeReset`, for anything else that holds a user's input outside the engine.

Also fixed: after a refused first call, `Paced.throttle` held every later call for that key and never sent it.
