/**
 * ElectedHost
 *
 * Built-in multi-tab leader election for the no-service-worker degraded
 * topology: exactly one tab runs the full host (ADR-0010's
 * main-thread path — `ClientEngine` + durable store + transports +
 * `BroadcastMirrorChannel` serving), every other tab mirrors it, and a
 * dying leader's replacement resumes the SAME client identity against the
 * SAME durable store — same journal, same rows, same cookie, so the CVR
 * conversation picks up where it left off (ADR-0010).
 *
 * Election is the Web Locks API (`navigator.locks`), held for the tab's
 * whole lifetime once won, unless someone else signs in: a tab hosts and
 * mirrors only for the user it started for ({@link ElectedHostOptions.identity}). A tab that
 * loses (or is still waiting) mirrors over the same `BroadcastChannel` name
 * the elected tab hosts on; when its turn comes, the browser grants the
 * lock and this module boots the host in place, so the app's `Client`
 * never needs to be rebuilt — {@link run} hands back one `Client` whose
 * underlying view swaps itself from mirror to host, and a `role` stream
 * purely for observability (devtools, a debug badge).
 *
 * Environments without `navigator.locks` (some embedded webviews) get a
 * documented fallback, not a polyfill: this module reports a
 * {@link LocksUnavailable} problem and becomes the host immediately, which is only correct for a single tab —
 * see the package README's topology section.
 */
import type { Collection, Mutation, Node, Query, StoreError } from "@thomasfosterau/legation";
import {
  Accounts,
  Attachment,
  Client,
  ClientStore,
  type Identity,
  Problems,
  type Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  ClientView,
  Defined,
  EngineHost,
  type HostRequest,
  Mirror,
  Subscriptions,
} from "@thomasfosterau/legation/internal";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { KeyValueStore } from "effect/persistence";
import * as BackgroundSync from "./BackgroundSync.js";
import * as BroadcastMirrorChannel from "./BroadcastMirrorChannel.js";
import * as SwitchingView from "./internal/SwitchingView.js";
import * as TabSession from "./internal/TabSession.js";
import * as Tenancy from "./internal/Tenancy.js";
import * as ServiceWorkerHost from "./ServiceWorkerHost.js";
import * as TabAccounts from "./TabAccounts.js";

/** The channel name of one user's tabs. */
export { channelNameFor } from "./internal/Tenancy.js";

/**
 * `navigator.locks` is unavailable, so this tab became the host at once. That
 * is only correct for a single tab: two tabs would each host the same client
 * group (see the README's topology section).
 */
export class LocksUnavailable extends Schema.TaggedClass<
  LocksUnavailable,
  { readonly brand: unique symbol }
>()("LocksUnavailable", {
  /** The client group the tab hosts. */
  clientGroupId: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      "ElectedHost: navigator.locks is unavailable, so this tab became host immediately. " +
      "This is only correct for a single tab; see the README's topology docs."
    );
  }
}

/**
 * Someone else signed in since this tab started, so it neither hosts nor
 * syncs any more: its reads and writes are for a user who is gone. Reload the
 * tab to start it for the user signed in now.
 */
export class IdentityChanged extends Schema.TaggedClass<
  IdentityChanged,
  { readonly brand: unique symbol }
>()("IdentityChanged", {
  /** The client group the tab belongs to. */
  clientGroupId: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      "ElectedHost: the signed-in user changed after this tab started, so it stopped hosting. " +
      "Reload the tab to sync as the current user."
    );
  }
}

/** Whether this tab is currently serving the engine or mirroring another tab's. */
export type Role = "host" | "mirror";

/** Options for {@link run}. */
export interface ElectedHostOptions<
  Graph extends Node.NodeRegistry = Node.NodeRegistry,
