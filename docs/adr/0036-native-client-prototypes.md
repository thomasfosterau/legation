# ADR-0036: Native client prototypes against the stock carriers

Date: 2026-12-04
Status: Proposed. Revisits the withdrawals of [ADR-0012](0012-swift-native-client-port.md) (Swift) and [ADR-0013](0013-kotlin-native-client-port.md) (Kotlin), which kept the project web-only.

> **Amended 2026-12-23.** The Swift and Kotlin clients and their example apps moved off `trunk` to the `feat/swift-client` and `feat/kotlin-client` branches. The .NET client, `examples/native-server` and docs/native-clients.md stay on `trunk`.

## Context

The owner asked (2026-12-04) for Swift(UI), Kotlin (Compose) and C# (Windows) clients that work like the browser client, to test whether legation can go cross-platform. ADR-0012 and ADR-0013 shipped native ports of the client engine in June and withdrew them five days later to keep the project web-only. Since then the server side has settled on `effect/rpc` carriers (ADR-0007) and the wire is unchanged in shape (ADR-0008), so a native client can talk to any app's stock carrier without a server-side adapter.

## Decision

- Each native client is a **prototype** of the client's correctness path only: a persisted replica and cookie, a journal, mutators with an optimistic body in the client's language replayed on every pull (rebase), push/pull over the stock NDJSON carrier, pokes as a wake-up hint, and local subset evaluation with `Predicate.evaluate`'s and `Subset.comparator`'s semantics. Mirrors, the façade, edges and named subscriptions are out of scope.
- The clients live outside the pnpm workspace under `clients/<platform>` (`clients/kotlin`, `clients/dotnet`, `clients/swift`), with their example apps under `examples/`. The repository scripts treat every directory of `packages/` as an npm package, so a Gradle or Swift build cannot sit there.
- They share one server, `examples/native-server`, and one description of the wire, [docs/native-clients.md](../native-clients.md), captured from that server. A change to `Protocol.ts`, `Predicate.ts`'s evaluation or `Subset.ts`'s order updates that page.
- Nothing is published, versioned or gated by CI beyond each client's own build.

## Consequences

- Each mutator exists twice, in TypeScript on the server and in each client's language; nothing checks they agree. `SpecExport` (ADR-0017) can describe the args but not the bodies.
- The prototypes found that one invalid mutation (args the server's schema refuses, an unknown mutator, an id gap) fails the whole push, so a journal can block behind it; the browser client has the same exposure.
- Whether to keep, promote or withdraw the ports again is the owner's call once the prototypes have been tried; this record is accepted or withdrawn then.
