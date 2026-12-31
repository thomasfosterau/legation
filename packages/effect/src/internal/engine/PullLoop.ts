/**
 * PullLoop
 *
 * The pull half of the client engine: pulls serialised under one lock and
 * numbered so a caller queued behind a pull that covers its request skips its
 * own, and streamed patches applied as the answer to the last pull only while
 * the replica still matches what that pull sent.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as ActivityLog from "../../ActivityLog.js";
import type { ClientStore } from "../../ClientStore.js";
import type { RowId } from "../../Collection.js";
import * as Defined from "../../Defined.js";
import type {
  MutatorError,
  StoreError,
  SyncRejectedError,
  TransportError,
  VersionNotSupportedError,
} from "../../Errors.js";
import * as Hash from "../../Hash.js";
import type {
  ClientGroupId,
  Mutation,
  NamedSubscription,
  PatchOp,
  PullRequest,
  PullResponse,
  SharedPullRequest,
  SharedPullResponse,
  StreamedPatch,
} from "../../Protocol.js";
import * as Subset from "../../Subset.js";
import * as Telemetry from "../../Telemetry.js";
import type { CallError, ClientTransport } from "../../Transport.js";
import * as IdentityGate from "../IdentityGate.js";
import * as SharedRows from "../SharedRows.js";
import type { Events } from "./Events.js";
import type { NamedEntry } from "./NamedQueries.js";
import * as PublicPulls from "./PublicPulls.js";
import * as SharedMembership from "./SharedMembership.js";

/** What a pull can fail with. */
type PullError =
  | TransportError
  | SyncRejectedError
  | StoreError
  | MutatorError
  | VersionNotSupportedError;

/** The collections and rows an applied pull touched, for `PullCompleted`. */
export interface PullTouched {
  readonly collections: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<{ readonly collection: string; readonly id: RowId }>;
}

/**
 * What the pull loop needs to pull some subscriptions through shared
 * conversations (ADR-0032).
 */
export interface SharedPullDeps {
  /** The carrier's shared pull. */
  readonly pull: (request: SharedPullRequest) => Effect.Effect<SharedPullResponse, CallError>;
  /** Whether the journal is empty: a client with pending mutations pulls per session. */
  readonly journalEmpty: Effect.Effect<boolean, StoreError>;
  /** Writes ops to the replica and the view, outside a per-session pull. */
  readonly apply: (ops: ReadonlyArray<PatchOp>) => Effect.Effect<void, StoreError>;
  /**
   * Drops the confirmed rows and the session cookie. Membership is not
   * persisted, so a replica that holds rows when sharing starts cannot tell
   * which conversation holds them; it starts over instead.
   */
  readonly startOver: Effect.Effect<void, StoreError>;
}

/** What a pull asks for, read once as it starts. */
export interface Asked {
  readonly named: ReadonlyArray<NamedEntry>;
  /** The subscriptions, with the windows they and the named ones test. */
  readonly subsets: ReadonlyArray<Subset.Subset>;
  /** The subscriptions that may be pulled shared: plain ones with no `exists` filter. */
  readonly shareable: ReadonlyArray<Subset.Subset>;
  /** The collections the named queries read. */
  readonly namedCollections: PublicPulls.PublicReads["namedCollections"];
  /** Records what was asked for, once its rows are in place. */
  readonly keep: Effect.Effect<void>;
}

