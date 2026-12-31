/**
 * Indexes
 *
 * The secondary-index subsystem of the client engine: the declared-plus-
 * auto-discovered field set per collection (`indexFields`), the built
 * `CollectionIndex`es and the counters that guard installing one
 * (`indexState`), and the build / invalidate / retry discipline that keeps
 * them current against confirmed-row writes.
 *
 * Indexed evaluation is sound only while a collection's confirmed rows
 * equal its materialized view, so `indexForCollection` falls back to a full
 * scan while a pending mutation could have shifted the collection (the
 * indexes track confirmed rows only).
 *
 * This module is private.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Index from "../../CollectionIndex.js";
import type { ClientStore } from "../../ClientStore.js";
import { StoreError } from "../../Errors.js";
import type { Mutation, PatchOp } from "../../Protocol.js";
import * as PredicateModule from "../../Predicate.js";
import * as Subset from "../../Subset.js";
import { isClear } from "./Overlay.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The built secondary indexes and the counters that guard installing one. Immutable:
 * every change makes a new value, so a build can compare the value it started from against the
 * current one inside a single `Ref.modify`.
 */
interface IndexState {
  /** The built index per collection; absent means not built yet (or nothing to index). */
  readonly built: ReadonlyMap<string, Index.CollectionIndex>;
  /**
   * Per collection, bumped by every confirmed-row write to it (built or not) and by a field-set
   * change, which makes any index built against the old set stale.
   */
  readonly generations: ReadonlyMap<string, number>;
  /** Bumped by a `Clear`, which touches every collection. */
  readonly clears: number;
}

/**
 * Whether no confirmed-row write or field-set change touching `collection` happened between two
 * states, so an index built from rows read in `from` is still current in `to`.
 */
const indexUnchangedFor = (collection: string, from: IndexState, to: IndexState): boolean =>
  from.clears === to.clears &&
  (from.generations.get(collection) ?? 0) === (to.generations.get(collection) ?? 0);

/** Attempts an index build gets when confirmed-row writes keep racing it; then it full-scans. */
const MAX_INDEX_BUILD_ATTEMPTS = 3;

// The fields a subset's `where` could narrow via an index: the top-level
// (or top-level-`And`) `Compare`/`In` conjuncts' fields. Used only to
// decide what `autoIndex` should index — never changes evaluation.
const indexableFieldsOf = (where: PredicateModule.Predicate): ReadonlyArray<string> => {
  const conjuncts = Predicate.isTagged(where, "And") ? where.predicates : [where];
  return Array.flatMap(conjuncts, (conjunct) =>
    // Mirrors `CollectionIndex.conjunctIds`: `IS NOT NULL` never narrows.
    Predicate.isTagged(conjunct, "Compare") ||
    Predicate.isTagged(conjunct, "In") ||
    (Predicate.isTagged(conjunct, "IsNull") && conjunct.negated !== true)
      ? [conjunct.field]
      : []
  );
};

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

/** What the indexes subsystem needs from the engine and the overlay. */
export interface IndexesDeps {
  readonly store: ClientStore;
  /** Declared secondary-index fields per collection (`ClientEngineOptions.indexes`). */
  readonly indexes: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Auto-discover indexable fields from registered subsets' predicates. */
  readonly autoIndex: boolean;
  /** The overlay journal, for the pending-mutation soundness check. */
  readonly journal: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /** The collections a batch of journaled mutations writes (none means the set is unknown). */
  readonly collectionsTouchedByMutations: (
    mutations: ReadonlyArray<Mutation>
  ) => Effect.Effect<Option.Option<ReadonlySet<string>>, StoreError>;
}

// ---------------------------------------------------------------------------
// Constructor
// ---------------------------------------------------------------------------

