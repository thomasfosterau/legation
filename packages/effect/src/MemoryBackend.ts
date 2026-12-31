/**
 * MemoryBackend
 *
 * The reference implementation of the Backend contract (ADR-0009): rows in
 * memory with a monotonic version counter, per-client lastMutationIds, and
 * app-supplied authoritative mutator handlers. Used in tests, demos, and
 * same-process sync rooms — and as the executable specification of the
 * contract's semantics (idempotent skip, gap rejection, atomic bump).
 *
 * Each mutation runs against a stage: its `put`/`del` writes are held in a
 * local overlay that its handler reads through, and nothing reaches the
 * committed rows until the handler returns. The staged writes and the
 * `lastMutationId` bump then commit in one state update, so a concurrent
 * `evaluate`, `getRows` or `lastMutationIds` sees both or neither. A
 * `BackendError` discards the stage and skips the bump.
 *
 * Concurrent `applyMutations` calls for one client group are safe: the
 * commit re-checks the client's committed `lastMutationId`, so a copy of a
 * mutation that another call committed while its handler ran is dropped (its
 * stage discarded, reported as a replay skip), and the watermark only rises.
 *
 * Calls from different client groups are serialisable. Every row a
 * handler reads from committed state is recorded with the version it had, and
 * the commit re-checks those versions inside the same state update that applies
 * the writes. A row another group changed since the read makes the commit
 * stale, so nothing is written and the handler runs again against the new
 * state. A counter read and incremented by two groups therefore loses no
 * increment. Reads of a handler's own staged writes are not recorded, since
 * those writes commit with the handler. A handler can run more than once, so
 * its effects outside the writer must be safe to repeat (see {@link BackendHandler}).
 * A handler still stale after a fixed number of runs fails with a transient
 * `BackendError` and writes nothing, so a hot row cannot loop it forever.
 *
 * Every copy reports the committed outcome. A mutation committed as
 * permanently rejected is remembered with its reason, so a copy that loses the
 * race, or a later replay, lists it in `rejected` just as the copy that
 * committed it did. The client's outcome therefore does not depend on which
 * response arrives first. A remembered rejection is forgotten once the client's
 * next push starts past it (see {@link forgetRejectionsBelow}). The memory is
 * bounded per client: a client that never pushes again keeps its last push's
 * rejections. It assumes one journal per `clientId`, which backend contiguity
 * already requires.
 */

import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import {
  Backend,
  buildChangeHints,
  transaction,
  withoutTransaction,
  type Commit,
  type CountedEntries,
  type Ledger,
  type Opened,
  type Outcome,
  type RejectedMutation,
  type SyncContext,
} from "./Backend.js";
import * as ClientOwner from "./ClientOwner.js";
import { BackendError, MutationRejected } from "./Errors.js";
import type { Mutator } from "./Mutator.js";
import * as Ids from "./internal/Ids.js";
import * as InvalidArgs from "./InvalidArgs.js";
import type { Mutation, MutationId, RowId } from "./Protocol.js";
import * as RowPredicate from "./Predicate.js";
import * as RejectionMemory from "./RejectionMemory.js";
import * as Subset from "./Subset.js";

/**
 * The write surface handed to authoritative mutator handlers. Writes become
 * visible to other readers only when the mutation commits; `get` sees the
 * handler's own earlier writes.
 */
export interface BackendWriter {
  /** Write a row; `id` takes a plain string, since handlers mint ids from their args. */
  readonly put: (collection: string, id: string, value: unknown) => Effect.Effect<void>;
  readonly del: (collection: string, id: string) => Effect.Effect<void>;
  readonly get: (collection: string, id: string) => Effect.Effect<unknown | undefined>;
}

/**
 * An authoritative mutator handler. Fail with `BackendError` for a transient
 * error (aborts the batch, client retries) or `MutationRejected` for a
 * permanent one (id bumped without effects; the mutation is skipped). A handler
 * may run more than once when a row it read changed before its commit,
 * so anything it does outside the writer must be safe to repeat.
 */
export type BackendHandler = (
  args: unknown,
  writer: BackendWriter,
  context: SyncContext
) => Effect.Effect<void, BackendError | MutationRejected>;

/** A mutator definition paired with its typed authoritative handler. */
export interface HandlerEntry<Args> {
  readonly mutator: Mutator<string, Args, any>;
  readonly handle: (
    args: Args,
    writer: BackendWriter,
    context: SyncContext
  ) => Effect.Effect<void, BackendError | MutationRejected>;
}