> extends HostingOptions<Graph> {
  /**
   * Who is signed in **now**: an Effect that reads it each time (the session
   * cookie, or a request for the session), never the value the page loaded
   * with. Read when the tab starts, again before it hosts, and again when a
   * tab for this group opens: a tab whose user is no longer the one signed in
   * does not host, or stops hosting, and reports {@link IdentityChanged}. The
   * store in `dependencies` must be opened for the same fingerprint. An app
   * with no sign-in passes `BackgroundSync.identityUnchecked`.
   */
  readonly identity: Effect.Effect<Identity.Fingerprint> | typeof BackgroundSync.identityUnchecked;
  /**
   * `ClientStore` (durable — pair {@link IndexedDbClientStore}) and
   * `ClientTransport`, composed as a Layer so winning the election is what
   * triggers connecting: nothing here opens a socket or an IndexedDB
   * transaction until this tab is actually elected, keeping a losing (or
   * still-waiting) tab's footprint to the mirror alone.
   *
   * A store that fails to open fails the layer with a `StoreError`
   * (`IndexedDbClientStore`'s layers do): {@link run} fails with it when
   * the tab hosts at once, and otherwise logs it and keeps the tab
   * mirroring. To recover instead, catch it on the layer (a fallback store).
   */
  readonly dependencies: Layer.Layer<
    ClientStore.ClientStore | Transport.ClientTransport,
    StoreError
  >;
  /**
   * `false` where strangers share the browser ({@link Client.MakeOptions.keepAnonymous}): a sign-in
   * then sets the signed-out user's unsent files aside. Give the store in `dependencies` the same value.
   */
  readonly keepAnonymous?: boolean;
}

/** What {@link run} and {@link runAccounts} both take. */
export interface HostingOptions<Graph extends Node.NodeRegistry = Node.NodeRegistry> {
  /** The Web Lock name AND the sync-protocol client group — one election per group. */
  readonly clientGroupId: Client.ClientGroupId;
  /** The node graph the tab's Client reads, which types its rows (`Client.ResolvedRow`). */
  readonly nodes: Graph;
  readonly mutations: Mutation.MutatorRegistry;
  /**
   * The engine's client identity while this tab hosts. Defaults to
   * `host-${clientGroupId}` — deterministic and shared by construction, so
   * whichever tab wins resumes the SAME journal/rows/cookie regardless of
   * which physical tab or random id it happens to be (a fresh random id
   * per boot would fork the mutation-id sequence and orphan whatever the
   * old host had already journaled).
   */
  readonly hostClientId?: string;
  /**
   * BroadcastChannel name for this group. Defaults to
   * {@link ServiceWorkerHost.defaultChannelName}. Tabs meet on
   * {@link channelNameFor} it and their user, or on the name itself with
   * `BackgroundSync.identityUnchecked`.
   */
  readonly channelName?: string;
  /** Forwarded to {@link EngineHost.run} for mirrors' `related` registrations. */
  readonly registry?: Collection.CollectionRegistry;
  /**
   * URL-keyed reads: lets the returned Client `subscribe(url)`, and
   * — with `nodes` — lets the hosting tab answer `SubscribeUrl` from pages
   * without a Client (forwarded to {@link EngineHost.run}).
   */
  readonly urls?: Client.UrlReads;
  readonly queries?: Query.QueryRegistry;
  readonly syncLoop?: ClientEngine.SyncLoopOptions;
  /** Override for tests/non-browser injection. Defaults to `navigator.locks`. */
  readonly locks?: LockManager;
  /**
   * Host-request handlers the elected tab serves beside the introspection and
   * `hydrate` kinds (forwarded to {@link EngineHost.run}, as
   * `ServiceWorkerHost` does): `Devtools.hostRequests(engine, store)` from
   * `@thomasfosterau/legation-devtools`, say.
   */
  readonly requests?: ReadonlyArray<HostRequest.Handler>;
  /**
   * How long a newly elected host over an empty store holds its engine's
   * pulls for a tab's server-rendered snapshot, forwarded to
   * {@link EngineHost.run}. Unset, nothing is held.
   */
  readonly hydrationWindow?: Duration.Input | undefined;
  /** {@inheritDoc ServiceWorkerHost.ServiceWorkerHostOptions.guardRequests} */
  readonly guardRequests?: ClientEngine.RequestCheck;
  /**
   * Offline attachments (ADR-0039), as `Client.make` takes them: while this tab hosts, a mutation
   * waits for the files its args name, and the queue uploads and downloads. Every tab builds its
   * queue over the same durable `KeyValueStore` and calls `put` on it, hosting or not: the hosting
   * tab's next round finds the file there. A round waits for {@link guardRequests} as a push does.
   */
  readonly attachments?: Attachment.Attached;
}

