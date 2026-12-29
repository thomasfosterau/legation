# AGENTS.md

Read [README.md](README.md) and [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) first. Before changing an area, read [CONTEXT.md](CONTEXT.md) (the glossary), the [ADRs](docs/adr/) for it and the package's own `AGENTS.md`.

## Process

- Agents may open PRs in this repository. Out-of-scope work you spot becomes an issue; then move on.
- Use the GitHub MCP tools or `gh` as available, and write only to `thomasfosterau/legation`.
- The vendored skills in `.claude/skills/` (mirrored under `.agents/skills/`) read this repository's conventions from [docs/agents/](docs/agents/).
- Use Effect idioms and Effect's own modules; where existing code doesn't, file an issue unless the fix is trivial.
- If a gate can't run here (Chromium, PostgreSQL, network), say which in the PR body; never imply it ran.

## Pitfalls

- **Package boundaries are by dependency.** Code that needs only `effect` (and effect-ext's `Query` and `Dataflow`, ADR-0044) goes in `packages/effect`, which imports no runtime (`node:*`, DOM) so it runs everywhere; anything needing another library or a framework is its own package. `.fallowrc.json` enforces the graph.
- **`.` vs `./internal`.** Engine seams (`ClientEngine`, `Subset`, `SyncServer`, `Cvr`, …) are not on the root entry, so docs and examples must import them from `@thomasfosterau/legation/internal`.
- **`effect` is a peer, never a dependency**: two copies break `Context` identity. Never edit a version in a `package.json`.
- **`dist/` is the product**: the example apps and the browser test consume it, while tests and `vp run check` resolve the packages to `src/`.
- **Publish only through the Release workflow** (`vp run release`): it runs `pack:check` on the commit it publishes, and `npm publish` in a package directory would ship `workspace:` / `catalog:` specifiers verbatim. Release-path registry calls go through `vp pm` (`publish`, `view`), never `npm` / `pnpm` directly.
- **Wire and storage formats are protocol** (`Protocol.ts`, `MirrorProtocol.ts`, the `ClientStore` layout): changing one needs a migration and a changeset that says so.

## Git hooks

- **`VP_GIT_HOOKS=0` is the recommended way to skip Git hooks.** Use it only when a hook fails for a reason unrelated to the changes being made or committed, such as a sandbox or tooling failure. If a hook fails because of those changes, fix the changes and rerun the hook instead of skipping it.

## Tests

Follow the shared [testing policy](https://github.com/thomasfosterau/create/blob/trunk/docs/testing.md): lints and type checks first; unit tests only for what they can't check, and never trivial; integration tests with mocked collaborators before end-to-end tests. Say in the PR which level a new test belongs to.

## Pull requests

- **Write the PR body with the `pr` skill** from Matt Pocock's skills (`mattpocock-skills:pr`), filling in the repository's pull request template where there is one.
- **Size PRs by judgment, not rules.** Fewer PRs are better: each one costs a CI run and can conflict with others, so don't slice a change into many small PRs. But don't hold back work that's ready to merge while a small remaining piece is finished: open it, and follow up. Keep each PR reviewable. An issue or a thread can take one PR or several, and one PR can cover several issues; do what makes sense.
- **Resolve merge conflicts before you hand a PR over.** Rebase onto `origin/trunk` and push; a PR that conflicts with `trunk` isn't finished.
- **Mark the PR ready for review before CI runs.** As soon as the initial implementation is pushed, undraft the PR — do not wait for CI to finish, for reviews, or for the owner to do it.
- **Watch the PR through to merge.** Monitor CI runs and review activity without being prompted. Fix CI failures, resolve merge conflicts, and address review findings yourself. The task is not done until the PR is merged or explicitly closed; do not stop at "opened a draft and waited."
- **Identify yourself as an agent.** End every PR body and issue you open with a footer line: `— Opened by <agent name> (AI agent)`.

## Fallow

- `vp install` links the `fallow` skill into `.claude/skills/fallow` and `.agents/skills/fallow` from the installed package (approved in `pnpm-workspace.yaml` `permissions`); the repository's own rules (the pre-commit `fallow:audit` gate, the boundaries in `.fallowrc.json`) are in [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md).
