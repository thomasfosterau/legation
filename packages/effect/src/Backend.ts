/**
 * Backend
 *
 * The BYO server contract (ADR-0009): the app owns canonical storage and
 * mutator execution; the library owns everything mechanical (CVR diffing,
 * patches, cookies, fan-out). An implementation must guarantee:
 *
 * 1. `applyMutations` executes each mutation's authoritative mutator
 *    transactionally, with the per-client `lastMutationId` bump atomic with
 *    the effects. Mutations with `mutationId <= lastMutationId` are skipped
 *    (idempotency); a gap (`> lastMutationId + 1`) is a `BackendError`. A
 *    handler that fails with `BackendError` aborts the batch (transient — the
 *    client retries); one that fails with `MutationRejected` is permanent — the
 *    id is bumped atomically *without* applying effects, so the mutation is
 *    acknowledged and skipped rather than poisoning the queue, and mutations
 *    behind it still apply. Calls for one client group may overlap (a retry
 *    while the first push is in flight): each mutation must still apply at most
 *    once, and `lastMutationId` must never move backwards, so a copy whose
 *    mutation a concurrent call already committed is skipped. Every copy
 *    reports the committed outcome: a copy that is skipped, whether as
 *    a replay or because a concurrent call committed first, lists its mutation
 *    in `rejected` when that mutation was committed as rejected, with the same
 *    reason. So a client's outcome does not depend on which response reaches
 *    it first. A backend may forget a committed rejection once the client's
 *    next push starts past it, since a client resends only ids it has not had
 *    acknowledged. A client id belongs to the first principal
 *    (`SyncContext.principal`) that commits a mutation with it: a push under
 *    it from anyone else fails with `ClientOwner.make` and stores nothing, and
 *    its part of the ledger is reported to no one else.
 *
 *    Mutations from different client groups are serialisable: the
 *    effects of all committed mutations are equivalent to some serial order,
 *    and a handler's reads see a state consistent with that order. So no
 *    committed write is lost to a concurrent call from another group that read
 *    the same row. A backend meets this with a store-wide lock, with a commit
 *    that re-checks each row the handler read and runs the handler again when
 *    one changed, or, on a database, with serialisable isolation. A backend may
 *    therefore run a handler more than once, so a handler's effects outside its
 *    writer must be safe to repeat. A backend that does not meet this does not
 *    conform to guarantee 1.
 * 2. `evaluate` returns the **current** (row id, row version) set for an
 *    authorized subset — versions change on every authoritative write. An
 *    optional `evaluateMany` evaluates several subsets at once, so a
 *    backend can answer a pull's subsets in a bounded number of round trips;
 *    its result for each subset must equal `evaluate`'s for that subset, in
 *    the same order.
 *    An optional `evaluateCounted` returns the same entries with each
 *    subset's **total**: the number of rows its `where` matches, whatever its
 *    window (`orderBy`, `limit`, `cursor`), so the total of a windowed
 *    subscription is the collection's, not the window's.
 * 3. `getRows` returns encoded row values for explicit ids, each with the
 *    version `evaluate` gives that value: a request leaves out a row fetched at
 *    another version than the one it evaluated, since no one checked that the
 *    reader may see it.
 * 4. `rejections` lists the permanent rejections a client group still remembers,
 *    each with its reason. A pull reports those its watermark covers, so
 *    a client whose push response was lost settles the rejection as rejected
 *    rather than applied. A rejection is remembered from the commit until a
 *    later push moves past it (guarantee 1), so it is listed for as long as a
 *    client could still need it.
 * 5. An optional `changeLog` (ADR-0040) names the collections written since a
 *    position it handed out. It must never leave out a collection a committed
 *    write changed after that position, whoever wrote it: a backend whose rows
 *    can change outside `applyMutations` offers no change log, or answers
 *    `None` for a position it cannot vouch for.
 *
 * `MemoryBackend.ts` is the reference implementation;
 * `BackendContract.verifyBackendContract` checks these guarantees against
 * any implementation. {@link transaction} builds an `applyMutations` that
 * keeps guarantee 1's ordering and bump rules by construction from a store's
 * steps; `MemoryBackend` and `SqlBackend` use it, and a hand-assembled
 * backend remains possible.
 */

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import type * as HashSet from "effect/HashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import type { RowId, RowVersion } from "./Collection.js";
import * as ClientOwner from "./ClientOwner.js";
import { BackendError, type MutationRejected } from "./Errors.js";
import { ClientGroupId, type Mutation, MutationId } from "./Protocol.js";
import * as RejectionMemory from "./RejectionMemory.js";
import * as Subsets from "./Subset.js";
import type { Subset } from "./Subset.js";
import * as UnknownMutator from "./UnknownMutator.js";

export {
  /** A client group's id: a branded string (`ClientGroupId.make("…")`). */
  ClientGroupId,
  /** A mutation's per-client sequence number: a branded number (`MutationId.make(1)`). */
  MutationId,
};