export const make = Effect.fnUntraced(function* (deps: IndexesDeps) {
  const { store } = deps;

  // Secondary field-value indexes over confirmed rows.
  // `indexFields` is the declared-plus-auto-discovered field set per
  // collection; `indexState` holds the actual `Index.CollectionIndex`es,
  // built lazily from the store and kept current by the engine's
  // confirmed-row writers. An absent `built` entry means "not built yet" (or the
  // collection has no indexed fields) — the next access rebuilds it.
  // `generations` guard that rebuild against writes racing it.
  const indexFields = yield* Ref.make(
    HashMap.fromIterable(
      Record.toEntries(deps.indexes).map(
        ([collection, fields]) => [collection, HashSet.fromIterable(fields)] as const
      )
    )
  );
  const indexState = yield* Ref.make<IndexState>({
    built: new Map(),
    generations: new Map(),
    clears: 0,
  });

  // Record a subset's indexable fields when `autoIndex` is on, widening
  // that collection's declared field set and invalidating its built index
  // so the next access rebuilds with the new field. No-op otherwise.
  const noteAutoIndexFields = (subset: Subset.Subset): Effect.Effect<void> => {
    if (!deps.autoIndex) return Effect.void;
    const discovered = indexableFieldsOf(subset.where);
    if (Array.isReadonlyArrayEmpty(discovered)) return Effect.void;
    return Ref.modify(indexFields, (map) => {
      const current = Option.getOrElse(HashMap.get(map, subset.collection), () =>
        HashSet.empty<string>()
      );
      const grown = HashSet.union(current, HashSet.fromIterable(discovered));
      if (HashSet.size(grown) === HashSet.size(current)) return [false, map] as const;
      return [true, HashMap.set(map, subset.collection, grown)] as const;
    }).pipe(
      Effect.flatMap((grew) =>
        grew
          ? Ref.update(indexState, (state) => {
              const built = new Map(state.built);
              built.delete(subset.collection); // force a rebuild with the widened field set
              // An in-flight build over the old field set must not install.
              const generations = new Map(state.generations);
              generations.set(subset.collection, (generations.get(subset.collection) ?? 0) + 1);
              return { built, generations, clears: state.clears };
            })
          : Effect.void
      )
    );
  };

  // (Re)build a collection's index from confirmed store rows if it isn't
  // already built for its current declared field set. `undefined` means
  // the collection has no indexed fields, or the build kept losing a race
  // to a write — the caller's cue to full-scan.
  //
  // The build reads rows, yields, then installs, and a write can land in
  // that window: `update` skips a collection with no built index, so
  // the write would be missing from `fresh`. The generation is therefore read
  // BEFORE `listRows` and compared inside the install's `Ref.modify`: a write
  // that bumped it after the read discards `fresh` and the build is retried.
  // A write that landed before the read is already in the rows.
  //
  // Serialising the build on `overlayLock` (the lock `applyPull` holds across
  // its patch write) was rejected: it would queue every read and mutation
  // behind a full-collection `listRows`, and the lock is not reentrant, so a
  // caller that already holds it would deadlock. The generation check keeps
  // reads unblocked and needs no lock.
  const buildIndex = (
    collection: string,
    attempt: number
  ): Effect.Effect<Index.CollectionIndex | undefined, StoreError> =>
    attempt >= MAX_INDEX_BUILD_ATTEMPTS
      ? Effect.undefined
      : Effect.gen(function* () {
          // The generation is read BEFORE the field set. `noteAutoIndexFields` widens the
          // fields and then bumps the generation, so a widening that lands after this read
          // bumps past `before` and the install refuses the build. Read the other way round,
          // a widening between the two reads would install an index over the old field set,
          // with nothing left to invalidate it (a missed index until the next rebuild).
          const before = yield* Ref.get(indexState);
          const found = HashMap.get(yield* Ref.get(indexFields), collection);
          if (Option.isNone(found) || HashSet.size(found.value) === 0) return undefined;
          const fields = found.value;
          const existing = before.built.get(collection);
          if (existing !== undefined) return existing;
          const fresh = Index.empty(fields);
          Index.rebuild(fresh, yield* store.listRows(collection));
          const installed = yield* Ref.modify(indexState, (state) => {
            // Another build installed first; it is kept current like any built index.
            const current = state.built.get(collection);
            if (current !== undefined) return [current, state] as const;
            if (!indexUnchangedFor(collection, before, state)) return [undefined, state] as const;
            return [
              fresh,
              { ...state, built: new Map(state.built).set(collection, fresh) },
            ] as const;
          });
          if (installed !== undefined) return installed;
          return yield* buildIndex(collection, attempt + 1);
        });

  const ensureIndexBuilt = (collection: string) => buildIndex(collection, 0);

  // Indexed evaluation is sound only while a collection's confirmed rows
  // equal its materialized view — i.e. no pending mutation's optimistic
  // overlay (or acknowledged-but-unpulled tail) could have shifted it
  // (the index tracks confirmed rows only).
  // Scoped per-collection: a pending mutation's touched collections
  // are already computed for the rebase path (`collectionsTouchedByMutations`,
  // the tracked-write machinery), so a mutation pending against
  // collection A no longer disables index acceleration for a query against
  // untouched collection B. An unscoped result (an unknown mutator,
  // undecodable args — same cases `collectionsTouchedByMutations`'
  // `undefined` already covers for scoped Rebuilds) conservatively falls
  // back to a full scan for every collection, same as before this change.
  const indexForCollection = (
    collection: string
  ): Effect.Effect<Index.CollectionIndex | undefined, StoreError> =>
    Effect.gen(function* () {
      // Asked first: the journal is read in full, and a collection with no indexed field has no use for it.
      const fields = HashMap.get(yield* Ref.get(indexFields), collection);
      if (Option.isNone(fields) || HashSet.size(fields.value) === 0) return undefined;
      const pending = yield* deps.journal;
      if (Array.isReadonlyArrayEmpty(pending)) return yield* ensureIndexBuilt(collection);
      const touched = yield* deps.collectionsTouchedByMutations(pending);

      return Option.exists(touched, (scoped) => !scoped.has(collection))
        ? yield* ensureIndexBuilt(collection)
        : undefined;
    });

  // Forget every built index, and bump every collection's generation, so the next
  // access rebuilds from the store and an in-flight build discards its result. For a
  // confirmed-row write that does not name its rows (a cleared or rewritten
  // store): unlike a `Clear` patch op, it does not assume the store is now empty.
  const invalidateAll: Effect.Effect<void> = Ref.update(indexState, (state) => ({
    built: new Map(),
    generations: state.generations,
    clears: state.clears + 1,
  }));

  // Apply confirmed-row deltas (patch ops / seeded rows) to already-built
  // indexes. A collection with no built index yet is left alone — it
  // rebuilds fully from the store (which already reflects these deltas) on
  // next access. Every touched collection's generation is bumped, built or
  // not, so a build that read the rows before this write discards its result
  // rather than installing a snapshot that lacks it. The bump and the
  // `built` snapshot are one `Ref.modify`, so an install is ordered entirely
  // before or entirely after this write.
  const update = (ops: ReadonlyArray<PatchOp>): Effect.Effect<void> => {
    if (Array.isReadonlyArrayEmpty(ops)) return Effect.void;
    return Ref.modify(indexState, (state) => {
      let clears = state.clears;
      const generations = new Map(state.generations);
      Array.forEach(ops, (op) => {
        if (isClear(op)) clears++;
        else generations.set(op.collection, (generations.get(op.collection) ?? 0) + 1);
      });
      // Rebuilt from the store: a `Clear` leaves the rows that are not this replica's synced ones.
      const built =
        clears === state.clears ? state.built : new Map<string, Index.CollectionIndex>();
      return [built, { built, generations, clears }] as const;
    }).pipe(
      Effect.map((built) => {
        if (built.size === 0) return;
        Array.forEach(ops, (op) => {
          if (isClear(op)) return;
          const index = built.get(op.collection);
          if (index === undefined) return;
          if (Predicate.isTagged(op, "Put")) Index.upsertRow(index, op.id, op.value);
          else Index.deleteRow(index, op.id);
        });
      })
    );
  };

  return { noteAutoIndexFields, indexForCollection, invalidateAll, update };
});

/** The indexes subsystem, derived from {@link make}'s returned record. */
export type Indexes = Effect.Success<ReturnType<typeof make>>;