/** Pair a mutator definition with its authoritative handler (typed). */
export const handler = <Args>(
  mutator: Mutator<string, Args, any>,
  handle: HandlerEntry<Args>["handle"]
): HandlerEntry<Args> => ({ mutator, handle });

/**
 * Build the handler record from typed entries: pushed args are untrusted
 * input, so each handler schema-validates them (ADR-0008's "named,
 * schema-validated intent") before executing. Invalid args fail the push
 * with a BackendError.
 */
export const validatedHandlers = (
  entries: ReadonlyArray<HandlerEntry<any>>
): Record<string, BackendHandler> =>
  Record.fromEntries(
    entries.map(({ handle, mutator }) => [
      mutator.name,
      ((args, writer, context) =>
        Schema.decodeUnknownEffect(mutator.args)(args).pipe(
          Effect.mapError((cause) => InvalidArgs.make(mutator.name, cause)),
          Effect.flatMap((decoded) => handle(decoded, writer, context))
        )) satisfies BackendHandler,
    ])
  );

interface MemoryRow {
  readonly id: RowId;
  readonly version: number;
  readonly value: unknown;
}

/**
 * How many times one mutation's handler runs while a row it read keeps changing
 * before its commit. A handler still stale after this many runs fails
 * with a transient `BackendError` instead of looping on a hot row.
 */
const MAX_HANDLER_ATTEMPTS = 16;

interface MemoryState {
  readonly rows: ReadonlyMap<string, ReadonlyMap<RowId, MemoryRow>>;
  readonly versionCounter: number;
  /** clientGroupId → clientId → last applied mutation id. */
  readonly lastMutationIds: ReadonlyMap<string, ReadonlyMap<string, MutationId>>;
  /**
   * clientGroupId → clientId → mutationId → reason, for mutations committed as
   * permanently rejected and not yet forgotten (see {@link forgetRejectionsBelow}).
   */
  readonly rejections: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<MutationId, string>>>;
  /** clientGroupId → clientId → the principal it is bound to. */
  readonly owners: HashMap.HashMap<string, HashMap.HashMap<string, string>>;
  /** Commits that wrote at least one row: the change log's position (ADR-0040). */
  readonly writeCommits: number;
  /** collection → the `writeCommits` of the last commit that wrote it. */
  readonly writtenAt: HashMap.HashMap<string, number>;
}

/**
 * A subset's entries and total over a state: its correlated `Exists`
 * nodes resolved against the stored rows, then filter, sort and window, the
 * total counted before the window.
 */
const countedOver = Effect.fnUntraced(function* (
  memoryState: MemoryState,
  subset: Subset.Subset
): Effect.fn.Return<CountedEntries> {
  const collectionValues = (collection: string) =>
    Array.map(
      Array.fromIterable(memoryState.rows.get(collection)?.values() ?? []),
      (memoryRow) => memoryRow.value
    );
  const where = yield* RowPredicate.resolveExists(subset.where, (node) =>
    Effect.succeed(RowPredicate.existsValues(node, collectionValues(node.collection)))
  );

  const rows = Array.fromIterable(memoryState.rows.get(subset.collection)?.values() ?? []);
  const { rows: windowed, total } = Subset.seekCounted(rows, { ...subset, where });
  return { entries: windowed.map((row) => ({ id: row.id, version: row.version })), total };
});

const emptyState: MemoryState = {
  rows: new Map(),
  versionCounter: 0,
  lastMutationIds: new Map(),
  rejections: new Map(),
  owners: HashMap.empty(),
  writeCommits: 0,
  writtenAt: HashMap.empty(),
};

// A client group's watermark and remembered rejections in one state, as `context` may see them.
const ledgerIn = (memoryState: MemoryState, context: SyncContext): Ledger => {
  const { clientGroupId } = context;
  const owners = Option.getOrElse(HashMap.get(memoryState.owners, clientGroupId), () =>
    HashMap.empty<string, string>()
  );
  const visible = ([clientId]: readonly [string, unknown]) =>
    ClientOwner.isVisible(context, HashMap.get(owners, clientId));
  return {
    lastMutationIds: Record.fromEntries(
      [...(memoryState.lastMutationIds.get(clientGroupId) ?? [])].filter(visible)
    ),
    rejections: [...(memoryState.rejections.get(clientGroupId) ?? [])]
      .filter(visible)
      .flatMap(([clientId, ids]) =>
        [...ids].map(([mutationId, reason]): RejectedMutation => ({ clientId, mutationId, reason }))
      ),
  };
};

