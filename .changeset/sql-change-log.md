---
"@thomasfosterau/legation": minor
---

`SqlBackend` keeps an optional change log (`changeLog: { table? }`): per-collection counters bumped inside the push transaction from handler hints, so pulls can skip collections nothing wrote since the client's position. `ledgerMigrations({ changeLogTable })` adds a `3_create_change_log` step that creates it. Opt-in; it needs a transactional executor and handlers whose hints name every collection they write.
