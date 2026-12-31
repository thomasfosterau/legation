/**
 * EngineHost
 *
 * The host side of the mirror protocol (ADR-0010): serves a running
 * ClientEngine to mirrors over a MirrorChannel — one per client context (a
 * browser tab, an Electron window, an extension, a CLI instance). Mutations
 * forward into
 * the engine's journal (optimism included — the engine's change event
 * re-broadcasts materialized rows to every mirror); subset subscriptions,
 * named-query registrations, and `related` registrations are made with the
 * engine and their live results broadcast on every change.
 *
 * For `related`, the host owns the whole relational read: the reconcile
 * loop that tracks the narrowed foreign subsets AND the join itself run
 * here, and mirrors receive resolved rows — data work stays out of the UI
 * context (ADR-0010's goal), which is why a mirror does not need the
 * collection registry.
 *
 * Registrations are refcounted by mirror: an engine registration and its
 * broadcast fiber start when the first mirror subscribes and stop only when
 * the last mirror unsubscribes or disconnects. `Disconnect` releases
 * everything a departing mirror held — the close-time signal for an orderly
 * exit.
 *
 * A mirror that crashes can't send `Disconnect`, so the host also tracks
 * each mirror's last-seen time (refreshed by subscribes and heartbeats) and a
 * sweep fiber reclaims registrations from mirrors silent past
 * `mirrorTimeout`. This is
 * the disconnect detection a BroadcastChannel can't provide on its own.
 *
 * Engine subscriptions are made through one counted voice
 * (`Subscriptions.counted`): a subset registration and a `related`
 * registration of the same root window — or two `related` registrations
 * pinning one foreign window — release independently, and the engine drops
 * the window only when the last registration lets go.
 *
 * A party with no `Client` at all — a page whose only JavaScript is a
 * `postMessage` — registers by URL (`SubscribeUrl`, ADR-0029 section 2):
 * given `nodes` and `urls`, the host parses the URL, plans the read
 * and registers its root and edge windows under the party's `mirrorId`,
 * exactly as `Subscribe` and `SubscribeRelated` would.
 *
 * The host is the only party in a worker that knows what the mirrors hold,
 * so {@link run} hands back a {@link Host} listing its registrations —
 * every root window and relational registration it made with the engine,
 * with the canonical URL of a `SubscribeUrl` while a party still holds it
 * by URL — as the ledger a façade's coverage check scans
 * (`Coverage.coverageOf`, ADR-0029 section 3). A registration is listed
 * once its engine registration has been made — the root subscribed, or the
 * relational read's root and edge windows registered — and dropped when
 * its last mirror releases it or is swept, so a read judged covered is one
 * whose rows the engine syncs. A relational registration naming an edge
 * the registry does not declare registers nothing: the engine would never
 * sync that edge, so nothing may be credited for it.
 */

import * as Predicate from "effect/Predicate";
import * as Defined from "./Defined.js";
import type { UrlReads } from "./Client.js";
import * as ClientEngine from "./ClientEngine.js";
import * as Collection from "./Collection.js";
import type * as ClientStore from "./ClientStore.js";
import * as Coverage from "./Coverage.js";
import { QueryError, TransportError } from "./Errors.js";
import * as HostRequest from "./HostRequest.js";
import * as Hydration from "./Hydration.js";
import * as Introspection from "./Introspection.js";
import type * as MutationState from "./MutationState.js";
import type * as Node from "./Node.js";
import * as Problems from "./Problems.js";
import * as PullMarks from "./PullMarks.js";
import * as Query from "./Query.js";
import * as Related from "./Related.js";
import * as Subscriptions from "./Subscriptions.js";
import * as Subset from "./Subset.js";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type { MirrorChannel } from "./MirrorChannel.js";
import * as MirrorProtocol from "./MirrorProtocol.js";

/** Options for {@link run}: the channel mirrors connect over and the engine they share. */
export interface EngineHostOptions {
  readonly channel: MirrorChannel;
  readonly engine: ClientEngine.ClientEngine;
  /**
   * The collection registry `related` registrations resolve against.
   * Defaults to `nodes.collections` when `nodes` is given; without either,
   * `SubscribeRelated` messages are answered with empty results and a
   * logged warning — pass one whenever mirrors use relational reads. The
   * `hydrate` kind checks a snapshot's rows against it too
   * (`Hydration.HydrateOptions`).
   */
  readonly registry?: Collection.CollectionRegistry;
  /**
   * The node graph and URL-keyed reads `SubscribeUrl` registrations are
   * parsed and planned against. Without both, a `SubscribeUrl` is
   * answered with a logged warning and registers nothing.
   */
  readonly nodes?: Node.NodeRegistry;
  readonly urls?: UrlReads;
  /**
   * Liveness sweep: reclaim registrations from mirrors not heard from within
   * `mirrorTimeout`, checked every `sweepInterval`. Defaults: 30s timeout,
   * 10s sweep — pair with a Mirror heartbeat shorter than the timeout.
   */
  readonly liveness?: {
    readonly mirrorTimeout?: Duration.Input;
    readonly sweepInterval?: Duration.Input;
  };
  /**
   * The engine's store. Given it, the host serves the introspection request
   * kinds (`Introspection.requests`) over `Introspection.make(engine,
   * store)`, so a tab's devtools can read this engine through
   * `Introspection.fromMirror`, and the `hydrate` kind
   * (`Hydration.requests.hydrate`), so a tab holding a server-rendered
   * snapshot hands it to this store through the empty-store gate
   * (`Hydration.hydrateUnpulled`). Opt-in because the host is otherwise
   * handed only the engine, and the journal, cookie and collections are the
   * store's reads.
   */
  readonly store?: ClientStore.ClientStore;
  /**
   * How long a cold host holds its engine's pulls for a tab's snapshot:
   * when the host starts over an empty store whose engine has not pulled, no
   * pull (the sync loop's connect pull, a registration's) starts until the
   * first `hydrate` request is answered or this elapses
   * (`Hydration.makeGate`'s `hold`). Without it the engine's first pull
   * usually beats the snapshot across the mirror, and the snapshot is
   * answered `AlreadyPulling`. A store that is not empty is never held. Needs
   * `store`; unset, nothing is held. A second or so is enough for a tab that
   * boots the host and offers its snapshot at once.
   */
  readonly hydrationWindow?: Duration.Input | undefined;
  /**
   * The host-request handlers this host serves (`HostRequest.handler`,
   * `HostRequest.streamHandler`), beside the introspection kinds `store`
   * enables; a handler for a name already served replaces it. A request
   * naming any other kind is answered `UnknownKind`.
   */
  readonly requests?: ReadonlyArray<HostRequest.Handler>;
}

