# clients/swift — Legation for Swift (prototype)

Read the root [AGENTS.md](../../AGENTS.md) first; this file carries only what is specific to this package.

## Boundary

- A SwiftPM package outside the pnpm workspace (ADR-0036: native clients live under `clients/`, since the scripts treat every `packages/` directory as an npm package): no `package.json`, no Changesets, not in `vp run ci`. Build and test with `swift build` / `swift test` here.
- Foundation only, plus Observation for `LiveQuery`. A store or transport needing another library goes in its own target.
- It is a client. The server, backend contract and CVRs stay TypeScript.

## Invariants

- **The wire is the TypeScript schemas'.** `Protocol.swift` and `Rpc.swift` mirror `packages/effect/src/Protocol.ts`, `Subset.ts`, `Predicate.ts` and the `effect/rpc` NDJSON framing field for field; `WireTests` pins lines captured from the stock carriers. A protocol change there is a change here.
- **Evaluation and order match the server's** (ADR-0026, ADR-0028): three-valued predicates, code-point text order, NULLs last ascending, the row-id tie-break. `EvaluationTests` mirrors the TypeScript cases.
- **Mutator bodies are idempotent**: they re-run on every rebase.
- **The replica file layout** (`ReplicaSnapshot`, `format`) is this port's own; bump `format` when it changes, and keep reading the older ones.
- **Rows, collections and client ids are compared by code point**, never with `==` on `String`, which holds canonically equivalent text equal: use `isExactly`, `ExactText` and `ReplicaRows`.
- **A string from the server is cleaned before it is decoded** (`WireText.swift`): half a surrogate pair becomes U+FFFD and nesting is bounded, so one row can't stop a client's sync.
