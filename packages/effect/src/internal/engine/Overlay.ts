/**
 * Overlay
 *
 * The optimistic overlay subsystem of the client engine: the materialized
 * view cache (confirmed rows + journal replay), the acknowledged-but-
 * unpulled tail, and the enhanced-form in-flight entries. All state is
 * guarded by a single semaphore; every operation here acquires the permit
 * itself, so callers cannot forget it. Compound operations that must hold
 * the lock across several steps go through {@link Overlay.withLock}, which
 * hands the callback a {@link OverlayLocked} context.
 *
 * Rebase is recomputation (ADR-0008): the materialized view is always
 * "confirmed rows with the unpulled tail, the in-flight forms, and the
 * pending journal replayed on top".
 *
 * This module is private.
 */

import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Eq from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { RowId } from "../../Collection.js";
import type { ClientStore } from "../../ClientStore.js";
import { StoreError, MutatorError } from "../../Errors.js";
import * as Ids from "../Ids.js";
import * as Json from "../Json.js";
import type { LocalWriter, MutatorRegistry } from "../../Mutator.js";
import * as PredicateModule from "../../Predicate.js";
import * as Problems from "../../Problems.js";
import type { Mutation, PatchOp, PushResponse } from "../../Protocol.js";
import * as Subset from "../../Subset.js";
import * as Telemetry from "../../Telemetry.js";
import type { LocalRow, ViewChange } from "../../ClientEngine.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The materialized overlay: per-collection maps of row id to local row. */
export type OverlayView = Map<string, Map<RowId, LocalRow>>;

/**
 * A row-level delta produced by a mutator's local handler: unlike a
 * `PatchOp`, it carries no server version — the row is optimistic, not yet
 * confirmed. Structurally interchangeable with `PatchOp`'s `Put`/`Del` for
 * `LiveView` folding, which never reads `version`.
 */
export type OverlayOp =
  | {
      readonly _tag: "Put";
      readonly collection: string;
      readonly id: RowId;
      readonly value: unknown;
    }
  | { readonly _tag: "Del"; readonly collection: string; readonly id: RowId };

/** A row of a collection. */
export interface RowRef {
  readonly collection: string;
  readonly id: RowId;
}

/**
 * One row a mutator's local handler wrote: the value it held before the
 * handler ran (none when it was absent) and the last value the handler put
 * (none when the handler's last write deleted it).
 */
export interface TrackedWrite {
  readonly collection: string;
  readonly id: RowId;
  readonly prior: Option.Option<unknown>;
  readonly written: Option.Option<unknown>;
}

/**
 * What a journaled mutation's local effects are applied onto: the warm
 * overlay cache, or the overlay journal from before the append to replay into
 * a cold one. Read under the overlay lock, so the journal is only read when
 * the cache is cold.
 */
export type OverlayBase =
  | { readonly _tag: "Warm"; readonly view: OverlayView }
  | { readonly _tag: "Cold"; readonly journalBefore: ReadonlyArray<Mutation> };

/** The global rebuild: `collections` undefined, so every observer re-materializes. */
export const REBUILD: ViewChange = { _tag: "Rebuild" };

/** A rebuild scoped to `collections`, or the global {@link REBUILD} when none. */
export const rebuildFor = (collections: Option.Option<ReadonlySet<string>>): ViewChange =>
  Option.match(collections, {
    onNone: () => REBUILD,
    onSome: (scoped): ViewChange => ({ _tag: "Rebuild", collections: scoped }),
  });

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// One key for a row of a collection, for maps over rows of several collections.
export const rowKey = (collection: string, id: RowId): string => JSON.stringify([collection, id]);

/** Narrows an op to the patch's `Clear`, the one variant that names no row. */
export const isClear = (
  op: PatchOp | OverlayOp
): op is Extract<PatchOp, { readonly _tag: "Clear" }> => P.isTagged(op, "Clear");

/** A row's value in a view's collection map before a write, none when absent. */
const priorValue = (rows: ReadonlyMap<RowId, LocalRow>, id: RowId): Option.Option<unknown> =>
  Option.map(Option.fromUndefinedOr(rows.get(id)), (row) => row.value);

// Time an effect and record its wall-clock duration (ms) as the rebase
// histogram — wraps the actual overlay replay (cache misses only).
const timedRebase = Effect.fnUntraced(function* <A, E>(
  effect: Effect.Effect<A, E>
): Effect.fn.Return<A, E> {
  const start = yield* Clock.currentTimeMillis;
  const result = yield* effect;
  const elapsed = (yield* Clock.currentTimeMillis) - start;
  yield* Metric.update(Telemetry.rebaseDurationMs, elapsed);
  return result;
});

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/**
 * The collaborators the overlay subsystem needs from the rest of the engine.
 * Callbacks cross subsystem boundaries; state refs are shared so the overlay
 * reads the same values the engine writes.
 */