/** The running host: what a worker can consult about the mirrors it serves. */
export interface Host {
  /**
   * The registrations the host holds on mirrors' behalf at this moment, each
   * with its pulled summary: root windows (`Subscribe`), relational
   * registrations with their edge selects (`SubscribeRelated`) and both
   * halves of a `SubscribeUrl`, the latter carrying its canonical URL for as
   * long as some party holds it by that URL. A registration's windows are
   * pulled once a pull started after each was made has applied; a coverage
   * check counts only the windows a read depends on. Named-query and
   * mutation-state registrations cover no read and are not listed. The ledger
   * a coverage check scans: `Coverage.coverageOf(nodes, view.query, host.registrations)`.
   */
  readonly registrations: Effect.Effect<ReadonlyArray<Coverage.Entry>>;
  /**
   * Let go of everything the host holds for its mirrors. Closing the host's scope stops the serving
   * but leaves the engine subscribed, which matters only where the engine outlives the host.
   */
  readonly releaseAll: Effect.Effect<void>;
}

/** What a read's registration covers, and the URL identity a `SubscribeUrl` gave it. */
interface Registered {
  readonly registration: Coverage.Registration;
  readonly url?: string;
}

/** One actively-broadcast registration: which mirrors hold it, its fiber, teardown. */
interface Active {
  readonly mirrors: HashSet.HashSet<string>;
  /** The mirrors holding this registration by URL (`SubscribeUrl`); the URL is reported while any remains. */
  readonly urlMirrors: HashSet.HashSet<string>;
  /**
   * The broadcast loop: each run observes the engine afresh, so its first
   * emission is the replica as it stands when the run starts.
   */
  readonly loop: Effect.Effect<void>;
  /** The fiber running {@link loop} now; replaced when the loop is restarted. */
  readonly fiber: Ref.Ref<Fiber.Fiber<void>>;
  /** Engine-side release beyond interrupting the fiber (e.g. unsubscribe). */
  readonly teardown: Effect.Effect<void>;
  /** Re-hydrate a newly-joining mirror from the current result. */
  readonly hydrate: Effect.Effect<void>;
  /** What the registration covers, when it is a read's (not a named query's or the mutation states'). */
  readonly registered?: Registered;
}

/** Whether a registration's edges are all declared by the registry; the first that is not, otherwise. */
const undeclaredEdge = (
  registry: Collection.CollectionRegistry,
  collection: string,
  edges: ReadonlyArray<Related.EdgeSelect>
): Option.Option<Related.EdgeSelect> => {
  const declared = Collection.relationshipsOf(registry, collection);
  return Array.findFirst(edges, (edge) => !declared.has(edge.name));
};

/** The subscription an entry reports: its registration, with the URL while a party holds it by URL. */
const subscriptionOf = (entry: Active): Option.Option<Coverage.Subscription> =>
  entry.registered === undefined
    ? Option.none()
    : Option.some({
        ...entry.registered.registration,
        ...Defined.fields({
          url: HashSet.size(entry.urlMirrors) > 0 ? entry.registered.url : undefined,
        }),
      });

/** Liveness settings with their defaults applied. */
const livenessOf = (options: EngineHostOptions) => ({
  mirrorTimeout: options.liveness?.mirrorTimeout ?? "30 seconds",
  sweepInterval: options.liveness?.sweepInterval ?? "10 seconds",
});

/** The key a mirror's enhanced form submission is held under: its mirror and the begin's requestId. */
const formKey = (mirrorId: string, requestId: number) => `${mirrorId}:${requestId}`;

/** The key a mirror's host request is held under while it runs: its mirror and requestId. */
const hostRequestKey = (mirrorId: string, requestId: number) => `${mirrorId}:${requestId}`;

/**
 * The request kinds a host serves: given a store, the introspection kinds and
 * `hydrate` (through a gate holding the pulls for `hydrationWindow`), then
 * `requests`.
 */
const requestRegistryOf = Effect.fnUntraced(function* (
  options: EngineHostOptions
): Effect.fn.Return<HostRequest.Registry, never, Scope.Scope> {
  const { store } = options;
  const served =
    store === undefined
      ? []
      : [
          ...Introspection.handlers(Introspection.make(options.engine, store)),
          Hydration.handler(
            yield* Hydration.makeGate(options.engine, store, {
              hold: options.hydrationWindow,
              collections: options.registry ?? options.nodes?.collections,
            })
          ),
        ];
  const handlers = [...served, ...(options.requests ?? [])];
  const kinds = Array.map(handlers, (handler) => handler.kind);
  yield* Effect.forEach(
    Array.dedupe(Array.filter(kinds, (kind, index) => kinds.indexOf(kind) !== index)),
    (name) => Problems.report(new Problems.DuplicateName({ kind: "host request", name })),
    { concurrency: 1, discard: true }
  );

  return HostRequest.registry(handlers);
});

