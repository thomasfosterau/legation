/**
 * Root workspace config. Owns the repo-wide format/lint/staged passes (read
 * statically by `vp fmt` / `vp lint` / `vp staged`), the root tasks (`build`,
 * `check`, `check:svelte`, `check:examples`, `lint:svelte`, `pack:check`, `test`,
 * `test:coverage`, `bench`)
 * and the one Vitest run that covers every package and the example apps.
 * Each package's own `build` (`vp pack`) is defined once in `vite.package.ts`
 * and instantiated by its `packages/<name>/vite.config.ts`; a new package adds
 * itself to the `packages` list below.
 */
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { recommended } from "@effect/tsgo/oxlint-presets";
import effect from "@enfect/oxlint";
import { defineConfig } from "vite-plus";

/** The published packages, by directory; each has a `build` task. */
const packages = [
  "effect",
  "alchemy-cloudflare",
  "auth",
  "browser",
  "devtools",
  "devtools-node",
  "domain",
  "jsonapi",
  "svelte",
] as const;

/** Every package's `build`, named explicitly: the root has no package deps. */
const buildAll = packages.map((name) =>
  name === "effect" ? "@thomasfosterau/legation#build" : `@thomasfosterau/legation-${name}#build`
);

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Tests import the packages by name, exactly as a consumer would, and resolve
 * that name to `src/` rather than the built `dist/` that `exports` points at,
 * so a unit run never needs a build first. (The commerce façade's browser test
 * builds the example app, which resolves through `dist/`; hence the `build`
 * edge on the test tasks.)
 */