/** Request-scoped context for authorization decisions. */
export interface SyncContext {
  readonly clientGroupId: ClientGroupId;
  /** App-defined identity (e.g. decoded token); never client-forgeable. */
  readonly identity?: unknown;
  /**
   * The id of who {@link identity} is (a user id), stable while their roles or
   * session change; unset for an anonymous request. The ledger binds each
   * client id to the first principal that pushes with it. The sync server takes
   * it from `IdentityResolver.principal`.
   */
  readonly principal?: string | undefined;
}

/** A change hint emitted after a committed push, for fan-out matching. */
export interface ChangeHint {
  readonly collection: string;
  readonly ids: ReadonlyArray<RowId>;
  /**
   * The current values of the rows PUT in this change, when the backend has
   * them cheaply to hand. Lets the server match hints against subscription
   * predicates instead of only their collection. Best-effort and additive: a
   * backend that can't produce values omits the field, and the server falls
   * back to a collection-level match. Deletes are ids present in `ids` but
   * absent from `values`; an omitted `values` means "no value information",
   * not "all deletes".
   */
  readonly values?: ReadonlyArray<{ readonly id: RowId; readonly value: unknown }> | undefined;
  /**
   * The pre-write values of the changed rows, when the backend has them
   * cheaply to hand (additive, like {@link values}). Old values let
   * topic-derived fan-out (ADR-0023) poke the windows a row **moved away
   * from** — an update that changes a foreign key derives both parents'
   * fine topics; a delete derives from the old row. Backends without them
   * degrade gracefully: moved-away windows converge on the interval pull.
   */
  readonly oldValues?: ReadonlyArray<{ readonly id: RowId; readonly value: unknown }> | undefined;
}

/** The (row id, row version) set an evaluated subset currently contains. */
export interface SubsetEntry {
  readonly id: RowId;
  readonly version: RowVersion;
}

/**
 * A subset's entries with its total: {@link Backend.evaluate}'s entries,
 * and the number of rows its `where` matches before `cursor` and `limit` cut
 * the window, i.e. what `evaluate` returns for {@link Subset.unwindowed}.
 */
export interface CountedEntries {
  readonly entries: ReadonlyArray<SubsetEntry>;
  readonly total: number;
}

/** A mutation the backend acknowledged but permanently rejected. */
export interface RejectedMutation {
  readonly clientId: string;
  readonly mutationId: MutationId;
  readonly reason: string;
}

/**
 * What {@link Backend.applyMutations} reports: the new per-client mutation ids and change hints.
 */
export interface ApplyResult {
  /** Highest applied (or permanently rejected) mutation id per client. */
  readonly lastMutationIds: Readonly<Record<string, MutationId>>;
  readonly hints: ReadonlyArray<ChangeHint>;
  /**
   * Mutations acknowledged but permanently rejected (`MutationRejected`): their
   * id was bumped without applying effects. Includes a rejected mutation a
   * replayed copy names (guarantee 1). Omitted/empty when none were.
   */
  readonly rejected?: ReadonlyArray<RejectedMutation>;
}

/**
 * A client group's mutation ledger as {@link Backend.ledger} reads it: the
 * per-client watermark and the permanent rejections it still remembers.
 */
export interface Ledger {
  readonly lastMutationIds: Readonly<Record<string, MutationId>>;
  readonly rejections: ReadonlyArray<RejectedMutation>;
}

/**
 * A backend's change log, as a pull reads it (ADR-0040): a position after
 * every committed write so far, and the collections written since an earlier
 * position. The sync server records the position with each CVR, and on the
 * next pull evaluates only the subscriptions that read a collection written
 * since; the others keep the entries the CVR holds. A position is opaque text
 * that only the backend that issued it compares.
 */
export interface ChangeLog {
  /**
   * The current position: every write committed before the call is at or
   * before it.
   */
  readonly position: (context: SyncContext) => Effect.Effect<string, BackendError>;
  /**
   * The collections written after `position`, or `None` when the backend
   * cannot say (a position from another instance or epoch, or one older than
   * the log keeps). `None` makes the pull evaluate every subscription.
   */
  readonly changedSince: (
    context: SyncContext,
    position: string
  ) => Effect.Effect<Option.Option<HashSet.HashSet<string>>, BackendError>;
}

/**
 * The BYO server storage contract: apply mutations transactionally, evaluate an authorized
 * subset, fetch rows by id. The guarantees are in the module header.
 */
export interface Backend {
  readonly applyMutations: (
    context: SyncContext,
    mutations: ReadonlyArray<Mutation>
  ) => Effect.Effect<ApplyResult, BackendError>;

  /**
   * Current per-client lastMutationIds for a group (used by pull), of the clients
   * `context.principal` owns and of those no one does: anyone may name a group.
   * {@link Backend.rejections} and {@link Backend.ledger} report the same clients.
   */
  readonly lastMutationIds: (
    context: SyncContext
  ) => Effect.Effect<Readonly<Record<string, MutationId>>, BackendError>;

