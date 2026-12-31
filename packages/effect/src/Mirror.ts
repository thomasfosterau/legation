/**
 * Mirror
 *
 * The consumer side of ADR-0010: an in-memory copy of subscribed subsets
 * held by a client context — a browser tab, an Electron window, an
 * extension, a CLI instance —
 * hydrated and kept current by engine-host broadcasts, with queries served
 * synchronously from the mirror. Mutations validate locally against the
 * shared mutator registry (fail fast in the mirror), then forward to the host
 * journal in encoded form and await the host's acknowledgement.
 */

import type * as ClientEngine from "./ClientEngine.js";
import type * as ClientView from "./ClientView.js";
import type * as Collection from "./Collection.js";
import * as Coverage from "./Coverage.js";
import { MutatorError, StoreError, TransportError } from "./Errors.js";
import type * as Mutator from "./Mutator.js";
import type * as MutationState from "./MutationState.js";
import * as Related from "./Related.js";
import * as RowChange from "./RowChange.js";
import * as Subset from "./Subset.js";
import * as Telemetry from "./Telemetry.js";
import * as HostRequest from "./HostRequest.js";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { MirrorChannel } from "./MirrorChannel.js";
import * as MirrorProtocol from "./MirrorProtocol.js";

/** Options for {@link make}: the channel to the host and the shared mutator registry. */
export interface MirrorOptions {
  readonly channel: MirrorChannel;
  /** The shared mutator registry (same definitions the host engine runs). */
  readonly mutators: Mutator.MutatorRegistry;
  /**
   * How often to send a liveness heartbeat to the host. Keep it shorter
   * than the host's `mirrorTimeout` so a live mirror is never reclaimed. Defaults
   * to 10 seconds.
   */
  readonly heartbeatInterval?: Duration.Input;
  /**
   * Capacity of the bounded change hub. A stalled observer cannot
   * make the hub grow without limit: at capacity the hub drops the newest
   * subset keys, and the observer collapses the resulting seq gap into a full
   * re-read of its subset — lossless because the newest rows live in the
   * mirror's `Ref`. Defaults to {@link DEFAULT_CHANGE_HUB_CAPACITY}.
   */
  readonly changeHubCapacity?: number;
  /**
   * How long {@link Mirror.request} waits for the host's answer, and
   * {@link Mirror.stream} for the host's first reply, before failing with a
   * `HostRequestError` of reason `"Unanswered"` — what a host that predates
   * the host-request envelope (it drops the request as foreign traffic) looks
   * like from here. Defaults to 10 seconds.
   */
  readonly requestTimeout?: Duration.Input;
}

/**
 * Default bound for the mirror's change hub. Large enough that no realistic
 * burst of mirror updates fills it under normal consumption, so behaviour is
 * identical to the old unbounded hub until an observer genuinely stalls.
 */
const DEFAULT_CHANGE_HUB_CAPACITY = 1024;

/**
 * A subset key published on the change hub, tagged with a monotonic seq. A
 * consumer tracks the last seq it saw; a non-contiguous seq means the bounded
 * hub dropped a key, so the observer re-reads its subset (a full refresh)
 * rather than risk missing its own key.
 */
interface SeqKey {
  readonly seq: number;
  readonly key: string;
}

/** A backend outcome message reduced to the engine's {@link ClientEngine.MutationOutcome}. */
const outcomeOf = (
  message: MirrorProtocol.HostMessage & { readonly _tag: "MutateSettled" }
): ClientEngine.MutationOutcome =>
  message.outcome === "applied"
    ? { _tag: "applied" }
    : { _tag: "rejected", reason: message.reason ?? "" };

/**
 * Raised for a request whose answer can never arrive: the host that would
 * have answered it is gone (a restart this mirror observed via `HostReady`,
 * or this mirror's own scope closing while requests were still in flight).
 * Never left hanging — if the mutation was already journaled by the old
 * host, it is durable in its store and the next host will push it, but this
 * caller must not assume that without checking; retry is only safe once the
 * caller has verified the mutation didn't already apply.
 */
const hostUnavailable = new TransportError({
  message: "Mirror: the engine host is gone — outcome unknown, verify before retrying",
});

/**
 * Raised when an enhanced form submit's begin reaches a host that predates
 * carrying it over the mirror protocol: that host answers the begin's
 * `Mutate` as an unknown mutator, and nothing was overlaid or journaled.
 */
const hostPredatesFormMutations = new TransportError({
  message:
    "Mirror.beginFormMutation: the engine host predates enhanced form submits over the mirror protocol; upgrade it",
});

/**
 * What a host that predates enhanced form submits answers a form begin with: its engine's
 * unknown-mutator message for {@link MirrorProtocol.FORM_MUTATION_MUTATOR}.
 * That host's code is fixed, so its wording is too.
 */
const unknownFormMutator = `Unknown mutator: ${MirrorProtocol.FORM_MUTATION_MUTATOR}`;

/** An empty map of requests awaiting the host's answer, keyed by requestId. */
const makePending = <A>() =>
  Ref.make(HashMap.empty<number, Deferred.Deferred<A, MutatorError | TransportError>>());

/** Fail (and clear) every deferred still waiting in `ref`, never leaving a caller hanging. */
const failPending = <A>(
  ref: Ref.Ref<HashMap.HashMap<number, Deferred.Deferred<A, MutatorError | TransportError>>>
): Effect.Effect<void> =>
  Ref.getAndSet(ref, HashMap.empty()).pipe(
    Effect.flatMap((requests) =>
      Effect.forEach(
        HashMap.values(requests),
        (deferred) => Deferred.fail(deferred, hostUnavailable),
        {
          concurrency: 1,
          discard: true,
        }
      )
    )
  );

/**
 * A client context's in-memory copy of a host engine's subscribed subsets: queries are answered
 * synchronously from it, and writes are forwarded to the host's journal.
 */