const alias = {
  "@thomasfosterau/legation/internal": source("packages/effect/src/internal.ts"),
  "@thomasfosterau/legation/sql": source("packages/effect/src/sql/index.ts"),
  "@thomasfosterau/legation/testing": source("packages/effect/src/testing/index.ts"),
  "@thomasfosterau/legation/Node": source("packages/effect/src/Node.ts"),
  "@thomasfosterau/legation/Edge": source("packages/effect/src/Edge.ts"),
  "@thomasfosterau/legation/Collection": source("packages/effect/src/Collection.ts"),
  "@thomasfosterau/legation/Query": source("packages/effect/src/Query.ts"),
  "@thomasfosterau/legation/Reads": source("packages/effect/src/Reads.ts"),
  "@thomasfosterau/legation/Live": source("packages/effect/src/Live.ts"),
  "@thomasfosterau/legation/Aggregate": source("packages/effect/src/Aggregate.ts"),
  "@thomasfosterau/legation/Mutation": source("packages/effect/src/Mutator.ts"),
  "@thomasfosterau/legation/Attachment": source("packages/effect/src/Attachment.ts"),
  "@thomasfosterau/legation/CrudMutation": source("packages/effect/src/CrudMutation.ts"),
  "@thomasfosterau/legation/StreamQuery": source("packages/effect/src/StreamQuery.ts"),
  "@thomasfosterau/legation/MutationCommand": source("packages/effect/src/MutationCommand.ts"),
  "@thomasfosterau/legation/Client": source("packages/effect/src/Client.ts"),
  "@thomasfosterau/legation/ClientStore": source("packages/effect/src/ClientStore.ts"),
  "@thomasfosterau/legation/Accounts": source("packages/effect/src/Accounts.ts"),
  "@thomasfosterau/legation/Unlock": source("packages/effect/src/Unlock.ts"),
  "@thomasfosterau/legation/Identity": source("packages/effect/src/Identity.ts"),
  "@thomasfosterau/legation/Transport": source("packages/effect/src/Transport.ts"),
  "@thomasfosterau/legation/Presence": source("packages/effect/src/Presence.ts"),
  "@thomasfosterau/legation/Hydration": source("packages/effect/src/Hydration.ts"),
  "@thomasfosterau/legation/ReplicaReactivity": source("packages/effect/src/ReplicaReactivity.ts"),
  "@thomasfosterau/legation/Problems": source("packages/effect/src/Problems.ts"),
  "@thomasfosterau/legation/ActivityLog": source("packages/effect/src/ActivityLog.ts"),
  "@thomasfosterau/legation/Server": source("packages/effect/src/Server.ts"),
  "@thomasfosterau/legation/Backend": source("packages/effect/src/Backend.ts"),
  "@thomasfosterau/legation/MemoryBackend": source("packages/effect/src/MemoryBackend.ts"),
  "@thomasfosterau/legation/Authorization": source("packages/effect/src/Authorization.ts"),
  "@thomasfosterau/legation/FilterPolicy": source("packages/effect/src/FilterPolicy.ts"),
  "@thomasfosterau/legation/Predicate": source("packages/effect/src/Predicate.ts"),
  "@thomasfosterau/legation": source("packages/effect/src/index.ts"),
  "@thomasfosterau/legation-browser/http-cache": source("packages/browser/src/http-cache.ts"),
  "@thomasfosterau/legation-browser/IndexedDbClientStore": source(
    "packages/browser/src/IndexedDbClientStore.ts"
  ),
  "@thomasfosterau/legation-browser/BroadcastMirrorChannel": source(
    "packages/browser/src/BroadcastMirrorChannel.ts"
  ),
  "@thomasfosterau/legation-browser/ServiceWorkerHost": source(
    "packages/browser/src/ServiceWorkerHost.ts"
  ),
  "@thomasfosterau/legation-browser/ElectedHost": source("packages/browser/src/ElectedHost.ts"),
  "@thomasfosterau/legation-browser/Passkey": source("packages/browser/src/Passkey.ts"),
  "@thomasfosterau/legation-browser/TabAccounts": source("packages/browser/src/TabAccounts.ts"),
  "@thomasfosterau/legation-browser/CacheApiHttpCache": source(
    "packages/browser/src/CacheApiHttpCache.ts"
  ),
  "@thomasfosterau/legation-browser/HttpCacheInvalidation": source(
    "packages/browser/src/HttpCacheInvalidation.ts"
  ),
  "@thomasfosterau/legation-browser/BrowserConnectivity": source(
    "packages/browser/src/BrowserConnectivity.ts"
  ),
  "@thomasfosterau/legation-browser/BackgroundSync": source(
    "packages/browser/src/BackgroundSync.ts"
  ),
  "@thomasfosterau/legation-browser/PushPoke": source("packages/browser/src/PushPoke.ts"),
  "@thomasfosterau/legation-browser/OpfsSqliteClientStore": source(
    "packages/browser/src/OpfsSqliteClientStore.ts"
  ),
  "@thomasfosterau/legation-browser/OpfsSqliteWorker": source(
    "packages/browser/src/OpfsSqliteWorker.ts"
  ),
  "@thomasfosterau/legation-browser": source("packages/browser/src/index.ts"),
  "@thomasfosterau/legation-alchemy-cloudflare/BindingTransport": source(
    "packages/alchemy-cloudflare/src/BindingTransport.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/D1Executor": source(
    "packages/alchemy-cloudflare/src/D1Executor.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/DurableCvrStore": source(
    "packages/alchemy-cloudflare/src/DurableCvrStore.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/DurableFanoutBroker": source(
    "packages/alchemy-cloudflare/src/DurableFanoutBroker.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/EdgeInvalidation": source(
    "packages/alchemy-cloudflare/src/EdgeInvalidation.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/Attachments": source(
    "packages/alchemy-cloudflare/src/Attachments.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/KvStore": source(
    "packages/alchemy-cloudflare/src/KvStore.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/FanoutShard": source(
    "packages/alchemy-cloudflare/src/FanoutShard.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/Room": source(
    "packages/alchemy-cloudflare/src/Room.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/RoomProtocol": source(
    "packages/alchemy-cloudflare/src/RoomProtocol.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/RoomTransport": source(
    "packages/alchemy-cloudflare/src/RoomTransport.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare/Worker": source(
    "packages/alchemy-cloudflare/src/Worker.ts"
  ),
  "@thomasfosterau/legation-alchemy-cloudflare": source("packages/alchemy-cloudflare/src/index.ts"),
  "@thomasfosterau/legation-auth/client": source("packages/auth/src/client.ts"),
  "@thomasfosterau/legation-auth/Principal": source("packages/auth/src/Principal.ts"),
  "@thomasfosterau/legation-auth/ReadScopes": source("packages/auth/src/ReadScopes.ts"),
  "@thomasfosterau/legation-auth/Resolver": source("packages/auth/src/Resolver.ts"),
  "@thomasfosterau/legation-auth": source("packages/auth/src/index.ts"),
  "@thomasfosterau/legation-domain/Collections": source("packages/domain/src/Collections.ts"),
  "@thomasfosterau/legation-domain/Commands": source("packages/domain/src/Commands.ts"),
  "@thomasfosterau/legation-domain/Reads": source("packages/domain/src/Reads.ts"),
  "@thomasfosterau/legation-domain": source("packages/domain/src/index.ts"),
  "@thomasfosterau/legation-jsonapi/JsonApiSchema": source("packages/jsonapi/src/schema.ts"),
  "@thomasfosterau/legation-jsonapi/CollectionLoader": source(
    "packages/jsonapi/src/CollectionLoader.ts"
  ),
  "@thomasfosterau/legation-jsonapi/Convention": source("packages/jsonapi/src/Convention.ts"),
  "@thomasfosterau/legation-jsonapi/Derive": source("packages/jsonapi/src/Derive.ts"),
  "@thomasfosterau/legation-jsonapi/DocumentWriter": source(
    "packages/jsonapi/src/DocumentWriter.ts"
  ),
  "@thomasfosterau/legation-jsonapi/JsonApiBackend": source(
    "packages/jsonapi/src/JsonApiBackend.ts"
  ),
  "@thomasfosterau/legation-jsonapi/JsonApiFacade": source("packages/jsonapi/src/JsonApiFacade.ts"),
  "@thomasfosterau/legation-jsonapi/FacadeWrites": source("packages/jsonapi/src/FacadeWrites.ts"),
  "@thomasfosterau/legation-jsonapi/JsonApiQuery": source("packages/jsonapi/src/JsonApiQuery.ts"),
  "@thomasfosterau/legation-jsonapi/JsonApiSync": source("packages/jsonapi/src/JsonApiSync.ts"),
  "@thomasfosterau/legation-jsonapi/MutationStatus": source(
    "packages/jsonapi/src/MutationStatus.ts"
  ),
  "@thomasfosterau/legation-jsonapi/Ledger": source("packages/jsonapi/src/Ledger.ts"),
  "@thomasfosterau/legation-jsonapi/NodeBridge": source("packages/jsonapi/src/NodeBridge.ts"),
  "@thomasfosterau/legation-jsonapi/Relationships": source("packages/jsonapi/src/Relationships.ts"),
  "@thomasfosterau/legation-jsonapi/ReplicaDocuments": source(
    "packages/jsonapi/src/ReplicaDocuments.ts"
  ),
  "@thomasfosterau/legation-jsonapi/RestHandlers": source("packages/jsonapi/src/RestHandlers.ts"),
  "@thomasfosterau/legation-jsonapi": source("packages/jsonapi/src/index.ts"),
  "@thomasfosterau/legation-svelte/kit": source("packages/svelte/src/kit/index.ts"),
  "@thomasfosterau/legation-svelte": source("packages/svelte/src/index.svelte.ts"),
  "@thomasfosterau/legation-devtools/Sessions": source("packages/devtools/src/Sessions.ts"),
  "@thomasfosterau/legation-devtools/Agent": source("packages/devtools/src/Agent.ts"),
  "@thomasfosterau/legation-devtools/internal": source("packages/devtools/src/internal.ts"),
  "@thomasfosterau/legation-devtools/Overlay": source("packages/devtools/src/Overlay.ts"),
  "@thomasfosterau/legation-devtools": source("packages/devtools/src/index.ts"),
  "@thomasfosterau/legation-devtools-node/DevtoolsServer": source(
    "packages/devtools-node/src/DevtoolsServer.ts"
  ),
  "@thomasfosterau/legation-devtools-node/DevtoolsVite": source(
    "packages/devtools-node/src/DevtoolsVite.ts"
  ),
  "@thomasfosterau/legation-devtools-node": source("packages/devtools-node/src/index.ts"),
};

/**
 * Input fingerprint for the cached root tasks: auto tracking minus
 * node_modules bookkeeping churn, with the lockfile back explicitly.
 */
const cacheInputs = [{ auto: true }, "!node_modules/**", "!coverage/**", "pnpm-lock.yaml"];

export default defineConfig({
  // Format with fixes, lint without, so a type-aware autofix never lands
  // unverified. Oxfmt can't format `.svelte`.
  staged: {
    "*.{js,mjs,ts,json,md,yml,yaml}": [
      "vp check --fix --no-lint",
      "vp check --no-fmt --no-error-on-unmatched-pattern",
    ],
    "*.svelte": [
      "vp lint --no-error-on-unmatched-pattern",
      "eslint --no-error-on-unmatched-pattern",
    ],
  },
  fmt: {
    printWidth: 100,
    trailingComma: "es5",
    ignorePatterns: [
      "**/dist/**",
      "coverage/**",
      "examples/**",
      ".claude/skills/**",
      ".agents/skills/**",
      ".changeset/*.md",
      "**/CHANGELOG.md",
      "pnpm-lock.yaml",
    ],
  },
  lint: {
    ignorePatterns: [
      "**/dist/**",
      "coverage/**",
      "**/node_modules/**",
      ".changeset/**",
      // The example apps are demo code type-checked by their own
      // svelte-check (`vp run check:examples`); the library's stricter Effect
      // preset does not apply to them (`lint:examples`).
      "examples/**",
    ],
    extends: [recommended, effect.configs.recommended],
    categories: {
      correctness: "error",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      // `Subset.make`, `Mutator.make`, `Collection.make` and the rest build
      // declarations and values, and the engine's parts are assembled by the
      // constructor of the service that owns them; the rule matches the `make`
      // name alone.
      "effect/no-service-constructor-imports": "off",
      "eslint/no-underscore-dangle": ["warn", { allow: ["_tag"] }],
      "typescript/no-explicit-any": "off",
      "vite-plus/prefer-vite-plus-imports": "error",
      // Every `postMessage` here is a `BroadcastChannel` / `MessagePort` /
      // worker post, none of which takes a `targetOrigin` (that argument
      // exists only on `Window.postMessage`, which nothing here calls).
      "unicorn/require-post-message-target-origin": "off",

      // ---- Effect preset: rules this workspace's conventions cut across ----
      "effect/prefer-effect-fn": "error",
      "effect/no-unknown-returns": "error",
      "effect/no-runtime-typeof": "error",

      // ---- Type-aware rules (tsrs) ------------------------------------------
      // Effect 4 marks much of its HTTP surface `@stability unstable`.
      "effecttsgo/unstable-api-usage": "off",
      // `unknown` in an error channel; the public options that need it are scoped off below.
      "effecttsgo/any-unknown-in-error-context": "error",
      // The public API spells `unknown | undefined` / `unknown | null` on
      // purpose: TypeScript collapses the union, but the reader learns the
      // value may be absent. The rule fires on exactly that spelling.
      "typescript/no-redundant-type-constituents": "off",

      // ---- At `error` while their category is still at `warn` -------------
      // Promoted from `warn` once their last sites were fixed (#993).
      "typescript/no-unnecessary-type-conversion": "error",
      "typescript/no-base-to-string": "error",
      "effecttsgo/flat-map-map-to-zip-with": "error",
      "typescript/no-extraneous-class": "error",
      "typescript/no-generated-empty-object-type": "error",
      "unicorn/require-module-specifiers": "error",
      "typescript/no-misused-spread": "error",
      "unicorn/no-array-reverse": "error",
      "oxc/no-map-spread": "error",
      "effecttsgo/strict-effect-provide": "error",
      "unicorn/prefer-array-find": "error",
      "typescript/no-unnecessary-boolean-literal-compare": "error",
      "effecttsgo/unnecessary-fail-yieldable-error": "error",
      "effecttsgo/flat-map-identity-to-flatten": "error",
      "effecttsgo/error-payload-shadows-name": "error",
      "effecttsgo/multiple-catch-tag": "error",
      "effecttsgo/unsafe-effect-type-assertion": "error",
      "effecttsgo/unnecessary-pipe-chain": "error",
      "effecttsgo/prefer-unsafe-constructor": "error",
      "effecttsgo/provide-layer-succeed-to-provide-service": "error",
      "effecttsgo/prefer-succeed-some-or-none": "error",
      "effecttsgo/schema-number": "error",
      "typescript/no-unsafe-type-assertion": "error",
      "effecttsgo/return-effect-in-gen": "error",
      "effecttsgo/catch-to-or-else-succeed": "error",
      "effecttsgo/lazy-effect": "error",
      "effecttsgo/catch-to-ignore": "error",
      "effect/avoid-process-env": "error",
      "effecttsgo/run-effect-inside-effect": "error",
      "typescript/no-unnecessary-type-parameters": "error",
      "effecttsgo/redundant-or-die": "error",
      "effecttsgo/flat-map-conditional-to-filter-or-fail": "error",
      "effecttsgo/on-exit-failure-to-on-error": "error",
      "effecttsgo/effect-try-without-catch": "error",
      "effecttsgo/effect-succeed-with-undefined": "error",
      "unicorn/prefer-add-event-listener": "error",
      "eslint/no-shadow": "error",
      "effecttsgo/prefer-typed-schema-decoder": "error",
      "effecttsgo/unnecessary-effect-gen": "error",
      "typescript/no-unnecessary-type-arguments": "error",
      "typescript/no-unnecessary-type-assertion": "error",
      "typescript/consistent-return": "error",
      "unicorn/consistent-function-scoping": "error",
      "eslint/no-await-in-loop": "error",
      "effecttsgo/schema-struct-with-tag": "error",
      "typescript/no-unsafe-class-instance-assignment": "error",
    },
    overrides: [
      // ---- Genuine can't-applies ------------------------------------------
      // No inline disables: each site lives in a small private module whose
      // header gives the reason, and the rule is off for that module alone.
      //
      // `queryClass`'s returned class is the service descriptor users extend
      // (`class OpenTodos extends Query.Service<OpenTodos>()(...) {}`), and
      // the infinite variant extends it further (`class extends Base`): the
      // class *is* the API surface, so static-only members are the point.
      {
        files: ["packages/effect/src/Query.ts"],
        rules: {
          "typescript/no-extraneous-class": "off",
        },
      },
      // A type-only side-effect import: it loads `effect/ui/html`'s types into
      // the program without binding a name, so the lint's per-package program
      // types the Commands below the same way the devtools overlay does. The
      // rule's suggested fix (`import type "mod"`) is not valid TypeScript.
      {
        files: ["packages/effect/src/__tests__/effect-ui.test.ts"],
        rules: {
          "unicorn/require-module-specifiers": "off",
        },
      },
      // `SeedRow.related` is the empty edges record: `Record<never, never>` is
      // the spelling whose `keyof` is `never` (`Record<string, never>` makes
      // it `string`). It resolves to `{}`, which `effect/avoid-object-type`
      // (at `error`) fires on, so this spelling is the one that keeps both
      // rules quiet — the rule fires on the resolution, not the intent.
      {
        files: [
          "packages/effect/src/Hydration.ts",
          "packages/effect/src/__tests__/typed-reads.test.ts",
        ],
        rules: {
          "typescript/no-generated-empty-object-type": "off",
        },
      },
      // Wire and driver boundaries whose values are `unknown` until a
      // collection's schema decodes them: a SQL row, JSON:API attributes and
      // relationships, a query codec's encoded side, an emitted JSON
      // document, a mirror frame's related rows, SvelteKit form data and
      // Svelte component props. A narrower value type would be a claim the
      // boundary cannot make.
      {
        files: [
          "packages/effect/src/sql/SqlBackend.ts",
          "packages/effect/src/MirrorProtocol.ts",
          "packages/effect/src/SpecExport.ts",
          "packages/jsonapi/src/CollectionLoader.ts",
          "packages/jsonapi/src/Derive.ts",
          "packages/jsonapi/src/DocumentWriter.ts",
          "packages/jsonapi/src/JsonApiBackend.ts",
          "packages/jsonapi/src/JsonApiQuery.ts",
          "packages/svelte/src/kit/formMutation.ts",
          "packages/svelte/src/__tests__/svelte-modules.d.ts",
        ],
        rules: {
          "effect/no-unsafe-dictionary-type": "off",
        },
      },
      // Type assertions TypeScript gives no other way to state; each carries
      // its `SAFETY:` comment (`require-safety-comment-for-type-assertion`):
      // - overloaded or generic members built from one implementation (the
      //   client's read and write methods, `EngineAtoms`, the Svelte hooks
      //   and runtime context, `PromiseFacade`, a node's row and branded id,
      //   `Schema.annotate` on a generic schema, `Related` over JSON:API
      //   rows, devtools' toolkit handlers by name, effect-jsonapi's
      //   `UrlQuery` codecs and REST handler groups);
      // - recursive wire unions whose `Schema.optional` keys type as
      //   `?: T | undefined` where the protocol type says `?: T` (the
      //   predicate grammar, the mirror protocol: changing the codec changes
      //   what older tabs may send);
      // - the spread of a distributed `Omit` back into its union (activity
      //   log entries), and codecs asserted service-free (legation-domain's
      //   JSON codecs and declarations);
      // - values a schema has already decoded (derived CRUD args, JSON:API
      //   rows and error bodies), where decoding again would decode twice;
      // - Alchemy's Durable Object namespace binding.
      {
        files: [
          "packages/effect/src/Client.ts",
          "packages/effect/src/Node.ts",
          "packages/effect/src/EngineAtoms.ts",
          "packages/effect/src/PromiseFacade.ts",
          "packages/effect/src/SpecExport.ts",
          "packages/effect/src/ActivityLog.ts",
          "packages/effect/src/MirrorProtocol.ts",
          "packages/effect/src/Predicate.ts",
          "packages/domain/src/Commands.ts",
          "packages/domain/src/Reads.ts",
          "packages/domain/src/internal/JsonCodec.ts",
          "packages/svelte/src/Runtime.ts",
          "packages/svelte/src/hooks.svelte.ts",
          "packages/devtools/src/internal/tools.ts",
          "packages/devtools/src/internal/webmcp.ts",
          "packages/jsonapi/src/Derive.ts",
          "packages/jsonapi/src/JsonApiBackend.ts",
          "packages/jsonapi/src/JsonApiQuery.ts",
          "packages/jsonapi/src/Relationships.ts",
          "packages/jsonapi/src/RestHandlers.ts",
          "packages/alchemy-cloudflare/src/Room.ts",
        ],
        rules: {
          "effect/casting-awareness": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // Tests that hand an API an ill-typed value to check it is refused at
      // run time, or stand a fake in for a platform object (a Durable Object,
      // a Redis client, an overloaded `fetch`, an Effect UI context).
      {
        files: [
          "packages/alchemy-cloudflare/src/__tests__/harness.ts",
          "packages/browser/src/__tests__/elected-host.test.ts",
          "packages/effect/src/__tests__/activity-log-server.test.ts",
          "packages/effect/src/__tests__/bus-brokers.test.ts",
          "packages/effect/src/__tests__/effect-ui.test.ts",
          "packages/effect/src/__tests__/filter-policy.test.ts",
          "packages/effect/src/__tests__/pulled-registrations.test.ts",
        ],
        rules: {
          "effect/casting-awareness": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // Miniflare types `getD1Database` with `@cloudflare/workers-types/experimental`'s
      // ambient `declare abstract class D1Database`, while Alchemy's `QueryDatabaseClient`
      // expects `@cloudflare/workers-types`'s `D1Database`. Both declare the same workerd
      // binding, with no JS constructor to call.
      {
        files: ["packages/alchemy-cloudflare/src/__tests__/d1-miniflare.test.ts"],
        rules: {
          "typescript/no-unsafe-class-instance-assignment": "off",
        },
      },
      // Per-row and per-op loops (IVM, indexes, the ordered tree, predicate
      // evaluation, row stores, hashing, fractional keys): `Array.reduce` measured
      // 1.4x slower than `for...of` over 1,000 items, and `Array.filter` over a
      // copied `Map` 1.8x slower, and these run per row, per poke or per
      // keystroke (benches: write-ivm, aggregate-ivm, live-view-churn,
      // secondary-index, per-row-store, overlay-delta).
      {
        files: [
          "packages/effect/src/Related.ts",
          "packages/effect/src/CollectionIndex.ts",
          "packages/effect/src/Aggregate.ts",
          "packages/effect/src/OrderedTree.ts",
          "packages/effect/src/Predicate.ts",
          "packages/effect/src/ClientStore.ts",
          "packages/effect/src/Subset.ts",
          "packages/effect/src/LiveView.ts",
          "packages/effect/src/internal/RowDispatch.ts",
          "packages/effect/src/FractionalIndex.ts",
          "packages/effect/src/Hash.ts",
          "packages/effect/src/internal/Sha256.ts",
          "packages/effect/src/sql/JsonScan.ts",
        ],
        rules: { "effect/imperative-loops": "off" },
      },
      // Loops that wait on state between awaits or yields: the OPFS worker's
      // non-Effect message pump, the push loop's retry `while`, and a test that
      // drives a paging subscription until it has loaded enough.
      {
        files: [
          "packages/browser/src/OpfsSqliteWorker.ts",
          "packages/effect/src/internal/engine/PushLoop.ts",
          "packages/effect/src/__tests__/infinite-service.test.ts",
        ],
        rules: { "effect/imperative-loops": "off" },
      },
      // `unknown` is the honest parameter type at the boundaries this engine
      // sits on: a row value before its collection's schema decodes it, a
      // mutator's encoded args, a wire or host payload before it is decoded,
      // a caught failure, a value hashed or printed as canonical JSON, and a
      // `Query` filter's value before its field encodes it.
      // Parsing earlier would decode twice or change the wire shape, and the
      // public `(name, args: unknown)` entry points take any registered
      // mutator's or query's args. New modules get the rule at `error`.
      {
        files: [
          "packages/alchemy-cloudflare/src/RoomProtocol.ts",
          "packages/alchemy-cloudflare/src/internal/JsonPost.ts",
          "packages/auth/src/Resolver.ts",
          "packages/devtools-node/src/DevtoolsVite.ts",
          "packages/devtools/src/Devtools.ts",
          "packages/devtools/src/internal/tools.ts",
          "packages/domain/src/Collections.ts",
          "packages/domain/src/Commands.ts",
          "packages/domain/src/Reads.ts",
          "packages/effect/src/Aggregate.ts",
          "packages/effect/src/Attachment.ts",
          "packages/effect/src/Authorization.ts",
          "packages/effect/src/BackendContract.ts",
          "packages/effect/src/Client.ts",
          "packages/effect/src/ClientEngine.ts",
          "packages/effect/src/ClientStore.ts",
          "packages/effect/src/ClientView.ts",
          "packages/effect/src/CollectionIndex.ts",
          "packages/effect/src/EngineAtoms.ts",
          "packages/effect/src/EngineHost.ts",
          "packages/effect/src/FilterCorpus.ts",
          "packages/effect/src/Hash.ts",
          "packages/effect/src/HostRequest.ts",
          "packages/effect/src/HttpWire.ts",
          "packages/effect/src/InvalidArgs.ts",
          "packages/effect/src/MemoryBackend.ts",
          "packages/effect/src/Mirror.ts",
          "packages/effect/src/MirrorChannel.ts",
          "packages/effect/src/MirrorProtocol.ts",
          "packages/effect/src/Mutator.ts",
          "packages/effect/src/Paced.ts",
          "packages/effect/src/Predicate.ts",
          "packages/effect/src/Protocol.ts",
          "packages/effect/src/Query.ts",
          "packages/effect/src/Subscriptions.ts",
          "packages/effect/src/Subset.ts",
          "packages/effect/src/Undo.ts",
          "packages/effect/src/UnknownMutator.ts",
          "packages/effect/src/internal/EncodedField.ts",
          "packages/effect/src/internal/Json.ts",
          "packages/effect/src/internal/RowIndex.ts",
          "packages/effect/src/internal/engine/NamedQueries.ts",
          "packages/effect/src/internal/engine/Overlay.ts",
          "packages/effect/src/sql/Sql.ts",
          "packages/effect/src/sql/SqlBackend.ts",
          "packages/jsonapi/src/DocumentWriter.ts",
          "packages/jsonapi/src/JsonApiBackend.ts",
          "packages/jsonapi/src/JsonApiFacade.ts",
          "packages/jsonapi/src/JsonApiQuery.ts",
          "packages/jsonapi/src/schema.ts",
          "packages/effect/src/QueryFilter.ts",
          "packages/effect/src/Reads.ts",
          "packages/svelte/src/hooks.svelte.ts",
        ],
        rules: { "effect/no-unknown-parameters": "off" },
      },
      // Test fixtures build rows, mutations and responses from arbitrary values.
      // A syntax tree spells absence `null`.
      {
        files: ["scripts/pure-calls.ts"],
        rules: { "effect/prefer-option-over-null": "off" },
      },
      {
        files: ["packages/*/src/**/__tests__/**/*.ts"],
        rules: { "effect/no-unknown-parameters": "off" },
      },
      // `undefined` and `null` where `Option` would change a public or stored
      // shape: options members spelled `?: T | undefined` so callers can pass
      // a maybe-absent value under `exactOptionalPropertyTypes` (dropping it
      // breaks them), store and wire records (`StoredRow | null` tombstones,
      // cookies, snapshots), platform APIs (`navigator.serviceWorker`,
      // `Headers.get`), and per-row lookups where wrapping each result in an
      // `Option` allocates on the hot path. New modules get the rule at `error`.
      {
        files: [
          "packages/alchemy-cloudflare/src/BindingTransport.ts",
          "packages/alchemy-cloudflare/src/DurableFanoutBroker.ts",
          "packages/alchemy-cloudflare/src/Room.ts",
          "packages/alchemy-cloudflare/src/RoomProtocol.ts",
          "packages/alchemy-cloudflare/src/Worker.ts",
          "packages/browser/src/BackgroundSync.ts",
          "packages/browser/src/BrowserConnectivity.ts",
          "packages/browser/src/CacheApiHttpCache.ts",
          "packages/browser/src/ElectedHost.ts",
          "packages/browser/src/ServiceWorkerHost.ts",
          "packages/browser/src/internal/IndexedDbKeyValue.ts",
          "packages/devtools-node/src/DevtoolsServer.ts",
          "packages/devtools-node/src/DevtoolsVite.ts",
          "packages/devtools/src/Agent.ts",
          "packages/devtools/src/Devtools.ts",
          "packages/devtools/src/Sessions.ts",
          "packages/devtools/src/internal/tools.ts",
          "packages/devtools/src/internal/webmcp.ts",
          "packages/effect/src/ActivityLog.ts",
          "packages/effect/src/Aggregate.ts",
          "packages/effect/src/AtomicKeyValue.ts",
          "packages/effect/src/Backend.ts",
          "packages/effect/src/BackendContract.ts",
          "packages/effect/src/BusBrokers.ts",
          "packages/effect/src/Client.ts",
          "packages/effect/src/ClientEngine.ts",
          "packages/effect/src/ClientStore.ts",
          "packages/effect/src/ClientView.ts",
          "packages/effect/src/CollectionIndex.ts",
          "packages/effect/src/Coverage.ts",
          "packages/effect/src/CrudMutation.ts",
          "packages/effect/src/Cvr.ts",
          "packages/effect/src/EngineHost.ts",
          "packages/effect/src/FanoutBus.ts",
          "packages/effect/src/FanoutTopics.ts",
          "packages/effect/src/FilterCorpus.ts",
          "packages/effect/src/FilterPolicy.ts",
          "packages/effect/src/FractionalIndex.ts",
          "packages/effect/src/Hydration.ts",
          "packages/effect/src/Introspection.ts",
          "packages/effect/src/InvalidationBus.ts",
          "packages/effect/src/LiveView.ts",
          "packages/effect/src/MemoryBackend.ts",
          "packages/effect/src/MirrorProtocol.ts",
          "packages/effect/src/MutationCommand.ts",
          "packages/effect/src/MutationState.ts",
          "packages/effect/src/Mutator.ts",
          "packages/effect/src/Node.ts",
          "packages/effect/src/OrderedTree.ts",
          "packages/effect/src/Paging.ts",
          "packages/effect/src/Predicate.ts",
          "packages/effect/src/PromiseFacade.ts",
          "packages/effect/src/Query.ts",
          "packages/effect/src/Related.ts",
          "packages/effect/src/RowChange.ts",
          "packages/effect/src/Server.ts",
          "packages/effect/src/StreamQuery.ts",
          "packages/effect/src/Subset.ts",
          "packages/effect/src/SyncServer.ts",
          "packages/effect/src/internal/Args.ts",
          "packages/effect/src/internal/HydrationStore.ts",
          "packages/effect/src/internal/RowDispatch.ts",
          "packages/effect/src/internal/RowIndex.ts",
          "packages/effect/src/internal/engine/Indexes.ts",
          "packages/effect/src/internal/engine/PushLoop.ts",
          "packages/effect/src/sql/Sql.ts",
          "packages/effect/src/sql/SqlBackend.ts",
          "packages/svelte/src/Runtime.ts",
          "packages/svelte/src/hooks.svelte.ts",
          "packages/svelte/src/kit/boot.ts",
          "packages/svelte/src/kit/formMutation.ts",
        ],
        rules: { "effect/prefer-option-over-null": "off" },
      },
      // Test fixtures and oracles compare against the published shapes above;
      // Svelte harness components are component code, outside the Effect idioms.
      {
        files: ["packages/*/src/**/__tests__/**/*.ts", "packages/*/src/**/__tests__/**/*.svelte"],
        rules: { "effect/prefer-option-over-null": "off" },
      },
      // Native `Map` / `Set` where `HashMap` / `HashSet` would cost or change
      // meaning: per-row and per-change maps on the IVM, index and store paths
      // (a mutable `Map` updates in place, `HashMap` allocates per write and
      // hashes structurally), public `ReadonlyMap` / `ReadonlySet` types callers
      // build, collections whose insertion order or reference identity is the
      // point, and the canonical-JSON key walk in `Hash`. New modules get the
      // rule at `error`.
      {
        files: [
          "packages/devtools-node/src/DevtoolsServer.ts",
          "packages/devtools/src/Sessions.ts",
          "packages/devtools/src/internal/json.ts",
          "packages/effect/src/Aggregate.ts",
          "packages/effect/src/Authorization.ts",
          "packages/effect/src/Client.ts",
          "packages/effect/src/ClientEngine.ts",
          "packages/effect/src/ClientStore.ts",
          "packages/effect/src/Collection.ts",
          "packages/effect/src/CollectionIndex.ts",
          "packages/effect/src/Cvr.ts",
          "packages/effect/src/EngineHost.ts",
          "packages/effect/src/FanoutBus.ts",
          "packages/effect/src/FanoutTopics.ts",
          "packages/effect/src/Hash.ts",
          "packages/effect/src/LiveView.ts",
          "packages/effect/src/MemoryBackend.ts",
          "packages/effect/src/Mirror.ts",
          "packages/effect/src/Mutator.ts",
          "packages/effect/src/Node.ts",
          "packages/effect/src/Paced.ts",
          "packages/effect/src/Predicate.ts",
          "packages/effect/src/Query.ts",
          "packages/effect/src/RejectionMemory.ts",
          "packages/effect/src/Related.ts",
          "packages/effect/src/RowChange.ts",
          "packages/effect/src/SyncServer.ts",
          "packages/effect/src/internal/RowIndex.ts",
          "packages/effect/src/internal/engine/Indexes.ts",
          "packages/effect/src/internal/engine/LocalRows.ts",
          "packages/effect/src/internal/engine/Overlay.ts",
          "packages/effect/src/internal/engine/PushLoop.ts",
          "packages/effect/src/sql/SqlBackend.ts",
          "packages/jsonapi/src/Convention.ts",
          "packages/jsonapi/src/Derive.ts",
          "packages/jsonapi/src/FacadeWrites.ts",
          "packages/jsonapi/src/JsonApiBackend.ts",
          "packages/jsonapi/src/Linkage.ts",
          "packages/jsonapi/src/Relationships.ts",
          "packages/jsonapi/src/JsonApiQuery.ts",
          "packages/effect/src/Live.ts",
        ],
        rules: { "effect/avoid-native-object-helpers": "off" },
      },
      // Tests and benches build and inspect those native collections.
      {
        files: ["packages/*/src/**/__tests__/**/*.ts", "packages/*/src/**/*.bench.ts"],
        rules: { "effect/avoid-native-object-helpers": "off" },
      },
      // Hot-path tag dispatches: `Match` measured 1.2x–7x slower per call,
      // and a `switch` on `_tag` is the direct tag check both rules flag.
      {
        files: ["packages/effect/src/internal/RowDispatch.ts"],
        rules: {
          "effect/prefer-match-over-switch": "off",
          "effect/avoid-direct-tag-checks": "off",
        },
      },
      // Boolean fields a published wire names: `hydrated` (the `hydrate`
      // host-request kind's answer, ADR-0021 amendment §6; wire schemas stay
      // literal, so no `Schema.encodeKeys` rename) and `pulled` (a mirror
      // protocol coverage window, posted as its decoded value with no schema
      // encode, so the schema's type is the wire).
      {
        files: ["packages/effect/src/internal/WireFlags.ts"],
        rules: {
          "effect/require-is-prefix-for-boolean-schema-field": "off",
        },
      },
      // `Node.make`'s `Edges` default: `{}` is the only object type whose
      // `keyof` is `never` (`Record<string, never>` makes it `string`), and
      // `Record<never, Edge>` is the same `{}` under another spelling. The
      // `Edges extends Record<string, Edge>` bound rules out the hazard the
      // rule names.
      // `Query.Service` and `Mutation.Service` take no args by default, and
      // their `make` makes args optional when `{}` satisfies them, as Effect
      // UI's do: `{}` is the empty fields record, and `{} extends Args` is the
      // test for "every field optional", which `Record<string, never>` fails.
      {
        files: ["packages/effect/src/internal/Args.ts"],
        rules: {
          "effect/avoid-object-type": "off",
        },
      },
      {
        files: ["packages/effect/src/internal/NoEdges.ts"],
        rules: {
          "effect/avoid-object-type": "off",
        },
      },
      // legation-domain's JSON codecs of an app's declarations asserted
      // service-free: the kernel's erased `Schema.Top` says nothing of
      // services, though no declaration has one.
      {
        files: ["packages/domain/src/internal/JsonCodec.ts"],
        rules: {
          "effect/avoid-any": "off",
          "effect/no-chained-type-assertions": "off",
        },
      },
      // The Problems sink's default is a plain `(problem) => void` that runs
      // outside any fiber (Effect UI's `Query.Problems` shape), so it writes
      // `console.warn` directly; apps replace it with `Problems.layer`.
      {
        files: ["packages/effect/src/Problems.ts"],
        rules: {
          "effect/use-console-service": "off",
        },
      },
      // `Predicate.fieldValue`: a field of an encoded row value, which nothing
      // decodes on read (ADR-0014); evaluation compares it as a raw literal
      // (ADR-0028).
      {
        files: ["packages/effect/src/internal/EncodedField.ts"],
        rules: {
          "effect/no-unknown-returns": "off",
        },
      },
      // `FanoutShard.ShardObject.publish` is a Durable Object RPC method:
      // Alchemy's stub turns every member access into a call, so the broker
      // can only call `publish()`, and the shard, named by its topic, has no
      // argument to take.
      {
        files: ["packages/alchemy-cloudflare/src/internal/ShardRpc.ts"],
        rules: {
          "effecttsgo/lazy-effect": "off",
        },
      },
      // legation-jsonapi's `null`s:
      // - `StoredLinkage`: a row value's linkage as stored. The engine never
      //   decodes a stored row on read (ADR-0014), so the type is the stored
      //   JSON, whose empty to-one is `null`.
      // - `JsonApiWire`: JSON:API wire shapes serialised as is, an empty
      //   to-one linkage `data: null` and a single-resource read that matched
      //   nothing `data: null` (effect-jsonapi's `Handlers.data`).
      // - `ResolvedRelation`: follows the core's `Related.RelatedValue`
      //   (`null` empty, `undefined` not in the mirror), which the core's
      //   join compares by reference and the mirror protocol carries raw.
      {
        files: [
          "packages/jsonapi/src/internal/StoredLinkage.ts",
          "packages/jsonapi/src/internal/JsonApiWire.ts",
          "packages/jsonapi/src/internal/ResolvedRelation.ts",
        ],
        rules: {
          "effect/prefer-option-over-null": "off",
        },
      },
      // legation-devtools-node's Vite plugin is a Vite hook, outside any Effect
      // runtime: it forks the devtools server with `Effect.runFork`, keeps
      // `vite dev` going when the server cannot start (a taken port warns),
      // and leaves Vitest's own dev server alone by its `VITEST` variable.
      {
        files: ["packages/devtools-node/src/DevtoolsVite.ts"],
        rules: {
          "effect/effect-run-in-body": "off",
          "effect/effect-catchall-default": "off",
          "effect/avoid-process-env": "off",
        },
      },
      // The OPFS SQLite probe page and its worker are entrypoints a browser
      // loads: they run their effects at module scope, as an app's main does.
      {
        files: ["packages/browser/src/__tests__/browser/{page,sqlite-worker}.ts"],
        rules: {
          "effect/effect-run-in-body": "off",
        },
      },
      // `NodeHttpServer.layer` takes Node's `http` server constructor.
      {
        files: ["packages/devtools-node/src/internal/listen.ts"],
        rules: {
          "effect/use-http-client-service": "off",
        },
      },
      // The agent tools' JSON walks decoded values of any shape (rows, args,
      // subsets) to turn them into JSON, so it takes them untyped.
      {
        files: ["packages/devtools/src/internal/json.ts"],
        rules: {
          "effect/no-unknown-parameters": "off",
          "effect/no-unsafe-dictionary-type": "off",
        },
      },
      // WebMCP's tools take and return untyped JSON through promises: the
      // bridge adapts the toolkit at that edge.
      {
        files: ["packages/devtools/src/internal/webmcp.ts"],
        rules: {
          "effect/no-unknown-returns": "off",
          "effect/no-unknown-parameters": "off",
        },
      },
      // The devtools server tests check the wire itself (an `Origin` header,
      // a WebSocket upgrade, Streamable HTTP replies), which an `HttpClient`
      // would set or refuse, so this helper speaks it with `fetch` and
      // `node:http`.
      {
        files: ["packages/devtools-node/src/__tests__/rawHttp.ts"],
        rules: {
          "effect/use-http-client-service": "off",
          "effect/avoid-native-fetch": "off",
          "effect/avoid-direct-json": "off",
          "effect/avoid-any": "off",
        },
      },
      // `unknown` in an error channel: a public option that takes an
      // app-supplied effect whose failure is opaque and caught (PushPoke's
      // `send` / `targetsFor`, the façade's `decodeWrite` body and `pull`),
      // and the type-erased bodies behind `Mutator.Service` / `registryFrom`
      // and `Client`'s registry, whose public signatures carry the types.
      {
        files: [
          "packages/effect/src/PushPoke.ts",
          "packages/effect/src/Mutator.ts",
          "packages/effect/src/Client.ts",
          "packages/jsonapi/src/FacadeWrites.ts",
          "packages/jsonapi/src/JsonApiFacade.ts",
        ],
        rules: {
          "effecttsgo/any-unknown-in-error-context": "off",
        },
      },
      // Hash.ts is the canonical JSON every key and hash goes through, a
      // measured hot path; the native-store bench times `JSON.parse` itself.
      {
        files: [
          "packages/effect/src/Hash.ts",
          "packages/browser/src/__tests__/native-store.bench.ts",
        ],
        rules: {
          "effect/avoid-direct-json": "off",
        },
      },
      // Type-level tests: each expect-error directive IS the assertion (a
      // statement that must fail to compile), checked by the `check` task.
      {
        files: [
          "packages/effect/src/__tests__/typed-query.test.ts",
          "packages/effect/src/__tests__/node.test.ts",
          "packages/effect/src/__tests__/typed-reads.test.ts",
        ],
        rules: {
          "effect/avoid-ts-ignore": "off",
        },
      },
      // The tests read the environment at collection time, before any Effect
      // runtime exists: `DATABASE_URL` selects the PostgreSQL suites, `CI`
      // turns their skip into a failure and `LEGATION_CORPUS_SEED` seeds the
      // corpora Vitest builds while it collects the file. There is no `Config`
      // provider to read them through yet, so this one module reads
      // `process.env` and every test imports it from there.
      {
        files: ["packages/effect/src/__tests__/env.ts"],
        rules: {
          "effect/avoid-process-env": "off",
        },
      },
      // The façade's text-match test runs effect-jsonapi's SQLite `textMatch`
      // in `node:sqlite` as its oracle; the jsonapi package has no Effect SQL
      // driver to run it through.
      {
        files: ["packages/jsonapi/src/__tests__/facade-text.test.ts"],
        rules: {
          "effect/avoid-node-imports": "off",
        },
      },
      // Build/test configs and the release scripts are evaluated by Vite,
      // Vitest and Node directly, before any Effect runtime exists: there is
      // no `Config` provider to read and no `FileSystem` service to call, so
      // `process.env` and `node:*` are the only things that work there.
      {
        files: ["**/vite.config.ts", "vite.package.ts", "scripts/**", "vitest.global-setup.ts"],
        rules: {
          "effect/avoid-node-imports": "off",
          "effect/avoid-sync-fs": "off",
          "effect/avoid-process-env": "off",
          "effect/imperative-loops": "off",
          "effect/no-length-comparison": "off",
          "effect/prefer-array-match": "off",
          "effect/avoid-native-object-helpers": "off",
          "effect/use-console-service": "off",
          "effect/use-filesystem-service": "off",
          "effect/use-path-service": "off",
          "effect/use-command-executor-service": "off",
          "effect/use-temp-file-scoped": "off",
          // Plain Node build tooling (the pack checks, the publish step, the
          // example typecheck runner): `try`/`catch`, `typeof` and `JSON` on a
          // packed `package.json` are the idiom where no Effect runtime runs.
          "effect/avoid-try-catch": "off",
          "effect/prefer-effect-is": "off",
          "effect/no-runtime-typeof": "off",
          "effect/avoid-direct-json": "off",
          "effect/avoid-native-fetch": "off",
          "effect/effect-promise-vs-trypromise": "off",
        },
      },
      {
        files: ["packages/*/src/**/__tests__/**/*.ts"],
        rules: {
          "vitest/no-standalone-expect": [
            "error",
            {
              additionalTestBlockFunctions: [
                "it.effect",
                "it.live",
                "it.scoped",
                "it.scopedLive",
                "it.layer",
              ],
            },
          ],
          "vitest/expect-expect": [
            "error",
            { assertFunctionNames: ["expect", "expect*", "check*"] },
          ],
          "vitest/valid-expect": ["error", { maxArgs: 2 }],
          "vitest/no-conditional-expect": "off",
          "vitest/require-to-throw-message": "off",
        },
      },
      {
        files: ["packages/*/src/**/__tests__/**/*.bench.ts"],
        rules: {
          "vitest/expect-expect": [
            "error",
            { assertFunctionNames: ["expect", "expect*", "check*", "bench", "bench.*"] },
          ],
        },
      },
    ],
    // Type-aware lint through tsrs (patched by `effect-tsgo patch --tsrs`, so
    // `effecttsgo/*` rules run too). tsrs types each file
    // under its nearest tsconfig.json: the packages' own cover `src/` and the
    // `src/__tests__/tsconfig.json` files
    // extend tsconfig.check.json, so a clean tree with no `dist/` types the
    // same program the `check` gate does. `typeCheck` reports compiler
    // errors too; the Effect-patched `tsc` run stays the type gate of record.
    options: {
      typeAware: true,
      typeCheck: true,
    },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
  },
  run: {
    tasks: {
      // The API reference the Pages workflow publishes. Examples are
      // rendered but not compiled (`tscExecutable: "true"` in docgen.json).
      docgen: {
        command: "echo 'docgen: every package documented'",
        dependsOn: [
          "@thomasfosterau/legation#docgen",
          "@thomasfosterau/legation-browser#docgen",
          "@thomasfosterau/legation-jsonapi#docgen",
          "@thomasfosterau/legation-alchemy-cloudflare#docgen",
          "@thomasfosterau/legation-auth#docgen",
          "@thomasfosterau/legation-domain#docgen",
          "@thomasfosterau/legation-svelte#docgen",
          "@thomasfosterau/legation-devtools#docgen",
          "@thomasfosterau/legation-devtools-node#docgen",
        ],
        cache: false,
      },
      // Every package's `dist/` (`vp pack`), in dependency order.
      build: {
        command: "echo 'build: every package packed'",
        dependsOn: buildAll,
        cache: false,
      },
      // The type gate: every package's `src` and tests in one native,
      // Effect-patched `tsc` program (tsconfig.check.json maps the package
      // names to `src/`, so no build is needed first).
      check: {
        command: "tsc -p tsconfig.check.json",
        cache: { input: cacheInputs, output: [] },
      },
      "check:svelte": {
        command:
          "svelte-check --workspace packages/svelte --config ./svelte.config.js --tsconfig ./tsconfig.fixtures.json --fail-on-warnings",
        cache: false,
      },
      // Each example app's own `tsc` / `svelte-check`. The apps resolve the
      // packages through `dist/`, as they do at runtime. The examples' lint
      // runs first.
      "check:examples": {
        command: "node scripts/typecheck-examples.mjs",
        dependsOn: ["build", "lint:examples"],
        cache: false,
      },
      // The example apps are outside the library lint (`lint.ignorePatterns`),
      // but they are what consumers copy, so they get baseline correctness
      // lint and the library's Effect namespace convention without its
      // stricter Effect preset. Oxlint's `overrides` cannot turn categories
      // off per directory, so this is a run of its own.
      "lint:examples": {
        command: "oxlint -c examples/oxlint.namespace-imports.json examples",
        cache: false,
      },
      "lint:svelte": {
        command: 'eslint "**/*.svelte"',
        cache: false,
      },
      // Packs every publishable package the way `vp pm publish` does and
      // lints each tarball (scripts/pack-check.mjs). No registry access.
      "pack:check": {
        command: "node scripts/pack-check.mjs",
        dependsOn: ["build"],
        cache: false,
      },
      // What each public entry costs an app, against bundle-budgets.json:
      // fails when one outgrows its budget or stops tree-shaking. `-- --write`
      // resets the budgets to today's sizes plus 10%.
      "bundle:budgets": {
        command: "node scripts/bundle-budgets.ts",
        dependsOn: ["build"],
        cache: false,
      },
      test: {
        command: "vp test run",
        dependsOn: ["build"],
        cache: false,
      },
      // The whole suite under one coverage map (`coverage/coverage-final.json`),
      // which `fallow audit` reads for exact per-function CRAP scores
      // (`health.coverage` in .fallowrc.json). Run this before `fallow audit`.
      "test:coverage": {
        command: "vp test run --coverage",
        dependsOn: ["build"],
        cache: false,
      },
      // Fallow's change-set audit, run by the pre-commit hook; it reads the coverage map.
      "fallow:audit": {
        command: "vp exec fallow audit --base origin/trunk --quiet",
        dependsOn: ["test:coverage"],
        cache: false,
      },
      // The release job's publish script (.github/workflows/release.yml),
      // after `pack:check` on the same commit: pnpm publishes every public
      // package whose version is not on npm yet, in dependency order, under
      // OIDC trusted publishing; then `changeset git-tag` tags each version
      // not tagged yet and reports the new tags to `changesets/action`
      // through `CHANGESETS_OUTPUT`, which pushes them and creates the GitHub
      // releases. A failed publish stops before tagging; a re-run publishes
      // only what is missing.
      release: {
        command: [
          "vp pm publish -r --access public --no-git-checks -- --ignore-scripts",
          "changeset git-tag",
        ],
        dependsOn: ["pack:check"],
        cache: false,
      },
      // What `release` would publish, without publishing or tagging.
      "release:dry-run": {
        command: "vp pm publish -r --access public --dry-run --no-git-checks -- --ignore-scripts",
        dependsOn: ["pack:check"],
        cache: false,
      },
      bench: {
        command: "vp test bench --run --reporter=verbose",
        cache: false,
      },
      // What CI runs (.github/workflows/ci.yml). The PostgreSQL overlap test
      // reads `DATABASE_URL` (the workflow's service sets it; it skips when
      // unset), `lint-baseline-check.mjs` fails when any rule's warning count
      // exceeds its lint-baseline.json entry (#993), and `fallow audit` reads
      // the coverage map `test:coverage` writes, against `origin/trunk`
      // (fetch it first).
      ci: {
        command: [
          "vp check",
          "vp run lint:svelte",
          "node scripts/lint-baseline-check.mjs",
          "vp run build",
          "vp run pack:check",
          "vp run bundle:budgets",
          "vp run check",
          "vp run check:svelte",
          "vp run check:examples",
          "vp run ci:chromium",
          "vp run test:coverage",
          "pnpm audit --audit-level high",
          "fallow audit --ci --base origin/trunk",
        ],
        cache: false,
      },
      // The `latest` CI leg: only what runs on Node, so the Node-independent
      // gates run once (create's docs/testing.md).
      "ci:node": {
        command: "vp run build && vp run ci:chromium && vp run test:coverage",
        cache: false,
      },
      // The tests of one published `effect` floor (`FLOOR`: core,
      // alchemy-cloudflare, auth or jsonapi), after `scripts/effect-floor.mjs
      // point` has pointed the catalog at it and installed (scripts/effect-floor.mjs).
      "ci:floor": {
        command: "node scripts/effect-floor.mjs test",
        cache: false,
      },
      // The repository's GitHub configuration (`stacks/github.ts`): an
      // owner-run stack on its own fixed `github` stage. It needs an
      // admin-scoped GitHub token and the Cloudflare credentials of the state
      // store, so it never runs in CI or an agent session.
      "github:plan": {
        command:
          "node --no-warnings=ExperimentalWarning node_modules/alchemy/bin/alchemy.js plan ./stacks/github.ts --stage github",
        cache: false,
      },
      "github:deploy": {
        command:
          "node --no-warnings=ExperimentalWarning node_modules/alchemy/bin/alchemy.js deploy ./stacks/github.ts --stage github",
        cache: false,
      },
      // Chromium for the commerce façade's browser test (`test:coverage`),
      // with its system libraries (`--with-deps`: apt on Linux, via sudo when
      // not root). A no-op download when it is already installed.
      "ci:chromium": {
        command: "playwright-core install --with-deps chromium",
        cache: false,
      },
    },
  },
  resolve: {
    alias,
  },
  test: {
    globals: true,
    // The contract and property suites run past Vitest's 5 s default under
    // coverage on a small machine.
    testTimeout: 20_000,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: [
            "packages/*/src/**/*.test.ts",
            "examples/{todo,northwind,realworld}/tests/**/*.test.ts",
          ],
          // The binding tests mount components and need the `svelte`
          // project below; the /kit tests are plain node. The packages with
          // an `effect` floor of their own have projects of their own below.
          exclude: [
            "**/node_modules/**",
            "packages/svelte/src/__tests__/**",
            "packages/alchemy-cloudflare/src/__tests__/**",
            "packages/auth/src/__tests__/**",
            "packages/jsonapi/src/__tests__/**",
          ],
          // A bench runs in its package's project only, not once per project.
          benchmark: {
            include: ["packages/*/src/**/*.bench.ts"],
            exclude: [
              "**/node_modules/**",
              "packages/svelte/**",
              "packages/alchemy-cloudflare/**",
              "packages/auth/**",
              "packages/jsonapi/**",
            ],
          },
        },
      },
      {
        // legation-jsonapi's suite, apart for the same reason as the two
        // below: its `effect` floor is `catalogs.jsonapi-peers`, which can
        // differ from the core's, so the core floor must not select it. The commerce example drives the façade over
        // effect-jsonapi, so its tests share the floor and the project (its
        // browser tests run in `commerce-browser`, after its build).
        extends: true,
        test: {
          name: "jsonapi",
          environment: "node",
          // Materializes the example app's generated tsconfig on fresh clones.
          globalSetup: ["./vitest.global-setup.ts"],
          include: ["packages/jsonapi/src/**/*.test.ts", "examples/commerce/tests/**/*.test.ts"],
          exclude: [
            "**/node_modules/**",
            "examples/commerce/tests/facade-browser.test.ts",
            "examples/commerce/tests/snapshot-browser.test.ts",
          ],
          benchmark: { include: ["packages/jsonapi/src/**/*.bench.ts"] },
        },
      },
      {
        // The Alchemy adapter's suite, apart because it has its own `effect`
        // floor (`catalogs.alchemy-peers`):
        // `vp run ci:floor` runs it at that floor and every other
        // project at the core's.
        extends: true,
        test: {
          name: "alchemy-cloudflare",
          environment: "node",
          include: ["packages/alchemy-cloudflare/src/**/*.test.ts"],
          benchmark: { include: ["packages/alchemy-cloudflare/src/**/*.bench.ts"] },
        },
      },
      {
        // The effect-auth bridge's suite, apart for the same reason: its
        // `effect` floor is `catalogs.auth-peers`, so `vp run ci:floor` runs
        // it at that floor.
        // The audience example composes effect-auth with the engine
        // and the façade, so its tests share the floor and the project.
        extends: true,
        test: {
          name: "auth",
          environment: "node",
          include: ["packages/auth/src/**/*.test.ts", "examples/audience/tests/**/*.test.ts"],
          benchmark: { include: ["packages/auth/src/**/*.bench.ts"] },
        },
      },
      {
        // The commerce façade's browser test serves the app's production
        // build. Its global setup builds the app once, before the parallel
        // test phase: a `vite build` inside the test's `beforeAll`
        // competed with every other file for CPU, so its wall time scaled
        // with host load. Vitest runs the setup only when this project has
        // files in the run.
        extends: true,
        test: {
          name: "commerce-browser",
          environment: "node",
          globalSetup: [
            "./vitest.global-setup.ts",
            "./examples/commerce/tests/support/global-setup.ts",
          ],
          include: [
            "examples/commerce/tests/facade-browser.test.ts",
            "examples/commerce/tests/snapshot-browser.test.ts",
          ],
          benchmark: { include: [] },
          server: {
            deps: {
              // The test's `beforeAll` imports the app's built server
              // (`build/handler.js` and its ~60 chunks). Vitest inlines every
              // module outside node_modules, so without this the whole bundle
              // went through vite's transform pipeline in the main process and
              // back over RPC: about 4.5x the CPU of a native import (1.2 s
              // against 0.27 s). Under a load average of ~95 on 4 cores that
              // import alone took 113 s and timed the hook out at 120 s; loaded
              // natively it took 5-29 s. The build is plain Node ESM:
              // load it the way `node build` serves it.
              external: [/\/examples\/commerce\/build\//],
            },
          },
        },
      },
      {
        extends: true,
        test: {
          name: "react",
          environment: "jsdom",
          include: ["examples/react-todo/tests/**/*.test.tsx"],
          benchmark: { include: [] },
          testTimeout: 30_000,
        },
      },
      {
        // The Svelte bindings mount real components, so this project compiles
        // `.svelte` fixtures and resolves Svelte's client (browser) build.
        extends: true,
        // `experimental.async` so fixtures can exercise the binding's
        // awaitable surface (`Live.promise`) inside <svelte:boundary>.
        plugins: [svelte({ compilerOptions: { experimental: { async: true } } })],
        resolve: {
          conditions: ["browser"],
        },
        test: {
          name: "svelte",
          environment: "jsdom",
          include: ["packages/svelte/src/__tests__/**/*.test.ts"],
          benchmark: { include: ["packages/svelte/src/**/*.bench.ts"] },
          server: {
            deps: {
              // Vitest externalizes node_modules by default — even a package
              // carrying a `svelte` export condition — so effect-svelte must
              // be inlined to run through vite's browser pipeline; externalized
              // its `import "svelte"` loads the SERVER runtime and every
              // provide()/setContext throws lifecycle_outside_component. (The
              // app's vite build needs no such flag: the `svelte` condition on
              // effect-svelte >= 0.3.2 makes vite-plugin-svelte handle it.)
              inline: ["@thomasfosterau/effect-svelte"],
            },
          },
          // Component tests poll the DOM while engine fibers settle; leave
          // headroom for cold-start transform/import under parallel workers.
          testTimeout: 30_000,
        },
      },
    ],
    coverage: {
      provider: "v8",
      // `json` writes coverage-final.json, the map `fallow audit` reads.
      reporter: ["text-summary", "json", "html"],
      reportsDirectory: "./coverage",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["packages/*/src/**/__tests__/**", "packages/*/dist/**"],
      // A point or two under the measured totals (about 94/88/91/95), so a
      // suite that stops running fails the gate while deleting well-covered
      // code still passes.
      thresholds: {
        statements: 93,
        branches: 86,
        functions: 90,
        lines: 94,
      },
    },
  },
});