  /**
   * The permanent rejections the group's clients still remember, each with its
   * reason (guarantee 4). The sync server filters them by the pull's watermark
   * and returns them in the pull response. Each entry's `mutationId` is
   * covered by its client's `lastMutationIds`, since a rejection is committed
   * with its id's bump.
   */
  readonly rejections: (
    context: SyncContext
  ) => Effect.Effect<ReadonlyArray<RejectedMutation>, BackendError>;

  /**
   * Optional: `lastMutationIds` and `rejections` from one read of the group's
   * ledger. A pull ends with both; a backend that stores them together
   * saves a round trip by giving them at once. It must equal the two methods
   * read at the same instant (`BackendContract` rule 13). Without it, the sync
   * server calls them one after the other.
   */
  readonly ledger?: ((context: SyncContext) => Effect.Effect<Ledger, BackendError>) | undefined;

  /**
   * Evaluate an **already-authorized** subset (auth filters are AND-ed in
   * by the sync server before this call) to its current entries, in subset
   * order, respecting limit/cursor.
   */
  readonly evaluate: (
    context: SyncContext,
    subset: Subset
  ) => Effect.Effect<ReadonlyArray<SubsetEntry>, BackendError>;

  /**
   * Evaluate several **already-authorized** subsets at once: one entry
   * list per subset, in the order of `subsets`, each equal to what
   * {@link Backend.evaluate} returns for that subset (guarantee 2). Optional:
   * a backend that can batch (one SQL statement for a pull's subsets) provides
   * it, and callers fall back to per-subset `evaluate` through
   * {@link evaluateAll} when it is absent. `BackendContract` checks the
   * equivalence on every backend that provides it.
   */
  readonly evaluateMany?:
    | ((
        context: SyncContext,
        subsets: ReadonlyArray<Subset>
      ) => Effect.Effect<ReadonlyArray<ReadonlyArray<SubsetEntry>>, BackendError>)
    | undefined;

  /**
   * Evaluate several **already-authorized** subsets with their totals:
   * one {@link CountedEntries} per subset, in the order of `subsets`, whose
   * `entries` equal {@link Backend.evaluate}'s for that subset and whose
   * `total` is the length of `evaluate`'s answer for the subset without its
   * window ({@link Subset.unwindowed}). Optional: a backend that reads every
   * matching row anyway (the memory and SQL backends filter, then window)
   * provides it at no extra cost, and the sync server then reports each
   * windowed subscription's total on the pull (`PullResponse.totals`).
   * Without it a pull carries no totals. `BackendContract` checks both
   * equalities on every backend that provides it.
   */
  readonly evaluateCounted?:
    | ((
        context: SyncContext,
        subsets: ReadonlyArray<Subset>
      ) => Effect.Effect<ReadonlyArray<CountedEntries>, BackendError>)
    | undefined;

  /**
   * Optional: the change log a pull uses to skip subscriptions over unwritten
   * collections (guarantee 5). Without it every pull evaluates every subscription.
   */
  readonly changeLog?: ChangeLog;

  /** Fetch encoded row values for explicit ids. Missing ids are omitted. */
  readonly getRows: (
    context: SyncContext,
    collection: string,
    ids: ReadonlyArray<RowId>
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: RowId; readonly version: RowVersion; readonly value: unknown }>,
    BackendError
  >;
}

/** A failure for a batch answer of the wrong length: `what` returned `got` lists for `want` subsets. */
const wrongLength = (what: string, got: number, want: number) =>
  new BackendError({ message: `${what} returned ${got} entry lists for ${want} subsets` });

/**
 * Ask `evaluate` for each distinct subset once, and give equal subsets the same
 * answer: repeating a subset costs the caller nothing to send.
 */
const onceEach = <A>(
  subsets: ReadonlyArray<Subset>,
  evaluate: (distinct: ReadonlyArray<Subset>) => Effect.Effect<ReadonlyArray<A>, BackendError>
): Effect.Effect<ReadonlyArray<A>, BackendError> => {
  if (subsets.length < 2) return evaluate(subsets);
  const keys = subsets.map(Subsets.hash);
  // Each distinct subset's place in what is asked.
  const places = MutableHashMap.empty<string, number>();
  const distinct = Array.filter(subsets, (_, index) => {
    const key = keys[index] ?? "";
    if (MutableHashMap.has(places, key)) return false;
    MutableHashMap.set(places, key, MutableHashMap.size(places));
    return true;
  });
  return Effect.map(evaluate(distinct), (answers) =>
    Array.flatMap(keys, (key) =>
      Array.fromOption(
        Option.flatMap(MutableHashMap.get(places, key), (place) => Array.get(answers, place))
      )
    )
  );
};

