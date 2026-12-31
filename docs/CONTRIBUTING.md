# Contributing

## Workflow

The main branch is `trunk`. Branch off `trunk`, open a pull request into `trunk`, and squash-merge with a conventional prefix (`feat:`, `fix:`, `docs:`, `chore:`).

- **Open a draft PR early**, so others can see the work is taken.
- **Rebase, don't merge**: rebase onto `origin/trunk`; never merge `trunk` into your branch (GitHub's Update-branch button merges).
- **File issues** for bugs or improvements outside your change instead of fixing them in passing or leaving a TODO. Keep issue bodies evergreen: edit the body as the problem and the chosen solution become clear.
- **Dependabot** keeps dependencies current (see [Dependencies](#dependencies)).

## Toolchain

[Vite+](https://viteplus.dev) (`vp`) manages Node and pnpm; use it rather than calling them directly (`vp exec <bin>`, not `npx`). `vp install` installs dependencies, the git hooks and the Effect-patched `tsc` / `oxlint` (`prepare`). The pre-commit hook runs `vp staged` (format with fixes, then lint) and `vp run fallow:audit`.

| Command                                | What it does                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `vp check`                             | Format and type-aware lint                                                                                                                 |
| `vp run build`                         | Every package's `dist/` (`vp pack`)                                                                                                        |
| `vp run pack:check`                    | Packs each publishable package as `vp pm publish` does and checks the tarball (specifiers, ranges, publint, attw); the release runs it too |
| `vp run bundle:budgets`                | Checks what each entry costs an app, and that it tree-shakes, against `bundle-budgets.json`; `-- --write` resets the budgets               |
| `vp run check`                         | The type gate: packages and tests in one Effect-patched `tsc` program                                                                      |
| `vp run check:svelte`                  | `svelte-check` over the Svelte package's test fixtures                                                                                     |
| `vp run check:examples`                | Each example app's own `tsc` / `svelte-check`, against `dist/`                                                                             |
| `vp run lint:svelte`                   | ESLint with eslint-plugin-svelte's recommended rules over every Svelte component                                                           |
| `vp run test` / `vp run test:coverage` | Every Vitest project (builds first); with the coverage map                                                                                 |
| `vp test run packages/<name>`          | One package's tests, no build needed                                                                                                       |
| `vp run ci`                            | Everything CI runs, in order                                                                                                               |
| `vp run bench`                         | Benchmarks (not a gate)                                                                                                                    |
| `vp run github:plan` / `github:deploy` | The repository's GitHub settings (`stacks/github.ts`); owner-run, with an admin `GITHUB_TOKEN` and Alchemy's state-store credentials       |

Two suites need more than Node: the commerce façade's browser test needs Chromium (`vp run ci:chromium`; it fails rather than skips without it), and the PostgreSQL overlap test needs `DATABASE_URL` pointing at a throwaway database (it skips locally without one, and fails in CI).

[Fallow](https://docs.fallow.tools) checks module boundaries (`.fallowrc.json`), dead code, complexity and duplication. `vp run fallow:audit` (run by the pre-commit hook, after `test:coverage`, whose map it reads) audits your change against `origin/trunk`. Its findings are guidance, not dogma; it is also the last step of `vp run ci`.

## Coding guidelines

- **Effect.** Use Effect v4 idioms throughout and prefer Effect's own modules (`Option`, `Array`, `Match`, `Schema`, `Stream`, …) to hand-rolled equivalents; convert existing code where practical. Exceptions: Svelte component code, non-Effect third-party APIs (adapt them at the edge), and hot paths where a measurement shows plain code is needed. Read the installed package rather than guessing an API (`node_modules/effect/` ships `AGENTS.md`, `ai-docs/`, typings and source); HTTP is `effect/http/*`, RPC `effect/rpc`. Services are `Context.Service`s with a `layer` and an in-memory implementation; errors are `Schema.TaggedError`s (the lint forbids `Data.TaggedError`), each with a `brand`. A reusable effectful function is `Effect.fn("<package>/<Module>.<op>")(function* …)` (`legation/ClientEngine.pushClaimed`, `legation-jsonapi/JsonApiBackend.getRows`) when it is an operation worth a span, and `Effect.fnUntraced` when it runs per row, per poke or per change, never an arrow returning `Effect.gen`; an exported one keeps its signature as the `const`'s type, so the `.d.ts` names its types. Use the vocabulary in [CONTEXT.md](../CONTEXT.md), and say so when a change contradicts an [ADR](adr/).
- **Svelte.** In the Svelte packages and the example apps, prefer `$derived` (writable where the component edits it), event handlers, function bindings and `onMount` to `$effect`, and `$bindable` to a value prop paired with a change callback. ESLint runs eslint-plugin-svelte's `recommended` preset across each component, including its template (`vp run lint:svelte`).
- **Failures.** A failure a caller can act on is typed: `return yield* new X(…)` in an effect, a `Result` from a pure function. `throw` only while building declarations (registries, handlers) before anything runs, or as the documented throwing twin of a `Result` (`Query.plan` over `Query.planResult`). `Effect.orDie` only where the failure is impossible or a documented defect, with a comment saying which. A fiber forked into a scope nobody joins reports how it stopped (`packages/effect/src/internal/Background.ts`: the cause logged at `Error` and passed to `Effect.withErrorReporting`). Adapt a throwing or promise API once, at the edge, with `Effect.try` / `Effect.tryPromise({ try, catch })` or `Result.try`.
- **Tree shaking.** An app that uses one export must not ship the rest: `vp pack` writes one file per module (`unbundle`), so `export * as X` stays a namespace a bundler can take apart, and `scripts/pure-calls.ts` marks every call a module makes while loading as pure. So a call made for its effect is a statement of its own, never the value of a `const`.
- **Imports.** Effect modules as namespaces from their submodule (`import * as Effect from "effect/Effect"`), under their own names, `Array` and `Record` included; reach the native globals through `globalThis`. Relative imports carry `.js`.
- **Exports** follow Effect's layout: each package's `src/index.ts` re-exports its modules as PascalCase namespaces (`export * as Node from "./Node.js"`), and every module re-exported that way also gets its own PascalCase subpath, named after the namespace (`./Node`), in `package.json` `exports`, the package's `vp pack` entries, the root `vite.config.ts` alias, `tsconfig.check.json` `paths` and `.fallowrc.json` `entry`. App-facing names go on `@thomasfosterau/legation`, engine seams on `/internal`; a seam never gets a subpath of its own (ADR-0022).
- **Lint.** Fix findings in code. A rule is relaxed only in `vite.config.ts`, with its reason; the `warn` allowances there are debt, and a new site is a defect.
- **Comments.** A file-level comment only for real context, under 50 words. Doc comments where they help someone reading IntelliSense, adding to the signature; every exported item starts with a one-sentence summary. Inline comments only for what the code can't say (workarounds, performance, non-obvious decisions). Don't reference issues, PRs or CI runs; stable links to external docs are fine.
- **Tests** follow the shared [testing policy](https://github.com/thomasfosterau/create/blob/trunk/docs/testing.md): they check logic (edge cases, regressions, behaviour). Don't test what the type system or a lint enforces. Use `@effect/vitest` (`it.effect`, `it.live` for real time or I/O, `it.layer`) or `vite-plus/test`, never `vitest`; assertions go inside the effect.

## Before pushing

Run `vp run ci`, which runs, in order and stopping at the first failure: `vp check`, `lint:svelte`, `build`, `pack:check`, `bundle:budgets`, `check`, `check:svelte`, `check:examples`, `ci:chromium`, `test:coverage`, `pnpm audit --audit-level high` and `fallow audit`. Say in the PR body which gates couldn't run.

CI ([ci.yml](../.github/workflows/ci.yml)) runs `vp run ci` on Node `lts`, and `vp run ci:node` (the build, the Chromium suite and the coverage run) on `latest`, with a PostgreSQL service, holding no secrets; the dev container builds only when its inputs change. Workflows pin each action to a full commit SHA with its version in a comment (`uses: actions/checkout@<sha> # v7.0.1`); Dependabot updates both. `uvx zizmor --offline .github` audits the workflows.

## Changesets

Every change to a published package's behaviour, or to doc comments that reach its `.d.ts`, needs a changeset (`pnpm changeset`) naming each package it touches. Docs-, CI- and tooling-only changes need none, and neither does a private package. Never version or publish by hand: the Release workflow opens the "chore: version packages" PR ([PUBLISHING.md](PUBLISHING.md)).

All packages version together: `.changeset/config.json` puts every `@thomasfosterau/*` package in one `fixed` group, so each release gives them all the same version. A package marked `private` is left out until it is made public, then joins at the group's version.

## Dependencies

Dependabot ([dependabot.yml](../.github/dependabot.yml)) opens `@thomasfosterau/*` updates daily and every other update weekly, on Wednesday morning Melbourne time: the named runtime sets (`effect` and the like) each in one PR, and every other development dependency in the single `toolchain` group. Security updates skip the schedule and open as soon as an advisory lands, one PR each. Vite+ selects Node.js from `.node-version` and pnpm from `packageManager`; pnpm's own switching is off (`runtimeOnFail` / `pmOnFail`), so one version of each is installed and used. `packageManager` also pins pnpm with the SHA-512 of its `pnpm` npm tarball, and Vite+ fails on a mismatch. From pnpm 12 the executable is in the `@pnpm/exe.*` platform package, which the pin does not cover: Vite+ checks that against the registry's `dist.integrity`. After changing the version, print the new pin with `vp pm view pnpm@<v> dist.integrity | cut -d- -f2 | base64 -d | od -An -v -tx1 | tr -d ' \n'` and write it as `pnpm@<v>+sha512.<hex>`.

Every direct external dependency's version is in the `pnpm-workspace.yaml` catalog, so Dependabot tracks nothing else; a transitive pin lives in `overrides` as a literal version. package.json files use `catalog:`, `catalog:<name>` or `workspace:`. After editing the catalog, run `vp install` and commit `pnpm-lock.yaml`.

Dependabot groups the sets that must move together. It can't make the moves below: make them in a PR from a new branch started from its PR's head (never push to a `dependabot/*` branch, which stops it rebasing), and it closes its own PR once yours merges:

- **Toolchain** (`vite-plus`): run `vp dlx --package=vite-plus@<v> vp migrate --no-interactive` to re-pin `vite` and `vitest`, then drop the `minimumReleaseAgeExclude` entries it adds, and move the devcontainer image tag. `typescript` / `@typescript/native` move only with an `@effect/tsgo` that supports them (see its catalog comment).
- **Effect**: move the literal `@effect/*` pins in `overrides` (transitive only, so not in the catalog) to the new version.
- **Alchemy**: move `catalogs.alchemy-peers` with it, with a `minor` changeset.

**Effect floors.** The catalog's `effect` is the dev pin; the published floors are `catalogs.peers` (`^4.2.0`, for `effect/ui`) and the named `catalogs.*-peers`, raised only when a package's own dependency requires it (named in the catalog comment), with a `minor` changeset. CI doesn't test the floors before 1.0. To check one by hand: `node scripts/effect-floor.mjs point <catalog> && pnpm install --no-frozen-lockfile && FLOOR=<core|alchemy-cloudflare|auth|jsonapi> vp run ci:floor`, then restore `pnpm-workspace.yaml` and `pnpm-lock.yaml`.

## Adding a package

A new package adds a row to the README's package table, an `AGENTS.md` (boundary and invariants) with a one-line `CLAUDE.md` (`@AGENTS.md`), a `vite.config.ts` (`packageConfig` from `vite.package.ts`), a `.fallowrc.json` entry, zone and rule, an alias in the root `vite.config.ts` and a `paths` entry in `tsconfig.check.json`, and its name in the root `vite.config.ts` `packages` list.