/** The client's owner, once `principal` is recorded where it had none. */
const bindOwner = (
  memoryState: MemoryState,
  clientGroupId: string,
  clientId: string,
  principal: Option.Option<string>
): readonly [Option.Option<string>, MemoryState] => {
  const group = Option.getOrElse(HashMap.get(memoryState.owners, clientGroupId), () =>
    HashMap.empty<string, string>()
  );
  const owner = HashMap.get(group, clientId);
  if (Option.isSome(owner) || Option.isNone(principal)) return [owner, memoryState];
  const bound = HashMap.set(group, clientId, principal.value);
  return [
    principal,
    { ...memoryState, owners: HashMap.set(memoryState.owners, clientGroupId, bound) },
  ];
};

/** A write a handler made: a `put` of a value, or a `del`. */
type StagedWrite = { readonly _tag: "put"; readonly value: unknown } | { readonly _tag: "del" };

/** One staged write, tagged with the row it targets. */
interface StagedEntry {
  readonly collection: string;
  readonly id: RowId;
  readonly write: StagedWrite;
}

/**
 * The committed rows a handler read: for each row, the version it had at the
 * first read (`None` when the row was absent). The commit re-checks them.
 */
type ReadSet = Map<string, Map<RowId, Option.Option<number>>>;

/**
 * A mutation's writes, not yet committed. `log` keeps them in handler order so
 * the commit assigns row versions exactly as an unstaged run would; `overlay`
 * keeps the latest write per row so the handler's reads see its own writes;
 * `reads` is what the handler saw in committed state.
 */
interface Stage {
  readonly log: Array<StagedEntry>;
  readonly overlay: Map<string, Map<RowId, StagedWrite>>;
  readonly reads: ReadSet;
}

/** A fresh stage that records committed reads into `reads`. */
const newStage = (reads: ReadSet): Stage => ({ log: [], overlay: new Map(), reads });

const stageWrite = (stage: Stage, entry: StagedEntry): void => {
  stage.log.push(entry);
  const rowOverlay = stage.overlay.get(entry.collection) ?? new Map<RowId, StagedWrite>();
  rowOverlay.set(entry.id, entry.write);
  stage.overlay.set(entry.collection, rowOverlay);
};

/** Record the version a committed read saw; the first read of a row is the one checked. */
const recordRead = (
  stage: Stage,
  collection: string,
  id: RowId,
  version: Option.Option<number>
): void => {
  const rows = stage.reads.get(collection) ?? new Map<RowId, Option.Option<number>>();
  if (!rows.has(id)) rows.set(id, version);
  stage.reads.set(collection, rows);
};

/**
 * Whether a row the handler read has changed since: its committed version is no
 * longer the one it read. Versions only ever rise, so a row written again never
 * matches an old version, even if it was deleted in between.
 */
const readsStale = (memoryState: MemoryState, reads: ReadSet): boolean => {
  return [...reads].some(([collection, ids]) => {
    const rows = memoryState.rows.get(collection);
    return [...ids].some(([id, seen]) => rows?.get(id)?.version !== Option.getOrUndefined(seen));
  });
};

/** The client's committed `lastMutationId` in a group; 0 before its first mutation. */
const lastIdOf = (memoryState: MemoryState, clientGroupId: string, clientId: string): number =>
  memoryState.lastMutationIds.get(clientGroupId)?.get(clientId) ?? 0;

/**
 * The state after one mutation commits: its `log` applied in order (each put
 * takes the next version) and the client's `lastMutationId` bumped. Pure, so
 * the caller can hand it to a single `Ref.modify`. The bump takes the max, so
 * the watermark never falls, even if a caller commits a lower id.
 */
