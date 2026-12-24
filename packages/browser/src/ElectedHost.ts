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
import { Defined } from "@thomasfosterau/legation/internal";
import type { Collection, Mutation, Node, Query, Transport } from "@thomasfosterau/legation";
import {
  Client,
  ClientStore,
  Problems,
  Identity,
  type StoreError,
  TransportError,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  ClientView,
  EngineHost,
  type HostRequest,
  Mirror,
  MirrorProtocol,
  Related,
  Subscriptions,
  Subset,
} from "@thomasfosterau/legation/internal";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as BackgroundSync from "./BackgroundSync.js";
import * as BroadcastMirrorChannel from "./BroadcastMirrorChannel.js";
import * as ServiceWorkerHost from "./ServiceWorkerHost.js";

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

/**
 * The `BroadcastChannel` name the tabs started for `identity` share. Tabs of
 * two users never hear each other, so neither is served the other's replica.
 * A page that talks to the elected tab without {@link run} uses it too.
 */
export const channelNameFor = (channelName: string, identity: Identity.Fingerprint): string =>
  `${channelName}/identity/${Identity.keySegment(identity)}`;

/** Whether this tab is currently serving the engine or mirroring another tab's. */
export type Role = "host" | "mirror";

/** Options for {@link run}. */
export interface ElectedHostOptions<Graph extends Node.NodeRegistry = Node.NodeRegistry> {
  /** The Web Lock name AND the sync-protocol client group — one election per group. */
  readonly clientGroupId: Client.ClientGroupId;
  /** The node graph the tab's Client reads, which types its rows (`Client.ResolvedRow`). */
  readonly nodes: Graph;
  readonly mutations: Mutation.MutatorRegistry;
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

/**
 * A `ClientView` over a `SubscriptionRef` of the currently-active view:
 * one-shot calls (`query`/`mutate`/…) always hit whatever is current;
 * `observe`/`observeNamed`/`related` re-subscribe themselves against the
 * new view the moment it changes (`Stream.switchMap`, tearing the old
 * subscription down first — a mirror's own `unsubscribe`/interrupt path);
 * explicit pins (`subscribe`/`subscribeQuery`) have no ongoing stream to
 * redo that for them, so this keeps its own ledger and replays it onto
 * every newly-active view.
 */
const switchingView = Effect.fnUntraced(function* (
  viewRef: SubscriptionRef.SubscriptionRef<ClientView.ClientView>
): Effect.fn.Return<ClientView.ClientView, never, Scope.Scope> {
  const pinnedSubsets = MutableHashMap.empty<string, Subset.Subset>();
  const pinnedNamed = MutableHashMap.empty<
    string,
    { readonly name: string; readonly args: unknown }
  >();

  // Skip the CURRENT value (already active) and replay pins onto every
  // view this switches to AFTER that.
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.drop(SubscriptionRef.changes(viewRef), 1), (view) =>
      Effect.gen(function* () {
        const subsets = Arr.fromIterable(MutableHashMap.values(pinnedSubsets));
        const named = Arr.fromIterable(MutableHashMap.values(pinnedNamed));
        yield* Effect.forEach(subsets, (subset) => view.subscribe(subset).pipe(Effect.ignore), {
          concurrency: 1,
          discard: true,
        });
        yield* Effect.forEach(
          named,
          (entry) => view.subscribeQuery(entry.name, entry.args).pipe(Effect.ignore),
          { concurrency: 1, discard: true }
        );
      })
    ).pipe(Effect.ignore)
  );

  const current = SubscriptionRef.get(viewRef);
  const withCurrent = <A, E>(f: (view: ClientView.ClientView) => Effect.Effect<A, E>) =>
    Effect.flatMap(current, f);

