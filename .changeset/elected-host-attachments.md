---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

`ElectedHost.run` and `runAccounts` take `attachments: { queue, interval }`: the elected tab holds a write until the files it names have uploaded, and moves files put in any tab. `ElectedHost.run` also takes `keepAnonymous`, which its store and its files should share. `Attachment.runRounds` does the same work for an engine you build yourself.
