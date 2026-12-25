/**
 * ServiceWorkerHost
 *
 * The recommended engine host (ADR-0010): runs the ClientEngine inside the
 * per-origin service-worker singleton — engine sync loop + mirror
 * serving over a BroadcastChannel. Durable state belongs in the
 * IndexedDbClientStore layer, so a killed worker rehydrates losslessly.
 *
 * The engine stays host-agnostic: the same `run` works on the main thread
 * (the documented degraded mode) since it only needs BroadcastChannel.
 *
 * Background Sync is composed in, opt-in: install
 * `BackgroundSync.listen({ identity })` at the top level of the worker script and pass
 * the listener as `backgroundSync`, and the host answers the library's `sync`
 * tag by flushing the journal through `ClientEngine.push` — so a write
 * journaled offline lands after its tab has closed — and registers the tag
 * when the journal cannot drain now (a mutation journaled offline, or a push
 * that failed terminally; never an online write). Periodic Background Sync stays app code
 * (a `periodicsync` listener calling `ClientEngine.pull`); see
 * `BackgroundSync` for why.
 *
 * To evict HTTP-cache entries as collection changes land, fork
 * `HttpCacheInvalidation.invalidateOnChanges` alongside `run` in the same
 * scope — kept out of the host so it stays an opt-in composition:
 *
 * ```ts
 * yield* ServiceWorkerHost.run({ identity: currentFingerprint });
 * yield* HttpCacheInvalidation.invalidateOnChanges({
 *   store,
 *   changes: HttpCacheInvalidation.collectionChanges(engine.engineEvents),
 * });
 * ```
 *
 * A worker that also answers JSON:API `GET`s from the replica (the façade,
 * ADR-0029 — `JsonApiFacade` in `@thomasfosterau/legation-jsonapi`) needs what the host
 * knows: {@link start} serves exactly as {@link run} does and returns the
 * {@link Host} — the engine and the registrations the host holds on the
 * mirrors' behalf, the ledger the façade's coverage check scans — then
 * leaves the caller to keep the scope open.
 */

import { Defined } from "@thomasfosterau/legation/internal";
import { type Client, ClientStore, type Collection, type Node } from "@thomasfosterau/legation";
import {
  ClientEngine,
  type Coverage,
  EngineHost,
  type HostRequest,
} from "@thomasfosterau/legation/internal";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import type * as BackgroundSync from "./BackgroundSync.js";
import * as IdentityCheck from "./internal/IdentityCheck.js";
import type * as PushPoke from "./PushPoke.js";
import * as BroadcastMirrorChannel from "./BroadcastMirrorChannel.js";

/** Options for {@link start} and {@link run}. */
export interface ServiceWorkerHostOptions {
  /** BroadcastChannel name shared with the mirrors it serves. */
  readonly channelName?: string;
  /**
   * Who is signed in **now**, as for `BackgroundSync.listen`: read before each push, pull and
   * server read the engine makes, which fails while the engine's replica is stamped for someone
   * else, so one user's unsent writes never go out as another. Keep it cheap: a stored fingerprint
   * rather than a request. An app with no sign-in passes `BackgroundSync.identityUnchecked`.
   */
  readonly identity: BackgroundSync.IdentitySource;
  /**
   * The collection registry mirrors' `related` registrations resolve against
   * (forwarded to {@link EngineHost.run}). Pass it whenever mirrors use
   * relational reads.
   */
  readonly registry?: Collection.CollectionRegistry;
  /**
   * The node graph and URL-keyed reads for `SubscribeUrl` registrations:
   * a page with no `Client` posts `{ _tag: "SubscribeUrl",
   * mirrorId, url }` on the channel and the host pins the URL's windows
   * under that id — forwarded to {@link EngineHost.run}. Build `urls` with
   * `JsonApiQuery.urlReads(nodes)` from `@thomasfosterau/legation-jsonapi`.
   */
  readonly nodes?: Node.NodeRegistry;
  readonly urls?: Client.UrlReads;
  /**
   * The worker's Background Sync listener, from
   * `BackgroundSync.listen({ identity })` at the top level of the worker script. The host
   * attaches its engine for as long as it serves: the listener's `sync`
   * events — including one that woke the worker before the host had booted —
   * flush the journal through `push`, and the tag is registered when the
   * journal cannot drain now (offline, or a terminally failed push). Unset, no listener is served and `sync` events are not flushed.
   */
  readonly backgroundSync?: BackgroundSync.Listener;
  /**
   * Finish offline attachments (ADR-0039) under Background Sync: the engine's
   * attachment queue and store, `{ queue, store }`. A `sync` event then uploads
   * the queued files and pushes the mutations they held. It does nothing
   * without `backgroundSync`; while the worker runs, `Client.make({ attachments })`
   * does the same work on its interval.
   */
  readonly attachments?: BackgroundSync.AttachmentWork;
  /**
   * Web Push as a poke carrier: install `PushPoke.listen({ identity })`
   * at the top level of the worker script and pass it here. The host attaches
   * its engine, so a recognised push registers the Background Sync (or pulls,
   * with `action: "pull"`) once the replica's identity checks out. Unset, the
   * library's push is not answered.
   */
  readonly pushPoke?: PushPoke.Listener;
  /**
   * Host-request handlers to serve beside the introspection kinds,
   * forwarded to {@link EngineHost.run} — `Devtools.hostRequests(engine,
   * store)` from `@thomasfosterau/legation-devtools`, say, so a tab's
   * devtools can drive this engine.
   */
  readonly requests?: ReadonlyArray<HostRequest.Handler>;
  /**
   * How long a cold host holds its engine's pulls for a tab's server-rendered
   * snapshot, forwarded to {@link EngineHost.run}: a worker started
   * over an empty store waits up to this long for the first `hydrate` request
   * before its sync loop's first pull, so the snapshot wins. Needs the
   * engine's `ClientStore` in context; unset, nothing is held.
   */
  readonly hydrationWindow?: Duration.Input | undefined;
}