/** What the pull loop needs from the engine around it. */
export interface PullLoopDeps {
  readonly store: ClientStore;
  readonly transport: ClientTransport;
  /** Keeps a pull's answer with the identity it was asked under. */
  readonly gate: IdentityGate.IdentityGate;
  /** The group to pull under, read for each pull: an engine over several accounts moves between groups. */
  readonly clientGroupId: Effect.Effect<ClientGroupId>;
  readonly schemaVersion?: string;
  /** `PullRequest.signedIn` as the replica's stamp has it, read for each request. */
  readonly signedIn: Effect.Effect<Pick<PullRequest, "signedIn">, StoreError>;
  /** What a pull that starts now asks for. */
  readonly asked: Effect.Effect<Asked, StoreError>;
  /**
   * Writes a response to the store and the view; `windows` are the hashes it was pulled for, and
   * `own` the shared collections read from the account's replica from then on.
   */
  readonly applyPull: (
    response: PullResponse,
    windows: ReadonlyArray<string>,
    own: Option.Option<HashSet.HashSet<string>>
  ) => Effect.Effect<PullTouched, StoreError>;
  readonly totals: Ref.Ref<
    ReadonlyArray<{ readonly subset: Subset.Subset; readonly total: number }>
  >;
  /** The pushed mutations awaiting a pull, read before it applies; empty when the activity log is off. */
  readonly parkedMutations: Effect.Effect<ReadonlyArray<Mutation>>;
  readonly isCoveredBy: (
    lastMutationIds: Readonly<Record<string, number>>,
    mutation: Mutation
  ) => boolean;
  readonly currentClientId: Effect.Effect<string>;
  readonly emitEngineEventSeq: Events["emitEngineEventSeq"];
  /** Fires the version callback on a version rejection and resets it on success. */
  readonly withVersionLatch: <A, E extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>;
  /** Shared pulls, when the engine and its carrier offer them. */
  readonly shared?: SharedPullDeps;
  /** The public replica's pulls, on a device that keeps one. */
  readonly publicPulls?: PublicPulls.PublicPulls;
}

/** The pull loop: a serialised pull, streamed patches, and the lock and counters around them. */
export interface PullLoop {
  /** Pull now, or skip when a pull that started after this call was applied meanwhile. */
  readonly pull: Effect.Effect<void, PullError>;
  /** Apply a streamed patch as the answer to the last pull; false when it no longer matches. */
  readonly applyStreamed: (streamed: StreamedPatch) => Effect.Effect<boolean>;
  /** Run `effect` with no pull in flight and none starting. */
  readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** How many pulls have started, and the number of the last one applied. */
  readonly started: Effect.Effect<number>;
  readonly applied: Effect.Effect<number>;
  /** Forget which rows the shared conversations hold, when the replica they were in is replaced. */
  readonly forgetShared: Effect.Effect<void>;
}

// What a pull asked for, as a key: a streamed patch is the server's replay of
// the client's last pull, so it is applied only while the client still asks
// for the same subscriptions.
const pulledWith = (
  subsets: ReadonlyArray<Subset.Subset>,
  named: ReadonlyArray<NamedSubscription>
): string => Hash.canonicalJson({ subsets: subsets.map(Subset.hash), named });

const namedOf = ({ named }: Asked): ReadonlyArray<NamedSubscription> =>
  named.map((entry) => ({ name: entry.name, args: entry.argsEncoded }));

const isForbidden = (error: CallError | IdentityGate.Superseded): boolean =>
  Predicate.isTagged(error, "SyncRejectedError") && error.reason === "Forbidden";

const isPut = (op: PatchOp): op is Extract<PatchOp, { readonly _tag: "Put" }> =>
  Predicate.isTagged(op, "Put");