const commitMutation = (
  memoryState: MemoryState,
  context: SyncContext,
  mutation: Mutation,
  log: ReadonlyArray<StagedEntry>
): MemoryState => {
  const working = new Map<string, Map<RowId, MemoryRow>>();
  let versionCounter = memoryState.versionCounter;
  Array.forEach(log, ({ collection, id, write }) => {
    const collectionRows =
      working.get(collection) ?? new Map<RowId, MemoryRow>(memoryState.rows.get(collection) ?? []);
    working.set(collection, collectionRows);
    if (Predicate.isTagged(write, "put")) {
      versionCounter += 1;
      collectionRows.set(id, { id, version: versionCounter, value: write.value });
    } else {
      collectionRows.delete(id);
    }
  });
  const rows = new Map(memoryState.rows);
  Array.forEach(working, ([collection, collectionRows]) => {
    rows.set(collection, collectionRows);
  });
  const lastIds = new Map(memoryState.lastMutationIds);
  const groupIds = new Map(lastIds.get(context.clientGroupId) ?? []);
  groupIds.set(
    mutation.clientId,
    Ids.mutationId(
      Math.max(lastIdOf(memoryState, context.clientGroupId, mutation.clientId), mutation.mutationId)
    )
  );
  lastIds.set(context.clientGroupId, groupIds);
  const writeCommits = Array.isReadonlyArrayEmpty(log)
    ? memoryState.writeCommits
    : memoryState.writeCommits + 1;
  const writtenAt = Array.reduce(log, memoryState.writtenAt, (acc, { collection }) =>
    HashMap.set(acc, collection, writeCommits)
  );
  return {
    ...memoryState,
    rows,
    versionCounter,
    lastMutationIds: lastIds,
    writeCommits,
    writtenAt,
  };
};

/** The reason a mutation was committed as rejected, while that rejection is remembered. */
const rejectionOf = (
  memoryState: MemoryState,
  clientGroupId: string,
  clientId: string,
  mutationId: MutationId
): Option.Option<string> =>
  Option.fromUndefinedOr(memoryState.rejections.get(clientGroupId)?.get(clientId)?.get(mutationId));

/** The state with a permanent rejection of one mutation remembered. */
const withRejection = (
  memoryState: MemoryState,
  clientGroupId: string,
  clientId: string,
  mutationId: MutationId,
  reason: string
): MemoryState => {
  const groups = new Map(memoryState.rejections);
  const clients = new Map(groups.get(clientGroupId) ?? []);
  const ids = new Map(clients.get(clientId) ?? []);
  ids.set(mutationId, reason);
  clients.set(clientId, RejectionMemory.newest(ids));
  groups.set(clientGroupId, clients);
  return { ...memoryState, rejections: groups };
};

/**
 * Forget the rejections a client has moved past. The rule, with its
 * floors, is {@link RejectionMemory.forgetBelow}.
 */
const forgetRejectionsBelow = (
  memoryState: MemoryState,
  clientGroupId: string,
  floors: ReadonlyMap<string, number>
): MemoryState => {
  const clients = memoryState.rejections.get(clientGroupId);
  if (clients === undefined) return memoryState;
  const kept = RejectionMemory.forgetBelow(clients, floors);
  if (kept === clients) return memoryState;
  const groups = new Map(memoryState.rejections);
  if (kept.size === 0) groups.delete(clientGroupId);
  else groups.set(clientGroupId, kept);
  return { ...memoryState, rejections: groups };
};

/**
 * The pre-batch values of the rows a batch touched, from the snapshot taken
 * before it (`before`): what topic-derived fan-out derives moved-away topics
 * from (ADR-0023). A row absent before the batch has no old value.
 */
const oldValuesOf = (
  before: MemoryState,
  touched: ReadonlyMap<string, ReadonlySet<RowId>>
): Map<string, Map<RowId, unknown>> =>
  new Map(
    [...touched].flatMap(([collection, ids]) => {
      const rows = before.rows.get(collection);
      const values = new Map(
        [...ids].flatMap((id) => {
          const row = rows?.get(id);
          return row === undefined ? [] : [[id, row.value] as const];
        })
      );
      return values.size === 0 ? [] : [[collection, values] as const];
    })
  );

/**
 * Fold a committed stage into a batch's hint inputs: the ids it touched and
 * the values of its PUTs. A delete removes the id from the values, so it is
 * absent from what the hint emits, even when an earlier mutation of the same
 * batch put the row: the hint describes the batch's final state, and a
 * row deleted later in the batch carries no value.
 */
const foldStage = (
  stage: Stage,
  touched: Map<string, Set<RowId>>,
  puts: Map<string, Map<RowId, unknown>>
): void => {
  Array.forEach(stage.overlay, ([collection, writes]) => {
    const ids = touched.get(collection) ?? new Set<RowId>();
    Array.forEach(writes, ([id, write]) => {
      ids.add(id);
      const values = puts.get(collection) ?? new Map<RowId, unknown>();
      if (Predicate.isTagged(write, "put")) {
        values.set(id, write.value);
      } else {
        values.delete(id);
      }
      puts.set(collection, values);
    });
    touched.set(collection, ids);
  });
};