/**
 * Evaluate `subsets` to their entries, one list per subset in order: through
 * the backend's {@link Backend.evaluateMany} when it provides one, else one
 * {@link Backend.evaluate} per subset, in sequence. An empty `subsets` makes
 * no backend call, equal subsets are evaluated once, and an `evaluateMany`
 * that returns a different number of lists than it was given subsets fails
 * with a `BackendError`.
 *
 * @example
 * ```ts
 * import { Backend, MemoryBackend } from "@thomasfosterau/legation";
 * import { Subset } from "@thomasfosterau/legation/internal";
 * import * as Effect from "effect/Effect";
 *
 * const program = Effect.gen(function* () {
 *   const backend = yield* MemoryBackend.make({});
 *   const context = { clientGroupId: Backend.ClientGroupId.make("g") };
 *   return yield* Backend.evaluateAll(backend, context, [
 *     Subset.make({ collection: "todos" }),
 *   ]);
 * });
 * ```
 */
export const evaluateAll = (
  backend: Backend,
  context: SyncContext,
  subsets: ReadonlyArray<Subset>
): Effect.Effect<ReadonlyArray<ReadonlyArray<SubsetEntry>>, BackendError> => {
  if (Array.isReadonlyArrayEmpty(subsets)) return Effect.succeed([]);
  const many = backend.evaluateMany;
  return onceEach(subsets, (distinct) =>
    many === undefined
      ? Effect.forEach(distinct, (subset) => backend.evaluate(context, subset), { concurrency: 1 })
      : many(context, distinct).pipe(
          Effect.filterOrFail(
            (lists) => lists.length === distinct.length,
            (lists) => wrongLength("evaluateMany", lists.length, distinct.length)
          )
        )
  );
};

/**
 * Evaluate `subsets` with their totals where the backend can count them:
 * through {@link Backend.evaluateCounted} when it provides one, every
 * `total` set; else {@link evaluateAll}, every `total` `undefined`. Fails
 * with a `BackendError` when `evaluateCounted` returns a different number of
 * answers than it was given subsets.
 */
export const evaluateCountedAll = (
  backend: Backend,
  context: SyncContext,
  subsets: ReadonlyArray<Subset>
): Effect.Effect<
  ReadonlyArray<{
    readonly entries: ReadonlyArray<SubsetEntry>;
    readonly total: number | undefined;
  }>,
  BackendError
> => {
  if (Array.isReadonlyArrayEmpty(subsets)) return Effect.succeed([]);
  const counted = backend.evaluateCounted;
  if (counted === undefined) {
    return Effect.map(evaluateAll(backend, context, subsets), (lists) =>
      lists.map((entries) => ({ entries, total: undefined }))
    );
  }
  return onceEach(subsets, (distinct) =>
    counted(context, distinct).pipe(
      Effect.filterOrFail(
        (answers) => answers.length === distinct.length,
        (answers) => wrongLength("evaluateCounted", answers.length, distinct.length)
      )
    )
  );
};

/**
 * Each subset's total: the number of rows its `where` matches,
 * whatever its window. Through {@link Backend.evaluateCounted} when the
 * backend provides one; else by evaluating each subset without its window
 * ({@link Subset.unwindowed}) and counting, which reads every matching id.
 */
export const totalsOf = (
  backend: Backend,
  context: SyncContext,
  subsets: ReadonlyArray<Subset>
): Effect.Effect<ReadonlyArray<number>, BackendError> =>
  backend.evaluateCounted === undefined
    ? Effect.map(evaluateAll(backend, context, subsets.map(Subsets.unwindowed)), (lists) =>
        lists.map((entries) => entries.length)
      )
    : Effect.map(evaluateCountedAll(backend, context, subsets), (answers) =>
        answers.map((answer) => answer.total ?? answer.entries.length)
      );

/** The {@link Backend} service the sync server reads and writes through. */
export const Backend = Context.Service<Backend>("@thomasfosterau/legation/Backend");

/**
 * Build change hints from a push's touched ids and the values of its PUTs:
 * each touched collection becomes one hint whose `values` carry the current
 * row value of every PUT there. Ids touched but absent from `puts` are deletes,
 * so they appear in `ids` but not `values`. Backends that track writes as
 * `(touched, puts)` share this to emit predicate-matchable hints (ADR-0009).
 * Passing the pre-write rows (`olds`) additionally fills `oldValues`, which
 * topic-derived fan-out uses to poke moved-away edge windows (ADR-0023).
 */
export const buildChangeHints = (
  touched: ReadonlyMap<string, ReadonlySet<RowId>>,
  puts: ReadonlyMap<string, ReadonlyMap<RowId, unknown>>,
  olds?: ReadonlyMap<string, ReadonlyMap<RowId, unknown>>
): ReadonlyArray<ChangeHint> =>
  [...touched].map(([collection, ids]) => {
    const putMap = puts.get(collection);
    const oldMap = olds?.get(collection);
    const values = [...ids].flatMap((id) =>
      putMap?.has(id) === true ? [{ id, value: putMap.get(id) }] : []
    );
    const oldValues = [...ids].flatMap((id) =>
      oldMap?.has(id) === true ? [{ id, value: oldMap.get(id) }] : []
    );
    return Array.isReadonlyArrayEmpty(oldValues)
      ? { collection, ids: [...ids], values }
      : { collection, ids: [...ids], values, oldValues };
  });

// ─── The transactional combinator ────────────────────────────────────

