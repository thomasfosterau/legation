---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
"@thomasfosterau/legation-svelte": minor
---

Report diagnostics through a `Problems` sink shaped like Effect UI's `Query.Problems`.

- New `Problems` module (on the root entry and the `./Problems` subpath): `Problems.Any` (`{ _tag, message }`), the `Problems.Problems` reference (`(problem) => void`, defaulting to `console.warn(problem.message)`), `Problems.report`, `Problems.layer(sink)` and `Problems.layerLog`, which logs each problem at `Warning`.
- Developer-actionable warnings that were log lines are now problems: `Problems.RelatedWithoutRegistry` (engine host), `Problems.RejectionContradicted` (client engine), `Problems.PullViewUnsettled` (sync server), `SqlBackend.InexactJsonNumber`, `ElectedHost.LocksUnavailable`, `HttpCacheInvalidation.CacheTagBudgetExceeded` and the Svelte `SnapshotNotTaken`. Apps that read them from the log provide `Problems.layerLog`.
- `SqlBackend.InexactJsonNumber` is now a problem class (`Schema.TaggedClass`) rather than a tagged error, and its `message` is a getter.
- An engine host given two request handlers of one kind reports `Problems.DuplicateName`; the later handler still wins.
- The Svelte client reports `SnapshotNotTaken` when the host never answers the snapshot within `hydrateTimeout`, as well as when the offer fails.