/** What {@link run} returns: one stable Client for the tab, and a stream of its host/mirror role. */
export interface ElectedHost<Graph extends Node.NodeRegistry = Node.NodeRegistry> {
  /**
   * One stable Client for the tab's whole lifetime: reads and writes go
   * through the mirror until this tab is elected, and through the owned
   * engine from that point on — the switch is transparent to callers (a
   * live `observe`/`related` re-hydrates from the new tier; explicit
   * `subscribe` pins are replayed onto it).
   */
  readonly client: Client.Client<Graph>;
  /** Purely observational — devtools/debug UI. Never drives application logic. */
  readonly role: Stream.Stream<Role>;
}

/** Resolve the ambient `navigator.locks`, `undefined` where it (or `navigator`) doesn't exist. */
const globalLocks = (): LockManager | undefined => globalThis.navigator?.locks;

/**
 * Wait to be granted `name` (Web Lock, exclusive mode), then hold it until
 * this effect's scope closes. While waiting, interruption aborts the
 * pending request (`LockManager.request`'s own `signal` option) instead of
 * leaving it queued forever.
 */
const electLeader = (locks: LockManager, name: string): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<() => void>((resume, signal) => {
      locks
        .request(
          name,
          { mode: "exclusive", signal },
          () =>
            new Promise<void>((resolveHeld) => {
              resume(Effect.succeed(() => resolveHeld()));
            })
        )
        .catch(() => undefined); // interrupted before ever winning: nothing to resume
    }),
    (release) => Effect.sync(release),
    { interruptible: true }
  ).pipe(Effect.asVoid);

/** The engine's client id while a tab hosts. */
const hostClientIdOf = (options: HostingOptions): string =>
  options.hostClientId ?? `host-${options.clientGroupId}`;

/** Run the engine and serve it to the other tabs, for the scope's life. */
const host = Effect.fnUntraced(function* (
  options: HostingOptions,
  wiring: {
    readonly channelName: string;
    readonly dependencies: Context.Context<ClientStore.ClientStore | Transport.ClientTransport>;
    readonly requests: ReadonlyArray<HostRequest.Handler>;
    readonly accounts?: Accounts.Accounts;
    readonly keepAnonymous?: boolean | undefined;
  }
): Effect.fn.Return<ClientEngine.ClientEngine, never, Scope.Scope> {
  // One counted voice for both fronts over this engine — the host
  // serving other tabs and this tab's own view — so a mirror releasing
  // a window never drops one this tab's Client still pins.
  // The dependencies are built by the caller, not provided to the engine alone,
  // so the host is handed the same store the engine runs over: given it, the
  // host serves the introspection and `hydrate` request kinds.
  const { attachments, guardRequests } = options;
  const keepAnonymous = Defined.fields({ keepAnonymous: wiring.keepAnonymous });
  const engine = Subscriptions.counted(
    yield* ClientEngine.make({
      clientId: hostClientIdOf(options),
      clientGroupId: options.clientGroupId,
      mutators: options.mutations,
      ...Defined.fields({
        queries: options.queries,
        syncLoop: options.syncLoop,
        accounts: wiring.accounts?.replicas,
        pushGate: attachments?.queue.gate,
        identityScoped: attachments && Attachment.identityScoped(attachments.queue, keepAnonymous),
      }),
      ...keepAnonymous,
    }).pipe(Effect.provideContext(wiring.dependencies))
  );
  if (guardRequests !== undefined) yield* engine.guardRequests(guardRequests);
  const store = Context.get(wiring.dependencies, ClientStore.ClientStore);
  yield* EngineHost.run({
    channel: yield* BroadcastMirrorChannel.make(wiring.channelName),
    engine,
    store,
    requests: [...wiring.requests, ...(options.requests ?? [])],
    hydrationWindow: options.hydrationWindow,
    nodes: options.nodes,
    ...Defined.fields({ registry: options.registry, urls: options.urls }),
  });
  yield* Effect.forkScoped(engine.runSync);
  if (attachments !== undefined) {
    yield* Attachment.runRounds(attachments, {
      store,
      dropIfPending: engine.dropIfPending,
      push: Effect.ignore(engine.push),
      ...Defined.fields({ accounts: wiring.accounts?.replicas }),
      before: Predicate.isFunction(guardRequests)
        ? Effect.suspend(() => guardRequests("push"))
        : (guardRequests ?? Effect.void),
    });
  }

  return engine;
});