  return {
    query: (subset) => withCurrent((view) => view.query(subset)),
    observe: (subset) =>
      SubscriptionRef.changes(viewRef).pipe(Stream.switchMap((view) => view.observe(subset))),
    observeChanges: (subset, changeOptions) =>
      SubscriptionRef.changes(viewRef).pipe(
        Stream.switchMap((view) => view.observeChanges(subset, changeOptions))
      ),
    subscribe: (subset) =>
      Effect.sync(() => MutableHashMap.set(pinnedSubsets, Subset.hash(subset), subset)).pipe(
        Effect.andThen(withCurrent((view) => view.subscribe(subset)))
      ),
    unsubscribe: (subset) =>
      Effect.sync(() => MutableHashMap.remove(pinnedSubsets, Subset.hash(subset))).pipe(
        Effect.andThen(withCurrent((view) => view.unsubscribe(subset)))
      ),
    subscribeQuery: (name, args) =>
      Effect.sync(() =>
        MutableHashMap.set(pinnedNamed, MirrorProtocol.namedKey(name, args), { name, args })
      ).pipe(Effect.andThen(withCurrent((view) => view.subscribeQuery(name, args)))),
    unsubscribeQuery: (name, args) =>
      Effect.sync(() =>
        MutableHashMap.remove(pinnedNamed, MirrorProtocol.namedKey(name, args))
      ).pipe(Effect.andThen(withCurrent((view) => view.unsubscribeQuery(name, args)))),
    queryNamed: (name, args) => withCurrent((view) => view.queryNamed(name, args)),
    pulled: (key) => withCurrent((view) => view.pulled(key)),
    // A switch of tier moves every summary, so it is a change of its own.
    pulledChanges: SubscriptionRef.changes(viewRef).pipe(
      Stream.switchMap((view) =>
        Stream.concat(Stream.succeed(undefined), view.pulledChanges ?? Stream.empty)
      )
    ),
    observeNamed: (name, args) =>
      SubscriptionRef.changes(viewRef).pipe(
        Stream.switchMap((view) => view.observeNamed(name, args))
      ),
    related: (registry, collectionName, subset, edges) =>
      Effect.succeed(
        SubscriptionRef.changes(viewRef).pipe(
          Stream.switchMap((view) =>
            Stream.unwrap(view.related(registry, collectionName, subset, edges))
          )
        )
      ),
    queryRelated: (registry, collectionName, subset, edges) =>
      withCurrent((view) =>
        view.queryRelated === undefined
          ? Related.query(view, registry, collectionName, subset, edges)
          : view.queryRelated(registry, collectionName, subset, edges)
      ),
    // A held edge registration has no stream to redo the switch for it:
    // re-pin on every view this switches to (the current one first —
    // `changes` replays it), releasing the previous tier's hold.
    pinEdges: Effect.fnUntraced(function* (registry, collectionName, subset, edges) {
      const scope = yield* Effect.scope;
      const held = yield* Ref.make(Option.none<Scope.Closeable>());
      yield* Effect.forkIn(
        Stream.runForEach(SubscriptionRef.changes(viewRef), (view) =>
          Effect.gen(function* () {
            const previous = yield* Ref.getAndSet(held, Option.none());
            if (Option.isSome(previous)) yield* Scope.close(previous.value, Exit.void);
            const child = yield* Scope.fork(scope);
            yield* view
              .pinEdges(registry, collectionName, subset, edges)
              .pipe(Scope.provide(child));
            yield* Ref.set(held, Option.some(child));
          })
        ).pipe(Effect.ignore),
        scope
      );
    }),
    read: (subsets) =>
      withCurrent((view) =>
        view.read === undefined
          ? Effect.fail(
              new TransportError({
                message: "ElectedHost: no fallthrough read available on this tier",
              })
            )
          : view.read(subsets)
      ),
    mutate: (mutator, args) => withCurrent((view) => view.mutate(mutator, args)),
    mutateWithAck: (mutator, args) => withCurrent((view) => view.mutateWithAck(mutator, args)),
    mutationStates: SubscriptionRef.changes(viewRef).pipe(
      Stream.switchMap((view) => view.mutationStates)
    ),
  };
});

/** How a tab knows it is still running for the user signed in. */
interface Tenancy {
  /** The mirror channel of this tab's user. */
  readonly channelName: string;
  /** Whether the user this tab started for is still the one signed in. */
  readonly current: Effect.Effect<boolean>;
  /** Waits until another tab opens and shows that they no longer are. */
  readonly ended: Effect.Effect<void>;
}

/**
 * Read who the tab starts for and tell the group's other tabs it opened: a tab
 * hosting for a user who has since signed out checks again, and lets go of the
 * lock this one may be waiting for.
 */
const tenancy = Effect.fnUntraced(function* (
  channelName: string,
  identity: ElectedHostOptions["identity"]
): Effect.fn.Return<Tenancy, never, Scope.Scope> {
  if (identity === BackgroundSync.identityUnchecked) {
    return { channelName, current: Effect.succeed(true), ended: Effect.never };
  }
  const arrivals = yield* Effect.acquireRelease(
    Effect.sync(() => new BroadcastChannel(`${channelName}/arrivals`)),
    (channel) => Effect.sync(() => channel.close())
  );
  // One pending arrival stands for any number: each only asks for a fresh read.
  const arrived = yield* Queue.sliding<void>(1);
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromEventListener<MessageEvent>(arrivals, "message"), () =>
      Queue.offer(arrived, undefined)
    ),
    { startImmediately: true }
  );
  const started = yield* identity;
  yield* Effect.sync(() => arrivals.postMessage("arrived"));
  const current = Effect.map(identity, (now) => now === started);
  return {
    channelName: channelNameFor(channelName, started),
    current,
    ended: Queue.take(arrived).pipe(
      Effect.andThen(current),
      Effect.repeat({ while: (same) => same }),
      Effect.asVoid
    ),
  };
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
  const { channelName, current, ended } = yield* tenancy(
    options.channelName ?? ServiceWorkerHost.defaultChannelName,
    options.identity
  );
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
    const hostClientId = options.hostClientId ?? `host-${options.clientGroupId}`;
    // One counted voice for both fronts over this engine — the host
    // serving other tabs and this tab's own view — so a mirror releasing
    // a window never drops one this tab's Client still pins.
    // The dependencies are built here, not provided to the engine alone, so the
    // host is handed the same store the engine runs over: given it, the host
    // serves the introspection and `hydrate` request kinds.
    const dependencies = yield* Layer.build(options.dependencies);
    const store = Context.get(dependencies, ClientStore.ClientStore);
    const engine = Subscriptions.counted(
      yield* ClientEngine.make({
        clientId: hostClientId,
        clientGroupId: options.clientGroupId,
        mutators: options.mutations,
        ...Defined.fields({ queries: options.queries, syncLoop: options.syncLoop }),
      }).pipe(Effect.provideContext(dependencies))
    );
    const hostChannel = yield* BroadcastMirrorChannel.make(channelName);
    yield* EngineHost.run({
      channel: hostChannel,
      engine,
      store,
      requests: options.requests ?? [],
      hydrationWindow: options.hydrationWindow,
      nodes: options.nodes,
      ...Defined.fields({ registry: options.registry, urls: options.urls }),
    });
    yield* Effect.forkScoped(engine.runSync);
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

  const view = yield* switchingView(viewRef);
  const client = Client.fromView(
    options.nodes,
    view,
    options.urls === undefined ? {} : { urls: options.urls }
  );
  return { client, role: SubscriptionRef.changes(roleRef) };
});