export interface OverlayDeps {
  readonly store: ClientStore;
  readonly mutators: MutatorRegistry;
  readonly checkReplayable: boolean;
  /** Active subscriptions, for uncovered-write reporting. */
  readonly subscriptions: Ref.Ref<ReadonlyArray<Subset.Subset>>;
  /** Named subscriptions, for uncovered-write reporting. */
  readonly namedSubs: Ref.Ref<
    ReadonlyArray<{ readonly name: string; readonly argsEncoded: unknown; readonly key: string }>
  >;
  /**
   * Resolve a named subscription to its local subset. Lazy: the engine
   * defines this after the overlay is constructed.
   */
  readonly resolveNamedSubset: () => (entry: {
    readonly name: string;
    readonly argsEncoded: unknown;
  }) => Effect.Effect<Option.Option<Subset.Subset>>;
  /** Sample the journal-depth gauge after a journal change. */
  readonly sampleJournalDepth: Effect.Effect<void>;
  /**
   * Settle this client's own entries a watermark covers as applied. Lazy:
   * the engine defines this after the overlay is constructed.
   */
  readonly settleOwnApplied: () => (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<void>;
  /** Whether a `lastMutationIds` watermark covers a mutation. */
  readonly isCoveredBy: (
    lastMutationIds: Readonly<Record<string, number>>,
    mutation: Mutation
  ) => boolean;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** The mutable state the overlay subsystem owns. */
export interface OverlayState {
  /** The cached materialized overlay; `none` means cold. */
  readonly cache: Ref.Ref<Option.Option<OverlayView>>;
  /** Guards every piece of overlay state below. */
  readonly lock: Semaphore.Semaphore;
  /**
   * The rows each materialized overlay's replay wrote (`rowKey`s), keyed by
   * the overlay's map: every row whose effective value can differ from its
   * confirmed one.
   */
  readonly writes: WeakMap<OverlayView, Map<string, RowRef>>;
  /** The acknowledged-but-unpulled tail (in-memory copy of the store's). */
  readonly unpulled: Ref.Ref<ReadonlyArray<Mutation>>;
  /** Set while the in-memory tail copy may differ from the store's. */
  readonly unpulledStale: Ref.Ref<boolean>;
  /** Enhanced form submissions awaiting their action's receipt. */
  readonly formsInFlight: Ref.Ref<ReadonlyArray<Mutation>>;
}

// ---------------------------------------------------------------------------
// Locked context (only available inside `withLock`)
// ---------------------------------------------------------------------------

/**
 * The overlay operations that require the caller to already hold the lock.
 * Obtained exclusively through {@link Overlay.withLock}, so the permit cannot
 * be forgotten.
 */
export interface OverlayLocked {
  readonly state: OverlayState;
  /** The overlay journal (tail + forms + pending). Caller holds the lock. */
  readonly journalLocked: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /** The unpulled tail, re-read from the store when stale. Caller holds the lock. */
  readonly tailLocked: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /** Apply a mutation's local effects to the cached overlay. Caller holds the lock. */
  readonly applyMutationLocked: (
    mutator: string,
    encodedArgs: unknown,
    decodedArgs: unknown,
    base: OverlayBase
  ) => Effect.Effect<ViewChange, StoreError | MutatorError>;
  /** Release the tail entries a pull's watermark covers. Caller holds the lock. */
  readonly acknowledgeLocked: (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<void, StoreError>;
  /** Roll forward a pull whose section failed after its release record. Caller holds the lock. */
  readonly rollForwardLocked: (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<void>;
  /** Handle a store write that failed part-way through the tail. Caller holds the lock. */
  readonly settleFailedTail: Effect.Effect<void>;
  /** Drop the cache directly (no lock re-acquisition). Caller holds the lock. */
  readonly dropCache: Effect.Effect<void>;
  /** The rows a materialized overlay wrote. */
  readonly writesOf: (view: OverlayView) => Map<string, RowRef>;
}

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

/** The overlay subsystem. */
export interface Overlay {
  readonly state: OverlayState;

  /** The materialized overlay (confirmed rows + journal replay), cached. */
  readonly materialize: Effect.Effect<OverlayView, StoreError | MutatorError>;

  /** The overlay journal: unpulled tail, then in-flight forms, then pending. */
  readonly journal: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;

  /** The acknowledged-but-unpulled tail. */
  readonly tail: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;

  /** All local rows of a collection (confirmed + overlay) as an id-keyed map. */
  readonly collectionRows: (
    collection: string
  ) => Effect.Effect<Map<RowId, LocalRow>, StoreError | MutatorError>;

  /** All local rows of a collection as an array. */
  readonly collectionRowsArray: (
    collection: string
  ) => Effect.Effect<ReadonlyArray<LocalRow>, StoreError | MutatorError>;

  /** Invalidate the cached overlay. */
  readonly invalidate: Effect.Effect<void>;

  /** The rows a materialized overlay's replay wrote. */
  readonly writesOf: (view: OverlayView) => Map<string, RowRef>;

  /**
   * Apply a journaled mutation's local effects onto the cached overlay,
   * returning the change to publish. Acquires the lock.
   */
  readonly applyMutation: (
    mutator: string,
    encodedArgs: unknown,
    decodedArgs: unknown
  ) => Effect.Effect<ViewChange, StoreError | MutatorError>;

  /**
   * Push ack: park the applied entries at the end of the unpulled tail and
   * trim them from the journal. Returns the rejected entries. Acquires the lock.
   */
  readonly acknowledgePushed: (
    response: PushResponse
  ) => Effect.Effect<ReadonlyArray<Mutation>, StoreError>;

  /** Add an enhanced-form entry to the in-flight list and apply its effects. */
  readonly addForm: (
    entry: Mutation,
    mutator: string,
    encodedArgs: unknown,
    decodedArgs: unknown
  ) => Effect.Effect<ViewChange, StoreError | MutatorError>;

  /** Remove an enhanced-form entry, optionally parking it on the tail. */
  readonly removeForm: (entry: Mutation, park: boolean) => Effect.Effect<void, StoreError>;

  /** Reload the unpulled tail's in-memory copy from the store. */
  readonly reloadTail: Effect.Effect<void>;

  /** Clear the unpulled tail and the in-flight forms (identity reset). */
  readonly clearTail: Effect.Effect<void, StoreError>;

  /** Drop every confirmed row and invalidate the overlay. */
  readonly clearConfirmedRows: Effect.Effect<void, StoreError>;

  /** The union of collections a batch of journaled mutations touches. */
  readonly collectionsTouchedByMutations: (
    mutations: ReadonlyArray<Mutation>
  ) => Effect.Effect<Option.Option<ReadonlySet<string>>>;

  /** The rebase of a pull as a patch, or `none` for a rebuild. */
  readonly rebasedPatch: (
    patch: ReadonlyArray<PatchOp>,
    before: ReadonlyMap<string, RowRef>
  ) => Effect.Effect<Option.Option<ViewChange>>;

  /**
   * Run `f` while holding the overlay lock, with access to the locked
   * operations. For compound operations that must be atomic with respect to
   * the overlay state.
   */
  readonly withLock: <A, E, R>(
    f: (locked: OverlayLocked) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>;

  // --- Locked variants: the caller MUST hold `state.lock` ---
  // Exposed for the engine's compound operations that hold the permit across
  // several steps. Prefer the lock-acquiring variants above where possible.

  /** The overlay journal. Caller must hold `state.lock`. */
  readonly journalLocked: () => Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /** The unpulled tail. Caller must hold `state.lock`. */
  readonly tailLocked: () => Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /** Apply a mutation's effects to the cached overlay. Caller must hold `state.lock`. */
  readonly applyMutationLocked: (
    mutator: string,
    encodedArgs: unknown,
    decodedArgs: unknown,
    base: OverlayBase
  ) => Effect.Effect<ViewChange, StoreError | MutatorError>;
  /** Release the tail entries a pull's watermark covers. Caller must hold `state.lock`. */
  readonly acknowledgeLocked: (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<void, StoreError>;
  /** Roll forward a failed pull release. Caller must hold `state.lock`. */
  readonly rollForwardLocked: (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<void>;
  /** Handle a failed tail write. Caller must hold `state.lock`. */
  readonly settleFailedTail: Effect.Effect<void>;
}

// ---------------------------------------------------------------------------
// Constructor
// ---------------------------------------------------------------------------

/** Build the overlay subsystem over the given dependencies. */
export const make = (deps: OverlayDeps): Effect.Effect<Overlay, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { store, mutators } = deps;

    // --- State ---

    const cache = yield* Ref.make(Option.none<OverlayView>());
    const lock = yield* Semaphore.make(1);
    const writes = new WeakMap<OverlayView, Map<string, RowRef>>();

    // The acknowledged-but-unpulled tail (ADR-0008). Seeded from the store at
    // boot, written through under the same lock as every change, and reloaded
    // after hydration. Written only under `lock`, so the tail and the journal
    // read together form one snapshot.
    const bootTail = yield* store.unpulled.pipe(
      Effect.map((entries) => ({ entries, stale: false })),
      Effect.catch((error) =>
        Effect.logWarning(
          "ClientEngine: could not read the unpulled tail at boot; the copy is re-read from the store before its next use",
          { error }
        ).pipe(
          Effect.as<{ readonly entries: ReadonlyArray<Mutation>; readonly stale: boolean }>({
            entries: [],
            stale: true,
          })
        )
      )
    );
    const unpulled = yield* Ref.make<ReadonlyArray<Mutation>>(bootTail.entries);
    const unpulledStale = yield* Ref.make(bootTail.stale);
    const formsInFlight = yield* Ref.make<ReadonlyArray<Mutation>>([]);

    const state: OverlayState = {
      cache,
      lock,
      writes,
      unpulled,
      unpulledStale,
      formsInFlight,
    };

    // Dedup sets for problem reporting.
    const uncoveredReported = MutableHashSet.empty<string>();
    const notReplayable = MutableHashSet.empty<string>();

    // --- Pure helpers over a passed-in view ---

    const writesOf = (view: OverlayView): Map<string, RowRef> => {
      const existing = writes.get(view);
      if (existing !== undefined) return existing;
      const created = new Map<string, RowRef>();
      writes.set(view, created);
      return created;
    };

    const ensureCollectionMap = Effect.fnUntraced(function* (
      view: OverlayView,
      collection: string
    ): Effect.fn.Return<Map<RowId, LocalRow>, StoreError> {
      const existing = view.get(collection);
      if (existing !== undefined) return existing;
      const created = new Map<RowId, LocalRow>(
        Arr.map(
          yield* store.listRows(collection),
          (row) => [row.id, { id: row.id, value: row.value }] as const
        )
      );
      view.set(collection, created);
      return created;
    });

    const viewWriter = (
      view: OverlayView,
      onPut?: (
        collection: string,
        id: RowId,
        value: unknown,
        prior: Option.Option<unknown>
      ) => void,
      onDel?: (collection: string, id: RowId, prior: Option.Option<unknown>) => void
    ): LocalWriter => ({
      put: (collection, raw, value) =>
        ensureCollectionMap(view, collection).pipe(
          Effect.map((rows) => {
            const id = Ids.rowId(raw);
            const prior = priorValue(rows, id);
            rows.set(id, { id, value });
            writesOf(view).set(rowKey(collection, id), { collection, id });
            onPut?.(collection, id, value, prior);
          })
        ),
      del: (collection, raw) =>
        ensureCollectionMap(view, collection).pipe(
          Effect.map((rows) => {
            const id = Ids.rowId(raw);
            const prior = priorValue(rows, id);
            rows.delete(id);
            writesOf(view).set(rowKey(collection, id), { collection, id });
            onDel?.(collection, id, prior);
          })
        ),
      get: (collection, raw) =>
        ensureCollectionMap(view, collection).pipe(
          Effect.map((rows) => rows.get(Ids.rowId(raw))?.value)
        ),
    });

    const replayMutations = Effect.fnUntraced(function* (
      view: OverlayView,
      mutations: ReadonlyArray<Mutation>
    ): Effect.fn.Return<void, StoreError | MutatorError> {
      const writer = viewWriter(view);
      yield* Effect.forEach(
        mutations,
        (mutation) =>
          Effect.gen(function* () {
            const definition = mutators.mutators.get(mutation.mutator);
            const handler = mutators.handlers.get(mutation.mutator);
            if (definition === undefined || handler === undefined) {
              return yield* new MutatorError({
                message: `Unknown mutator: ${mutation.mutator}`,
                mutator: mutation.mutator,
              });
            }
            const args = yield* Schema.decodeUnknownEffect(definition.args)(mutation.args).pipe(
              Effect.mapError(
                (cause) =>
                  new MutatorError({
                    message: `Invalid journaled args for mutator "${mutation.mutator}"`,
                    mutator: mutation.mutator,
                    cause,
                  })
              )
            );
            return yield* handler(args, writer);
          }),
        { concurrency: 1, discard: true }
      );
      return undefined;
    });

    const trackedWriter = (
      view: OverlayView,
      ops: Array<PatchOp | OverlayOp>,
      tracked: MutableHashMap.MutableHashMap<string, TrackedWrite>
    ): LocalWriter => {
      const track = (
        collection: string,
        id: RowId,
        prior: Option.Option<unknown>,
        written: Option.Option<unknown>
      ) => {
        const key = rowKey(collection, id);
        const first = Option.getOrElse(MutableHashMap.get(tracked, key), () => ({
          collection,
          id,
          prior,
          written,
        }));
        MutableHashMap.set(tracked, key, { ...first, written });
      };
      return viewWriter(
        view,
        (collection, id, value, prior) => {
          ops.push({ _tag: "Put", collection, id, value });
          track(collection, id, prior, Option.some(value));
        },
        (collection, id, prior) => {
          ops.push({ _tag: "Del", collection, id });
          track(collection, id, prior, Option.none());
        }
      );
    };

    const recordingWriter = (view: OverlayView, ops: Array<OverlayOp>): LocalWriter => {
      const written = MutableHashMap.empty<string, Option.Option<unknown>>();
      const record = (collection: string, id: RowId, value: Option.Option<unknown>) =>
        void MutableHashMap.set(written, rowKey(collection, id), value);
      return {
        put: (collection, raw, value) =>
          Effect.sync(() => {
            const id = Ids.rowId(raw);
            record(collection, id, Option.some(value));
            ops.push({ _tag: "Put", collection, id, value });
          }),
        del: (collection, raw) =>
          Effect.sync(() => {
            const id = Ids.rowId(raw);
            record(collection, id, Option.none());
            ops.push({ _tag: "Del", collection, id });
          }),
        get: (collection, raw) => {
          const id = Ids.rowId(raw);
          return Option.match(MutableHashMap.get(written, rowKey(collection, id)), {
            onSome: (shadow) => Effect.succeed(Option.getOrUndefined(shadow)),
            onNone: () =>
              ensureCollectionMap(view, collection).pipe(Effect.map((rows) => rows.get(id)?.value)),
          });
        },
      };
    };

    // --- Locked operations (caller holds the permit) ---

    const tailLocked = Effect.fnUntraced(function* (): Effect.fn.Return<
      ReadonlyArray<Mutation>,
      StoreError
    > {
      if (yield* Ref.get(unpulledStale)) {
        yield* Ref.set(unpulled, yield* store.unpulled);
        yield* Ref.set(unpulledStale, false);
        yield* Ref.set(cache, Option.none());
      }
      return yield* Ref.get(unpulled);
    });

    const journalLocked = Effect.fnUntraced(function* (): Effect.fn.Return<
      ReadonlyArray<Mutation>,
      StoreError
    > {
      const tail = yield* tailLocked();
      const forms = yield* Ref.get(formsInFlight);
      return [...tail, ...forms, ...(yield* store.pendingMutations)];
    });

    const computeOverlay = Effect.fnUntraced(function* (): Effect.fn.Return<
      OverlayView,
      StoreError | MutatorError
    > {
      const view = new Map<string, Map<RowId, LocalRow>>();
      yield* replayMutations(view, yield* journalLocked());
      return view;
    });

    const collectionsTouchedBy = Effect.fnUntraced(
      function* (mutator: string, decodedArgs: unknown) {
        const handler = mutators.handlers.get(mutator);
        if (handler === undefined) return Option.none();
        const touched = new Set<string>();
        const record = (collection: string) =>
          Effect.sync(() => {
            touched.add(collection);
          });
        const writer: LocalWriter = {
          put: (collection) => record(collection),
          del: (collection) => record(collection),
          get: () => Effect.undefined,
        };
        yield* handler(decodedArgs, writer);
        return Option.some<ReadonlySet<string>>(touched);
      },
      Effect.catchTag(["MutatorError", "StoreError"], () => Effect.succeedNone)
    );

    const collectionsTouchedByMutations = Effect.fnUntraced(function* (
      mutations: ReadonlyArray<Mutation>
    ): Effect.fn.Return<Option.Option<ReadonlySet<string>>> {
      const union = new Set<string>();
      for (const mutation of mutations) {
        const definition = mutators.mutators.get(mutation.mutator);
        if (definition === undefined) return Option.none();
        const decoded = yield* Schema.decodeUnknownEffect(definition.args)(mutation.args).pipe(
          Effect.catchTag("SchemaError", () => Effect.undefined)
        );
        const touched = yield* collectionsTouchedBy(mutation.mutator, decoded);
        if (Option.isNone(touched)) return Option.none();
        for (const collection of touched.value) union.add(collection);
      }
      return Option.some<ReadonlySet<string>>(union);
    });

    const reportNotReplayable = (mutator: string, kind: Problems.HandlerNotReplayable["kind"]) =>
      Effect.suspend(() => {
        const key = `${kind}:${mutator}`;
        if (MutableHashSet.has(notReplayable, key)) return Effect.void;
        MutableHashSet.add(notReplayable, key);
        return Problems.report(new Problems.HandlerNotReplayable({ mutator, kind }));
      });

    const checkReplayable = Effect.fnUntraced(function* (
      mutator: string,
      encodedArgs: unknown,
      decodedArgs: unknown,
      rehearsed: Exit.Exit<void, unknown>,
      recorded: ReadonlyArray<OverlayOp>,
      ran: Exit.Exit<void, unknown>,
      ops: ReadonlyArray<PatchOp | OverlayOp>
    ) {
      const definition = mutators.mutators.get(mutator);
      if (definition !== undefined) {
        const after = yield* Effect.exit(Schema.encodeUnknownEffect(definition.args)(decodedArgs));
        if (Exit.isFailure(after) || !Eq.equals(after.value, encodedArgs)) {
          yield* reportNotReplayable(mutator, "MutatedArgs");
        }
      }
      if (Exit.isSuccess(rehearsed) && Exit.isSuccess(ran) && !Eq.equals(recorded, ops)) {
        yield* reportNotReplayable(mutator, "DifferentWrites");
      }
    });

    const isWriteCovered = (subsets: ReadonlyArray<Subset.Subset>, write: TrackedWrite): boolean =>
      subsets.some(
        (subset) =>
          subset.collection === write.collection &&
          (Option.exists(write.written, (row) => PredicateModule.test(subset.where, row)) ||
            Option.exists(write.prior, (row) => PredicateModule.test(subset.where, row)))
      );

    const reportUncoveredWrites = Effect.fnUntraced(function* (
      mutator: string,
      tracked: MutableHashMap.MutableHashMap<string, TrackedWrite>
    ) {
      const pairKey = (write: TrackedWrite) => Json.stringify([mutator, write.collection]);
      const candidates = Arr.filter(
        Arr.fromIterable(MutableHashMap.values(tracked)),
        (write) =>
          Option.isSome(write.written) && !MutableHashSet.has(uncoveredReported, pairKey(write))
      );
      if (Arr.isReadonlyArrayEmpty(candidates)) return;
      const raw = yield* Ref.get(deps.subscriptions);
      const named = yield* Effect.forEach(
        yield* Ref.get(deps.namedSubs),
        deps.resolveNamedSubset(),
        { concurrency: 1 }
      );
      if (named.some(Option.isNone)) return;
      const subsets = [...raw, ...Arr.getSomes(named)];
      const uncovered = Arr.dedupeWith(
        Arr.filter(candidates, (write) => !isWriteCovered(subsets, write)),
        (a: TrackedWrite, b: TrackedWrite) => a.collection === b.collection
      );
      yield* Effect.forEach(
        uncovered,
        (write) => {
          MutableHashSet.add(uncoveredReported, pairKey(write));
          return Problems.report(
            new Problems.UncoveredWrite({ mutator, collection: write.collection, id: write.id })
          );
        },
        { concurrency: 1, discard: true }
      );
    });

    const applyMutationLocked = Effect.fnUntraced(function* (
      mutator: string,
      encodedArgs: unknown,
      decodedArgs: unknown,
      base: OverlayBase
    ): Effect.fn.Return<ViewChange, StoreError | MutatorError> {
      const handler = mutators.handlers.get(mutator);
      if (handler === undefined) {
        yield* Ref.set(cache, Option.none());
        return REBUILD;
      }
      let view: OverlayView;
      if (P.isTagged(base, "Warm")) {
        view = base.view;
      } else {
        const journalBefore = base.journalBefore;
        const filled = yield* Effect.exit(
          timedRebase(
            Effect.gen(function* () {
              const fresh = new Map<string, Map<RowId, LocalRow>>();
              yield* replayMutations(fresh, journalBefore);
              return fresh;
            })
          )
        );
        if (Exit.isFailure(filled)) {
          yield* Ref.set(cache, Option.none());
          return REBUILD;
        }
        view = filled.value;
      }
      const recorded: Array<OverlayOp> = [];
      const rehearsed = deps.checkReplayable
        ? yield* Effect.exit(handler(decodedArgs, recordingWriter(view, recorded)))
        : Exit.void;
      const ops: Array<PatchOp | OverlayOp> = [];
      const tracked = MutableHashMap.empty<string, TrackedWrite>();
      const ran = yield* Effect.exit(handler(decodedArgs, trackedWriter(view, ops, tracked)));
      if (deps.checkReplayable) {
        yield* checkReplayable(mutator, encodedArgs, decodedArgs, rehearsed, recorded, ran, ops);
      }
      if (Exit.isFailure(ran)) {
        yield* Ref.set(cache, Option.none());
        const touched = yield* collectionsTouchedBy(mutator, decodedArgs);
        return rebuildFor(touched);
      }
      yield* Ref.set(cache, Option.some(view));
      yield* reportUncoveredWrites(mutator, tracked);
      return { _tag: "Patch", ops };
    });

    const acknowledgeLocked = Effect.fnUntraced(function* (
      lastMutationIds: Readonly<Record<string, number>>
    ): Effect.fn.Return<void, StoreError> {
      yield* Effect.forEach(
        R.toEntries(lastMutationIds),
        ([clientId, upTo]) => store.acknowledge(clientId, upTo),
        { concurrency: 1, discard: true }
      );
      yield* deps.settleOwnApplied()(lastMutationIds);
      yield* store.releaseUnpulled(lastMutationIds);
      yield* Ref.update(unpulled, (tail) =>
        tail.filter((m) => !deps.isCoveredBy(lastMutationIds, m))
      );
      yield* Ref.set(cache, Option.none());
      yield* deps.sampleJournalDepth;
    });

    const settleFailedTail: Effect.Effect<void> = Ref.set(unpulledStale, true).pipe(
      Effect.andThen(Ref.set(cache, Option.none())),
      Effect.andThen(store.finishRelease.pipe(Effect.ignore))
    );

    const rollForwardLocked = (
      lastMutationIds: Readonly<Record<string, number>>
    ): Effect.Effect<void> =>
      Ref.set(unpulledStale, true).pipe(
        Effect.andThen(Ref.set(cache, Option.none())),
        Effect.andThen(store.finishRelease),
        Effect.andThen(deps.settleOwnApplied()(lastMutationIds)),
        Effect.catch((error) =>
          Effect.logError(
            "ClientEngine: a pull release could not be finished; the store finishes it on its next write or pull, and seals itself only after a failure past its record read",
            { error }
          )
        )
      );

    // --- The locked context handed to `withLock` callbacks ---

    const locked: OverlayLocked = {
      state,
      journalLocked: journalLocked(),
      tailLocked: tailLocked(),
      applyMutationLocked,
      acknowledgeLocked,
      rollForwardLocked,
      settleFailedTail,
      dropCache: Ref.set(cache, Option.none()),
      writesOf,
    };

    // --- Public operations (each acquires the permit) ---

    const withLock = <A, E, R>(
      f: (locked: OverlayLocked) => Effect.Effect<A, E, R>
    ): Effect.Effect<A, E, R> => Semaphore.withPermit(lock, f(locked));

    const materialize: Effect.Effect<OverlayView, StoreError | MutatorError> = Semaphore.withPermit(
      lock,
      Ref.get(cache).pipe(
        Effect.flatMap(
          Option.match({
            onSome: Effect.succeed,
            onNone: () =>
              timedRebase(computeOverlay()).pipe(
                Effect.tap((view) => Ref.set(cache, Option.some(view)))
              ),
          })
        )
      )
    );

    const journal: Effect.Effect<ReadonlyArray<Mutation>, StoreError> = Semaphore.withPermit(
      lock,
      journalLocked()
    );

    const tail: Effect.Effect<ReadonlyArray<Mutation>, StoreError> = Semaphore.withPermit(
      lock,
      tailLocked()
    );

    const collectionRows = (collection: string) =>
      materialize.pipe(Effect.flatMap((view) => ensureCollectionMap(view, collection)));

    const collectionRowsArray = (collection: string) =>
      collectionRows(collection).pipe(Effect.map((rows) => [...rows.values()]));

    const invalidate: Effect.Effect<void> = Semaphore.withPermit(
      lock,
      Ref.set(cache, Option.none())
    );

    const applyMutation = (
      mutator: string,
      encodedArgs: unknown,
      decodedArgs: unknown
    ): Effect.Effect<ViewChange, StoreError | MutatorError> =>
      Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          const cachedBefore = yield* Ref.get(cache);
          const base: OverlayBase = Option.isNone(cachedBefore)
            ? { _tag: "Cold", journalBefore: yield* journalLocked() }
            : { _tag: "Warm", view: cachedBefore.value };
          return yield* applyMutationLocked(mutator, encodedArgs, decodedArgs, base);
        })
      );

    const acknowledgePushed = (
      response: PushResponse
    ): Effect.Effect<ReadonlyArray<Mutation>, StoreError> =>
      Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          const rejectedKeys = new Set(
            (response.rejected ?? []).map((entry) => `${entry.clientId}\u0000${entry.mutationId}`)
          );
          const isRejected = (m: Mutation) =>
            rejectedKeys.has(`${m.clientId}\u0000${m.mutationId}`);
          const covered = (yield* store.pendingMutations).filter((m) =>
            deps.isCoveredBy(response.lastMutationIds, m)
          );
          const applied = covered.filter((m) => !isRejected(m));
          const held = yield* tailLocked();
          if (store.commitAcknowledgement !== undefined) {
            yield* store
              .commitAcknowledgement(applied, response.lastMutationIds)
              .pipe(Effect.onError(() => settleFailedTail));
          } else {
            yield* store.parkUnpulled(applied);
            yield* Effect.forEach(
              R.toEntries(response.lastMutationIds),
              ([clientId, upTo]) => store.acknowledge(clientId, upTo),
              { concurrency: 1, discard: true }
            ).pipe(Effect.onError(() => settleFailedTail));
          }
          yield* Ref.set(unpulled, [...held, ...applied]);
          yield* Ref.set(cache, Option.none());
          return covered.filter(isRejected);
        })
      );