type HostRequestMessage = MirrorProtocol.MirrorMessage & { readonly _tag: "HostRequest" };

/** The host requests in flight, and how to answer and cancel them. */
interface Answering {
  readonly answer: (message: HostRequestMessage) => Effect.Effect<void>;
  /** Interrupt the ones whose key ({@link hostRequestKey}) `select` picks. */
  readonly cancel: (select: (key: string) => boolean) => Effect.Effect<void>;
}

/**
 * Answers host requests (ADR-0021 amendment), keyed by mirror and requestId, each on a fiber of its
 * own so a long or streaming handler never holds up the message loop.
 */
const answering = Effect.fnUntraced(function* (
  channel: MirrorChannel,
  requests: HostRequest.Registry
): Effect.fn.Return<Answering, never, Scope.Scope> {
  const running = yield* FiberMap.make<string, void>();

  return {
    // Decoded against its kind's handler, or refused as an unknown kind, with every outcome posted
    // to the asking mirror. A second request under a key still in flight replaces the first.
    answer: ({ mirrorId, requestId, kind, payload }) => {
      const outcomes = Option.match(HashMap.get(requests, kind), {
        onNone: () => Stream.make(HostRequest.unknownKind(kind)),
        onSome: (served) => served.serve(payload),
      });
      return FiberMap.run(
        running,
        hostRequestKey(mirrorId, requestId),
        Stream.runForEach(outcomes, (outcome) =>
          channel.post({ _tag: "HostResponse", mirrorId, requestId, outcome }).pipe(Effect.ignore)
        )
      ).pipe(Effect.asVoid);
    },
    cancel: (select) =>
      Effect.forEach(
        Array.filter(
          Array.map(Array.fromIterable(running), ([key]) => key),
          select
        ),
        (key) => FiberMap.remove(running, key),
        { concurrency: "unbounded", discard: true }
      ),
  };
});

/**
 * Serve host-request kinds alone on a channel, with no engine behind it: what a mirror asks there
 * (`Mirror.request`) is answered, and everything else is ignored. For what a tab must be able to
 * ask whichever engine is being served, or none.
 */
export const serveRequests: (options: {
  readonly channel: MirrorChannel;
  readonly requests: ReadonlyArray<HostRequest.Handler>;
}) => Effect.Effect<void, never, Scope.Scope> = Effect.fn("legation/EngineHost.serveRequests")(
  function* ({ channel, requests }) {
    const inbox = yield* channel.subscribe;
    const { answer, cancel } = yield* answering(channel, HostRequest.registry(requests));
    const handle = Match.type<MirrorProtocol.MirrorMessage>().pipe(
      Match.tag("HostRequest", (message) => answer(message)),
      Match.tag("HostRequestCancel", (message) => {
        const key = hostRequestKey(message.mirrorId, message.requestId);
        return cancel((held) => held === key);
      }),
      Match.orElse(() => Effect.void)
    );
    yield* Effect.forkScoped(
      Stream.runForEach(inbox, (raw) =>
        Effect.flatMap(MirrorProtocol.decodeMirrorMessage(raw), (message) =>
          message === undefined ? Effect.void : handle(message)
        )
      )
    );
  }
);

/** A `Mutate` or `Read`: what its replies are addressed by. */
interface Request {
  readonly requestId: number;
  readonly mirrorId?: string;
}

/**
 * A reply's address: the request's `requestId`, and its `mirrorId` when
 * the mirror sent one, so another tab with a request of the same number ignores
 * the reply. A mirror that predates it sends none and gets none back.
 */
const replyTo = (request: Request): Request =>
  request.mirrorId === undefined
    ? { requestId: request.requestId }
    : { requestId: request.requestId, mirrorId: request.mirrorId };

/** Decode a {@link MirrorProtocol.FORM_MUTATION_MUTATOR} `Mutate`'s args. */
const decodeFormBegin = Schema.decodeUnknownEffect(MirrorProtocol.FormMutationBegin);

/** Read just the mirror a malformed form begin names, to refuse it to that mirror. */
const decodeFormSender = Schema.decodeUnknownEffect(Schema.Struct({ mirrorId: Schema.String }));

/**
 * Serve the engine over the channel. The inbound subscription is
 * established before this effect completes; message handling runs on a
 * scoped background fiber.
 */
