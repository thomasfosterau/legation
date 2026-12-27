# clients/kotlin — legation-kotlin (prototype)

A Gradle build, not a pnpm package, so it lives outside `packages/`, whose every directory the scripts treat as an npm package: nothing in the JavaScript toolchain (`vp`, fallow, changesets) sees it. Read [docs/native-clients.md](../../docs/native-clients.md) first.

- The wire types in `Protocol.kt` and `Subset.kt` mirror `packages/effect/src/Protocol.ts`, `Subset.ts` and `Predicate.ts`; change them together, and keep the local predicate evaluation and order identical to `Predicate.evaluate` and `Subset.comparator`.
- Mutator bodies re-run on every rebase: deterministic and idempotent.
- A string from the server is cleaned before it is parsed (`WireText.kt`): half a surrogate pair becomes U+FFFD and nesting is bounded, so one row can't stop a client's sync.
- `./gradlew build` runs the unit tests; `LEGATION_SYNC_URL` adds the live test against `examples/native-server`.