/**
 * What a store found when {@link transaction} asked it to open a pushed
 * mutation: the mutation is the client's next one and the store opened a unit
 * of work for it (`Opened`), or it is not, and the store reports the client's
 * committed watermark instead (`Watermark`), with the rejection it remembers
 * for the mutation's id when there is one. The combinator, not the store,
 * decides from a watermark whether the mutation is a replay or a gap.
 */
export type Opened<Unit> =
  | { readonly _tag: "Opened"; readonly unit: Unit }
  | {
      readonly _tag: "Watermark";
      readonly lastMutationId: number;
      readonly rejection: Option.Option<string>;
    };

/**
 * What {@link transaction} asks a store to commit for one opened mutation,
 * together with the client's mutation-id bump. An applied mutation carries the
 * effects its handler staged; a rejected one carries only its reason, so the
 * combinator never hands a rejected mutation's effects to the store.
 */
export type Outcome<Staged> =
  | { readonly _tag: "Applied"; readonly staged: Staged }
  | { readonly _tag: "Rejected"; readonly reason: string };

/**
 * How a store's commit settled: it committed the outcome with the bump
 * (`Committed`), a concurrent call had already committed the mutation, whose
 * rejection reason it reports when there was one (`Replayed`), or a row the
 * handler read changed before the commit, so nothing was written and the
 * handler must run again (`Conflicted`, guarantee 1's serialisability).
 */
export type Commit =
  | { readonly _tag: "Committed" }
  | { readonly _tag: "Replayed"; readonly rejection: Option.Option<string> }
  | { readonly _tag: "Conflicted" };

/**
 * The storage steps {@link transaction} composes into an `applyMutations`.
 * `Handler` is the store's app-handler type, `Batch` its per-push state, `Unit`
 * its per-mutation unit of work and `Staged` what a handler's run leaves to
 * commit.
 *
 * The store's obligations shrink to these: `commit` writes an applied
 * outcome's effects and the bump as one atomic step, and a rejected outcome's
 * bump and remembered rejection with none of the unit's effects; `atomically`,
 * when given, runs the whole push as one transaction. The ordering, skip, gap
 * and reporting rules are the combinator's.
 */
export interface TransactionSteps<Handler, Batch, Unit, Staged> {
  /** The app's authoritative handlers, by mutator name. A mutator without one is an `UnknownMutator` error. */
  readonly handlers: Readonly<Record<string, Handler>>;
  /**
   * Run the whole push inside the store's transaction (`SqlExecutor.transaction`).
   * A store without one passes {@link withoutTransaction}, and each `commit` is
   * then the atomic unit.
   */
  readonly atomically: <A>(
    context: SyncContext,
    effect: Effect.Effect<A, BackendError>
  ) => Effect.Effect<A, BackendError>;
  /**
   * Record `principal` as the client's owner unless it already has one, in one
   * atomic step, and return the owner it then has. The combinator runs it for each
   * client a push names, before `begin`, with no principal, and refuses a client
   * someone else owns; and again, with the principal, once a mutation of a client
   * no one owns has committed.
   * Without it, anyone who knows a client's ids can push as that client.
   */
  readonly bind?: (
    context: SyncContext,
    clientId: string,
    principal: Option.Option<string>
  ) => Effect.Effect<Option.Option<string>, BackendError>;
  /**
   * Start a push: forget the remembered rejections below `floors` (the push's
   * lowest id per client, `RejectionMemory.floorsOf`) and take whatever per-push
   * state the store needs (a snapshot for hint old values, a savepoint counter).
   */
  readonly begin: (
    context: SyncContext,
    floors: ReadonlyMap<string, number>
  ) => Effect.Effect<Batch, BackendError>;
  /**
   * Open the mutation's unit of work when it is its client's next one
   * (`mutationId` is the committed watermark plus one); otherwise report the
   * watermark. A store may move the watermark here (SQL's claim) as long as
   * the move is undone with the unit's effects.
   */
  readonly open: (batch: Batch, mutation: Mutation) => Effect.Effect<Opened<Unit>, BackendError>;
  /**
   * Run the app's handler for the mutation in the unit. Fails with
   * `MutationRejected` for a permanent rejection (the combinator commits it as
   * `Rejected`) or `BackendError` for a transient one (the push aborts).
   */
  readonly run: (
    unit: Unit,
    handler: Handler,
    mutation: Mutation
  ) => Effect.Effect<Staged, BackendError | MutationRejected>;
  /** Commit the outcome with the bump, atomically (see {@link TransactionSteps}). */
  readonly commit: (unit: Unit, outcome: Outcome<Staged>) => Effect.Effect<Commit, BackendError>;
  /**
   * Give a unit back after its handler failed transiently or named no handler:
   * undo anything `open` moved. Best effort: `Effect.void` when `open` moves
   * nothing.
   */
  readonly release: (unit: Unit) => Effect.Effect<void>;
  /** The push's result from what committed as applied, in push order. */
  readonly finish: (
    batch: Batch,
    applied: ReadonlyArray<Staged>
  ) => Effect.Effect<
    {
      readonly lastMutationIds: ApplyResult["lastMutationIds"];
      readonly hints: ApplyResult["hints"];
    },
    BackendError
  >;
  /**
   * How many times one mutation's handler runs while its commit keeps coming
   * back `Conflicted` before it fails transiently. A store whose commit never
   * conflicts passes 1.
   */
  readonly maxAttempts: number;
}

