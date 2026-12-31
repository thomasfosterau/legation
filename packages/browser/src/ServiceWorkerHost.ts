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
import {
  Accounts,
  Client,
  ClientStore,
  type Collection,
  Identity,
  Mutation,
  type Node,
  Problems,
  type SealError,
  type StoreError,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  type ClientView,
  type Coverage,
  EngineHost,
  HostRequest,
  Mirror,
} from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { KeyValueStore } from "effect/persistence";
import type * as BackgroundSync from "./BackgroundSync.js";
import * as IdentityCheck from "./internal/IdentityCheck.js";
import * as TabSession from "./internal/TabSession.js";
import * as Tenancy from "./internal/Tenancy.js";
import type * as PushPoke from "./PushPoke.js";
import * as BroadcastMirrorChannel from "./BroadcastMirrorChannel.js";
import * as TabAccounts from "./TabAccounts.js";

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
  /**
   * Several accounts on the device, from {@link openAccounts}: the engine in context must be built
   * over them (`accounts.replicas`, `Accounts.layer(accounts)`). The host then serves the active
   * account alone, on a channel of its own, and moves the engine to another when a tab asks: a tab
   * joins with {@link connect}, never on `channelName` itself.
   */
  readonly accounts?: Accounts.Accounts;
  /**
   * Run before each push, pull and server read (`ClientEngine.guardRequests`): the request waits
   * for it, and fails with its error. While a session is over and nobody signed out, hold pushes and
   * pulls with it, fail reads, and let `identity` go on naming the user it was. The replica then
   * answers reads and takes writes, and sync goes on once the same user has signed in again.
   */
  readonly guardRequests?: ClientEngine.RequestCheck;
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

/** The active account's host, while it is served. */
interface Serving {
  readonly identity: Identity.Fingerprint;
  readonly host: EngineHost.Host;
  readonly scope: Scope.Closeable;
}

/**
 * Serve the active account on its own channel, and move the engine when a tab of another asks. The
 * old channel closes before the engine moves and the new one opens after, so nothing a tab sends
 * reaches an account it was not started for, and no tab hears another account's rows.
 */
const serveAccounts = Effect.fnUntraced(function* (options: {
  readonly accounts: Accounts.Accounts;
  readonly engine: ClientEngine.ClientEngine;
  readonly identity: BackgroundSync.IdentitySource;
  readonly channelName: string;
  readonly serve: (name: string) => Effect.Effect<EngineHost.Host, never, Scope.Scope>;
}): Effect.fn.Return<Pick<Host, "registrations">, never, Scope.Scope> {
  const { accounts, engine, identity, channelName } = options;
  const scope = yield* Effect.scope;
  const serving = yield* Ref.make(Option.none<Serving>());
  const opening = yield* Semaphore.make(1);
  const joining = yield* Semaphore.make(1);

  const active = Effect.map(accounts.list, (all) =>
    Array.findFirst(all, ({ state }) => state === "active").pipe(
      Option.match({ onNone: () => Identity.anonymous, onSome: (account) => account.identity })
    )
  );
  const stop = Effect.flatMap(
    Ref.getAndSet(serving, Option.none()),
    Option.match({
      onNone: () => Effect.void,
      onSome: ({ host, scope: held }) =>
        Effect.andThen(host.releaseAll, Scope.close(held, Exit.void)),
    })
  );
  const serveActive = Effect.gen(function* () {
    const now = yield* active;
    if (Option.exists(yield* Ref.get(serving), (held) => held.identity === now)) return;
    yield* stop;
    const own = yield* Scope.fork(scope);
    const host = yield* options
      .serve(Tenancy.channelNameFor(channelName, now))
      .pipe(Scope.provide(own));
    yield* Ref.set(serving, Option.some({ identity: now, host, scope: own }));
  }).pipe(Semaphore.withPermit(opening), Effect.uninterruptible);

  // However the engine is moved, the worker's own code included.
  yield* engine.beforeReset(Effect.acquireRelease(stop, () => Effect.forkIn(serveActive, scope)));
  yield* serveActive;

  const join = Effect.fnUntraced(
    function* (asked: {
      readonly identity: Identity.Fingerprint;
      readonly last?: Accounts.Last;
    }): Effect.fn.Return<TabAccounts.Joined, ClientView.ClientViewError> {
      const signedIn = Predicate.isSymbol(identity) ? asked.identity : yield* identity;
      if (signedIn !== asked.identity) return { _tag: "IdentityChanged" };
      const now = yield* active;
      const isMoving = now !== signedIn;
      if (isMoving && now !== Identity.anonymous && asked.last === undefined) {
        return { _tag: "Undecided", last: now };
      }
      if (isMoving) {
        yield* stop;
        // `last` is not consulted when leaving the signed-out replica, so neither answer matters.
        const refused = yield* accounts.switchTo(signedIn, { last: asked.last ?? "lock" }).pipe(
          Effect.as(Option.none<SealError>()),
          Effect.catchTag("SealError", (error) => Effect.succeedSome(error)),
          Effect.ensuring(serveActive)
        );
        if (Option.isSome(refused)) {
          const { reason, message } = refused.value;
          return { _tag: "NotLocked", last: now, reason, message };
        }
      }
      yield* serveActive;

      return { _tag: "Joined" };
    },
    // A tab that closes or gives up waiting does not cut a move short.
    Effect.uninterruptible,
    Semaphore.withPermit(joining)
  );
  yield* EngineHost.serveRequests({
    channel: yield* BroadcastMirrorChannel.make(controlChannelName(channelName)),
    requests: [
      ...TabAccounts.handlers(accounts),
      HostRequest.handler(TabAccounts.requests.join, join),
    ],
  });

  return {
    registrations: Effect.flatMap(
      Ref.get(serving),
      Option.match({
        onNone: () => Effect.succeed([]),
        onSome: ({ host }) => host.registrations,
      })
    ),
  };
});