/**
 * Elect this tab into hosting `clientGroupId`'s engine — full main-thread
 * host (ADR-0010) while the lock is held, a mirror over the same channel
 * otherwise — and hand back one `Client` that works unchanged across the
 * transition, plus a `role` stream for observability.
 *
 * Fails with the `StoreError` of `dependencies` only where there is no
 * `navigator.locks` and the tab becomes the host at once; an elected tab
 * whose dependencies fail logs the failure and keeps mirroring.
 */
export const run: <Graph extends Node.NodeRegistry>(
  options: ElectedHostOptions<Graph>
) => Effect.Effect<ElectedHost<Graph>, StoreError, Scope.Scope> = Effect.fn(
  "legation-browser/ElectedHost.run"
)(function* <Graph extends Node.NodeRegistry>(options: ElectedHostOptions<Graph>) {
  const name = options.channelName ?? ServiceWorkerHost.defaultChannelName;
  const { channelName, current, ended, announce } =
    options.identity === BackgroundSync.identityUnchecked
      ? Tenancy.unchecked(name)
      : yield* Tenancy.make(name, options.identity);
  yield* announce;
  const locks = options.locks ?? globalLocks();
  const scope = yield* Effect.scope;

  const makeMirror = Effect.flatMap(BroadcastMirrorChannel.make(channelName), (channel) =>
    Mirror.make({ channel, mutators: options.mutations })
  );
  // A child of the caller's scope, so a tab still mirroring at shutdown
  // releases its channel and heartbeat; becoming host closes it earlier.
  const mirrorScope = yield* Scope.fork(scope);
  const mirror = yield* Scope.provide(makeMirror, mirrorScope);

  const viewRef = yield* SubscriptionRef.make<ClientView.ClientView>(mirror);
  const roleRef = yield* SubscriptionRef.make<Role>("mirror");

  const becomeHost = Effect.fnUntraced(function* () {
    const engine = yield* host(options, {
      channelName,
      dependencies: yield* Layer.build(options.dependencies),
      requests: [],
      keepAnonymous: options.keepAnonymous,
    });
    yield* SubscriptionRef.set(viewRef, ClientView.fromEngine(engine));
    yield* SubscriptionRef.set(roleRef, "host");
    // The mirror is no longer reachable through the switching view (and,
    // being the same tab, could never mirror its own broadcast anyway) —
    // release its heartbeat/channel rather than leave it running inert.
    yield* Scope.close(mirrorScope, Exit.void);
  });

  const changed = Problems.report(new IdentityChanged({ clientGroupId: options.clientGroupId }));
  // The client goes back to a mirror before the engine closes, so no call reaches a closed one.
  const stepDown = Effect.fnUntraced(function* () {
    yield* SubscriptionRef.set(viewRef, yield* Scope.provide(makeMirror, scope));
    yield* SubscriptionRef.set(roleRef, "mirror");
    yield* changed;
  });

  // The engine and the lock live in it: closing it is how a tab stops hosting.
  const tenure = yield* Scope.fork(scope);
  if (locks === undefined) {
    yield* Problems.report(new LocksUnavailable({ clientGroupId: options.clientGroupId }));
    // `run` fails with it, so nothing reads the mirror: close it rather than leave it running.
    yield* becomeHost().pipe(
      Scope.provide(tenure),
      Effect.onError((cause) => Scope.close(mirrorScope, Exit.failCause(cause)))
    );
    yield* Effect.forkScoped(
      ended.pipe(Effect.andThen(stepDown()), Effect.andThen(Scope.close(tenure, Exit.void)))
    );
  } else {
    // A failure here (e.g. the durable store or transport failing to
    // construct) leaves this tab mirroring and lets the next one try, rather than crashing
    // the fiber silently — logged so it's visible, not asserted against,
    // since there's nothing more useful to do with it from here.
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        yield* electLeader(locks, options.clientGroupId);
        // The wait may have outlasted the session: its writes would go out as whoever is signed in.
        if (!(yield* current)) {
          yield* changed;
          return;
        }
        yield* becomeHost();
        yield* ended;
        yield* stepDown();
      }).pipe(
        Scope.provide(tenure),
        Effect.tapCause((cause) => Effect.logError("ElectedHost: failed to become host", cause)),
        Effect.ignore,
        Effect.ensuring(Scope.close(tenure, Exit.void))
      )
    );
  }

  const view = yield* SwitchingView.make(viewRef);

  const client = Client.fromView(
    options.nodes,
    view,
    options.urls === undefined ? {} : { urls: options.urls }
  );
  return { client, role: SubscriptionRef.changes(roleRef) };
});