export interface Mirror {
  /**
   * Ask the host a single-reply request kind (ADR-0021 amendment): the input
   * is encoded with the kind's request schema, and the host's `Value` decoded
   * with its response schema. Fails with a `HostRequestError` carrying the
   * host's reason (`UnknownKind`, `InvalidRequest`, `Failed`), or
   * `Unanswered` when no answer arrives within `requestTimeout`, the host
   * restarts (`HostReady`) first, or this mirror closes.
   */
  readonly request: HostRequest.Requester["request"];
  /**
   * Follow a streaming request kind's answer: each host `Item`, decoded,
   * until its `End`. The request lives as long as the stream: a consumer that
   * stops early or is interrupted sends `HostRequestCancel`, and the host
   * interrupts its handler. A host restart (`HostReady`) or this mirror
   * closing fails it with `Unanswered`; it is not replayed, so a caller that
   * wants to keep following re-requests. The host's first reply (its
   * `Started`) is due within `requestTimeout`, or the stream fails with
   * `Unanswered`, as against a host that predates the envelope; after it no
   * timeout applies, since a stream may rightly stay quiet.
   */
  readonly stream: HostRequest.Requester["stream"];
  /** Validate args locally, forward to the host journal, await the ack. */
  readonly mutate: (
    mutator: string,
    args: unknown
  ) => Effect.Effect<void, MutatorError | TransportError>;
  /**
   * Like {@link mutate}, but resolves with the mutation's authoritative backend
   * outcome (applied or permanently rejected) once the host forwards it, rather
   * than on the host journal ack.
   */
  readonly mutateWithAck: (
    mutator: string,
    args: unknown
  ) => Effect.Effect<ClientEngine.MutationOutcome, MutatorError | TransportError>;
  /**
   * The client half of an enhanced form submit (ADR-0030 §4), carried to
   * the host: the host's engine overlays the Mutation under the form
   * client's id without journaling it, and holds the in-flight entry, so its
   * overlay and unpulled tail serve every mirror. Settling or abandoning the
   * returned submission tells the host; as on an engine, an acknowledgement
   * parks the effect until the pull that covers the form client releases it.
   * Fails with a `TransportError` when the host predates this, and with a
   * `MutatorError` when the args do not fit the Mutation or the host refuses
   * the begin. The signature is `ClientView`'s. A submission whose host is gone (restarted, or this mirror's
   * scope closed) settles as a no-op: its entry went with the host.
   */
  readonly beginFormMutation: NonNullable<ClientView.ClientView["beginFormMutation"]>;
  /** Register a subset with the host; rows arrive as mirror updates. */
  readonly subscribe: (subset: Subset.Subset) => Effect.Effect<void, TransportError>;
  readonly unsubscribe: (subset: Subset.Subset) => Effect.Effect<void, TransportError>;
  /**
   * Register a named query with the host (which owns the server-authoritative
   * resolution); results arrive as mirror updates under the named key.
   */
  readonly subscribeQuery: (name: string, args: unknown) => Effect.Effect<void, TransportError>;
  readonly unsubscribeQuery: (name: string, args: unknown) => Effect.Effect<void, TransportError>;
  /** The mirror's current rows for a subset (empty until hydrated). */
  readonly query: (subset: Subset.Subset) => Effect.Effect<ReadonlyArray<ClientEngine.LocalRow>>;
  /**
   * Server-fallthrough read (ADR-0025), forwarded to the host — which owns
   * the transport — and answered point-in-time, never entering the mirror.
   */
  readonly read: (
    subsets: ReadonlyArray<Subset.Subset>
  ) => Effect.Effect<ReadonlyArray<ClientEngine.ReadRow>, MutatorError | TransportError>;
  /** The mirror's current rows for a named query (empty until hydrated). */
  readonly queryNamed: (
    name: string,
    args: unknown
  ) => Effect.Effect<ReadonlyArray<ClientEngine.LocalRow>>;
  /** Emits the current rows now and on every mirror update for the subset. */
  readonly observe: (subset: Subset.Subset) => Stream.Stream<ReadonlyArray<ClientEngine.LocalRow>>;
  /** The host's pulled summary of the registration under `key`; see {@link ClientView.ClientView.pulled}. */
  readonly pulled: (key: string) => Effect.Effect<Coverage.Pulled>;
  /** Emits as the host's pulled summaries arrive; see {@link ClientView.ClientView.pulledChanges}. */
  readonly pulledChanges: Stream.Stream<void>;
  /**
   * Row-level deltas of a subset's live window — see
   * {@link ClientEngine.ClientEngine.observeChanges}. The mirror has no
   * incremental `LiveView` of its own: it diffs consecutive whole-page
   * `MirrorUpdate`s (`RowChange.diff`), which is exact because the host
   * already delivers the full current page on every change. A gap on the
   * mirror's change hub (a dropped key — CONTEXT.md's hub table) re-reads
   * the always-current `rows` Ref, same as `observe`, and is folded into a
   * `reset` batch here rather than a diff, since the skipped updates in
   * between are unknown.
   */
  readonly observeChanges: (
    subset: Subset.Subset,
    options?: { readonly includeInitial?: boolean }
  ) => Stream.Stream<ReadonlyArray<RowChange.RowChange<ClientEngine.LocalRow>>>;
  /**
   * The host engine's keyed mutation-state map, mirrored so every tab
   * sees the same states the host holds. Registers interest with the host for
   * the stream's lifetime (refcounted like `observe`); emits the current map
   * now and on every host-side fold.
   */
  readonly mutationStates: Stream.Stream<MutationState.MutationStateMap>;
  /** Emits the named query's current rows now and on every mirror update. */
  readonly observeNamed: (
    name: string,
    args: unknown
  ) => Stream.Stream<ReadonlyArray<ClientEngine.LocalRow>>;
  /**
   * Auto-subscribing relational read: the HOST syncs the base and narrowed
   * foreign subsets and computes the join — the mirror receives resolved rows
   * (main-thread work stays minimal). The registration is released when the
   * scope closes. The `registry` parameter exists for {@link ClientView}
   * signature parity; the host resolves against its own registry.
   */
  readonly related: (
    registry: Collection.CollectionRegistry,
    collectionName: string,
    subset: Subset.Subset,
    edges: ReadonlyArray<string | Related.EdgeSelect>
  ) => Effect.Effect<Stream.Stream<ReadonlyArray<Related.RelatedRow>>, never, Scope.Scope>;
  /** The host's current rows of a held relational read; see {@link ClientView.ClientView.queryRelated}. */
  readonly queryRelated: (
    registry: Collection.CollectionRegistry,
    collectionName: string,
    subset: Subset.Subset,
    edges: ReadonlyArray<Related.EdgeSelect>
  ) => Effect.Effect<ReadonlyArray<Related.RelatedRow>>;
  /**
   * Hold a relational registration with the host for the scope's lifetime
   * without reading its resolved rows — an explicit pin's edge windows
   * (ADR-0029 section 2). The host runs the same reconcile loop it runs for
   * {@link related}; the signature is `ClientView`'s (the `registry`
   * parameter exists for that parity alone).
   */
  readonly pinEdges: ClientView.ClientView["pinEdges"];
}