/** The channel a worker answers account requests on, whichever account it serves. */
const controlChannelName = (channelName: string): string => `${channelName}/accounts`;

/** Options for {@link openAccounts}: `Accounts.open`'s, for a worker. */
export interface OpenAccountsOptions extends Omit<Accounts.Options, "identity" | "last"> {
  /** {@inheritDoc ServiceWorkerHostOptions.identity} */
  readonly identity: Effect.Effect<Identity.Fingerprint | undefined>;
}

/**
 * Open the device's accounts in a worker, which has no user to ask what becomes of one that never
 * signed out: where whoever is signed in now is someone else, the last account stays the active one,
 * sending nothing, until a tab says.
 */
export const openAccounts: (
  options: OpenAccountsOptions
) => Effect.Effect<
  Accounts.Accounts,
  StoreError | SealError,
  KeyValueStore.KeyValueStore | Scope.Scope
> = Effect.fn("legation-browser/ServiceWorkerHost.openAccounts")(function* (options) {
  const open = (identity: Identity.Fingerprint) => Accounts.open({ ...options, identity });
  return yield* open((yield* options.identity) ?? Identity.anonymous).pipe(
    // Its own account is never undecided.
    Effect.catchTag("AccountUndecided", ({ last }) =>
      open(last).pipe(Effect.catchTag("AccountUndecided", Effect.die))
    )
  );
});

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
  const serve = (name: string) =>
    Effect.flatMap(BroadcastMirrorChannel.make(name), (channel) =>
      EngineHost.run({
        channel,
        engine,
        ...Option.match(store, { onNone: () => ({}), onSome: (value) => ({ store: value }) }),
        requests: options.requests ?? [],
        hydrationWindow: options.hydrationWindow,
        ...Defined.fields({ registry, nodes, urls }),
      })
    );
  const { registrations } =
    options.accounts === undefined
      ? yield* serve(channelName)
      : yield* serveAccounts({
          accounts: options.accounts,
          engine,
          identity: options.identity,
          channelName,
          serve,
        });
  if (options.guardRequests !== undefined) yield* engine.guardRequests(options.guardRequests);
  yield* IdentityCheck.guard(engine, options.identity);
  yield* engine.runSync;
  const open = options.accounts?.replicas.open;
  if (backgroundSync !== undefined) {
    yield* backgroundSync.serve(engine, Defined.fields({ attachments: options.attachments, open }));
  }
  if (pushPoke !== undefined) yield* pushPoke.serve(engine, Defined.fields({ open }));

  return { engine, registrations };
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

