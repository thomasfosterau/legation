/**
 * JsonApiSync
 *
 * The happy path: hand it an app's JSON:API `HttpApi` and get a fully wired,
 * offline-capable sync engine. It reflects the api into resources
 * (Convention.ts), derives collections + CRUD mutators (Derive.ts), and
 * composes the JsonApiBackend with an in-process sync room and the client
 * engine — so the app's existing REST API gains optimistic writes, a durable
 * journal, rebase, and live queries with no extra server to deploy
 * (client-direct deployment; "realtime" is periodic pull).
 *
 * The same JsonApiBackend satisfies the BYO `Backend` contract, so a later
 * server-side deployment for CVR fan-out reuses it unchanged.
 *
 * When the api advertises the JSON:API Atomic Operations extension (an
 * endpoint taking an `atomic:operations` document), pushes go to it as one
 * all-or-nothing request per batch; otherwise each mutation is replayed as
 * its own request (`JsonApiSyncOptions.atomic`).
 */

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpApi from "effect/http-api/HttpApi";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { KeyValueStore } from "effect/persistence";
import {
  Authorization,
  Backend,
  type Client,
  ClientStore,
  type StoreError,
  Transport,
} from "@thomasfosterau/legation";
import { ClientEngine, SyncRoom } from "@thomasfosterau/legation/internal";
import {
  reflectAtomic,
  reflectResources,
  type EndpointRef,
  type ResourceMap,
} from "./Convention.js";
import { derive, type Derived } from "./Derive.js";
import * as JsonApiBackend from "./JsonApiBackend.js";
import type { QueryEncoder } from "./JsonApiQuery.js";
import * as Ledger from "./Ledger.js";

/**
 * An app's JSON:API surface defined with Effect `HttpApi`, with its identifier
 * and group types erased. `HttpApi`'s group parameter is invariant, so the
 * entry points below are generic over the concrete api rather than accepting
 * this alias directly.
 */
export type JsonApi = HttpApi.Constraint;