/** Options for {@link runAccounts}. */
export interface ElectedAccountsOptions<
  Graph extends Node.NodeRegistry = Node.NodeRegistry,
> extends HostingOptions<Graph> {
  /**
   * Who is signed in **now**, as {@link ElectedHostOptions.identity}: a fingerprint, or
   * `Identity.anonymous`. The tab starts for it, and moves to it at `accounts.switchTo`.
   */
  readonly identity: Effect.Effect<Identity.Fingerprint>;
  /**
   * How the elected tab opens the device's accounts (`Accounts.open`). A single replica kept before
   * is taken in place, under the ids {@link run} gave it: `clientGroupId` and `hostClientId`.
   */
  readonly accounts: Omit<Accounts.Options, "identity" | "clientId" | "clientGroupId"> & {
    /** The storage the replicas share: `IndexedDbClientStore.layerKeyValueWindow`. */
    readonly storage: Layer.Layer<KeyValueStore.KeyValueStore, StoreError>;
  };
}

/** What {@link runAccounts} returns: {@link ElectedHost}, and the accounts the tab can move between. */
export interface ElectedAccounts<
  Graph extends Node.NodeRegistry = Node.NodeRegistry,
> extends ElectedHost<Graph> {
  readonly accounts: TabAccounts.TabAccounts;
}

/**
 * {@link run} for a device that holds several accounts (ADR-0050). The tab that is elected serves
 * the account it is on, to the tabs on the same one. A tab that moves to another account gives up
 * hosting, or has the hosting tab give it up, and stands for election again.
 *
 * A failure to open the storage is logged, and `accounts.switchTo` fails with it; the tab keeps
 * mirroring.
 */