/** Options for {@link connect}. */
export interface ConnectOptions<Graph extends Node.NodeRegistry = Node.NodeRegistry> {
  readonly nodes: Graph;
  readonly mutations: Mutation.MutatorRegistry;
  /**
   * Who is signed in **now**, read each time: the same answer the worker's own `identity` gives.
   * Read as the tab starts, at each {@link TabAccounts.TabAccounts.switchTo}, and when another tab opens.
   */
  readonly identity: Effect.Effect<Identity.Fingerprint>;
  /**
   * What becomes of an account that was active and never signed out, if this tab starts for
   * another. Without it the tab waits, and says so on {@link TabAccounts.TabAccounts.undecided}.
   */
  readonly last?: Accounts.Last;
  /** The worker's `channelName`. Defaults to {@link defaultChannelName}. */
  readonly channelName?: string;
  /** URL-keyed reads, as for `Client.make`. */
  readonly urls?: Client.UrlReads;
}

/** A tab's Client over a worker's engine, and the accounts it can move between. */
export interface Connected<Graph extends Node.NodeRegistry = Node.NodeRegistry> {
  /** One Client for the tab's life, reading whichever account the tab is on. */
  readonly client: Client.Client<Graph>;
  readonly accounts: TabAccounts.TabAccounts;
}

/**
 * Connect a tab to a service worker that holds several accounts
 * ({@link ServiceWorkerHostOptions.accounts}). The tab asks to be served whoever is signed in, and is
 * served nothing while another account is active.
 */
export const connect: <Graph extends Node.NodeRegistry>(
  options: ConnectOptions<Graph>
) => Effect.Effect<Connected<Graph>, never, Scope.Scope> = Effect.fn(
  "legation-browser/ServiceWorkerHost.connect"
)(function* <Graph extends Node.NodeRegistry>(options: ConnectOptions<Graph>) {
  const channelName = options.channelName ?? defaultChannelName;
  const control = yield* Mirror.make({
    channel: yield* BroadcastMirrorChannel.make(controlChannelName(channelName)),
    mutators: Mutation.registry([]),
  });

  const begin = Effect.fnUntraced(function* (session: TabSession.Session) {
    const ask = Effect.flatMap(session.last, (last) =>
      control.request(TabAccounts.requests.join, { identity: session.identity, ...last })
    ).pipe(
      // A worker that is still starting, or was killed, hears nothing: ask until one answers.
      Effect.retry({ while: ({ reason }) => reason === "Unanswered" }),
      Effect.flatMap(
        Match.valueTags({
          Joined: () => session.served,
          Undecided: ({ last }) => session.undecided(last),
          IdentityChanged: () => session.over,
          NotLocked: ({ last, reason, message }) =>
            session.notLocked(last, new TabAccounts.TabAccountsError({ reason, message })),
        })
      ),
      Effect.catch((error) => session.failed(TabAccounts.errorOf(error)))
    );
    yield* Effect.forkScoped(ask);
    yield* Effect.forkScoped(Effect.andThen(session.ended, session.over));
  });

  const {
    view,
    identity: account,
    switchTo,
    undecided,
  } = yield* TabSession.make({
    channelName,
    identity: options.identity,
    mutations: options.mutations,
    last: Option.fromUndefinedOr(options.last),
    changed: Problems.report(new TabAccounts.IdentityChanged()),
    begin,
  });

  return {
    client: Client.fromView(
      options.nodes,
      view,
      options.urls === undefined ? {} : { urls: options.urls }
    ),
    accounts: {
      list: Effect.mapError(control.request(TabAccounts.requests.list, {}), TabAccounts.errorOf),
      remove: (identity) =>
        control
          .request(TabAccounts.requests.remove, { identity })
          .pipe(Effect.mapError(TabAccounts.errorOf), Effect.asVoid),
      resume: (identity) =>
        control
          .request(TabAccounts.requests.resume, { identity })
          .pipe(Effect.mapError(TabAccounts.errorOf), Effect.asVoid),
      ...TabAccounts.unlockingOver(control, account),
      switchTo,
      undecided,
    },
  };
});