/** How one pushed mutation settled under {@link transaction}. */
type Settled<Staged> =
  | { readonly _tag: "Applied"; readonly staged: Staged }
  | {
      readonly _tag: "Reported";
      readonly rejection: Option.Option<string>;
      /** Whether this push committed the rejection, rather than an earlier copy. */
      readonly committed: boolean;
    };

/** What a watermark makes of a mutation: a replay when it covers the id, a gap when it is behind. */
const fromWatermark = <Staged>(
  mutation: Mutation,
  lastMutationId: number,
  rejection: Option.Option<string>
): Effect.Effect<Settled<Staged>, BackendError> =>
  mutation.mutationId <= lastMutationId
    ? Effect.succeed({ _tag: "Reported", rejection, committed: false })
    : Effect.fail(
        new BackendError({
          message:
            mutation.mutationId === lastMutationId + 1
              ? `The store did not open mutation ${mutation.mutationId} of client ${mutation.clientId}, its next one`
              : `Mutation id gap for client ${mutation.clientId}: got ${mutation.mutationId}, expected ${lastMutationId + 1}`,
        })
      );

/**
 * Build a backend's `applyMutations` from its storage steps. The
 * combinator owns the ledger rules, so a backend built through it gets them by
 * construction rather than by convention:
 *
 * - **In order, exactly once** (`BackendContract` rules 1–3): mutations settle
 *   one at a time in push order; a mutation the watermark covers is skipped,
 *   reporting its committed rejection; one past the next expected id is a gap,
 *   a `BackendError`; a non-positive id is never new and opens nothing.
 * - **The bump travels with the outcome** (rules 4, 9 and 10): the only way a
 *   handler's effects reach `commit` is with the bump, a `MutationRejected` is
 *   committed as a bump with its reason and no effects, and a transient
 *   failure commits nothing and releases the unit.
 * - **Every copy reports the committed outcome**: a replay or a copy a
 *   concurrent call committed first lists the committed rejection.
 * - **A client has one owner** (rule 19), when the store has a `bind` step: a
 *   push under a client id bound to another principal is refused before
 *   anything of it is stored.
 *
 * What stays with the store, and with the runtime `BackendContract` suite: that
 * `commit` (or `atomically`) is really atomic and isolated, and everything
 * about evaluation (rule 6, settled by ADR-0028 and the differential harness).
 * Hand-assembled backends remain possible (ADR-0009); they get none of this
 * and must pass the suite on their own.
 *
 * @example
 * ```ts
 * import { Backend } from "@thomasfosterau/legation";
 * import * as Effect from "effect/Effect";
 * import * as Option from "effect/Option";
 *
 * // A ledger-only store: handlers stage nothing, commits bump an in-memory watermark.
 * const ledger = new Map<string, Backend.MutationId>();
 * const applyMutations = Backend.transaction({
 *   handlers: { "todo/noop": () => Effect.void },
 *   atomically: Backend.withoutTransaction,
 *   maxAttempts: 1,
 *   begin: (context) => Effect.succeed(context),
 *   open: (_context, mutation) => {
 *     const last = ledger.get(mutation.clientId) ?? 0;
 *     return Effect.succeed(
 *       mutation.mutationId === last + 1
 *         ? ({ _tag: "Opened", unit: mutation } as const):
 * ({ _tag: "Watermark", lastMutationId: last, rejection: Option.none() } as const)
 *     );
 *   },
 *   run: (_mutation, handler) => handler(),
 *   commit: (mutation) =>
 *     Effect.sync(() => {
 *       ledger.set(mutation.clientId, mutation.mutationId);
 *       return { _tag: "Committed" } as const;
 *     }),
 *   release: () => Effect.void,
 *   finish: () => Effect.sync(() => ({ lastMutationIds: Object.fromEntries(ledger), hints: [] })),
 * });
 *
 * const result = Effect.runSync(
 *   applyMutations({ clientGroupId: Backend.ClientGroupId.make("g") }, [
 *     {
 *       clientId: "c",
 *       mutationId: Backend.MutationId.make(1),
 *       mutator: "todo/noop",
 *       args: {},
 *       createdAt: 0,
 *     },
 *   ])
 * );
 * console.log(result.lastMutationIds); // { c: 1 }
 * ```
 */