/** The default channel name; Mirror setups should use the same one. */
export const defaultChannelName = "legation";

/** The serving host: the engine it serves and what it holds for the mirrors. */
export interface Host {
  /** The engine the host serves — the replica a façade reads (`ClientView.fromEngine(engine)`). */
  readonly engine: ClientEngine.ClientEngine;
  /**
   * The registrations the host holds on its mirrors' behalf at this moment
   * (`EngineHost.Host.registrations`): the ledger a façade's coverage check
   * scans, `Coverage.coverageOf(nodes, view.query, host.registrations)`.
   */
  readonly registrations: Effect.Effect<ReadonlyArray<Coverage.Entry>>;
}

/**
 * Start the host: serve mirrors over the broadcast channel and start the
 * engine's sync loop (pull on poke, push+pull on reconnect), then return
 * the {@link Host}. Both the host and `runSync` fork their fibers into the
 * surrounding scope, so the caller must keep that scope open for as long
 * as it serves (`Effect.never`, as {@link run} does); closing it stops
 * serving.
 */
export const start: (
  options: ServiceWorkerHostOptions
) => Effect.Effect<Host, never, ClientEngine.ClientEngine | Scope.Scope> = Effect.fn(
  "legation-browser/ServiceWorkerHost.start"
)(function* (options) {
  const {
    channelName = defaultChannelName,
    registry,
    nodes,
    urls,
    backgroundSync,
    pushPoke,
  } = options;
  const engine = yield* ClientEngine.ClientEngine;
  // The engine's store, when it is still in context (as it is under
  // `ClientEngine.layer`): given it, the host serves the introspection kinds,
  // so a tab's `Introspection.fromMirror` (and devtools) can read this engine.
  const store = yield* Effect.serviceOption(ClientStore.ClientStore);
  const channel = yield* BroadcastMirrorChannel.make(channelName);
  const host = yield* EngineHost.run({
    channel,
    engine,
    ...Option.match(store, { onNone: () => ({}), onSome: (value) => ({ store: value }) }),
    requests: options.requests ?? [],
    hydrationWindow: options.hydrationWindow,
    ...Defined.fields({ registry, nodes, urls }),
  });
  yield* IdentityCheck.guard(engine, options.identity);
  yield* engine.runSync;
  if (backgroundSync !== undefined) {
    yield* backgroundSync.serve(engine, Defined.fields({ attachments: options.attachments }));
  }
  if (pushPoke !== undefined) yield* pushPoke.serve(engine);
  return { engine, registrations: host.registrations };
});

/**
 * Run the host: {@link start}, then serve forever. NEVER returns — both the
 * host and `runSync` fork their fibers into the surrounding scope, so
 * returning would let a caller's `Effect.scoped` tear the whole host down
 * immediately. Interrupt it / close the scope to stop serving.
 */
export const run = (
  options: ServiceWorkerHostOptions
): Effect.Effect<never, never, ClientEngine.ClientEngine | Scope.Scope> =>
  start(options).pipe(Effect.andThen(Effect.never));