export const runAccounts: <Graph extends Node.NodeRegistry>(
  options: ElectedAccountsOptions<Graph>
) => Effect.Effect<ElectedAccounts<Graph>, never, Scope.Scope> = Effect.fn(
  "legation-browser/ElectedHost.runAccounts"
)(function* <Graph extends Node.NodeRegistry>(options: ElectedAccountsOptions<Graph>) {
  const locks = options.locks ?? globalLocks();
  if (locks === undefined) {
    yield* Problems.report(new LocksUnavailable({ clientGroupId: options.clientGroupId }));
  }
  const roleRef = yield* SubscriptionRef.make<Role>("mirror");
  // The device's accounts, while this tab hosts.
  const own = yield* Ref.make(Option.none<Accounts.Accounts>());

  /** Host the session's account until the tab leaves it; `false` if another's fate comes first. */
  const serve = Effect.fnUntraced(function* (
    session: TabSession.Session,
    viewRef: SubscriptionRef.SubscriptionRef<ClientView.ClientView>
  ) {
    const { storage, last: _last, ...opening } = options.accounts;
    const accounts = yield* Accounts.open({
      ...opening,
      identity: session.identity,
      ...(yield* session.last),
      clientId: hostClientIdOf(options),
      clientGroupId: options.clientGroupId,
    }).pipe(Effect.provideContext(yield* Layer.build(storage)));
    const engine = yield* host(options, {
      channelName: session.channelName,
      dependencies: yield* Layer.build(Accounts.layer(accounts)),
      requests: TabAccounts.handlers(accounts),
      accounts,
      keepAnonymous: accounts.keepAnonymous,
    });
    yield* Effect.acquireRelease(Ref.set(own, Option.some(accounts)), () =>
      Ref.set(own, Option.none())
    );
    yield* SubscriptionRef.set(viewRef, ClientView.fromEngine(engine));
    yield* SubscriptionRef.set(roleRef, "host");
    yield* session.closeMirror;
    yield* session.served;
  });

  const contest = Effect.fnUntraced(function* (
    session: TabSession.Session,
    viewRef: SubscriptionRef.SubscriptionRef<ClientView.ClientView>
  ): Effect.fn.Return<boolean, StoreError, Scope.Scope> {
    if (locks !== undefined) yield* electLeader(locks, options.clientGroupId);
    // The wait may have outlasted the session: its writes would go out as whoever is signed in.
    if (!(yield* session.current)) return true;
    const isHosting = yield* serve(session, viewRef).pipe(
      Effect.as(true),
      Effect.catchTags({
        AccountUndecided: ({ last }) => Effect.as(session.undecided(last), false),
        SealError: (error) =>
          error.identity === undefined
            ? Effect.as(session.failed(TabAccounts.failureOf(error)), false)
            : Effect.as(session.notLocked(error.identity, TabAccounts.failureOf(error)), false),
      })
    );

    return isHosting ? yield* Effect.never : false;
  });

  const begin: TabSession.Options["begin"] = Effect.fnUntraced(function* (session, viewRef) {
    yield* SubscriptionRef.set(roleRef, "mirror");
    // A host already serving the account answers; one that starts later says so (`session.served`).
    yield* Effect.forkScoped(
      Effect.flatMap(session.mirror, (mirror) =>
        mirror.request(TabAccounts.requests.list, {})
      ).pipe(
        Effect.matchEffect({
          onFailure: ({ reason }) => (reason === "Unanswered" ? Effect.void : session.served),
          onSuccess: () => session.served,
        })
      )
    );
    // The engine and the lock live in it: closing it is how a tab stops hosting.
    const tenure = yield* Scope.fork(yield* Effect.scope);
    // With its account undecided the tab lets others try, and stands again once one has hosted.
    const stand: Effect.Effect<void, StoreError> = Effect.gen(function* () {
      const attempt = yield* Scope.fork(tenure);
      const isDone = yield* contest(session, viewRef).pipe(Scope.provide(attempt));
      yield* Scope.close(attempt, Exit.void);
      if (isDone) return;
      yield* session.hosted;
      yield* stand;
    });
    yield* Effect.forkScoped(
      Effect.raceFirst(stand, session.ended).pipe(
        Effect.andThen(leave(session, viewRef)),
        Effect.catch((error) =>
          Effect.logError("ElectedHost: failed to become host", error).pipe(
            Effect.andThen(
              session.failed(
                new TabAccounts.TabAccountsError({ reason: "Failed", message: error.message })
              )
            )
          )
        ),
        Effect.ensuring(Scope.close(tenure, Exit.void))
      )
    );
  });

  // The client goes back to a mirror before the engine closes, so no call reaches a closed one.
  const leave = Effect.fnUntraced(function* (
    session: TabSession.Session,
    viewRef: SubscriptionRef.SubscriptionRef<ClientView.ClientView>
  ) {
    if (Option.isSome(yield* Ref.get(own))) {
      yield* SubscriptionRef.set(viewRef, yield* session.openMirror);
      yield* SubscriptionRef.set(roleRef, "mirror");
    }
    yield* session.over;
  });

  const { view, identity, mirror, switchTo, undecided } = yield* TabSession.make({
    channelName: options.channelName ?? ServiceWorkerHost.defaultChannelName,
    identity: options.identity,
    mutations: options.mutations,
    last: Option.fromUndefinedOr(options.accounts.last),
    changed: Problems.report(new IdentityChanged({ clientGroupId: options.clientGroupId })),
    begin,
  });

  /** Ask this tab's accounts, or the hosting tab's. */
  const ask = Effect.fnUntraced(function* <A, E extends { readonly message: string }>(
    here: (accounts: Accounts.Accounts) => Effect.Effect<A, E>,
    there: (
      mirror: Mirror.Mirror
    ) => Effect.Effect<A, HostRequest.HostRequestError | TabAccounts.TabAccountsError>
  ) {
    // Waits for a host, which may turn out to be this tab.
    const asked = yield* mirror;
    const orOwn = (otherwise: Effect.Effect<A, TabAccounts.TabAccountsError>) =>
      Effect.flatMap(
        Ref.get(own),
        Option.match({
          onNone: () => otherwise,
          onSome: (accounts) => Effect.mapError(here(accounts), TabAccounts.failureOf),
        })
      );
    return yield* orOwn(
      there(asked).pipe(
        Effect.catchTag("HostRequestError", (error) => Effect.fail(TabAccounts.errorOf(error))),
        // It took over from the host it had asked, or while that was closing.
        Effect.catch((error) => orOwn(Effect.fail(error)))
      )
    );
  });

  return {
    client: Client.fromView(
      options.nodes,
      view,
      options.urls === undefined ? {} : { urls: options.urls }
    ),
    role: SubscriptionRef.changes(roleRef),
    accounts: {
      list: ask(
        (accounts) => accounts.list,
        (asked) => asked.request(TabAccounts.requests.list, {})
      ),
      remove: (removed) =>
        ask(
          (accounts) => accounts.remove(removed),
          (asked) =>
            Effect.asVoid(asked.request(TabAccounts.requests.remove, { identity: removed }))
        ),
      resume: (resumed) =>
        ask(
          (accounts) => accounts.resume(resumed),
          (asked) =>
            Effect.asVoid(asked.request(TabAccounts.requests.resume, { identity: resumed }))
        ),
      methods: ask(
        (accounts) => accounts.methods,
        (asked) => TabAccounts.unlockingOver(asked, identity).methods
      ),
      addMethod: (method, secret) =>
        ask(
          (accounts) => accounts.addMethod(method, secret),
          (asked) => TabAccounts.unlockingOver(asked, identity).addMethod(method, secret)
        ),
      removeMethod: (name) =>
        ask(
          (accounts) => accounts.removeMethod(name),
          (asked) => TabAccounts.unlockingOver(asked, identity).removeMethod(name)
        ),
      unlock: (method, secret) =>
        ask(
          (accounts) => accounts.unlock(method, secret),
          (asked) => TabAccounts.unlockingOver(asked, identity).unlock(method, secret)
        ),
      switchTo,
      undecided,
    },
  };
});