    const addForm = (
      entry: Mutation,
      mutator: string,
      encodedArgs: unknown,
      decodedArgs: unknown
    ): Effect.Effect<ViewChange, StoreError | MutatorError> =>
      Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          const cachedBefore = yield* Ref.get(cache);
          const base: OverlayBase = Option.isNone(cachedBefore)
            ? { _tag: "Cold", journalBefore: yield* journalLocked() }
            : { _tag: "Warm", view: cachedBefore.value };
          yield* Ref.update(formsInFlight, (forms) => [...forms, entry]);
          return yield* applyMutationLocked(mutator, encodedArgs, decodedArgs, base);
        })
      );

    const removeForm = (entry: Mutation, park: boolean): Effect.Effect<void, StoreError> =>
      Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          yield* Ref.update(formsInFlight, (forms) => forms.filter((m) => m !== entry));
          if (park) {
            const held = yield* tailLocked();
            yield* store.parkUnpulled([entry]);
            yield* Ref.set(unpulled, [...held, entry]);
          }
        }).pipe(Effect.ensuring(Ref.set(cache, Option.none())))
      );

    const reloadTail: Effect.Effect<void> = Semaphore.withPermit(
      lock,
      store.unpulled.pipe(
        Effect.flatMap((entries) =>
          Ref.set(unpulled, entries).pipe(Effect.andThen(Ref.set(unpulledStale, false)))
        ),
        Effect.catch((error) =>
          Ref.set(unpulledStale, true).pipe(
            Effect.andThen(
              Effect.logWarning(
                "ClientEngine: could not reload the unpulled tail from the store; re-reading it before its next use",
                { error }
              )
            )
          )
        )
      )
    );

    const clearTail: Effect.Effect<void, StoreError> = Semaphore.withPermit(
      lock,
      store.clearUnpulled.pipe(
        Effect.andThen(Ref.set(unpulled, [])),
        Effect.andThen(Ref.set(formsInFlight, []))
      )
    );

    const clearConfirmedRows: Effect.Effect<void, StoreError> = Semaphore.withPermit(
      lock,
      store.clearRows
    ).pipe(Effect.andThen(Ref.set(cache, Option.none())));

    const rebasedPatch = Effect.fnUntraced(
      function* (
        patch: ReadonlyArray<PatchOp>,
        before: ReadonlyMap<string, RowRef>
      ): Effect.fn.Return<Option.Option<ViewChange>, StoreError | MutatorError> {
        const view = yield* materialize;
        const rows = new Map(before);
        Arr.forEach(patch, (op) => {
          if (!isClear(op)) rows.set(rowKey(op.collection, op.id), op);
        });
        for (const [key, row] of writesOf(view)) rows.set(key, row);
        const ops = yield* Effect.forEach(
          rows.values(),
          ({ collection, id }) =>
            Effect.gen(function* () {
              const overlaid = view.get(collection);
              const value =
                overlaid === undefined
                  ? Option.map(
                      Option.fromUndefinedOr(yield* store.getRow(collection, id)),
                      (row) => row.value
                    )
                  : Option.map(Option.fromUndefinedOr(overlaid.get(id)), (row) => row.value);
              return Option.match(value, {
                onNone: (): OverlayOp => ({ _tag: "Del", collection, id }),
                onSome: (current): OverlayOp => ({ _tag: "Put", collection, id, value: current }),
              });
            }),
          { concurrency: 1 }
        );
        return Option.some<ViewChange>({ _tag: "Patch", ops });
      },
      Effect.catchTag(["MutatorError", "StoreError"], () => Effect.succeedNone)
    );

    return {
      state,
      materialize,
      journal,
      tail,
      collectionRows,
      collectionRowsArray,
      invalidate,
      writesOf,
      applyMutation,
      acknowledgePushed,
      addForm,
      removeForm,
      reloadTail,
      clearTail,
      clearConfirmedRows,
      collectionsTouchedByMutations,
      rebasedPatch,
      withLock,
      journalLocked,
      tailLocked,
      applyMutationLocked,
      acknowledgeLocked,
      rollForwardLocked,
      settleFailedTail,
    };
  });
