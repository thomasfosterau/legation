---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-devtools": minor
---

Add `ActivityLog`, an opt-in log of sync activity for devtools, shaped like Effect UI's `MessageLog`.

- Provide `ActivityLog.layerMemory()` (or `ActivityLog.layer(...sinks)`) where the engine is made. The engine records its events, revealed rows and terminal sync failures. The Client records its window ledger (`ReadRegistered`, `ReadHeld`, `ReadReleased`), and `Problems.report` records each problem. Without a log nothing is built.
- Each entry has a `seq` shared by every sink, an `at` time and, where one exists, the `cause` it ran under: a push's acknowledgements and completion point to its `PushStarted`, which names its `trigger` and `mutationIds`; a pull's entries point to its `PullStarted`, and a pull a poke started points to the `PokeReceived`.
- `ActivityLog.Entry` and `ActivityLog.Frame` are Schemas for sending entries to a devtools process. Entries carry ids, never row values or mutation args.
- `Devtools.make` / `fromMirror` take `log` and expose `activity`, the log's held entries then each new one. `Devtools.hostRequests` takes the host's log to serve it over a mirror, and the Svelte panel lists it.