export const transaction =
  <Handler, Batch, Unit, Staged>(
    steps: TransactionSteps<Handler, Batch, Unit, Staged>
  ): Backend["applyMutations"] =>
  (context, mutations) => {
    // Settle what a commit reported: run again after a conflict, up to the cap.
    const afterCommit = (
      batch: Batch,
      mutation: Mutation,
      attempt: number,
      outcome: Outcome<Staged>,
      committed: Commit
    ): Effect.Effect<Settled<Staged>, BackendError> => {
      if (Predicate.isTagged(committed, "Conflicted")) {
        return attempt >= steps.maxAttempts
          ? Effect.fail(
              new BackendError({
                message:
                  `serialization conflict: mutation ${mutation.mutationId} of client ${mutation.clientId} ` +
                  `read rows that changed before its commit on each of ${steps.maxAttempts} attempts`,
              })
            )
          : settle(batch, mutation, attempt + 1);
      }
      if (Predicate.isTagged(committed, "Replayed")) {
        return Effect.succeed({
          _tag: "Reported",
          rejection: committed.rejection,
          committed: false,
        });
      }
      return Effect.succeed(
        Predicate.isTagged(outcome, "Applied")
          ? { _tag: "Applied", staged: outcome.staged }
          : { _tag: "Reported", rejection: Option.some(outcome.reason), committed: true }
      );
    };

    const settle = Effect.fnUntraced(function* (
      batch: Batch,
      mutation: Mutation,
      attempt: number
    ): Effect.fn.Return<Settled<Staged>, BackendError> {
      const opened = yield* steps.open(batch, mutation);
      if (Predicate.isTagged(opened, "Watermark")) {
        return yield* fromWatermark<Staged>(mutation, opened.lastMutationId, opened.rejection);
      }
      const unit = opened.unit;
      // The name is the client's text: an inherited property (`constructor`) is no handler.
      const handler = Object.hasOwn(steps.handlers, mutation.mutator)
        ? steps.handlers[mutation.mutator]
        : undefined;
      if (handler === undefined) {
        yield* steps.release(unit);
        return yield* UnknownMutator.make(mutation.mutator);
      }
      const outcome = yield* steps.run(unit, handler, mutation).pipe(
        Effect.map((staged): Outcome<Staged> => ({ _tag: "Applied", staged })),
        Effect.catchTag("MutationRejected", (error) =>
          Effect.succeed<Outcome<Staged>>({ _tag: "Rejected", reason: error.reason })
        ),
        Effect.onError(() => steps.release(unit))
      );
      const committed = yield* steps.commit(unit, outcome);
      return yield* afterCommit(batch, mutation, attempt, outcome, committed);
    });

    const bind: ClientOwner.Bind = (clientId, principal) =>
      steps.bind === undefined ? Effect.succeedNone : steps.bind(context, clientId, principal);
    const push = Effect.fnUntraced(function* () {
      const claims =
        steps.bind === undefined
          ? HashMap.empty<string, string>()
          : yield* ClientOwner.checkAll(context, mutations, bind);
      const claim = (
        mutation: Mutation,
        outcome: Settled<Staged>
      ): Effect.Effect<void, BackendError> =>
        Predicate.isTagged(outcome, "Reported") && !outcome.committed
          ? Effect.void
          : Option.match(HashMap.get(claims, mutation.clientId), {
              onNone: () => Effect.void,
              onSome: (principal) =>
                ClientOwner.record(context, mutation.clientId, principal, bind),
            });
      // Ids start at 1 and a watermark at 0, so a non-positive id is never new:
      // it opens nothing, and it is no floor.
      const numbered = mutations.filter((mutation) => mutation.mutationId > 0);
      const batch = yield* steps.begin(context, RejectionMemory.floorsOf(numbered));
      const settled = yield* Effect.forEach(
        numbered,
        (mutation) =>
          settle(batch, mutation, 1).pipe(
            Effect.tap((outcome) => claim(mutation, outcome)),
            Effect.map((outcome) => ({ mutation, outcome }))
          ),
        { concurrency: 1 }
      );
      const applied = settled.flatMap(({ outcome }) =>
        Predicate.isTagged(outcome, "Applied") ? [outcome.staged] : []
      );
      const rejected = settled.flatMap(({ mutation, outcome }): Array<RejectedMutation> =>
        Predicate.isTagged(outcome, "Reported")
          ? Option.toArray(outcome.rejection).map((reason) => ({
              clientId: mutation.clientId,
              mutationId: mutation.mutationId,
              reason,
            }))
          : []
      );
      const { lastMutationIds, hints } = yield* steps.finish(batch, applied);

      const result: ApplyResult = { lastMutationIds, hints };
      // `rejected` is set only when a mutation was rejected.
      return Array.isReadonlyArrayNonEmpty(rejected) ? { ...result, rejected } : result;
    });
    return steps.atomically(context, push());
  };

/**
 * The {@link TransactionSteps.atomically} of a store without a transaction:
 * the push runs as it is, and each `commit` is the atomic unit.
 */
export const withoutTransaction = <A>(
  _context: SyncContext,
  effect: Effect.Effect<A, BackendError>
): Effect.Effect<A, BackendError> => effect;

// ─── Per-request backends ────────────────────────────────────────────

/** Each per-request backend's acquisition, keyed by the backend {@link perRequest} returned. */
const acquisitions = new WeakMap<Backend, Effect.Effect<Backend, BackendError, Scope.Scope>>();