/** Build the pull loop over the engine's store, transport and view. */
export const make = Effect.fnUntraced(function* (deps: PullLoopDeps) {
  const {
    store,
    transport,
    gate,
    clientGroupId,
    schemaVersion,
    signedIn,
    asked,
    applyPull,
    totals,
    parkedMutations,
    isCoveredBy,
    currentClientId,
    emitEngineEventSeq,
    withVersionLatch,
    shared,
    publicPulls,
  } = deps;

  // Shared conversations (ADR-0032): who holds which row, and the
  // subscriptions the server refused to share, which pull per session from then on.
  const membership = yield* Ref.make(SharedMembership.empty);
  // Whether sharing has started in this engine's life (see `SharedPullDeps.startOver`).
  const sharingStarted = yield* Ref.make(false);
  const refused = yield* Ref.make(HashSet.empty<string>());

  // The subscriptions the session pulls: all of them but the shared ones, and the ones the public
  // replica answers.
  const sessionSubsets = ({ subsets }: Asked, { asked: publicly, own }: PublicPulls.PublicPlan) =>
    Effect.map(Ref.get(membership), ({ conversations }) =>
      Array.filter(
        subsets,
        (subset) =>
          !HashMap.has(conversations, Subset.hash(subset)) &&
          (HashSet.has(own, subset.collection) || !Array.contains(publicly, subset.collection))
      )
    );

  // The collections of the subscriptions pulled through shared conversations,
  // named on the session pull so a write to one pokes this client (ADR-0032).
  // So are those of the public replica, for the server to say which differ for this user.
  const sharedCollectionsOf = ({ subsets }: Asked, plan: PublicPulls.PublicPlan) =>
    Effect.map(Ref.get(membership), ({ conversations }) =>
      Array.dedupe([
        ...plan.asked,
        ...Array.flatMap(subsets, (subset) =>
          HashMap.has(conversations, Subset.hash(subset)) ? [subset.collection] : []
        ),
      ])
    );

  // Fold a per-session patch through the membership.
  const sessionPatch = (patch: ReadonlyArray<PatchOp>) =>
    Ref.modify(membership, (state) => {
      const folded = SharedMembership.foldSession(state, patch);
      return [folded.ops, folded.state] as const;
    });

  // Fold a change to the membership in and write the ops it releases.
  const foldMembership = (
    sharedDeps: SharedPullDeps,
    fold: (state: SharedMembership.State) => {
      readonly state: SharedMembership.State;
      readonly ops: ReadonlyArray<PatchOp>;
    }
  ) =>
    Ref.modify(membership, (state) => {
      const folded = fold(state);
      return [folded.ops, folded.state] as const;
    }).pipe(
      Effect.flatMap((ops) =>
        Array.isReadonlyArrayNonEmpty(ops) ? sharedDeps.apply(ops) : Effect.void
      )
    );

  // The rows of a shared patch's puts the replica holds now.
  const presentRows = (patch: ReadonlyArray<PatchOp>) =>
    Effect.forEach(
      Array.filter(patch, isPut),
      (op) =>
        Effect.map(store.getRow(op.collection, op.id), (row) =>
          row === undefined
            ? Option.none()
            : Option.some(SharedMembership.rowKey(op.collection, op.id))
        ),
      { concurrency: 1 }
    ).pipe(Effect.map((keys) => HashSet.fromIterable(Array.getSomes(keys))));

  // Pull one subscription through its shared conversation; its total, if any. A
  // refusal moves it to the session for good.
  const pullOneShared = (
    session: IdentityGate.Session,
    sharedDeps: SharedPullDeps,
    subset: Subset.Subset
  ) =>
    Effect.gen(function* () {
      const key = Subset.hash(subset);
      const cookie = SharedMembership.cookieOf(yield* Ref.get(membership), key);
      const answer = yield* gate
        .during(
          session,
          sharedDeps.pull({
            subscription: subset,
            ...Defined.fields({ cookie: Option.getOrUndefined(cookie), schemaVersion }),
          })
        )
        .pipe(
          Effect.asSome,
          Effect.catchIf(isForbidden, () => Effect.succeedNone)
        );
      if (Option.isNone(answer)) {
        yield* Ref.update(refused, HashSet.add(key));
        yield* gate.settle(
          session,
          foldMembership(sharedDeps, (state) =>
            SharedMembership.retain(
              state,
              HashSet.remove(HashSet.fromIterable(HashMap.keys(state.conversations)), key)
            )
          )
        );
        return Option.none();
      }
      const response = answer.value;
      yield* gate.settle(
        session,
        Effect.flatMap(presentRows(response.patch), (present) =>
          foldMembership(sharedDeps, (state) =>
            SharedMembership.foldShared(state, key, response.cookie, response.patch, (row) =>
              HashSet.has(present, row)
            )
          )
        )
      );

      return Option.map(Option.fromUndefinedOr(response.total), (total) => ({ subset, total }));
    });

  // Pull the shareable subscriptions through their shared conversations, before
  // the per-session pull, so a row that moves between them is never released early.
  // Returns their totals. Shared pulls are for signed-out readers, so a signed-in user's replica
  // makes none: one could only succeed once the session is over.
  const pullShared = Effect.fnUntraced(function* (
    session: IdentityGate.Session,
    { shareable }: Asked
  ) {
    if (shared === undefined) return [];
    const refusedNow = yield* Ref.get(refused);
    const { signedIn: isSignedIn = false } = yield* signedIn;
    const candidates =
      !isSignedIn && (yield* shared.journalEmpty)
        ? Array.filter(shareable, (subset) => !HashSet.has(refusedNow, Subset.hash(subset)))
        : [];
    if (
      Array.isReadonlyArrayNonEmpty(candidates) &&
      !(yield* Ref.getAndSet(sharingStarted, true))
    ) {
      const held = yield* store.listCollections;
      if (Array.isReadonlyArrayNonEmpty(held)) yield* gate.settle(session, shared.startOver);
    }
    const keep = HashSet.fromIterable(Array.map(candidates, Subset.hash));
    yield* gate.settle(
      session,
      foldMembership(shared, (state) => SharedMembership.retain(state, keep))
    );
    const totalsOut = yield* Effect.forEach(
      candidates,
      (subset) => pullOneShared(session, shared, subset),
      { concurrency: 1 }
    );

    return Array.getSomes(totalsOut);
  });

  // Pulls are serialised. Each pull runs in the fibre of the caller that holds `pullLock`,
  // so at most one request is in flight and the caller's context and interruption behave as they
  // always have. `pullsStarted` numbers each pull as it starts, and `pullsApplied` holds the number
  // of the last pull that was applied. A caller reads `pullsStarted` on entry and may skip its own
  // pull only when `pullsApplied > entry`: a pull that started after the caller's entry has been
  // applied while the caller waited, so it fetched everything the caller asked for. A pull that was
  // already in flight at entry may predate the caller's request, so it never counts. A failed pull
  // records nothing, so a caller queued behind it pulls for itself.
  const pullLock = yield* Semaphore.make(1);
  const pullsStarted = yield* Ref.make(0);
  const pullsApplied = yield* Ref.make(0);
  // What the last applied pull asked for (`pulledWith`), which a streamed patch
  // must match.
  const lastPulledWith = yield* Ref.make(Option.none<string>());
  // `pullsApplied` moves to this pull's number as soon as its rows are applied, before
  // `PullCompleted` is published, so an observer of that event reads the new count.
  const pullOnce = (number: number) =>
    withVersionLatch(
      Effect.gen(function* () {
        const started = yield* emitEngineEventSeq({ _tag: "PullStarted" });
        return yield* pullApplied(number).pipe(ActivityLog.causedBy(started));
      })
    );

  // The body of `pullOnce`, after `PullStarted`: what it records is caused by that entry.
  const pullApplied = (number: number) =>
    Effect.gen(function* () {
      const session = yield* gate.enter;
      const reads = yield* asked;
      const planned =
        publicPulls === undefined
          ? PublicPulls.nothingShared
          : yield* publicPulls.plan(session, reads);
      const sharedTotals = yield* pullShared(session, reads);
      const { response, subsets, plan } = yield* request(session, reads, planned);
      const publicly = PublicPulls.publicPart(plan);
      const hadShared = !HashMap.isEmpty((yield* Ref.get(membership)).conversations);
      yield* gate.settle(
        session,
        Effect.flatMap(sessionPatch(response.patch), (patch) =>
          settlePull({ ...response, patch }, subsets, Ref.set(pullsApplied, number), {
            totals: [
              ...sharedTotals,
              ...Array.flatMap(publicly, ({ subset, total }) =>
                Array.map(Option.toArray(total), (count) => ({ subset, total: count }))
              ),
            ],
            windows: Array.map(publicly, ({ subset }) => Subset.hash(subset)),
            own: publicPulls === undefined ? Option.none() : Option.some(plan.own),
          })
        ).pipe(Effect.andThen(reads.keep))
      );
      // A reset emptied the replica and forgot the shared conversations: pull them again now.
      if (hadShared && Array.some(response.patch, Predicate.isTagged("Clear"))) {
        const again = yield* pullShared(session, reads);
        yield* Ref.update(totals, (current) => [...current, ...again]);
      }
      yield* Ref.set(lastPulledWith, Option.some(pulledWith(subsets, namedOf(reads))));
    });

  // Send the session's pull. An answer that shows it should have asked for more of the shared
  // collections is not applied: it is asked again, with those too. Each time asks for more of them,
  // so it ends.
  const request = (
    session: IdentityGate.Session,
    reads: Asked,
    plan: PublicPulls.PublicPlan
  ): Effect.Effect<
    {
      readonly response: PullResponse;
      readonly subsets: ReadonlyArray<Subset.Subset>;
      readonly plan: PublicPulls.PublicPlan;
    },
    PullError | IdentityGate.Superseded
  > =>
    Effect.gen(function* () {
      const cookie = yield* store.getCookie;
      const subsets = yield* sessionSubsets(reads, plan);
      const sharedCollections = yield* sharedCollectionsOf(reads, plan);
      const namedSubscriptions = namedOf(reads);
      const response = yield* gate.during(
        session,
        transport.pull({
          clientGroupId: yield* clientGroupId,
          cookie,
          subscriptions: subsets,
          ...Defined.fields({
            namedSubscriptions: Array.isReadonlyArrayNonEmpty(namedSubscriptions)
              ? namedSubscriptions
              : undefined,
          }),
          ...Defined.fields({
            schemaVersion,
            sharedCollections: Array.isReadonlyArrayNonEmpty(sharedCollections)
              ? sharedCollections
              : undefined,
          }),
          ...(yield* signedIn),
        })
      );
      const missing =
        publicPulls === undefined
          ? HashSet.empty<string>()
          : yield* publicPulls.missing(plan, response);

      return HashSet.isEmpty(missing)
        ? { response, subsets, plan }
        : yield* request(session, reads, { ...plan, own: HashSet.union(plan.own, missing) });
    });

  // Apply a pull's response: the rows, the totals, the metrics and
  // `PullCompleted`. `applied` runs once the rows are in, before the event.
  const settlePull = (
    response: PullResponse,
    subsets: ReadonlyArray<Subset.Subset>,
    applied: Effect.Effect<void>,
    beside: {
      /** The totals and windows of the subscriptions it left out. */
      readonly totals: ReadonlyArray<{ readonly subset: Subset.Subset; readonly total: number }>;
      readonly windows: ReadonlyArray<string>;
      readonly own: Option.Option<HashSet.HashSet<string>>;
    }
  ) =>
    Effect.gen(function* () {
      // The pushed mutations parked until a pull reports them: the ones this
      // pull covers are what it confirmed, for the activity log.
      const parked = yield* parkedMutations;
      const windows = [
        ...subsets.map(Subset.hash),
        ...beside.windows,
        ...Array.flatMap(Option.toArray(beside.own), SharedRows.marksOf),
      ];
      const touched = yield* applyPull(response, windows, beside.own);
      // The totals go in before the pull counts as applied, so a window the
      // marks call pulled has its total. One per subscription sent,
      // in order; anything else carries none.
      const reported = response.totals;
      yield* Ref.set(totals, [
        ...(reported !== undefined && reported.length === subsets.length
          ? subsets.flatMap((subset, index) => {
              const total = reported[index];
              return total === undefined ? [] : [{ subset, total }];
            })
          : []),
        ...beside.totals,
      ]);
      yield* applied;
      yield* Metric.update(Telemetry.pullsTotal, 1);
      yield* Metric.update(Telemetry.pullPatchOps, response.patch.length);
      const mine = yield* currentClientId;
      yield* emitEngineEventSeq(
        {
          _tag: "PullCompleted",
          ops: response.patch.length,
          collections: touched.collections,
          rows: touched.rows,
        },
        Array.flatMap(parked, (mutation) =>
          mutation.clientId === mine && isCoveredBy(response.lastMutationIds, mutation)
            ? [mutation.mutationId]
            : []
        )
      );
    });

  const pull: Effect.Effect<void, PullError> = Effect.gen(function* () {
    const entry = yield* Ref.get(pullsStarted);
    yield* Semaphore.withPermit(
      pullLock,
      Effect.gen(function* () {
        if ((yield* Ref.get(pullsApplied)) > entry) return;
        const number = yield* Ref.updateAndGet(pullsStarted, (started) => started + 1);
        yield* IdentityGate.restarting(pullOnce(number));
      })
    );
  });

  // A streamed patch (`Poke.streamed`): the pull the server ran for this group.
  // It is applied as the answer to a pull, under the pull lock, only when the
  // replica's cookie is the one it was diffed from and the subscriptions are
  // the ones the last pull sent; the lock orders it with pulls, so a pull that
  // lands first moves the cookie and this one is dropped. It does not count as
  // a pull a caller waited for (`pullsApplied`): it may predate the caller.
  // Returns whether it was applied; a store failure returns false, and the
  // caller pulls instead.
  const applyStreamed = (streamed: StreamedPatch): Effect.Effect<boolean> =>
    // Under the gate: a reset between the cookie's check and the write would apply
    // the previous identity's rows.
    Effect.gen(function* () {
      const cookie = yield* store.getCookie;
      const reads = yield* asked;
      const subsets = yield* sessionSubsets(reads, PublicPulls.nothingShared);
      const askedNow = pulledWith(
        subsets,
        reads.named.map((entry) => ({ name: entry.name, args: entry.argsEncoded }))
      );
      // A streamed patch carries only the session's rows: with shared
      // conversations the poke it stands for may be for a shared row, so pull.
      if (
        !HashMap.isEmpty((yield* Ref.get(membership)).conversations) ||
        publicPulls?.isConcerned(reads) === true ||
        cookie !== streamed.baseCookie ||
        !Option.contains(yield* Ref.get(lastPulledWith), askedNow)
      ) {
        return false;
      }
      const started = yield* emitEngineEventSeq({ _tag: "PullStarted" });
      // The shared subscriptions keep the totals their last shared pull reported.
      const conversations = (yield* Ref.get(membership)).conversations;
      const sharedTotals = Array.filter(yield* Ref.get(totals), (entry) =>
        HashMap.has(conversations, Subset.hash(entry.subset))
      );
      const patch = yield* sessionPatch(streamed.response.patch);
      yield* settlePull({ ...streamed.response, patch }, subsets, Effect.void, {
        totals: sharedTotals,
        windows: [],
        own: Option.none(),
      }).pipe(ActivityLog.causedBy(started));

      return true;
    }).pipe(
      gate.exclusively,
      Semaphore.withPermit(pullLock),
      Effect.catch((error) =>
        Effect.logDebug(
          "ClientEngine: a streamed patch failed to apply; pulling instead",
          error
        ).pipe(Effect.as(false))
      ),
      Effect.tap((applied) =>
        Metric.update(Telemetry.streamedPatchesReceived(applied ? "applied" : "dropped"), 1)
      )
    );

  const loop: PullLoop = {
    pull,
    applyStreamed,
    withLock: (effect) => Semaphore.withPermit(pullLock, effect),
    started: Ref.get(pullsStarted),
    applied: Ref.get(pullsApplied),
    forgetShared: Ref.set(membership, SharedMembership.empty).pipe(
      Effect.andThen(Ref.set(sharingStarted, false)),
      Effect.andThen(publicPulls === undefined ? Effect.void : publicPulls.forget),
      Effect.andThen(Ref.set(lastPulledWith, Option.none()))
    ),
  };
  return loop;
});