// Take a request's deferred out of its map and complete it. A no-op when the
// requestId is not in this map (so both maps can be swept on `MutateError`).
const resolveIn = Effect.fnUntraced(function* <A>(
  ref: Ref.Ref<HashMap.HashMap<number, Deferred.Deferred<A, MutatorError | TransportError>>>,
  requestId: number,
  complete: (
    deferred: Deferred.Deferred<A, MutatorError | TransportError>
  ) => Effect.Effect<boolean>
) {
  const deferred = HashMap.get(yield* Ref.get(ref), requestId);
  if (Option.isNone(deferred)) return;
  yield* Ref.update(ref, HashMap.remove(requestId));
  yield* complete(deferred.value);
});

/**
 * Connect a {@link Mirror} to the host on `options.channel`; its subscriptions are released when
 * the scope closes.
 */
export const make: (options: MirrorOptions) => Effect.Effect<Mirror, never, Scope.Scope> =
  Effect.fn("legation/Mirror.make")(function* (options) {
    const { channel, mutators } = options;
    const mirrorId = crypto.randomUUID();
    const inbox = yield* channel.subscribe;
    // Release every subscription this mirror holds when its scope closes —
    // the host refcounts subsets by mirror and tears down the last one's fiber.
    yield* Effect.addFinalizer(() =>
      channel.post({ _tag: "Disconnect", mirrorId }).pipe(Effect.ignore)
    );
    // Heartbeat so the host keeps this mirror's subsets alive (and reclaims
    // them if the mirror's context crashes without disconnecting). Fires immediately,
    // then on the interval.
    const heartbeatInterval = options.heartbeatInterval ?? "10 seconds";
    yield* Effect.forkScoped(
      Effect.forever(
        channel
          .post({ _tag: "Heartbeat", mirrorId })
          .pipe(Effect.ignore, Effect.andThen(Effect.sleep(heartbeatInterval)))
      )
    );
    // This mirror's interest ledger, keyed by subscription key. The host
    // refcounts by MIRROR (a set), so this side must speak with one voice
    // per key: Subscribe
    // when the first local interest appears (an explicit `subscribe` or an
    // observer's stream starting), Unsubscribe only when the LAST one ends.
    // The ledger doubles as the replay set for a host that (re)starts after
    // us (HostReady).
    interface Interest {
      /** Live observers of this key. */
      readonly observers: number;
      /** Pinned by an explicit `subscribe` (survives observer teardowns). */
      readonly explicit: boolean;
      readonly subscribe: MirrorProtocol.MirrorMessage;
      readonly unsubscribe: MirrorProtocol.MirrorMessage;
    }
    const interests = yield* Ref.make(new Map<string, Interest>());
    // Distinguishes a host's first-ever readiness announcement (routine — this
    // mirror has nothing in flight worth failing, and racing to fail it here
    // would clobber a request this same host is about to answer) from a later
    // one (a genuine restart, whose old in-memory bookkeeping is gone).
    const seenHostReady = yield* Ref.make(false);
    /** Add one unit of interest; posts Subscribe when it is the first. */
    // The keys whose rows have reached this mirror since it last took an
    // interest in them. A host broadcasts its pulled summaries to every
    // mirror, so a mirror can hold a key's mark before the host has sent it
    // that key's rows: a key that has none here is not pulled, whatever its
    // mark says. Cleared when the interest begins or ends, and on a host
    // restart, so rows left from an earlier hold never count.
    const received = yield* Ref.make(HashSet.empty<string>());
    const forgetReceived = (key: string) => Ref.update(received, HashSet.remove(key));
    const noteReceived = (key: string) => Ref.update(received, HashSet.add(key));
    const acquireInterest = (
      key: string,
      messages: {
        subscribe: MirrorProtocol.MirrorMessage;
        unsubscribe: MirrorProtocol.MirrorMessage;
      },
      kind: "observer" | "explicit"
    ) =>
      Ref.modify(interests, (map) => {
        const next = new Map(map);
        const current = next.get(key);
        const updated: Interest = {
          observers: (current?.observers ?? 0) + (kind === "observer" ? 1 : 0),
          explicit: (current?.explicit ?? false) || kind === "explicit",
          subscribe: messages.subscribe,
          unsubscribe: messages.unsubscribe,
        };
        next.set(key, updated);
        return [current === undefined, next] as const;
      }).pipe(
        Effect.flatMap((first) =>
          first
            ? forgetReceived(key).pipe(
                Effect.andThen(channel.post(messages.subscribe)),
                Effect.ignore
              )
            : Effect.void
        )
      );
    const rows = yield* Ref.make(HashMap.empty<string, ReadonlyArray<ClientEngine.LocalRow>>());
    // Resolved relational rows, keyed by the host's related key. Kept apart
    // from `rows` because the row shape differs (base value + resolved names).
    const relatedRows = yield* Ref.make(HashMap.empty<string, ReadonlyArray<Related.RelatedRow>>());
    // The mirrored mutation-state map, kept apart from `rows` because
    // it is a singleton (one map, not one per subset/named-query key) whose
    // shape differs from `LocalRow`.
    const mutationStatesRow = yield* Ref.make<MutationState.MutationStateMap>(HashMap.empty());
    // Rows nobody here reads any more go too: the host stops updating them, so after an identity
    // reset they would be the last user's, shown again to the next reader of the key.
    const forgetRows = (key: string) =>
      Effect.all(
        [
          forgetReceived(key),
          Ref.update(rows, HashMap.remove(key)),
          Ref.update(relatedRows, HashMap.remove(key)),
          key === MirrorProtocol.MUTATION_STATES_KEY
            ? Ref.set(mutationStatesRow, HashMap.empty())
            : Effect.void,
        ],
        { concurrency: 1, discard: true }
      );
    // The host broadcasts to every mirror: an update this one did not ask for is another tab's.
    const whenHeld = (key: string, update: Effect.Effect<unknown>): Effect.Effect<void> =>
      Effect.flatMap(Ref.get(interests), (held) =>
        held.has(key) ? Effect.asVoid(update) : Effect.void
      );
    /** Drop one unit of interest; posts Unsubscribe when it was the last. */
    const releaseInterest = (key: string, kind: "observer" | "explicit") =>
      Ref.modify(interests, (map) => {
        const current = map.get(key);
        if (current === undefined) return [undefined, map] as const;
        const updated: Interest = {
          ...current,
          observers: Math.max(0, current.observers - (kind === "observer" ? 1 : 0)),
          explicit: kind === "explicit" ? false : current.explicit,
        };
        const next = new Map(map);
        if (updated.observers === 0 && !updated.explicit) {
          next.delete(key);
          return [current.unsubscribe, next] as const;
        }
        next.set(key, updated);
        return [undefined, next] as const;
      }).pipe(
        Effect.flatMap((unsubscribe) =>
          unsubscribe === undefined
            ? Effect.void
            : forgetRows(key).pipe(Effect.andThen(channel.post(unsubscribe)), Effect.ignore)
        )
      );
    // Registers one unit of observer interest in `key` for as long as
    // `stream` is subscribed, releasing it when the subscriber unsubscribes.
    const withObserverRegistration = <A, E>(
      key: string,
      messages: {
        readonly subscribe: MirrorProtocol.MirrorMessage;
        readonly unsubscribe: MirrorProtocol.MirrorMessage;
      },
      stream: Stream.Stream<A, E>
    ): Stream.Stream<A, E> =>
      Stream.unwrap(
        Effect.acquireRelease(acquireInterest(key, messages, "observer"), () =>
          releaseInterest(key, "observer")
        ).pipe(Effect.as(stream))
      );
    // The host's pulled summaries of its registrations; see `PulledRegistrations`.
    const pulledKeys = yield* SubscriptionRef.make(HashMap.empty<string, Coverage.Pulled>());
    // Monotonic seq stamped on every published key. The `rows` Ref is updated
    // before the key is published, so a re-read after a gap always sees the
    // latest rows even for a dropped key.
    const keySeq = yield* Ref.make(0);
    // Bounded, dropping change hub: a stalled observer holds keys in the
    // shared hub; at capacity the hub drops the newest keys rather than growing
    // without limit. A consumer detects a drop as a seq gap and re-reads its
    // subset from the always-current `rows` Ref — lossless under pressure,
    // identical under none.
    const keyHubCapacity = options.changeHubCapacity ?? DEFAULT_CHANGE_HUB_CAPACITY;
    const keyHub = yield* Effect.acquireRelease(
      PubSub.dropping<SeqKey>({ capacity: keyHubCapacity }),
      (hub) => PubSub.shutdown(hub)
    );
    const publishKey = (key: string): Effect.Effect<void> =>
      Effect.flatMap(
        Ref.updateAndGet(keySeq, (count) => count + 1),
        (seq) => Effect.asVoid(PubSub.publish(keyHub, { seq, key }))
      );
    const pending = yield* makePending<void>();
    // `mutateWithAck` callers awaiting the backend outcome, keyed by the same
    // requestId space as `pending` (a requestId lives in exactly one map).
    const pendingSettled = yield* makePending<ClientEngine.MutationOutcome>();
    // Fallthrough reads awaiting their host answer (ADR-0025), same
    // requestId space.
    const pendingReads = yield* makePending<ReadonlyArray<ClientEngine.ReadRow>>();
    // Enhanced form submits awaiting the host: a begin and its end,
    // keyed by the begin's requestId. Kept apart from `pending` because the
    // generic `MutateAck` / `MutateError` replies carry no mirror id, and
    // another tab's request may share this requestId; only the form replies
    // (which name the mirror) complete these. An end resolves with the
    // host's settlement error, if any.
    const pendingForms = yield* makePending<Option.Option<string>>();
    const requestIds = yield* Ref.make(0);
    // Host requests in flight (ADR-0021 amendment), keyed by requestId (the
    // same id space): each has a queue the replies addressed to this mirror
    // are offered to. A terminal reply (`Value`, `End`, `Failure`) removes it.
    interface InFlight {
      readonly kind: string;
      readonly replies: Queue.Queue<
        MirrorProtocol.HostResponseOutcome,
        HostRequest.HostRequestError
      >;
    }
    const hostRequests = yield* Ref.make(HashMap.empty<number, InFlight>());
    const requestTimeout = options.requestTimeout ?? "10 seconds";
    // Fail every host request in flight with `Unanswered`: its host is gone.
    const failHostRequests = (message: string) =>
      Ref.getAndSet(hostRequests, HashMap.empty()).pipe(
        Effect.flatMap((requests) =>
          Effect.forEach(
            HashMap.values(requests),
            (request) => Queue.fail(request.replies, HostRequest.unanswered(request.kind, message)),
            { concurrency: 1, discard: true }
          )
        )
      );
    // Set as this mirror's scope begins to close, before the pending requests
    // are failed: a request registered after that is failed by `awaitReply`
    // itself, since no reply can reach it any more.
    const closed = yield* Ref.make(false);

    // A request left in flight when this mirror's scope closes can never be
    // answered (its host may still be alive, but nobody will read the reply)
    // — fail it rather than leave the caller hanging forever.
    yield* Effect.addFinalizer(() =>
      Ref.set(closed, true).pipe(
        Effect.andThen(
          Effect.all(
            [
              failPending(pending),
              failPending(pendingSettled),
              failPending(pendingReads),
              failPending(pendingForms),
              failHostRequests("Mirror: closed while the request was in flight"),
            ],
            { concurrency: 1, discard: true }
          )
        )
      )
    );

    // Complete this mirror's waiting form request from the host's reply;
    // a reply addressed to another mirror is not ours, whatever its requestId.
    const resolveForm = (
      message: { readonly mirrorId: string; readonly requestId: number },
      complete: (
        deferred: Deferred.Deferred<Option.Option<string>, MutatorError | TransportError>
      ) => Effect.Effect<boolean>
    ) =>
      message.mirrorId === mirrorId
        ? resolveIn(pendingForms, message.requestId, complete)
        : Effect.void;

    // Complete this mirror's waiting request in `ref` from a `Mutate` or `Read`
    // reply. Every tab hears the host's replies and numbers its requests
    // from zero, so a reply addressed to another mirror is not ours, whatever
    // its requestId. A reply with no mirror id comes from a host that predates
    // the field, and is taken by its requestId as before.
    const resolveReply = <A>(
      ref: Ref.Ref<HashMap.HashMap<number, Deferred.Deferred<A, MutatorError | TransportError>>>,
      message: { readonly mirrorId?: string; readonly requestId: number },
      complete: (
        deferred: Deferred.Deferred<A, MutatorError | TransportError>
      ) => Effect.Effect<boolean>
    ) =>
      message.mirrorId === undefined || message.mirrorId === mirrorId
        ? resolveIn(ref, message.requestId, complete)
        : Effect.void;

    // Offer a host reply to its request's queue; a terminal reply also takes the
    // request out of the table, so a later cancel knows it has ended.
    const deliverReply = (requestId: number, outcome: MirrorProtocol.HostResponseOutcome) =>
      Ref.modify(hostRequests, (map) => {
        const request = HashMap.get(map, requestId);
        return [
          request,
          Predicate.isTagged(outcome, "Item") || Predicate.isTagged(outcome, "Started")
            ? map
            : HashMap.remove(map, requestId),
        ] as const;
      }).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (request) => Queue.offer(request.replies, outcome),
          })
        ),
        Effect.asVoid
      );

    // Open a host request: register its queue under a fresh requestId and post
    // it. Released, it posts `HostRequestCancel` unless the host already ended
    // it. Opened after this mirror began closing, it fails at once.
    const openHostRequest = Effect.fnUntraced(function* <I, O>(
      kind: HostRequest.Kind<I, O>,
      input: I
    ) {
      const payload = yield* HostRequest.encodeRequest(kind, input);
      const requestId = yield* Ref.updateAndGet(requestIds, (count) => count + 1);
      const replies = yield* Queue.unbounded<
        MirrorProtocol.HostResponseOutcome,
        HostRequest.HostRequestError
      >();
      yield* Ref.update(hostRequests, HashMap.set(requestId, { kind: kind.name, replies }));
      if (yield* Ref.get(closed)) {
        yield* failHostRequests("Mirror: closed before the request was sent");
      } else {
        yield* channel
          .post({ _tag: "HostRequest", mirrorId, requestId, kind: kind.name, payload })
          .pipe(
            Effect.catch((error) =>
              Queue.fail(replies, HostRequest.unanswered(kind.name, error.message))
            )
          );
      }

      return { requestId, replies };
    });
    const closeHostRequest = (requestId: number) =>
      Ref.modify(
        hostRequests,
        (map) => [HashMap.has(map, requestId), HashMap.remove(map, requestId)] as const
      ).pipe(
        Effect.flatMap((open) =>
          open
            ? channel.post({ _tag: "HostRequestCancel", mirrorId, requestId }).pipe(Effect.ignore)
            : Effect.void
        )
      );

    // One host message applied to the mirror state, built once per mirror.
    const onHostMessage = Match.type<MirrorProtocol.HostMessage>().pipe(
      // A host (re)started: replay every interest we hold. Past the
      // first HostReady we've ever seen, this also means whatever
      // was in flight with the OLD host is unanswerable — its
      // in-memory request bookkeeping is gone, so those replies are
      // never coming (the old host may still have journaled the
      // mutation before it died; the new host's sync loop picks
      // that up from the durable store regardless of what this
      // caller is told).
      Match.tag("HostReady", () =>
        Ref.set(received, HashSet.empty<string>()).pipe(
          Effect.andThen(Ref.get(interests)),
          Effect.flatMap((map) =>
            Effect.forEach(
              map.values(),
              (interest) => channel.post(interest.subscribe).pipe(Effect.ignore),
              { concurrency: 1 }
            )
          ),
          Effect.andThen(Ref.getAndSet(seenHostReady, true)),
          Effect.flatMap((hadSeenBefore) =>
            hadSeenBefore
              ? Effect.all(
                  [
                    failPending(pending),
                    failPending(pendingSettled),
                    failPending(pendingReads),
                    failPending(pendingForms),
                    failHostRequests(
                      "Mirror: the engine host restarted while the request was in flight"
                    ),
                  ],
                  { concurrency: 1, discard: true }
                )
              : Effect.void
          ),
          Effect.asVoid
        )
      ),
      Match.tag("MirrorUpdate", (message) =>
        whenHeld(
          message.key,
          Ref.update(rows, (map) =>
            HashMap.set(
              map,
              message.key,
              message.rows.map((row) => ({ id: row.id, value: row.value }))
            )
          ).pipe(Effect.andThen(noteReceived(message.key)), Effect.andThen(publishKey(message.key)))
        )
      ),
      Match.tag("RelatedUpdate", (message) =>
        whenHeld(
          message.key,
          Ref.update(relatedRows, (map) =>
            HashMap.set(
              map,
              message.key,
              message.rows.map((row) => ({
                id: row.id,
                value: row.value,
                related: row.related,
              }))
            )
          ).pipe(Effect.andThen(noteReceived(message.key)), Effect.andThen(publishKey(message.key)))
        )
      ),
      Match.tag("MutationStatesUpdate", (message) =>
        whenHeld(
          MirrorProtocol.MUTATION_STATES_KEY,
          Ref.set(
            mutationStatesRow,
            HashMap.fromIterable(
              message.states.map((state): readonly [number, MutationState.MutationState] => [
                state.mutationId,
                state,
              ])
            )
          ).pipe(Effect.andThen(publishKey(MirrorProtocol.MUTATION_STATES_KEY)))
        )
      ),
      Match.tag("PulledRegistrations", (message) =>
        SubscriptionRef.set(
          pulledKeys,
          HashMap.fromIterable(message.registrations.map((entry) => [entry.key, entry.pulled]))
        )
      ),
      Match.tag("MutateAck", (message) =>
        resolveReply(pending, message, (deferred) => Deferred.succeed(deferred, undefined))
      ),
      Match.tag("MutateError", (message) => {
        // A host-side failure (never journaled): fail whichever caller
        // is waiting — `mutate` or `mutateWithAck`. Only a host that
        // predates enhanced form submits answers a form begin this way, with exactly
        // this message; it carries no mirror id, but every tab whose
        // begin it answers is talking to the same old host.
        if (message.message === unknownFormMutator) {
          return resolveIn(pendingForms, message.requestId, (deferred) =>
            Deferred.fail(deferred, hostPredatesFormMutations)
          );
        }
        const error = new MutatorError({ message: message.message });
        return resolveReply(pending, message, (deferred) => Deferred.fail(deferred, error)).pipe(
          Effect.andThen(
            resolveReply(pendingSettled, message, (deferred) => Deferred.fail(deferred, error))
          )
        );
      }),
      // A form begin's or end's answer, addressed to one mirror.
      Match.tag("FormMutationBegun", (message) =>
        resolveForm(message, (deferred) => Deferred.succeed(deferred, Option.none()))
      ),
      // An end succeeds, carrying the host's settlement error if any.
      Match.tag("FormMutationEnded", (message) =>
        resolveForm(message, (deferred) =>
          Deferred.succeed(deferred, Option.fromUndefinedOr(message.error))
        )
      ),
      Match.tag("FormMutationFailed", (message) =>
        resolveForm(message, (deferred) =>
          Deferred.fail(deferred, new MutatorError({ message: message.message }))
        )
      ),
      Match.tag("MutateSettled", (message) =>
        resolveReply(pendingSettled, message, (deferred) =>
          Deferred.succeed(deferred, outcomeOf(message))
        )
      ),
      Match.tag("HostResponse", (message) =>
        message.mirrorId === mirrorId
          ? deliverReply(message.requestId, message.outcome)
          : Effect.void
      ),
      Match.tag("ReadResult", (message) =>
        resolveReply(pendingReads, message, (deferred) =>
          message.error === undefined
            ? Deferred.succeed(
                deferred,
                message.rows.map((row) => ({ ...row, version: "" }))
              )
            : Deferred.fail(deferred, new TransportError({ message: message.error }))
        )
      ),
      Match.exhaustive
    );

    // Mirror update loop: established before `make` returns.
    yield* Effect.forkScoped(
      Stream.runForEach(inbox, (raw) =>
        MirrorProtocol.decodeHostMessage(raw).pipe(
          Effect.flatMap((message) =>
            message === undefined ? Effect.void : onHostMessage(message)
          )
        )
      )
    );

    const query = (subset: Subset.Subset) =>
      Ref.get(rows).pipe(
        Effect.map((map) => Option.getOrElse(HashMap.get(map, Subset.hash(subset)), () => []))
      );
    const readKey = (key: string) =>
      Ref.get(rows).pipe(Effect.map((map) => Option.getOrElse(HashMap.get(map, key), () => [])));
    const readRelated = (key: string) =>
      Ref.get(relatedRows).pipe(
        Effect.map((map) => Option.getOrElse(HashMap.get(map, key), () => []))
      );
    const readMutationStates = Ref.get(mutationStatesRow);

    // Validate + encode args against the shared registry (fail fast in the mirror;
    // the host re-validates by decoding), then forward as a `Mutate` message and
    // register a deferred so the correlated reply resolves the caller.
    const encodeArgs = Effect.fnUntraced(function* (mutator: string, args: unknown) {
      const definition = mutators.mutators.get(mutator);
      if (definition === undefined) {
        return yield* new MutatorError({ message: `Unknown mutator: ${mutator}`, mutator });
      }
      return yield* Schema.encodeUnknownEffect(definition.args)(args).pipe(
        Effect.mapError(
          (cause) =>
            new MutatorError({
              message: `Invalid args for mutator "${mutator}"`,
              mutator,
              cause,
            })
        )
      );
    });

    // Post `message` and wait for the host's answer, correlated by `requestId`
    // through `ref`. Registered after this mirror began closing, the request
    // can never be answered, so it fails at once instead of hanging.
    const awaitReply = Effect.fnUntraced(function* <A>(
      ref: Ref.Ref<HashMap.HashMap<number, Deferred.Deferred<A, MutatorError | TransportError>>>,
      requestId: number,
      message: MirrorProtocol.MirrorMessage
    ) {
      const deferred = yield* Deferred.make<A, MutatorError | TransportError>();
      yield* Ref.update(ref, HashMap.set(requestId, deferred));
      if (yield* Ref.get(closed)) {
        return yield* resolveIn(ref, requestId, (waiting) =>
          Deferred.fail(waiting, hostUnavailable)
        ).pipe(Effect.andThen(Deferred.await(deferred)));
      }
      yield* channel.post(message);
      return yield* Deferred.await(deferred);
    });

    const forward = <A>(
      ref: Ref.Ref<HashMap.HashMap<number, Deferred.Deferred<A, MutatorError | TransportError>>>,
      mutator: string,
      encoded: unknown
    ) =>
      Ref.modify(requestIds, (id) => [id + 1, id + 1] as const).pipe(
        Effect.flatMap((requestId) =>
          awaitReply(ref, requestId, {
            _tag: "Mutate",
            requestId,
            mirrorId,
            mutator,
            args: encoded,
          })
        )
      );

    // Subscribe BEFORE the first read: a key published while the
    // initial read runs must land in this subscription's buffer, or a quiet
    // mirror never re-reads (gap detection needs a next item).
    const subscribeToKeyHub = Effect.fnUntraced(function* () {
      const subscription = yield* PubSub.subscribe(keyHub);
      const startSeq = yield* Ref.get(keySeq);
      const lastSeenRef = yield* Ref.make(startSeq);

      return { subscription, lastSeenRef };
    });

    // Decide whether one sequenced key warrants re-emitting: skip a
    // stale/duplicate seq; on a gap (a dropped key) refresh (the dropped key
    // might have been ours — the backing Ref holds latest); otherwise trigger
    // only when our own key changed. Under no pressure (contiguous seqs) this
    // is exactly a key-filter.
    const decideTrigger = Effect.fnUntraced(function* (
      key: string,
      lastSeenRef: Ref.Ref<number>,
      item: SeqKey
    ): Effect.fn.Return<Option.Option<{ readonly gapped: boolean }>> {
      const lastSeen = yield* Ref.get(lastSeenRef);
      if (item.seq <= lastSeen) return Option.none();
      const gapped = item.seq > lastSeen + 1;
      yield* Ref.set(lastSeenRef, item.seq);
      if (gapped) yield* Metric.update(Telemetry.mirrorRefreshesTotal, 1);

      return gapped || item.key === key ? Option.some({ gapped }) : Option.none();
    });

    // Emits `read`'s current value now and again whenever `key` changes on
    // the hub, per {@link decideTrigger}.
    const observeKey = <A>(key: string, read: Effect.Effect<A>): Stream.Stream<A> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { subscription, lastSeenRef } = yield* subscribeToKeyHub();

          return Stream.concat(
            Stream.fromEffect(read),
            Stream.fromSubscription(subscription).pipe(
              Stream.mapEffect((item) => decideTrigger(key, lastSeenRef, item)),
              Stream.filter(Option.isSome),
              Stream.mapEffect(() => read)
            )
          );
        })
      );

    // Row-level deltas over `key`'s whole-page reads: a trigger
    // decision like {@link observeKey}, but also carrying whether the
    // trigger was a gap (`reset`, since the skipped updates are unknown) so
    // the caller can diff or reset instead of just re-reading.
    const observeKeyChanges = (
      key: string,
      read: Effect.Effect<ReadonlyArray<ClientEngine.LocalRow>>,
      observeOptions?: { readonly includeInitial?: boolean }
    ): Stream.Stream<ReadonlyArray<RowChange.RowChange<ClientEngine.LocalRow>>> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { subscription, lastSeenRef } = yield* subscribeToKeyHub();
          const initialRows = yield* read;
          const previousRef = yield* Ref.make(initialRows);

          const initial: ReadonlyArray<ReadonlyArray<RowChange.RowChange<ClientEngine.LocalRow>>> =
            observeOptions?.includeInitial === true && Array.isReadonlyArrayNonEmpty(initialRows)
              ? [RowChange.enters(initialRows)]
              : [];
          const live = Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect((item) => decideTrigger(key, lastSeenRef, item)),
            Stream.filter(Option.isSome),
            Stream.mapEffect((option) =>
              Effect.gen(function* () {
                const previous = yield* Ref.get(previousRef);
                const next = yield* read;
                yield* Ref.set(previousRef, next);

                return option.value.gapped ? RowChange.reset(next) : RowChange.diff(previous, next);
              })
            ),
            Stream.filter((batch) => Array.isReadonlyArrayNonEmpty(batch))
          );
          return Stream.concat(Stream.fromIterable(initial), live);
        })
      );

    // One unit of interest in a relational registration for the scope's
    // lifetime (counted like an observer's: pins of one registration add
    // up, and the host is told once). Returns the key the rows arrive under.
    const holdRelated = Effect.fnUntraced(function* (
      collectionName: string,
      subset: Subset.Subset,
      edgeInputs: ReadonlyArray<string | Related.EdgeSelect>
    ): Effect.fn.Return<string, never, Scope.Scope> {
      const edges = edgeInputs.map(Related.edgeSelect);
      const key = MirrorProtocol.relatedKey(collectionName, subset, edges);
      const registration = { mirrorId, collection: collectionName, subset, edges };
      yield* acquireInterest(
        key,
        {
          subscribe: { _tag: "SubscribeRelated", ...registration },
          unsubscribe: { _tag: "UnsubscribeRelated", ...registration },
        },
        "observer"
      );
      yield* Effect.addFinalizer(() => releaseInterest(key, "observer"));

      return key;
    });

    // Ask the host to end a form submission (settle on a ruling, or abandon
    // it) and wait for it to have done so. A host that is gone, or a mirror
    // that has closed, took the entry with it, so that is an end too; a
    // settlement the host's store failed is the caller's `StoreError`.
    const endForm = (requestId: number, ruling: Option.Option<ClientEngine.FormRuling>) =>
      awaitReply(
        pendingForms,
        requestId,
        Option.match(ruling, {
          onNone: () => ({ _tag: "EndFormMutation", mirrorId, requestId }) as const,
          onSome: (value) =>
            ({ _tag: "EndFormMutation", mirrorId, requestId, ruling: value }) as const,
        })
      ).pipe(
        Effect.catchTag(["TransportError", "MutatorError"], () =>
          Effect.succeed(Option.none<string>())
        ),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (message) => Effect.fail(new StoreError({ message })),
          })
        )
      );

    return {
      request: (kind, input) =>
        Effect.acquireUseRelease(
          openHostRequest(kind, input),
          ({ replies }) =>
            Queue.take(replies).pipe(
              Effect.timeoutOrElse({
                duration: requestTimeout,
                orElse: () =>
                  Effect.fail(
                    HostRequest.unanswered(
                      kind.name,
                      "Mirror: no answer from the engine host; it may predate host requests"
                    )
                  ),
              }),
              Effect.flatMap((outcome) => HostRequest.replyValue(kind, outcome))
            ),
          ({ requestId }, exit) =>
            Exit.isSuccess(exit) ? Effect.void : closeHostRequest(requestId)
        ),
      stream: (kind, input) =>
        Stream.unwrap(
          Effect.acquireRelease(openHostRequest(kind, input), ({ requestId }) =>
            closeHostRequest(requestId)
          ).pipe(
            Effect.map(({ replies }) =>
              // The first reply is due within `requestTimeout`: a host
              // sends `Started` once it accepts the request, and one that
              // predates `Started` sends its first `Item`, `End` or `Failure`,
              // so any reply acknowledges it. After that the stream waits as
              // long as the host is quiet: a quiet stream is a healthy one.
              Stream.unwrap(
                Queue.take(replies).pipe(
                  Effect.timeoutOrElse({
                    duration: requestTimeout,
                    orElse: () =>
                      Effect.fail(
                        HostRequest.unanswered(
                          kind.name,
                          "Mirror: the engine host did not accept the stream; it may predate host requests"
                        )
                      ),
                  }),
                  Effect.map((first) =>
                    Stream.concat(Stream.make(first), Stream.fromQueue(replies))
                  )
                )
              ).pipe(
                // `Started` and `Item` keep the stream open; anything else is
                // its last reply. `End` closes it, and a `Failure` (or a
                // `Value` from a host that answered it as single-reply) is
                // handled as a reply.
                Stream.filter((outcome) => !Predicate.isTagged(outcome, "Started")),
                Stream.takeUntil((outcome) => !Predicate.isTagged(outcome, "Item")),
                Stream.filter((outcome) => !Predicate.isTagged(outcome, "End")),
                Stream.mapEffect((outcome) => HostRequest.replyValue(kind, outcome))
              )
            )
          )
        ),
      mutate: (mutator, args) =>
        encodeArgs(mutator, args).pipe(
          Effect.flatMap((encoded) => forward(pending, mutator, encoded))
        ),
      beginFormMutation: Effect.fn("legation/Mirror.beginFormMutation")(
        function* (form, mutator, args) {
          const encoded = yield* encodeArgs(mutator, args);
          const requestId = yield* Ref.updateAndGet(requestIds, (count) => count + 1);
          const begin: MirrorProtocol.FormMutationBegin = {
            mirrorId,
            form,
            mutator,
            args: encoded,
          };
          yield* awaitReply(pendingForms, requestId, {
            _tag: "Mutate",
            requestId,
            mutator: MirrorProtocol.FORM_MUTATION_MUTATOR,
            args: begin,
          });
          // Exactly one of settle or abandon ends it; later calls do nothing.
          const open = yield* Ref.make(true);

          const end = (ruling: Option.Option<ClientEngine.FormRuling>) =>
            Ref.getAndSet(open, false).pipe(
              Effect.flatMap((wasOpen) => (wasOpen ? endForm(requestId, ruling) : Effect.void))
            );
          const submission: ClientEngine.FormSubmission = {
            form,
            settle: (ruling) => end(Option.some(ruling)),
            abandon: end(Option.none()).pipe(Effect.ignore),
          };
          return submission;
        }
      ),
      mutateWithAck: (mutator, args) =>
        encodeArgs(mutator, args).pipe(
          Effect.flatMap((encoded) => forward(pendingSettled, mutator, encoded))
        ),
      subscribe: (subset) =>
        acquireInterest(
          Subset.hash(subset),
          {
            subscribe: { _tag: "Subscribe", mirrorId, subset },
            unsubscribe: { _tag: "Unsubscribe", mirrorId, subset },
          },
          "explicit"
        ),
      unsubscribe: (subset) => releaseInterest(Subset.hash(subset), "explicit"),
      subscribeQuery: (name, args) =>
        acquireInterest(
          MirrorProtocol.namedKey(name, args),
          {
            subscribe: { _tag: "SubscribeNamed", mirrorId, name, args },
            unsubscribe: { _tag: "UnsubscribeNamed", mirrorId, name, args },
          },
          "explicit"
        ),
      unsubscribeQuery: (name, args) =>
        releaseInterest(MirrorProtocol.namedKey(name, args), "explicit"),
      query,
      // The server-fallthrough read (ADR-0025): forwarded to the host, which
      // owns the transport; correlated by requestId like mutations.
      read: Effect.fn("legation/Mirror.read")(function* (subsets) {
        const requestId = yield* Ref.updateAndGet(requestIds, (count) => count + 1);
        const deferred = yield* Deferred.make<
          ReadonlyArray<ClientEngine.ReadRow>,
          MutatorError | TransportError
        >();
        yield* Ref.update(pendingReads, HashMap.set(requestId, deferred));
        yield* channel.post({ _tag: "Read", requestId, mirrorId, subsets });
        return yield* Deferred.await(deferred);
      }),
      queryNamed: (name, args) => readKey(MirrorProtocol.namedKey(name, args)),
      // A key's mark counts only once its rows are here; see `received`.
      pulled: (key: string) =>
        Effect.all(
          { marks: SubscriptionRef.get(pulledKeys), rowsHere: Ref.get(received) },
          { concurrency: 1 }
        ).pipe(
          Effect.map(({ marks, rowsHere }) =>
            HashSet.has(rowsHere, key)
              ? Option.getOrElse(HashMap.get(marks, key), () => Coverage.NOT_PULLED)
              : Coverage.NOT_PULLED
          )
        ),
      pulledChanges: SubscriptionRef.changes(pulledKeys).pipe(Stream.as(undefined)),
      // Observing auto-registers with the host for the stream's lifetime:
      // the mirror only carries keys someone subscribed, so a live read IS a
      // subscription intent (refcounted; an explicit `subscribe` still pins a
      // subset beyond any observer's lifetime).
      observe: (subset) => {
        const key = Subset.hash(subset);
        return withObserverRegistration(
          key,
          {
            subscribe: { _tag: "Subscribe", mirrorId, subset },
            unsubscribe: { _tag: "Unsubscribe", mirrorId, subset },
          },
          observeKey(key, query(subset))
        );
      },
      observeChanges: (subset, changeOptions) => {
        const key = Subset.hash(subset);
        return withObserverRegistration(
          key,
          {
            subscribe: { _tag: "Subscribe", mirrorId, subset },
            unsubscribe: { _tag: "Unsubscribe", mirrorId, subset },
          },
          observeKeyChanges(key, query(subset), changeOptions)
        );
      },
      observeNamed: (name, args) => {
        const key = MirrorProtocol.namedKey(name, args);
        return withObserverRegistration(
          key,
          {
            subscribe: { _tag: "SubscribeNamed", mirrorId, name, args },
            unsubscribe: { _tag: "UnsubscribeNamed", mirrorId, name, args },
          },
          observeKey(key, readKey(key))
        );
      },
      mutationStates: withObserverRegistration(
        MirrorProtocol.MUTATION_STATES_KEY,
        {
          subscribe: { _tag: "SubscribeMutationStates", mirrorId },
          unsubscribe: { _tag: "UnsubscribeMutationStates", mirrorId },
        },
        observeKey(MirrorProtocol.MUTATION_STATES_KEY, readMutationStates)
      ),
      related: (_registry, collectionName, subset, edgeInputs) =>
        holdRelated(collectionName, subset, edgeInputs).pipe(
          Effect.map((key) => observeKey(key, readRelated(key)))
        ),
      queryRelated: (_registry, collectionName, subset, edges) =>
        readRelated(MirrorProtocol.relatedKey(collectionName, subset, edges)),
      pinEdges: (_registry, collectionName, subset, edgeInputs) =>
        Effect.asVoid(holdRelated(collectionName, subset, edgeInputs)),
    };
  });