/** Options for {@link layer}. */
export interface JsonApiSyncOptions {
  /** Base URL the resource paths resolve against (no trailing slash). */
  readonly baseUrl: string;
  /** This client's id (stable per device/tab). */
  readonly clientId: string;
  /** The client group this client belongs to (shared journal scope). */
  readonly clientGroupId: Client.ClientGroupId;
  /** Override the Subset → JSON:API query encoding (e.g. your own package). */
  readonly queryEncoder?: QueryEncoder;
  /**
   * Relationship names to compound-load per collection (`?include=...`), so
   * `Relationships.related` resolves them without extra round trips.
   */
  readonly includes?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * Where the backend keeps its ledger (acknowledged mutation ids and remembered
   * rejections) across restarts. Unset, it is `Ledger.keyValue` over
   * `keyValueStore` when that is given, and otherwise in memory, where a restart
   * of the backend forgets it. A durable ledger needs a durable client store too
   * (`keyValueStore` or `store`): with the in-memory store, a reload restarts the
   * client's mutation ids at 1, the ledger already acknowledges them, and the
   * backend skips the new writes as already applied, with no error.
   */
  readonly ledger?: Ledger.LedgerStore;
  /**
   * The durable Effect `KeyValueStore` the client store is built over. When
   * it is set, the client store defaults to `ClientStore.layerKeyValue()` over it
   * (unless `store` is given), and the ledger defaults to `Ledger.keyValue` over it
   * (unless `ledger` is given), so one key/value store keeps the journal and the
   * ledger across a reload. A `store` given with it must be built over this same
   * key/value store: `store` is an opaque layer, so the layer cannot check that.
   */
  readonly keyValueStore?: KeyValueStore.KeyValueStore;
  /**
   * Atomic operations. When the api advertises the JSON:API Atomic Operations
   * extension (an endpoint taking an `atomic:operations` document, e.g.
   * effect-jsonapi's `Endpoint.operations`), the backend pushes each batch as
   * one all-or-nothing request to it — detected from the api by default.
   * Pass `false` to keep one request per mutation, or `{ path }` to name the
   * endpoint explicitly (an api that serves it outside the reflected
   * `HttpApi`).
   */
  readonly atomic?: false | { readonly path: string };
  /**
   * Periodic pull interval — the correctness backstop that picks up changes
   * made elsewhere ("realtime" is periodic pull for client-direct deployment).
   * Absent, it defaults to 5 seconds; `Option.some(interval)` sets it, and
   * `Option.none()` disables interval pulling (no interval is itself an answer).
   */
  readonly pullInterval?: Option.Option<Duration.Input>;
  /**
   * How mutations are pushed without an app-level `push` call
   * (`ClientEngine.SyncLoopOptions.pushDebounce`). Absent, each is pushed at
   * the end of the tick it was journaled in; a duration debounces the pushes;
   * `false` turns auto-push off.
   */
  readonly pushDebounce?: Duration.Input | false;
  /**
   * The client store backing the engine. Defaults to `ClientStore.layerKeyValue()`
   * over `keyValueStore` when that is given, and otherwise to the in-memory store.
   * A durable store (e.g. `IndexedDbClientStore.layerWindow()` from
   * `@thomasfosterau/legation-browser`) keeps the journal and confirmed rows across
   * reloads (offline-first). A durable store has one writer: run it under a host
   * (`ServiceWorkerHost` or `ElectedHost`) so tabs share it, or open it in one tab
   * only. A `ClientStore.layerKeyValue` over `localStorage` has no host to put it
   * behind, so it suits a single tab. It needs
   * a durable ledger too: pass `keyValueStore` (the key/value store it is built
   * over) or `ledger`. With the in-memory ledger, a reload forgets the
   * acknowledged ids, and the backend refuses every later push with a
   * mutation-id gap. A store that fails to open fails {@link layer} with its
   * `StoreError`.
   */
  readonly store?: Layer.Layer<ClientStore.ClientStore, StoreError>;
  /**
   * How long each request the backend sends to the REST API may take before
   * it fails (`JsonApiBackendConfig.requestTimeout`). Default 30 seconds.
   */
  readonly requestTimeout?: Duration.Input;
}

/**
 * Reflect + derive an api's resources, collections, mutators, operations —
 * and its atomic operations endpoint (`None` when it declares none).
 */
export const inspect = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>
): { readonly resources: ResourceMap; readonly atomic: Option.Option<EndpointRef> } & Derived => {
  const resources = reflectResources(api);
  return { resources, atomic: reflectAtomic(api), ...derive(resources) };
};

/** Every resource collection is readable; the REST API enforces real auth. */
const authPolicy = (resources: ResourceMap): Authorization.AuthPolicy =>
  Authorization.policy(
    Record.fromEntries([...resources.keys()].map((type) => [type, Authorization.allowAll])),
    { collections: Authorization.filtersUnchecked }
  );

/**
 * The full client-direct stack as a layer: provide an `HttpClient`, get a
 * ready `ClientEngine`. CVR store and invalidation bus are in-process; the
 * client store defaults to in-memory, or to the durable store over
 * `keyValueStore` (pass it for offline persistence and a durable ledger across
 * reloads, or pass `store` and `ledger` for another durable store). Fails with
 * the `StoreError` of a `store` that cannot open.
 *
 * A browser app whose REST API is cross-origin should provide an `HttpClient`
 * with `HttpClient.TracerPropagationEnabled` set to `false`, or have the API
 * list `b3` and `traceparent` in `Access-Control-Allow-Headers`: Effect's
 * client sends both by default, and neither is CORS-safelisted.
 */