/** One opened mutation: the context it runs in, and the committed rows its handler reads. */
interface MemoryUnit {
  readonly context: SyncContext;
  readonly mutation: Mutation;
  readonly reads: ReadSet;
}

/** A push's state: its context and the rows before it, for hint old values (ADR-0023). */
interface MemoryBatch {
  readonly context: SyncContext;
  readonly before: MemoryState;
}

/**
 * Build a memory backend with the given authoritative handlers. Its
 * `applyMutations` is {@link transaction} over the memory store's steps, so the
 * ledger rules (order, skip, gap, the bump with each outcome, reporting) are
 * the combinator's.
 */
export const make: (handlers: Readonly<Record<string, BackendHandler>>) => Effect.Effect<Backend> =
  Effect.fn("legation/MemoryBackend.make")(function* (handlers) {
    const state = yield* Ref.make(emptyState);
    // Positions name this instance, so one a CVR carries from another
    // instance (or from before a restart) is never read as this one's.
    const epoch = crypto.randomUUID();

    // The writer a handler sees. Writes land in the mutation's stage, not in
    // `state`, so nothing is visible before the mutation commits. Reads check
    // the stage first, so the handler sees its own writes.
    const stagingWriter = (stage: Stage): BackendWriter => ({
      put: (collection, raw, value) =>
        Effect.sync(() =>
          stageWrite(stage, { collection, id: Ids.rowId(raw), write: { _tag: "put", value } })
        ),
      del: (collection, raw) =>
        Effect.sync(() =>
          stageWrite(stage, { collection, id: Ids.rowId(raw), write: { _tag: "del" } })
        ),
      get: (collection, raw) => {
        const id = Ids.rowId(raw);
        const staged = stage.overlay.get(collection)?.get(id);
        if (staged !== undefined) {
          return Effect.succeed(Predicate.isTagged(staged, "put") ? staged.value : undefined);
        }
        return Ref.get(state).pipe(
          Effect.map((memoryState) => {
            const row = memoryState.rows.get(collection)?.get(id);
            recordRead(stage, collection, id, Option.fromUndefinedOr(row?.version));
            return row?.value;
          })
        );
      },
    });

    // Commit one mutation's outcome and its bump in one state update, so
    // readers see both or neither. The client's committed watermark is
    // re-checked inside that update: a concurrent call may have committed this
    // mutation while its handler was running, and then this copy's outcome is
    // dropped and the committed one is reported instead.
    //
    // The start-of-mutation gap rule needs no re-check here: `open` proved
    // `mutationId = watermark + 1`, and the watermark only rises, so the bound
    // still holds at commit.
    //
    // The reads the handler made are re-checked here too, after the
    // replay check and before any write. A changed read means nothing commits
    // and the combinator runs the handler again. Because the check and the
    // write are one state update, no other group's commit can land between them.
    // A rejected outcome carries no stage, so none of its writes can commit.
    const commit = (unit: MemoryUnit, outcome: Outcome<Stage>): Effect.Effect<Commit> =>
      Ref.modify(state, (memoryState): readonly [Commit, MemoryState] => {
        const { context, mutation } = unit;
        if (
          lastIdOf(memoryState, context.clientGroupId, mutation.clientId) >= mutation.mutationId
        ) {
          const rejection = rejectionOf(
            memoryState,
            context.clientGroupId,
            mutation.clientId,
            mutation.mutationId
          );
          return [{ _tag: "Replayed", rejection }, memoryState];
        }
        if (readsStale(memoryState, unit.reads)) return [{ _tag: "Conflicted" }, memoryState];
        const log = Predicate.isTagged(outcome, "Applied") ? outcome.staged.log : [];
        const next = commitMutation(memoryState, context, mutation, log);
        const committed = Predicate.isTagged(outcome, "Rejected")
          ? withRejection(
              next,
              context.clientGroupId,
              mutation.clientId,
              mutation.mutationId,
              outcome.reason
            )
          : next;
        return [{ _tag: "Committed" }, committed];
      });

    // A handler runs against a fresh stage each time it is opened, so a run
    // after a conflict starts from the committed state it now reads.
    // A handler still stale after `transaction`'s attempt cap fails
    // transiently, like a serialization failure on PostgreSQL.
    const applyMutations = transaction<BackendHandler, MemoryBatch, MemoryUnit, Stage>({
      handlers,
      atomically: withoutTransaction,
      maxAttempts: MAX_HANDLER_ATTEMPTS,
      bind: (context, clientId, principal) =>
        Ref.modify(state, (memoryState) =>
          bindOwner(memoryState, context.clientGroupId, clientId, principal)
        ),
      begin: (context, floors) =>
        // The rejections below this push's floors are ones each client has
        // already seen the outcome of. The snapshot after forgetting is
        // the pre-batch state hints take old values from (ADR-0023).
        Ref.update(state, (memoryState) =>
          forgetRejectionsBelow(memoryState, context.clientGroupId, floors)
        ).pipe(
          Effect.andThen(Ref.get(state)),
          Effect.map((before) => ({ context, before }))
        ),
      open: ({ context }, mutation) =>
        Ref.get(state).pipe(
          Effect.map((memoryState): Opened<MemoryUnit> => {
            const last = lastIdOf(memoryState, context.clientGroupId, mutation.clientId);
            return mutation.mutationId === last + 1
              ? { _tag: "Opened", unit: { context, mutation, reads: new Map() } }
              : {
                  _tag: "Watermark",
                  lastMutationId: last,
                  rejection: rejectionOf(
                    memoryState,
                    context.clientGroupId,
                    mutation.clientId,
                    mutation.mutationId
                  ),
                };
          })
        ),
      run: (unit, handle, mutation) => {
        const stage = newStage(unit.reads);
        return handle(mutation.args, stagingWriter(stage), unit.context).pipe(Effect.as(stage));
      },
      commit,
      // Opening moves nothing: the bump is part of the commit.
      release: () => Effect.void,
      finish: ({ context, before }, stages) =>
        Ref.get(state).pipe(
          Effect.map((final) => {
            const touched = new Map<string, Set<RowId>>();
            const puts = new Map<string, Map<RowId, unknown>>();
            Array.forEach(stages, (stage) => foldStage(stage, touched, puts));
            return {
              lastMutationIds: ledgerIn(final, context).lastMutationIds,
              hints: buildChangeHints(touched, puts, oldValuesOf(before, touched)),
            };
          })
        ),
    });

    return Backend.of({
      applyMutations,
      lastMutationIds: (context) =>
        Ref.get(state).pipe(
          Effect.map((memoryState) => ledgerIn(memoryState, context).lastMutationIds)
        ),
      rejections: (context) =>
        Ref.get(state).pipe(Effect.map((memoryState) => ledgerIn(memoryState, context).rejections)),
      ledger: (context) =>
        Ref.get(state).pipe(Effect.map((memoryState) => ledgerIn(memoryState, context))),
      evaluate: (_context, subset) =>
        Ref.get(state).pipe(
          Effect.flatMap((memoryState) => countedOver(memoryState, subset)),
          Effect.map((answer) => answer.entries)
        ),
      // The total is free here: every matching row is read before the window.
      evaluateCounted: (_context, subsets) =>
        Effect.flatMap(Ref.get(state), (memoryState) =>
          Effect.forEach(subsets, (subset) => countedOver(memoryState, subset), { concurrency: 1 })
        ),
      changeLog: {
        position: () =>
          Ref.get(state).pipe(Effect.map((memoryState) => `${epoch}:${memoryState.writeCommits}`)),
        changedSince: (_context, position) =>
          Ref.get(state).pipe(
            Effect.map((memoryState) => {
              const [issuedBy, at] = String.split(position, ":");
              const since = Number(at);
              return issuedBy === epoch && Number.isSafeInteger(since)
                ? Option.some(
                    HashSet.fromIterable(
                      HashMap.keys(
                        HashMap.filter(memoryState.writtenAt, (written) => written > since)
                      )
                    )
                  )
                : Option.none();
            })
          ),
      },
      getRows: (_context, collection, ids) =>
        Ref.get(state).pipe(
          Effect.map((memoryState) => {
            const collectionRows = memoryState.rows.get(collection);
            const result: Array<MemoryRow> = [];
            Array.forEach(ids, (id) => {
              const row = collectionRows?.get(id);
              if (row !== undefined) result.push(row);
            });
            return result;
          })
        ),
    });
  });

/** Layer providing the memory backend. */
export const layer = (handlers: Readonly<Record<string, BackendHandler>>): Layer.Layer<Backend> =>
  Layer.effect(Backend)(make(handlers));