export const run: (options: EngineHostOptions) => Effect.Effect<Host, never, Scope.Scope> =
  Effect.fn("legation/EngineHost.run")(function* (options) {
    const { channel } = options;
    const engine = Subscriptions.counted(options.engine);
    const inbox = yield* channel.subscribe;
    const active = yield* Ref.make(new Map<string, Active>());
    const lastSeen = yield* Ref.make(HashMap.empty<string, number>());
    // Each registration's pull mark: pulled once a pull started after it has applied.
    const marks = PullMarks.make(engine);
    // The scope broadcast loops run in, so a loop restarted by `announce` lives as long as the host.
    const hostScope = yield* Effect.scope;
    // Serialises what `announce` reads and restarts against what `acquire` and
    // `release` add and remove, so a loop is never restarted for an entry being
    // torn down, nor announced before its entry is listed.
    const registryLock = yield* Semaphore.make(1);
    // The pulled summaries last sent to mirrors, so `PulledRegistrations` goes
    // out only when they change and a registration's loop restarts only when its
    // own summary does.
    const announced = yield* Ref.make(
      Option.none<ReadonlyArray<{ readonly key: string; readonly pulled: Coverage.Pulled }>>()
    );

    // Bring a registration's mirrors up to the replica as it stands:
    // stop its broadcast loop, post its current rows, and start the loop again
    // from a fresh observation. Every update the registration broadcasts after
    // this reflects at least the rows the replica holds now.
    const restart = Effect.fn("legation/EngineHost.restart")(function* (entry: Active) {
      yield* Fiber.interrupt(yield* Ref.get(entry.fiber));
      yield* entry.hydrate;
      yield* Ref.set(entry.fiber, yield* entry.loop.pipe(Effect.forkIn(hostScope)));
    });

    // Tell the mirrors which registrations are pulled, rows first.
    // A pull marks its windows only after its rows are in the replica, but a
    // registration's broadcast loop may still be working through changes from
    // before that pull, and a mirror judges an answer complete by reading its
    // marks and then its rows. So each registration whose summary changed and
    // holds a pulled window restarts its loop before the marks go out: the
    // mirrors receive its current rows first, and nothing older after. Only
    // listed registrations are announced, so a registration still being made
    // is announced, rows first, once `acquire` lists it.
    const announce = Semaphore.withPermit(
      registryLock,
      Effect.gen(function* () {
        const entries = yield* Ref.get(active);
        const registrations = (yield* marks.registrations).filter(({ key }) => entries.has(key));
        const previous = yield* Ref.get(announced);
        if (Option.exists(previous, (sent) => Equal.equals(registrations, sent))) return;
        const sent = Option.getOrElse(previous, () => []);
        yield* Effect.forEach(
          registrations,
          ({ key, pulled }) => {
            const entry = entries.get(key);
            const before = sent.find((announcement) => announcement.key === key);
            return entry !== undefined &&
              !Equal.equals(before?.pulled, pulled) &&
              pulled.windows.some((window) => window.pulled)
              ? restart(entry)
              : Effect.void;
          },
          { concurrency: 1, discard: true }
        );
        yield* Ref.set(announced, Option.some(registrations));
        yield* channel.post({ _tag: "PulledRegistrations", registrations }).pipe(Effect.ignore);
      })
    );

    // Pulls that sync new registrations, at most one fibre at a time. A
    // registration made while one runs sets `again`, and the running fibre pulls
    // once more after it ends, so the pull that makes the registration pulled
    // starts after it. A burst of subscribes therefore costs one extra pull, not
    // one fibre per subscribe.
    const syncState = yield* Ref.make<"idle" | "running" | "again">("idle");
    const syncUntilSettled: Effect.Effect<void, never, Scope.Scope> = engine.pull.pipe(
      Effect.ignore,
      Effect.andThen(
        Ref.modify(syncState, (state) =>
          state === "again" ? ([true, "running"] as const) : ([false, "idle"] as const)
        )
      ),
      Effect.flatMap((again) => (again ? syncUntilSettled : Effect.void))
    );
    const syncRegistrations: Effect.Effect<void, never, Scope.Scope> = Ref.modify(
      syncState,
      (state) => (state === "idle" ? ([true, "running"] as const) : ([false, "again"] as const))
    ).pipe(
      Effect.flatMap((started) => (started ? Effect.forkScoped(syncUntilSettled) : Effect.void)),
      Effect.asVoid
    );

    const touch = (mirrorId: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => Ref.update(lastSeen, HashMap.set(mirrorId, now)))
      );
    const forget = (mirrorId: string) => Ref.update(lastSeen, HashMap.remove(mirrorId));

    const broadcast = (key: string, rows: ReadonlyArray<ClientEngine.LocalRow>) =>
      channel.post(MirrorProtocol.mirrorUpdate(key, rows));
    const broadcastRelated = (key: string, rows: ReadonlyArray<Related.RelatedRow>) =>
      channel.post(MirrorProtocol.relatedUpdate(key, rows));
    const broadcastMutationStates = (states: MutationState.MutationStateMap) =>
      channel.post(MirrorProtocol.mutationStatesUpdate(states));
    // A one-shot snapshot of the engine's mutation-state map: `mutationStates`
    // is built over `SubscriptionRef.changes`, which replays the current value
    // to a fresh subscriber, so its first emission IS the current snapshot.
    const currentMutationStates: Effect.Effect<MutationState.MutationStateMap> = Stream.runHead(
      engine.mutationStates
    ).pipe(Effect.map(Option.getOrElse(() => HashMap.empty())));

    /**
     * Register (or refcount) one broadcastable registration. `start` begins
     * the engine registration and returns the broadcast loop to fork; a mirror
     * joining an already-active key is hydrated from the current result. What
     * a read's registration covers is recorded only once `start` has
     * succeeded — the engine holds the windows — and its URL identity while
     * some mirror holds the key by URL.
     */
    const acquire = Effect.fnUntraced(function* <E, LE>(
      mirrorId: string,
      key: string,
      start: Effect.Effect<
        {
          readonly loop: Effect.Effect<void, LE>;
          readonly teardown: Effect.Effect<void>;
          readonly hydrate: Effect.Effect<void>;
        },
        E,
        Scope.Scope
      >,
      registered?: Registered
    ): Effect.fn.Return<void, E, Scope.Scope> {
      const byUrl = registered?.url !== undefined;
      const existing = (yield* Ref.get(active)).get(key);
      if (existing !== undefined) {
        // A URL identity learnt later (a `SubscribeUrl` joining a plain
        // `Subscribe` of the same window) is kept on the entry.
        const known = existing.registered?.url === undefined ? registered : existing.registered;
        yield* Ref.update(active, (map) =>
          new Map(map).set(key, {
            ...existing,
            mirrors: HashSet.add(existing.mirrors, mirrorId),
            urlMirrors: byUrl ? HashSet.add(existing.urlMirrors, mirrorId) : existing.urlMirrors,
            ...Defined.fields({ registered: known }),
          })
        );
        return yield* existing.hydrate;
      }
      // A failed start (an unknown named query, an undeclared edge) registers
      // nothing and records nothing; the message loop swallows the error and
      // the mirror simply never hydrates.
      const started = yield* start;
      const loop = Effect.ignore(started.loop);
      const { teardown, hydrate } = started;
      yield* Semaphore.withPermit(
        registryLock,
        Effect.gen(function* () {
          const fiber = yield* Ref.make(yield* Effect.forkIn(loop, hostScope));
          yield* Ref.update(active, (map) =>
            new Map(map).set(key, {
              mirrors: HashSet.make(mirrorId),
              urlMirrors: byUrl ? HashSet.make(mirrorId) : HashSet.empty<string>(),
              loop,
              fiber,
              teardown,
              hydrate,
              ...Defined.fields({ registered }),
            })
          );
        })
      );
      return yield* announce;
    });

    /** Drop one mirror from one registration; tear it down if it was the last. */
    const release = Effect.fnUntraced(function* (mirrorId: string, key: string) {
      const entry = (yield* Ref.get(active)).get(key);
      if (entry === undefined || !HashSet.has(entry.mirrors, mirrorId)) return;
      const mirrors = HashSet.remove(entry.mirrors, mirrorId);
      if (HashSet.size(mirrors) > 0) {
        yield* Ref.update(active, (map) =>
          new Map(map).set(key, {
            ...entry,
            mirrors,
            urlMirrors: HashSet.remove(entry.urlMirrors, mirrorId),
          })
        );
        return;
      }
      yield* Semaphore.withPermit(
        registryLock,
        Effect.gen(function* () {
          yield* Fiber.interrupt(yield* Ref.get(entry.fiber));
          yield* entry.teardown.pipe(Effect.ignore);
          yield* Ref.update(active, (map) => {
            const next = new Map(map);
            next.delete(key);
            return next;
          });
        })
      );
      yield* announce;
    });

    const handleSubscribe = (mirrorId: string, subset: Subset.Subset, url?: string) => {
      const key = Subset.hash(subset);
      return acquire(
        mirrorId,
        key,
        Effect.gen(function* () {
          yield* marks.open(key, subset);
          yield* marks
            .wrap(key)
            .subscribe(subset)
            .pipe(Effect.tapError(() => marks.close(key)));
          // Sync the registration promptly, as a named query's is: the rows
          // a covered read needs arrive on a pull that starts after this one. Forked,
          // so the message loop does not wait on the network.
          yield* syncRegistrations;

          return {
            // `observe` emits the current rows first, hydrating the subscriber.
            loop: Stream.runForEach(engine.observe(subset), (rows) => broadcast(key, rows)).pipe(
              Effect.asVoid
            ),
            teardown: marks
              .wrap(key)
              .unsubscribe(subset)
              .pipe(Effect.ignore, Effect.andThen(marks.close(key))),
            hydrate: engine.query(subset).pipe(
              Effect.flatMap((rows) => broadcast(key, rows)),
              Effect.ignore
            ),
          };
        }),
        { registration: { root: subset, edges: [] }, ...Defined.fields({ url }) }
      );
    };

    const handleSubscribeNamed = (mirrorId: string, name: string, args: unknown) => {
      const key = MirrorProtocol.namedKey(name, args);
      return acquire(
        mirrorId,
        key,
        Effect.gen(function* () {
          yield* engine.subscribeQuery(name, args);
          // Sync the registration promptly; a failed pull only delays rows
          // (the engine's own sync loop recovers).
          yield* engine.pull.pipe(Effect.ignore);

          return {
            loop: Stream.runForEach(engine.observeNamed(name, args), (rows) =>
              broadcast(key, rows)
            ).pipe(Effect.asVoid),
            teardown: engine.unsubscribeQuery(name, args).pipe(Effect.ignore),
            hydrate: engine.queryNamed(name, args).pipe(
              Effect.flatMap((rows) => broadcast(key, rows)),
              Effect.ignore
            ),
          };
        })
      );
    };

    const handleSubscribeRelated = (
      mirrorId: string,
      collection: string,
      subset: Subset.Subset,
      edges: ReadonlyArray<Related.EdgeSelect>,
      url?: string
    ) => {
      const key = MirrorProtocol.relatedKey(collection, subset, edges);
      const registry = options.registry ?? options.nodes?.collections;
      if (registry === undefined) {
        return Problems.report(new Problems.RelatedWithoutRegistry({ collection })).pipe(
          Effect.andThen(broadcastRelated(key, [])),
          Effect.ignore
        );
      }
      return acquire(
        mirrorId,
        key,
        Effect.gen(function* () {
          // `Related` selects the edges it knows and ignores the rest, so an
          // undeclared edge must be refused here: nothing registers, nothing
          // is credited for it.
          const undeclared = undeclaredEdge(registry, collection, edges);
          if (Option.isSome(undeclared)) {
            return yield* new QueryError({
              message: `EngineHost: SubscribeRelated on "${collection}" names an edge the registry does not declare: "${undeclared.value.name}"`,
              query: collection,
            });
          }
          // The relational read is established here — its root subscribed,
          // its edge windows registered by the reconcile loop — in a scope of
          // its own under the host's, closed by the teardown; the broadcast
          // loop merely drains its stream.
          const scope = yield* Scope.fork(yield* Effect.scope);
          yield* marks.open(key, subset);
          const stream = yield* Related.related(
            marks.wrap(key),
            registry,
            collection,
            subset,
            edges
          ).pipe(
            Scope.provide(scope),
            Effect.tapError(() => marks.close(key))
          );

          return {
            loop: Stream.runForEach(stream, (rows) => broadcastRelated(key, rows)),
            teardown: Scope.close(scope, Exit.void).pipe(Effect.andThen(marks.close(key))),
            hydrate: Related.query(engine, registry, collection, subset, edges).pipe(
              Effect.flatMap((rows) => broadcastRelated(key, rows)),
              Effect.ignore
            ),
          };
        }).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("EngineHost: SubscribeRelated rejected", error)
          )
        ),
        { registration: { root: subset, edges }, ...Defined.fields({ url }) }
      );
    };

    // The mutation-state map: a singleton registration (unlike
    // subsets/named queries, there is exactly one per engine), so it acquires
    // under the fixed `MUTATION_STATES_KEY` — refcounted across mirrors the
    // same way a subset subscription is.
    const handleSubscribeMutationStates = (mirrorId: string) =>
      acquire(
        mirrorId,
        MirrorProtocol.MUTATION_STATES_KEY,
        Effect.succeed({
          // `mutationStates` emits the current map first, hydrating the
          // subscriber, then again on every fold.
          loop: Stream.runForEach(engine.mutationStates, broadcastMutationStates).pipe(
            Effect.asVoid
          ),
          teardown: Effect.void,
          hydrate: currentMutationStates.pipe(
            Effect.flatMap(broadcastMutationStates),
            Effect.ignore
          ),
        })
      );

    // A URL-keyed registration from a party without a Client: parsed
    // and planned here, then registered as the party's Subscribe (root) and
    // SubscribeRelated (edge windows) would be — same refcount per mirrorId,
    // same liveness sweep. A URL the host cannot parse registers nothing.
    const { nodes, urls } = options;
    const registrationOfUrl = (url: string): Effect.Effect<Coverage.Subscription, QueryError> =>
      urls === undefined || nodes === undefined
        ? Effect.fail(
            new QueryError({
              message: "EngineHost: SubscribeUrl received but no `nodes`/`urls` were configured",
              query: url,
            })
          )
        : Effect.gen(function* () {
            const read = yield* urls.parse(url);
            const plan = yield* Query.tryPlan(nodes, read);

            // The canonical URL is the registration's identity (ADR-0029
            // section 2); a URL the parser accepted always has one.
            return { ...Coverage.ofPlan(plan), url: yield* urls.canonical(read) };
          });

    // The URL names the whole registration: the relational entry when the
    // URL includes edges, the root entry otherwise.
    const handleSubscribeUrl = (mirrorId: string, url: string) =>
      registrationOfUrl(url).pipe(
        Effect.tapError((error) =>
          Effect.logWarning(`EngineHost: SubscribeUrl "${url}" rejected: ${error.message}`)
        ),
        Effect.flatMap(({ root, edges, url: canonical }) =>
          Array.isReadonlyArrayEmpty(edges)
            ? handleSubscribe(mirrorId, root, canonical)
            : handleSubscribe(mirrorId, root).pipe(
                Effect.andThen(
                  handleSubscribeRelated(mirrorId, root.collection, root, edges, canonical)
                )
              )
        )
      );

    const handleUnsubscribeUrl = (mirrorId: string, url: string) =>
      registrationOfUrl(url).pipe(
        Effect.flatMap(({ root, edges }) =>
          release(mirrorId, Subset.hash(root)).pipe(
            Effect.andThen(
              Array.isReadonlyArrayEmpty(edges)
                ? Effect.void
                : release(mirrorId, MirrorProtocol.relatedKey(root.collection, root, edges))
            )
          )
        ),
        Effect.ignore
      );

    // The server-fallthrough read (ADR-0025): the host owns the transport, so
    // it performs the read and answers point-in-time. Nothing is registered
    // and nothing enters the store — errors travel back as the result.
    const handleRead = (request: Request, subsets: ReadonlyArray<Subset.Subset>) =>
      (engine.readThrough === undefined
        ? Effect.fail(new TransportError({ message: "Host transport does not support reads" }))
        : engine.readThrough(subsets)
      ).pipe(
        Effect.flatMap((rows) =>
          channel.post({
            _tag: "ReadResult",
            ...replyTo(request),
            rows: rows.map((row) => ({
              collection: row.collection,
              id: row.id,
              value: row.value,
            })),
          })
        ),
        Effect.catch((error) =>
          channel.post({ _tag: "ReadResult", ...replyTo(request), rows: [], error: error.message })
        )
      );

    // Enhanced form submissions begun by mirrors, keyed by mirror and
    // the begin's requestId. The host holds the engine's in-flight entry, so
    // its overlay and unpulled tail serve every mirror; a mirror that leaves
    // (or is swept) abandons what it still held.
    const forms = yield* Ref.make(HashMap.empty<string, ClientEngine.FormSubmission>());
    const takeForm = (key: string) =>
      Ref.modify(forms, (map) => [HashMap.get(map, key), HashMap.remove(map, key)] as const);

    // Begin a mirror's form mutation on the engine. The args arrive
    // encoded, so the engine decodes them against its own Mutation. Every
    // reply names the mirror: replies are broadcast to all of them.
    const beginForm = (requestId: number, begin: MirrorProtocol.FormMutationBegin) =>
      touch(begin.mirrorId).pipe(
        Effect.andThen(engine.beginFormMutationEncoded(begin.form, begin.mutator, begin.args)),
        Effect.flatMap((submission) =>
          Ref.update(forms, HashMap.set(formKey(begin.mirrorId, requestId), submission))
        ),
        Effect.matchEffect({
          onFailure: (error) =>
            channel.post({
              _tag: "FormMutationFailed",
              mirrorId: begin.mirrorId,
              requestId,
              message: error.message,
            }),
          onSuccess: () =>
            channel.post({ _tag: "FormMutationBegun", mirrorId: begin.mirrorId, requestId }),
        })
      );

    // A begin whose args do not decode can still be refused to its mirror
    // when they name one; otherwise there is nobody to answer.
    const handleBeginForm = (message: MirrorProtocol.MirrorMessage & { readonly _tag: "Mutate" }) =>
      decodeFormBegin(message.args).pipe(
        Effect.matchEffect({
          onSuccess: (begin) => beginForm(message.requestId, begin),
          onFailure: (error) =>
            decodeFormSender(message.args).pipe(
              Effect.flatMap(({ mirrorId }) =>
                channel.post({
                  _tag: "FormMutationFailed",
                  mirrorId,
                  requestId: message.requestId,
                  message: error.message,
                })
              ),
              Effect.catch(() =>
                Effect.logWarning("EngineHost: dropped a form begin that names no mirror")
              )
            ),
        })
      );

    // End a mirror's form submission and say so, with the store's error when
    // settling it failed; an entry the host no longer holds ends as a no-op.
    const handleEndForm = (
      message: MirrorProtocol.MirrorMessage & { readonly _tag: "EndFormMutation" }
    ) =>
      takeForm(formKey(message.mirrorId, message.requestId)).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (submission) =>
              message.ruling === undefined ? submission.abandon : submission.settle(message.ruling),
          })
        ),
        Effect.matchEffect({
          onFailure: (error) =>
            channel.post({
              _tag: "FormMutationEnded",
              mirrorId: message.mirrorId,
              requestId: message.requestId,
              error: error.message,
            }),
          onSuccess: () =>
            channel.post({
              _tag: "FormMutationEnded",
              mirrorId: message.mirrorId,
              requestId: message.requestId,
            }),
        })
      );

    // Host requests in flight; a mirror that leaves (or is swept) has every one it holds cancelled.
    const hostRequests = yield* answering(channel, yield* requestRegistryOf(options));

    const abandonForms = (mirrorId: string) =>
      Ref.modify(forms, (map) => {
        const prefix = `${mirrorId}:`;
        return [
          [...HashMap.values(HashMap.filter(map, (_, key) => key.startsWith(prefix)))],
          HashMap.filter(map, (_, key) => !key.startsWith(prefix)),
        ] as const;
      }).pipe(
        Effect.flatMap((held) =>
          Effect.forEach(held, (submission) => submission.abandon, {
            concurrency: 1,
            discard: true,
          })
        )
      );

    const handleDisconnect = Effect.fn("legation/EngineHost.handleDisconnect")(function* (
      mirrorId: string
    ) {
      const keys = [...(yield* Ref.get(active))]
        .filter(([, entry]) => HashSet.has(entry.mirrors, mirrorId))
        .map(([key]) => key);
      yield* Effect.forEach(keys, (key) => release(mirrorId, key), {
        concurrency: 1,
        discard: true,
      });
      yield* abandonForms(mirrorId);
      yield* hostRequests.cancel((key) => key.startsWith(`${mirrorId}:`));
      yield* forget(mirrorId);
    });

    // The backend's authoritative outcome for a forwarded mutation, posted back
    // to the mirror so `Mirror.mutateWithAck` can resolve. Runs on a scoped
    // fibre because `acknowledged` only settles on a later push/pull.
    const postSettled = (request: Request, outcome: ClientEngine.MutationOutcome) =>
      channel.post({
        _tag: "MutateSettled",
        ...replyTo(request),
        outcome: outcome._tag,
        ...Defined.fields({
          reason: Predicate.isTagged(outcome, "rejected") ? outcome.reason : undefined,
        }),
      });

    // A `Mutate` naming the reserved form mutator is an enhanced form submit's
    // begin, never journaled; any other is an ordinary mutation.
    const handleMutate = (message: MirrorProtocol.MirrorMessage & { readonly _tag: "Mutate" }) =>
      message.mutator === MirrorProtocol.FORM_MUTATION_MUTATOR
        ? handleBeginForm(message)
        : handleJournaledMutate(message);

    const handleJournaledMutate = (
      message: MirrorProtocol.MirrorMessage & { readonly _tag: "Mutate" }
    ) =>
      engine.mutateWithAck(message.mutator, message.args).pipe(
        Effect.flatMap((mutation) =>
          // Ack on journal (unchanged mirror behaviour), then await the backend
          // outcome on a background fibre and forward it.
          channel
            .post({ _tag: "MutateAck", ...replyTo(message) })
            .pipe(
              Effect.andThen(
                Effect.forkScoped(
                  mutation.acknowledged.pipe(
                    Effect.flatMap((outcome) => postSettled(message, outcome))
                  )
                )
              )
            )
        ),
        Effect.catch((error) =>
          channel.post({
            _tag: "MutateError",
            ...replyTo(message),
            message: error.message,
          })
        )
      );

    const handle = Match.type<MirrorProtocol.MirrorMessage>().pipe(
      Match.tag("Mutate", (message) => handleMutate(message)),
      Match.tag("EndFormMutation", (message) =>
        touch(message.mirrorId).pipe(Effect.andThen(handleEndForm(message)))
      ),
      Match.tag("Subscribe", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(handleSubscribe(message.mirrorId, message.subset))
        )
      ),
      Match.tag("Unsubscribe", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(release(message.mirrorId, Subset.hash(message.subset)))
        )
      ),
      Match.tag("SubscribeNamed", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(handleSubscribeNamed(message.mirrorId, message.name, message.args))
        )
      ),
      Match.tag("UnsubscribeNamed", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(
            release(message.mirrorId, MirrorProtocol.namedKey(message.name, message.args))
          )
        )
      ),
      Match.tag("SubscribeRelated", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(
            handleSubscribeRelated(
              message.mirrorId,
              message.collection,
              message.subset,
              message.edges
            )
          )
        )
      ),
      Match.tag("UnsubscribeRelated", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(
            release(
              message.mirrorId,
              MirrorProtocol.relatedKey(message.collection, message.subset, message.edges)
            )
          )
        )
      ),
      Match.tag("SubscribeUrl", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(handleSubscribeUrl(message.mirrorId, message.url))
        )
      ),
      Match.tag("UnsubscribeUrl", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(handleUnsubscribeUrl(message.mirrorId, message.url))
        )
      ),
      Match.tag("Read", (message) => handleRead(message, message.subsets)),
      Match.tag("SubscribeMutationStates", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(handleSubscribeMutationStates(message.mirrorId))
        )
      ),
      Match.tag("UnsubscribeMutationStates", (message) =>
        touch(message.mirrorId).pipe(
          Effect.andThen(release(message.mirrorId, MirrorProtocol.MUTATION_STATES_KEY))
        )
      ),
      Match.tag("Disconnect", (message) => handleDisconnect(message.mirrorId)),
      Match.tag("Heartbeat", (message) => touch(message.mirrorId)),
      Match.tag("HostRequest", (message) =>
        touch(message.mirrorId).pipe(Effect.andThen(hostRequests.answer(message)))
      ),
      Match.tag("HostRequestCancel", (message) => {
        const key = hostRequestKey(message.mirrorId, message.requestId);
        return hostRequests.cancel((held) => held === key);
      }),
      Match.exhaustive
    );

    // Liveness sweep: reclaim registrations from mirrors silent past the timeout.
    const { mirrorTimeout, sweepInterval } = livenessOf(options);
    const sweep = Effect.fnUntraced(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cutoff = now - Duration.toMillis(mirrorTimeout);
      const stale = Array.fromIterable(yield* Ref.get(lastSeen))
        .filter(([, seen]) => seen < cutoff)
        .map(([mirrorId]) => mirrorId);
      yield* Effect.forEach(stale, (mirrorId) => handleDisconnect(mirrorId), {
        concurrency: 1,
        discard: true,
      });
    });
    yield* Effect.forkScoped(
      Effect.forever(sweep().pipe(Effect.andThen(Effect.sleep(sweepInterval))))
    );

    // A pull that applies may make a registration pulled: tell the mirrors. The
    // stream is opened here, before anything is forked: `engineEvents` subscribes
    // when it is first pulled, so a `PullCompleted` published before a forked
    // reader ran would be missed.
    const pullEvents = yield* Stream.toPull(engine.engineEvents);
    yield* Effect.forkScoped(
      Effect.forever(
        pullEvents.pipe(
          Effect.flatMap((events) =>
            Effect.forEach(
              events,
              (event) => (Predicate.isTagged(event, "PullCompleted") ? announce : Effect.void),
              { concurrency: 1, discard: true }
            )
          )
        )
      ).pipe(Effect.ignore)
    );

    yield* Effect.forkScoped(
      Stream.runForEach(inbox, (raw) =>
        MirrorProtocol.decodeMirrorMessage(raw).pipe(
          Effect.flatMap((message) =>
            message === undefined ? Effect.void : handle(message).pipe(Effect.ignore)
          )
        )
      )
    );

    // The pulled set first (empty at boot), then readiness LAST: mirrors that
    // raced this host's boot (or survived a previous host) answer by re-posting
    // their registrations.
    yield* announce;
    yield* channel.post({ _tag: "HostReady" }).pipe(Effect.ignore);

    // A mirror is dropped from `lastSeen` only once it holds nothing.
    const releaseAll = Effect.flatMap(Ref.get(lastSeen), (seen) =>
      Effect.forEach(HashMap.keys(seen), handleDisconnect, { concurrency: 1, discard: true })
    ).pipe(Effect.provideService(Scope.Scope, hostScope));

    return {
      releaseAll,
      registrations: Effect.all(
        { entries: Ref.get(active), pulled: marks.registrations },
        { concurrency: 1 }
      ).pipe(
        Effect.map(({ entries, pulled }) => {
          const summaries = HashMap.fromIterable(pulled.map((entry) => [entry.key, entry.pulled]));
          return [...entries].flatMap(([key, entry]) => {
            const subscription = subscriptionOf(entry);
            return Option.isNone(subscription)
              ? []
              : [
                  {
                    ...subscription.value,
                    pulled: Option.getOrElse(
                      HashMap.get(summaries, key),
                      () => Coverage.NOT_PULLED
                    ),
                  },
                ];
          });
        })
      ),
    };
  });