/**
 * A backend acquired per request: `acquire` builds the backend one
 * request runs against, in that request's `Scope`, and the scope's close
 * releases it. For a store whose connection is valid only within the current
 * invocation (Hyperdrive, whose credentials expire with it) or that must not
 * be shared across requests.
 *
 * The sync server opens one acquisition per push, pull or read
 * ({@link forRequest}) and runs the whole request against it, so a push's
 * `applyMutations`, one transaction, runs on the connection that acquisition
 * holds, and its mutation-id claims commit with the handlers' writes
 * (guarantee 1). Concurrent requests get separate acquisitions. Everything
 * else the server holds (its CVRs, its bus, its named-set cache) stays the
 * server's.
 *
 * A call made on the returned backend directly, outside {@link forRequest},
 * opens its own acquisition and releases it when the call ends, so it is a
 * conforming `Backend` on its own: one `applyMutations` is still one
 * acquisition. A copy of it (`{ ...backend, evaluate }`) is not registered:
 * it keeps its methods, each one acquisition per call.
 *
 * The services `acquire` needs beside its `Scope` are captured where the
 * returned effect runs (a room's per-instance phase); the services of the
 * fiber that makes the call take precedence over them, its `Scope` included.
 * On the returned backend, `evaluateMany` and `evaluateCounted` are always
 * present: they call the acquired backend's own when it has them, and
 * otherwise answer from its `evaluate` (guarantee 2's equalities).
 *
 * @example
 * ```ts
 * import { Backend, MemoryBackend } from "@thomasfosterau/legation";
 * import * as Effect from "effect/Effect";
 *
 * const program = Effect.gen(function* () {
 *   const shared = yield* MemoryBackend.make({});
 *   // Opened and released around each request; a real store builds a client here.
 *   const backend = yield* Backend.perRequest(
 *     Effect.acquireRelease(
 *       Effect.log("open").pipe(Effect.as(shared)),
 *       () => Effect.log("release")
 *     )
 *   );
 *   return yield* backend.lastMutationIds({ clientGroupId: Backend.ClientGroupId.make("g") });
 * });
 * ```
 */
export const perRequest = <R = never>(
  acquire: Effect.Effect<Backend, BackendError, Scope.Scope | R>
): Effect.Effect<Backend, never, R> =>
  Effect.map(Effect.context<R>(), (captured) => {
    const open = Effect.updateContext(acquire, (current: Context.Context<Scope.Scope>) =>
      Context.merge(captured, current)
    );
    const each = <A>(use: (backend: Backend) => Effect.Effect<A, BackendError>) =>
      Effect.scoped(Effect.flatMap(open, use));
    const backend: Backend = {
      applyMutations: (context, mutations) =>
        each((acquired) => acquired.applyMutations(context, mutations)),
      lastMutationIds: (context) => each((acquired) => acquired.lastMutationIds(context)),
      rejections: (context) => each((acquired) => acquired.rejections(context)),
      ledger: (context) => each((acquired) => ledgerOf(acquired, context)),
      evaluate: (context, subset) => each((acquired) => acquired.evaluate(context, subset)),
      evaluateMany: (context, subsets) =>
        each((acquired) => evaluateAll(acquired, context, subsets)),
      evaluateCounted: (context, subsets) =>
        each((acquired) => {
          const counted = acquired.evaluateCounted;
          return counted === undefined
            ? Effect.zipWith(
                evaluateAll(acquired, context, subsets),
                totalsOf(acquired, context, subsets),
                (lists, totals) =>
                  Array.zipWith(lists, totals, (entries, total) => ({ entries, total }))
              )
            : counted(context, subsets);
        }),
      getRows: (context, collection, ids) =>
        each((acquired) => acquired.getRows(context, collection, ids)),
    };
    acquisitions.set(backend, open);
    return backend;
  });

/**
 * A backend's ledger for one client group: {@link Backend.ledger} when the
 * backend has it, otherwise `lastMutationIds` then `rejections`.
 *
 * @throws `BackendError` when a read fails.
 */
export const ledgerOf = (
  backend: Backend,
  context: SyncContext
): Effect.Effect<Ledger, BackendError> =>
  backend.ledger === undefined
    ? Effect.zipWith(
        backend.lastMutationIds(context),
        backend.rejections(context),
        (lastMutationIds, rejections) => ({
          lastMutationIds,
          rejections,
        })
      )
    : backend.ledger(context);

/**
 * The backend one request runs against: for a {@link perRequest}
 * backend, one acquisition in the caller's `Scope`, released when it closes;
 * for any other backend, the backend itself. The sync server calls it once per
 * push, pull and read, so every statement of the request, a push's
 * transaction included, goes through one acquisition.
 *
 * @throws `BackendError` when the acquisition fails.
 */
export const forRequest = (backend: Backend): Effect.Effect<Backend, BackendError, Scope.Scope> =>
  acquisitions.get(backend) ?? Effect.succeed(backend);
