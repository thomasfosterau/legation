# Publishing

Releases use [Changesets](https://github.com/changesets/changesets) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC); there is no `NPM_TOKEN`.

## Flow

1. Add a changeset with your change (`pnpm changeset`; see [CONTRIBUTING.md](CONTRIBUTING.md#changesets)).
2. On merge to `trunk`, the [Release](../.github/workflows/release.yml) workflow opens or updates the **"chore: version packages"** PR, which applies the bumps and changelogs.
3. Merging it runs `vp run release` on that commit: the build, then `vp run pack:check` (each package packed with `pnpm pack`, which rewrites `workspace:` and `catalog:` specifiers, and its tarball checked), then `vp pm publish -r --access public --no-git-checks -- --ignore-scripts`. pnpm publishes every public package whose version isn't on npm yet, in dependency order, under OIDC, attaching provenance by itself; re-runs skip what is already published. Last, `changeset git-tag` tags each version not yet tagged and reports those tags to the Changesets action, which pushes them and creates the GitHub releases. A failed publish stops before tagging.

The checked tarballs are packed from the same commit as the published ones, not the same files: `pnpm publish` packs again. Both packs come from one checkout, build and lockfile in one job.

`vp run release:dry-run` builds, checks and lists what `vp pm publish` would publish, without publishing or tagging.

## One-time setup

1. **Settings → Actions → General**: allow GitHub Actions to create pull requests.
2. For each package not yet on npm, follow **First publish / new package** below.
3. **Trusted publisher** on npmjs.com for each package: GitHub Actions, repository `thomasfosterau/legation`, workflow `release.yml`, environment `release`.
4. **Protect the `release` environment** (`trunk` only; no required reviewers) and `trunk` (PRs and passing CI required).

Step 4 and the rest of the repository's GitHub settings are declared in [`stacks/github.ts`](../stacks/github.ts): `vp run github:plan` shows drift and `vp run github:deploy` applies it (owner-run; it needs an admin-scoped `GITHUB_TOKEN` and the Cloudflare credentials of Alchemy's state store).

## First publish / new package

npm can attach a Trusted Publisher only to a package that already exists. Check out the Version Packages PR head and confirm which package versions are absent from npm. Use the repository-pinned pnpm through `vp` for installation, building and packing; use the npm CLI only for login, tarball publication and logout. Publish **only the unpublished package(s)**. Do not use the release task for this manual step: it can publish other unpublished packages and create local tags.

```sh
vp install --frozen-lockfile
vp run build
PACK_DIR="$PWD/.first-publish"
mkdir -p "$PACK_DIR"
(cd <package-directory> && vp pm pack --pack-destination "$PACK_DIR")
npm login
npm publish "$PACK_DIR/<tarball>" --access public
npm logout
```

Run from the repository root. Replace `<package-directory>` with only the unpublished package's directory (`.` for a root package) and `<tarball>` with the filename printed by `vp pm pack`. Repeat only the pack, login, publish and logout steps for each additional unpublished package; never republish a version already on npm.

Do not push local tags, including with `git push origin --tags`. After the Version Packages PR merges, the release workflow skips versions already on npm and creates the tags and GitHub releases.

After the first publish creates the npm package, configure its Trusted Publisher on npmjs.com for GitHub Actions: repository `thomasfosterau/legation`, workflow `release.yml`, environment `release`. Under **Allowed actions**, enable **Allow `npm publish` / Direct publishing**. npm defaults new Trusted Publishers to staged publishing only; without this setting, the release workflow fails with `403 OIDC permission denied for this action`. Configure the Trusted Publisher within 2 days of running the release workflow so it does not expire; a new unused binding expires after 2 days.