export const layer = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  options: JsonApiSyncOptions
): Layer.Layer<ClientEngine.ClientEngine, StoreError, HttpClient.HttpClient> => {
  const { resources, registry, operations, atomic } = inspect(api);
  // Atomic pushes when the api advertises the extension, unless opted out;
  // an explicit path overrides what reflection found.
  const atomicPath = Option.match(Option.fromUndefinedOr(options.atomic), {
    onNone: () => Option.map(atomic, (ref) => ref.path),
    onSome: (setting) => (setting === false ? Option.none() : Option.some(setting.path)),
  });
  const keyValueStore = Option.fromUndefinedOr(options.keyValueStore);

  // A durable key/value store makes the ledger durable too, unless the app names one.
  const ledger = Option.orElse(Option.fromUndefinedOr(options.ledger), () =>
    Option.map(keyValueStore, (store) => Ledger.keyValue(store))
  );
  // The durable client store over the same key/value store, unless the app names one.
  const clientStore = Option.getOrElse(
    Option.orElse(Option.fromUndefinedOr(options.store), () =>
      Option.map(keyValueStore, (store) =>
        ClientStore.layerKeyValue().pipe(
          Layer.provide(Layer.succeed(KeyValueStore.KeyValueStore)(store))
        )
      )
    ),
    () => ClientStore.layerMemory
  );

  const backendLayer = Layer.effect(Backend.Backend)(
    JsonApiBackend.make({
      // The client is the user's own, so the REST API sees the user's credentials.
      authorizeWrite: JsonApiBackend.upstreamAuthorizes,
      baseUrl: options.baseUrl,
      resources,
      mutators: registry.mutators,
      operations,
      ...Option.match(atomicPath, { onNone: () => ({}), onSome: (path) => ({ atomic: { path } }) }),
      ...Option.match(Option.fromUndefinedOr(options.queryEncoder), {
        onNone: () => ({}),
        onSome: (query) => ({ query }),
      }),
      ...Option.match(Option.fromUndefinedOr(options.includes), {
        onNone: () => ({}),
        onSome: (includes) => ({ includes }),
      }),
      ...Option.match(ledger, { onNone: () => ({}), onSome: (store) => ({ ledger: store }) }),
      ...Option.match(Option.fromUndefinedOr(options.requestTimeout), {
        onNone: () => ({}),
        onSome: (requestTimeout) => ({ requestTimeout }),
      }),
    })
  );
  const authLayer = Layer.succeed(Authorization.AuthPolicy)(authPolicy(resources));

  const serverLayer = SyncRoom.layer.pipe(Layer.provide(backendLayer), Layer.provide(authLayer));
  const transportLayer = Transport.layerInMemory(options.clientGroupId).pipe(
    Layer.provide(serverLayer)
  );

  // Interval pull is now a core sync-loop concern (default 5s, opt-out with
  // `Option.none()`); no bespoke poll loop in `start`.
  const pullInterval = options.pullInterval ?? Option.some<Duration.Input>(Duration.seconds(5));
  const pushDebounce = Option.fromUndefinedOr(options.pushDebounce);
  const syncLoop: ClientEngine.SyncLoopOptions = {
    ...Option.match(pullInterval, {
      onNone: () => ({}),
      onSome: (every) => ({ pullInterval: every }),
    }),
    ...Option.match(pushDebounce, {
      onNone: () => ({}),
      onSome: (window) => ({ pushDebounce: window }),
    }),
  };

  return ClientEngine.layer({
    clientId: options.clientId,
    clientGroupId: options.clientGroupId,
    mutators: registry,
    syncLoop,
  }).pipe(Layer.provide(transportLayer), Layer.provide(clientStore));
};

/**
 * Start syncing: run the engine's sync loop. Interval pull, push-on-mutate,
 * pull-on-poke and push+pull-on-reconnect are all scheduled by the core loop
 * (configure the interval/debounce on `layer`'s options). Requires a `Scope` —
 * fork it into the app's runtime and the fibers live until the scope closes.
 */
export const start: Effect.Effect<void, never, ClientEngine.ClientEngine | Scope.Scope> =
  Effect.gen(function* () {
    const engine = yield* ClientEngine.ClientEngine;
    yield* engine.runSync;
  }).pipe(Effect.withSpan("legation-jsonapi/JsonApiSync.start"));
