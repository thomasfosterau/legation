---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-devtools": minor
---

Local rows across an identity change and in devtools (ADR-0038 §4, §6). An identity reset, and a key-value store opened under another identity, clear local rows with the synced ones. Attachment rounds keep the attachments local rows name. Devtools' `collections` lists local-only collections after the synced ones, flagged `local: true`, and `storedRows` reads a local collection's rows.
