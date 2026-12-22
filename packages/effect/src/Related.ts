/**
 * Related
 *
 * Read-side relationship resolution over the local mirror, resolved via the
 * field mappings a collection declares (`Collection.Relationship`). Once the
 * foreign collections are synced, a declared relationship name resolves to the
 * actual related row value(s) — a client-side join over already-synced data, no
 * extra request.
 *
 * This is the protocol-agnostic core of the "relationships / joins" gap. The
 * incremental-join plumbing (base `observe` → target collections → per-collection
 * index → `switchMap` on linkage shift → dedup; auto-subscribe the narrowed
 * foreign subsets + scope teardown) is generic and parameterised by a
 * {@link Strategy}: a `targets` function (which foreign collection + which
 * `foreignField` values to pin) and a `resolveRow` function (how a base row's
 * relationships resolve against the per-collection index). Core supplies the
 * field-mapping strategy ({@link fieldMappingStrategy}); an adapter such as
 * `@thomasfosterau/legation-jsonapi` supplies its own linkage-based strategy and reuses the
 * same machinery via {@link queryWith}/{@link observeWith}/{@link relatedWith}.
 */

import * as Defined from "./Defined.js";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as R from "effect/Record";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Collection from "./Collection.js";
import * as Background from "./internal/Background.js";
import type { ClientEngine, LocalRow } from "./ClientEngine.js";
import type * as ClientView from "./ClientView.js";
import * as Predicate from "./Predicate.js";
import * as Subset from "./Subset.js";

/** A resolved relationship: a row value, a list of them, `null`, or `undefined`. */
export type RelatedValue = LocalRow["value"] | ReadonlyArray<LocalRow["value"]> | null | undefined;

/** A base row with its named relationships resolved against the mirror. */
export interface RelatedRow {
  readonly id: Collection.RowId;
  readonly value: unknown;
  readonly related: Record<string, RelatedValue>;
}

/**
 * The foreign rows a set of base rows pin in one collection: the `foreignField`
 * to match on, and the values it must take. Drives both which collection to
 * index and the narrowed subsets an auto-subscription registers — one
 * `foreignField IN (...)` subset, or with a {@link Target.window}, one windowed
 * `foreignField = value` subset **per value** (ADR-0024).
 */
export interface Target {
  readonly field: string;
  readonly ids: ReadonlySet<Predicate.Literal>;
  /**
   * The per-parent sync window a paginated edge declares: each pinned value
   * registers its own `(field = value, orderBy, limit)` subset, so the
   * replica syncs the window instead of the whole dependent collection.
   */
  readonly window?: {
    readonly orderBy: ReadonlyArray<Subset.OrderBy>;
    readonly limit: number;
  };
  /**
   * The condition an edge's `where` puts on the foreign rows, ANDed into every
   * subset the target registers. Absent when the target is unconditioned, or
   * pinned by relationships that disagree on it (the sound superset).
   */
  readonly where?: Predicate.Predicate;
  /**
   * Pinned through another targeted collection's rows (a through edge's
   * targets, keyed by its join rows), so which base rows a change to it
   * touches is not known from the base rows alone.
   */
  readonly indirect?: true;
}

/**
 * One edge of a relational read: the relationship name, plus the read's
 * per-edge window (`first`) for paginated edges. A bare string selects the
 * edge unwindowed.
 */
export interface EdgeSelect {
  readonly name: string;
  readonly first?: number;
}

/** Normalize an edge selection input. */
export const edgeSelect = (input: string | EdgeSelect): EdgeSelect =>
  P.isString(input) ? { name: input } : input;

/**
 * The per-collection lookup the plumbing maintains: for each targeted
 * collection, its current rows grouped by the pinned `foreignField` value. A
 * `resolveRow` strategy reads related rows out of it by the base row's join key.
 */
export type CollectionIndex = ReadonlyMap<
  string,
  ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>
>;

/**
 * The resolution strategy the generic plumbing is parameterised by. `targets`
 * decides which foreign rows to pin (per collection, a `foreignField` + its
 * values); `resolveRow` turns the maintained {@link CollectionIndex} into a base
 * row's resolved relationships. Core's {@link fieldMappingStrategy} resolves via
 * declared field mappings; an adapter can supply a different extraction model
 * (e.g. JSON:API linkage) over the same machinery.
 */
export interface Strategy {
  /**
   * The foreign rows the base rows pin. With the index of the rows already
   * held, a strategy may also pin rows those link to (a through edge's
   * targets, by its join rows); without it, only what the base rows pin.
   */
  readonly targets: (
    baseRows: ReadonlyArray<LocalRow>,
    index?: CollectionIndex
  ) => ReadonlyMap<string, Target>;
  readonly resolveRow: (index: CollectionIndex, baseRow: LocalRow) => Record<string, RelatedValue>;
}

// ─── Shared helpers ──────────────────────────────────────────────────────────

/** Group a collection's rows by the value of one field (the pinned join key). */
const groupByField = (
  rows: ReadonlyArray<LocalRow>,
  field: string
): Map<Predicate.Literal, ReadonlyArray<LocalRow>> =>
  Arr.reduce(rows, new Map<Predicate.Literal, Array<LocalRow>>(), (map, row) => {
    // SAFETY: a join key is the raw field literal (ADR-0028); a non-literal
    // value keys a bucket no literal looks up.
    const key = Predicate.fieldValue(row.value, field) as Predicate.Literal;
    const bucket = map.get(key);
    if (bucket === undefined) map.set(key, [row]);
    else bucket.push(row);
    return map;
  });

/** Two resolved relationship values are equal when they share row references. */
const sameRelated = (a: RelatedValue, b: RelatedValue): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((row, i) => row === b[i]);
  }
  return false;
};

/** Two joins are equal when base rows and every resolved relationship match by reference. */
const sameJoin = (a: ReadonlyArray<RelatedRow>, b: ReadonlyArray<RelatedRow>): boolean =>
  a.length === b.length &&
  a.every((row, i) => {
    const other = b[i];
    if (other === undefined || row.id !== other.id || row.value !== other.value) return false;
    const names = R.keys(row.related);
    return (
      names.length === R.keys(other.related).length &&
      names.every((name) => sameRelated(row.related[name], other.related[name]))
    );
  });

// ─── Field-mapping strategy ──────────────────────────────────────────────────

/** The per-parent window a selected relationship pins, when it does. */
const windowOf = (
  relationship: Collection.Relationship & { readonly first?: number }
): Option.Option<NonNullable<Target["window"]>> =>
  relationship.kind === "paginated" &&
  relationship.first !== undefined &&
  relationship.order !== undefined &&
  Arr.isReadonlyArrayNonEmpty(relationship.order)
    ? Option.some({ orderBy: relationship.order, limit: relationship.first })
    : Option.none();

/** The rows of a bucket that meet an edge's `where` (all of them without one). */
const meeting = (
  rows: ReadonlyArray<LocalRow>,
  where: Option.Option<Predicate.Predicate>
): ReadonlyArray<LocalRow> =>
  Option.match(where, {
    onNone: () => rows,
    onSome: (condition) =>
      Arr.filter(rows, (row) =>
        Option.getOrElse(Predicate.evaluate(condition, row.value), () => false)
      ),
  });

/** A target's key condition, ANDed with its `where` when it has one. */
const conditioned = (target: Target, key: Predicate.Predicate): Predicate.Predicate =>
  target.where === undefined ? key : Predicate.and(key, target.where);

/** Collect the non-null `localField` values a relationship pins. */
const pinIds = (
  ids: Set<Predicate.Literal>,
  baseRows: ReadonlyArray<LocalRow>,
  localField: string
): void => {
  for (const row of baseRows) {
    const value = Predicate.fieldValue(row.value, localField);
    if (value !== undefined && value !== null) {
      // SAFETY: a join key is the raw field literal (ADR-0028); the ids only feed
      // an `In` over the related collection's field.
      ids.add(value as Predicate.Literal);
    }
  }
};

/**
 * A resolution strategy over declared field mappings: `targets` pins each
 * relationship's foreign collection by its `foreignField` and the base rows'
 * `localField` values; `resolveRow` looks each base row up in the index by its
 * `localField` value, yielding the single foreign row (`"one"`) or the array of
 * them (`"many"`).
 *
 * All relationships pointing at the same collection are expected to share a
 * `foreignField` (the usual case: `"id"` for `"one"`, one FK for `"many"`);
 * `targets` pins the collection by the first relationship's `foreignField`.
 *
 * A `"paginated"` relationship carrying a `first` pins a **windowed** target
 * (its declared order + the read's limit — ADR-0024). When two relationships
 * pin the same collection, the target falls back to the unwindowed superset:
 * sound, merely over-syncs.
 */
export const fieldMappingStrategy = (
  relationships: ReadonlyArray<Collection.Relationship & { readonly first?: number }>
): Strategy => ({
  targets: (baseRows, index) => {
    const entries = new Map<string, TargetEntry>();
    const pin = (
      collection: string,
      first: Omit<TargetEntry, "ids" | "indirect">,
      indirect: boolean
    ): TargetEntry => {
      const existing = entries.get(collection);
      if (existing === undefined) {
        const entry = { ...first, ids: new Set<Predicate.Literal>(), indirect };
        entries.set(collection, entry);
        return entry;
      }
      // A second relationship pinning the same collection: fall back to the
      // unwindowed, unconditioned superset (sound, merely over-syncs).
      existing.window = Option.none();
      existing.where = Option.none();
      existing.indirect = existing.indirect || indirect;
      return existing;
    };
    for (const relationship of relationships) {
      const through = relationship.through;
      if (through === undefined) {
        const entry = pin(
          relationship.collection,
          {
            field: relationship.foreignField,
            window: windowOf(relationship),
            where: Option.fromUndefinedOr(relationship.where),
          },
          false
        );
        pinIds(entry.ids, baseRows, relationship.localField);
        continue;
      }
      const join = pin(
        through.collection,
        {
          field: through.parentField,
          window: Option.none(),
          where: Option.fromUndefinedOr(through.where),
        },
        false
      );
      pinIds(join.ids, baseRows, relationship.localField);
      // The targets are pinned by the join rows held, read through the index.
      const targets = pin(
        relationship.collection,
        { field: relationship.foreignField, window: Option.none(), where: Option.none() },
        true
      );
      const buckets = index?.get(through.collection);
      if (buckets !== undefined) {
        Arr.forEach(baseRows, (row) =>
          pinIds(targets.ids, joinRowsOf(buckets, row, relationship, through), through.targetField)
        );
      }
    }
    const map = new Map<string, Target>();
    for (const [collection, entry] of entries) {
      map.set(collection, {
        field: entry.field,
        ids: entry.ids,
        ...Defined.fields({
          window: Option.getOrUndefined(entry.window),
          where: Option.getOrUndefined(entry.where),
          indirect: entry.indirect ? (true as const) : undefined,
        }),
      });
    }
    return map;
  },
  resolveRow: (index, baseRow) => {
    const related: Record<string, RelatedValue> = {};
    for (const relationship of relationships) {
      const through = relationship.through;
      if (through !== undefined) {
        related[relationship.name] = throughValues(index, baseRow, relationship, through);
        continue;
      }
      const bucket = index
        .get(relationship.collection)
        ?.get(joinKey(baseRow.value, relationship.localField));
      const first = bucket?.[0];
      related[relationship.name] =
        relationship.kind === "one"
          ? first === undefined
            ? null
            : first.value
          : Collection.applySelect(
              meeting(bucket ?? [], Option.fromUndefinedOr(relationship.where)),
              relationship.select
            ).map((row) => row.value);
    }
    return related;
  },
});

/** One targeted collection as {@link fieldMappingStrategy} gathers it. */
interface TargetEntry {
  field: string;
  ids: Set<Predicate.Literal>;
  window: Option.Option<NonNullable<Target["window"]>>;
  where: Option.Option<Predicate.Predicate>;
  indirect: boolean;
}

/** A base row's join rows for a through relationship: its bucket, those meeting the join `where`. */
const joinRowsOf = (
  buckets: ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>,
  baseRow: LocalRow,
  relationship: Collection.Relationship,
  through: Collection.Through
): ReadonlyArray<LocalRow> => {
  const bucket = buckets.get(joinKey(baseRow.value, relationship.localField));
  return meeting(bucket ?? [], Option.fromUndefinedOr(through.where));
};

/** A row's join key: the raw literal of `field`, as `groupByField` keys its buckets. */
const joinKey = (value: LocalRow["value"], field: string): Predicate.Literal =>
  // SAFETY: a join key is the raw field literal (ADR-0028), looked up in the
  // buckets `groupByField` keyed the same way.
  Predicate.fieldValue(value, field) as Predicate.Literal;

/**
 * A base row's through-edge targets: its join rows, in their order, each
 * mapped to the target row its `targetField` names, each target once. A join
 * row whose target is not held yet contributes nothing.
 */
const throughValues = (
  index: CollectionIndex,
  baseRow: LocalRow,
  relationship: Collection.Relationship,
  through: Collection.Through
): ReadonlyArray<unknown> => {
  const buckets = index.get(through.collection);
  const targets = index.get(relationship.collection);
  if (buckets === undefined || targets === undefined) return [];
  const joins = Collection.applySelect(
    joinRowsOf(buckets, baseRow, relationship, through),
    relationship.select
  );
  const reached = joins.flatMap((join) => {
    const target = targets.get(joinKey(join.value, through.targetField))?.[0];
    return target === undefined ? [] : [target];
  });
  return Arr.dedupeWith(reached, (a, b) => a.id === b.id).map((target) => target.value);
};

/** The declared relationships an edge selection picks (unknown names skipped). */
const selectRelationships = (
  registry: Collection.CollectionRegistry,
  collectionName: string,
  edges: ReadonlyArray<string | EdgeSelect>
): ReadonlyArray<Collection.Relationship & { readonly first?: number }> => {
  const all = Collection.relationshipsOf(registry, collectionName);
  return Arr.flatMap(edges, (input) => {
    const select = edgeSelect(input);
    const relationship = all.get(select.name);
    return relationship === undefined
      ? []
      : [{ ...relationship, ...Defined.fields({ first: select.first }) }];
  });
};

// ─── Generic plumbing (strategy-parameterised) ───────────────────────────────

const hydrate = (
  strategy: Strategy,
  base: ReadonlyArray<LocalRow>,
  index: CollectionIndex
): ReadonlyArray<RelatedRow> =>
  base.map((row) => ({ id: row.id, value: row.value, related: strategy.resolveRow(index, row) }));

/** A read of the rows a subset holds: the view's `query`, or a coverage check's `rowsOf`. */
export type RowsOf<E> = (subset: Subset.Subset) => Effect.Effect<ReadonlyArray<LocalRow>, E>;

/**
 * Prime one index entry per targeted collection from the current local view:
 * only the pinned `foreignField IN (...)` rows, not the whole collection
 * — exactly what `resolveRow` ever looks up, and an `eq`/`In`
 * lookup the engine's secondary index can resolve without a full scan when
 * `target.field` is indexed. A target with no pinned ids needs no query.
 */
const primeInto = <E>(
  rowsOf: RowsOf<E>,
  targets: Iterable<readonly [string, Target]>,
  index: Map<string, ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>>
): Effect.Effect<void, E> =>
  Effect.forEach(
    targets,
    ([collection, target]) =>
      (target.ids.size === 0
        ? Effect.succeed<ReadonlyArray<LocalRow>>([])
        : rowsOf(Subset.make({ collection, where: Predicate.isIn(target.field, [...target.ids]) }))
      ).pipe(Effect.map((rows) => index.set(collection, groupByField(rows, target.field)))),
    { concurrency: 1, discard: true }
  );

/**
 * The index a base page's join reads, and the targets it pins: the
 * collections the base rows pin, then, when a target is pinned through them
 * (a through edge's targets), those, keyed by the rows the first read found.
 */
const primeIndex = Effect.fnUntraced(function* <E>(
  rowsOf: RowsOf<E>,
  strategy: Strategy,
  base: ReadonlyArray<LocalRow>
): Effect.fn.Return<
  {
    readonly index: Map<string, ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>>;
    readonly targets: ReadonlyMap<string, Target>;
  },
  E
> {
  const index = new Map<string, ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>>();
  const direct = strategy.targets(base);
  yield* primeInto(rowsOf, direct, index);
  if (!hasIndirect(direct)) return { index, targets: direct };
  const targets = strategy.targets(base, index);
  yield* primeInto(rowsOf, indirectOf(targets), index);
  return { index, targets };
});

/** Whether any target is pinned through another targeted collection's rows. */
const hasIndirect = (targets: ReadonlyMap<string, Target>): boolean =>
  [...targets.values()].some((target) => target.indirect === true);

/** The targets pinned through another targeted collection's rows. */
const indirectOf = (
  targets: ReadonlyMap<string, Target>
): ReadonlyArray<readonly [string, Target]> =>
  [...targets].filter(([, target]) => target.indirect === true);

/**
 * Resolve a subset's rows together with their relationships, reading the
 * targeted collections from the engine's local view (one-shot). A failing
 * read of the view fails the effect with the view's error.
 */
export const queryWith: (
  view: ClientView.Reader,
  strategy: Strategy,
  subset: Subset.Subset
) => Effect.Effect<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> = Effect.fnUntraced(
  function* (view, strategy, subset) {
    const base = yield* view.query(subset);
    return yield* joinRowsWith(view, strategy, base);
  }
);

/**
 * The join of base rows already read: the foreign collections the rows pin
 * are read from the view, and the rows hydrated. {@link queryWith} is this
 * over a fresh read of the subset.
 */
const joinRowsWith = Effect.fnUntraced(function* (
  view: ClientView.Reader,
  strategy: Strategy,
  base: ReadonlyArray<LocalRow>
): Effect.fn.Return<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> {
  const { index } = yield* primeIndex(view.query, strategy, base);
  return hydrate(strategy, base, index);
});

/**
 * The delta-maintained join engine behind {@link observeWith}.
 * Maintains, per targeted foreign collection, an incremental `fk → rows`
 * bucket index — a row put/del touches at most the one or two buckets its old
 * and new key select, never a full re-group (`groupByField` was the O(n)
 * offender) — plus a reverse index from `(collection, key)` to the base row
 * ids that key affects, so a foreign delta re-hydrates only the base rows it
 * actually touches, never the full base page. A base-row delta re-hydrates
 * only that row. Linkage shifts (which collections are targeted) are diffed
 * against the previously targeted set — the same diff-and-release shape as
 * {@link reconcile} — so already-targeted collections' indexes and observers
 * are left running instead of torn down and re-primed.
 *
 * `one`-edge presence transitions (a resolved edge appearing or disappearing)
 * need no special case: they fall out of re-running `resolveRow` for exactly
 * the affected base rows, same as any other bucket change.
 *
 * Pure and Effect-free — it consumes plain row snapshots, not streams or
 * subscriptions — so it can be driven directly by a property test comparing
 * it against {@link hydrateFromScratch} after every prefix of a randomized
 * delta sequence.
 */
export interface JoinEngine {
  /**
   * Apply a new base-page snapshot. `added`/`removed` are the collections the
   * caller must start/stop observing. `result` is the freshly hydrated page,
   * or `undefined` while any newly-targeted collection has not yet delivered
   * its first snapshot (the join isn't fully primed yet).
   */
  readonly applyBase: (rows: ReadonlyArray<LocalRow>) => {
    readonly added: ReadonlyArray<string>;
    readonly removed: ReadonlyArray<string>;
    readonly result: ReadonlyArray<RelatedRow> | undefined;
  };
  /** Apply a new snapshot for one currently-targeted foreign collection. */
  readonly applyForeign: (
    collection: string,
    rows: ReadonlyArray<LocalRow>
  ) => { readonly result: ReadonlyArray<RelatedRow> | undefined };
}

/** The collections a target diff starts and stops observing. */
interface TargetDiff {
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

/** One targeted foreign collection's incrementally-maintained state. */
interface ForeignState {
  target: Target;
  /** Last-seen full snapshot, diffed against the next one to find the delta. */
  rowsById: Map<Collection.RowId, LocalRow>;
  /** `fk value → (row id → row)`, updated for only the touched key(s). */
  buckets: Map<Predicate.Literal, Map<Collection.RowId, LocalRow>>;
  /** `fk value → rows`: the {@link CollectionIndex} entry, cached from `buckets`. */
  results: Map<Predicate.Literal, ReadonlyArray<LocalRow>>;
}

/** The per-row key set a base row pins in each targeted collection. */
const rowKeysOf = (
  strategy: Strategy,
  row: LocalRow
): ReadonlyMap<string, ReadonlySet<Predicate.Literal>> => {
  const map = new Map<string, ReadonlySet<Predicate.Literal>>();
  for (const [collection, target] of strategy.targets([row])) map.set(collection, target.ids);
  return map;
};

/** {@inheritDoc JoinEngine} */
export const makeJoinEngine = (strategy: Strategy): JoinEngine => {
  let baseOrder: ReadonlyArray<Collection.RowId> = [];
  const baseRowsById = new Map<Collection.RowId, LocalRow>();
  const baseKeysById = new Map<
    Collection.RowId,
    ReadonlyMap<string, ReadonlySet<Predicate.Literal>>
  >();
  const resolvedById = new Map<Collection.RowId, RelatedRow>();
  const foreignByCollection = new Map<string, ForeignState>();
  const reverseIndex = new Map<string, Map<Predicate.Literal, Set<Collection.RowId>>>();
  // Collections newly targeted whose first snapshot hasn't arrived yet: while
  // non-empty the join is incompletely primed, so `result` stays `undefined`.
  const pendingCollections = new Set<string>();

  const indexView = (): CollectionIndex => {
    const map = new Map<string, ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>>();
    for (const [collection, state] of foreignByCollection) map.set(collection, state.results);
    return map;
  };

  const hydrateRow = (row: LocalRow): RelatedRow => ({
    id: row.id,
    value: row.value,
    related: strategy.resolveRow(indexView(), row),
  });

  const rehydrateById = (id: Collection.RowId): void => {
    const row = baseRowsById.get(id);
    if (row !== undefined) resolvedById.set(id, hydrateRow(row));
  };

  // Visit every (collection, key) a row's key set touches, skipping
  // collections that aren't (or are no longer) targeted. `indexRow` and
  // `unindexRow` differ only in what they do at each (byKey, key) — this is
  // the shared traversal.
  const forEachIndexed = (
    keys: ReadonlyMap<string, ReadonlySet<Predicate.Literal>>,
    f: (byKey: Map<Predicate.Literal, Set<Collection.RowId>>, key: Predicate.Literal) => void
  ): void => {
    for (const [collection, ids] of keys) {
      const byKey = reverseIndex.get(collection);
      if (byKey === undefined) continue;
      for (const key of ids) f(byKey, key);
    }
  };

  const indexRow = (
    id: Collection.RowId,
    keys: ReadonlyMap<string, ReadonlySet<Predicate.Literal>>
  ): void =>
    forEachIndexed(keys, (byKey, key) => {
      const set = byKey.get(key) ?? new Set<Collection.RowId>();
      set.add(id);
      byKey.set(key, set);
    });

  const unindexRow = (
    id: Collection.RowId,
    keys: ReadonlyMap<string, ReadonlySet<Predicate.Literal>>
  ): void =>
    forEachIndexed(keys, (byKey, key) => {
      const set = byKey.get(key);
      if (set === undefined) return;
      set.delete(id);
      if (set.size === 0) byKey.delete(key);
    });

  const addCollection = (collection: string, target: Target): void => {
    foreignByCollection.set(collection, {
      target,
      rowsById: new Map(),
      buckets: new Map(),
      results: new Map(),
    });
    reverseIndex.set(collection, new Map());
    pendingCollections.add(collection);
  };

  const removeCollection = (collection: string): void => {
    foreignByCollection.delete(collection);
    reverseIndex.delete(collection);
    pendingCollections.delete(collection);
  };

  const currentOutput = (): ReadonlyArray<RelatedRow> =>
    baseOrder.flatMap((id) => {
      const row = resolvedById.get(id);
      return row === undefined ? [] : [row];
    });

  /**
   * Diff the targeted collection set (the `reconcile` pattern, :366-388):
   * start observing newly-targeted collections, stop observing stale ones,
   * leave already-targeted ones (with the same join field) untouched.
   */
  const diffTargets = (nextTargets: ReadonlyMap<string, Target>): TargetDiff => {
    const added: Array<string> = [];
    const removed: Array<string> = [];
    for (const [collection, target] of nextTargets) {
      const existing = foreignByCollection.get(collection);
      if (existing === undefined) {
        addCollection(collection, target);
        added.push(collection);
      } else if (existing.target.field !== target.field) {
        // The join key itself changed collection-wide: the maintained buckets
        // no longer mean anything, so re-prime from scratch.
        removeCollection(collection);
        addCollection(collection, target);
        removed.push(collection);
        added.push(collection);
      } else {
        existing.target = target;
      }
    }
    for (const collection of foreignByCollection.keys()) {
      if (!nextTargets.has(collection)) {
        removeCollection(collection);
        removed.push(collection);
      }
    }
    return { added, removed };
  };

  /** Diff the base page against the last snapshot, updating the reverse
   * index and re-hydrating only added/changed rows. */
  const diffBaseRows = (rows: ReadonlyArray<LocalRow>): void => {
    const nextIds = new Set(rows.map((row) => row.id));
    for (const id of baseRowsById.keys()) {
      if (nextIds.has(id)) continue;
      const keys = baseKeysById.get(id);
      if (keys !== undefined) unindexRow(id, keys);
      baseRowsById.delete(id);
      baseKeysById.delete(id);
      resolvedById.delete(id);
    }
    for (const row of rows) {
      const prior = baseRowsById.get(row.id);
      if (prior === row) continue; // reference-stable: nothing to redo
      const keys = rowKeysOf(strategy, row);
      const priorKeys = baseKeysById.get(row.id);
      if (priorKeys !== undefined) unindexRow(row.id, priorKeys);
      indexRow(row.id, keys);
      baseKeysById.set(row.id, keys);
      baseRowsById.set(row.id, row);
      resolvedById.set(row.id, hydrateRow(row));
    }
    baseOrder = rows.map((row) => row.id);
  };

  const applyBase: JoinEngine["applyBase"] = (rows) => {
    const { added, removed } = diffTargets(strategy.targets(rows, indexView()));
    diffBaseRows(rows);
    return { added, removed, result: pendingCollections.size === 0 ? currentOutput() : undefined };
  };

  /**
   * Diff one foreign collection's new snapshot against its last one: an
   * unchanged row (same reference) is skipped; a changed or new row is
   * (re)placed in its current key's bucket, vacating its prior key's bucket
   * if the key moved; a row present before but not now is removed from its
   * bucket. Returns the keys whose bucket contents changed.
   */
  const diffForeignRows = (
    state: ForeignState,
    rows: ReadonlyArray<LocalRow>
  ): ReadonlySet<Predicate.Literal> => {
    const changedKeys = new Set<Predicate.Literal>();
    // SAFETY: a join key is the raw field literal (ADR-0028); a non-literal
    // value keys a bucket no literal looks up.
    const keyOf = (row: LocalRow) =>
      Predicate.fieldValue(row.value, state.target.field) as Predicate.Literal;
    const putInto = (key: Predicate.Literal, row: LocalRow): void => {
      const bucket = state.buckets.get(key) ?? new Map<Collection.RowId, LocalRow>();
      bucket.set(row.id, row);
      state.buckets.set(key, bucket);
      state.results.set(key, [...bucket.values()]);
      changedKeys.add(key);
    };
    const removeFrom = (key: Predicate.Literal, id: Collection.RowId): void => {
      const bucket = state.buckets.get(key);
      if (bucket === undefined) return;
      bucket.delete(id);
      if (bucket.size === 0) {
        state.buckets.delete(key);
        state.results.delete(key);
      } else {
        state.results.set(key, [...bucket.values()]);
      }
      changedKeys.add(key);
    };

    const nextRowsById = new Map<Collection.RowId, LocalRow>();
    for (const row of rows) {
      nextRowsById.set(row.id, row);
      const prior = state.rowsById.get(row.id);
      if (prior === row) continue; // reference-stable: this row didn't change
      const key = keyOf(row);
      if (prior !== undefined && keyOf(prior) !== key) removeFrom(keyOf(prior), row.id);
      putInto(key, row);
    }
    for (const [id, prior] of state.rowsById) {
      if (!nextRowsById.has(id)) removeFrom(keyOf(prior), id); // deleted
    }
    state.rowsById = nextRowsById;
    return changedKeys;
  };

  /** The base row ids that depend on any of `changedKeys` in `collection`. */
  const affectedByKeys = (
    collection: string,
    changedKeys: ReadonlySet<Predicate.Literal>
  ): ReadonlySet<Collection.RowId> => {
    const affected = new Set<Collection.RowId>();
    const byKey = reverseIndex.get(collection);
    if (byKey === undefined) return affected;
    for (const key of changedKeys) {
      const ids = byKey.get(key);
      if (ids !== undefined) for (const id of ids) affected.add(id);
    }
    return affected;
  };

  const applyForeign: JoinEngine["applyForeign"] = (collection, rows) => {
    const state = foreignByCollection.get(collection);
    // A stale event for a collection this base page no longer targets.
    if (state === undefined) return { result: undefined };

    const changedKeys = diffForeignRows(state, rows);
    // The first snapshot for a newly-targeted collection always primes it,
    // even if it touches no base row yet (e.g. an empty foreign collection).
    const justPrimed = pendingCollections.delete(collection);
    // Which base rows an indirect target touches goes through another
    // collection's rows: re-hydrate the page when one of its keys changes.
    const affected = Arr.fromIterable(
      state.target.indirect === true && changedKeys.size > 0
        ? baseRowsById.keys()
        : affectedByKeys(collection, changedKeys)
    );
    for (const id of affected) rehydrateById(id);

    if (pendingCollections.size > 0) return { result: undefined };
    if (Arr.isReadonlyArrayEmpty(affected) && !justPrimed) return { result: undefined };
    return { result: currentOutput() };
  };

  return { applyBase, applyForeign };
};

/**
 * Pure from-scratch join: group every targeted collection's given rows by
 * field and hydrate the base page against them — the semantics
 * {@link makeJoinEngine} must match after every incremental step. Exported
 * for the delta-maintenance property test.
 */
export const hydrateFromScratch = (
  strategy: Strategy,
  base: ReadonlyArray<LocalRow>,
  foreignRows: ReadonlyMap<string, ReadonlyArray<LocalRow>>
): ReadonlyArray<RelatedRow> => {
  const targets = strategy.targets(base);
  const index = new Map<string, ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>>();
  Arr.forEach(targets, ([collection, target]) =>
    index.set(collection, groupByField(foreignRows.get(collection) ?? [], target.field))
  );
  return hydrate(strategy, base, index);
};

/** One raw snapshot arriving from the base subset or a targeted foreign collection. */
type JoinEvent =
  | { readonly _tag: "base"; readonly rows: ReadonlyArray<LocalRow> }
  | {
      readonly _tag: "foreign";
      readonly collection: string;
      readonly rows: ReadonlyArray<LocalRow>;
    };

/**
 * Live version of {@link queryWith} as an incrementally-maintained join.
 * A {@link makeJoinEngine} consumes the base page and every
 * targeted foreign collection's snapshots as they arrive over `view.observe`
 * and re-hydrates only the base rows a delta actually touches — never a full
 * re-group or a full base re-hydrate. A collection is observed for as long as
 * (and only as long as) the base page targets it: a linkage shift diffs the
 * targeted set and starts/stops just the newly (un)targeted collections'
 * observers, leaving the rest running. The first observer to fail ends the
 * stream with its error.
 */
export const observeWith = (
  view: ClientView.Reader,
  strategy: Strategy,
  subset: Subset.Subset
): Stream.Stream<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> =>
  Stream.callback<ReadonlyArray<RelatedRow>, ClientView.ClientViewError>((output) => {
    const emit = (result: ReadonlyArray<RelatedRow> | undefined) =>
      result === undefined ? Effect.void : Effect.asVoid(Queue.offer(output, result));
    // The observers run in forked fibers: one that fails or dies ends the
    // join's stream with its cause, where it would otherwise stop the join
    // without a word.
    const endOnFailure = <A, R>(
      self: Effect.Effect<A, ClientView.ClientViewError, R>
    ): Effect.Effect<void, never, R> =>
      self.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Queue.failCause(output, cause)
        ),
        // The failure now ends the output; the fiber itself stops quietly.
        Effect.ignore
      );

    return Effect.gen(function* () {
      const engine = makeJoinEngine(strategy);
      const events = yield* Queue.unbounded<JoinEvent>();
      // One observer per targeted foreign collection; the stream's scope interrupts the rest.
      const collectionFibers = yield* FiberMap.make<string, void>();

      const startCollection = (collection: string) =>
        FiberMap.run(
          collectionFibers,
          collection,
          Stream.runForEach(view.observe(Subset.make({ collection })), (rows) =>
            Queue.offer(events, { _tag: "foreign", collection, rows })
          ).pipe(endOnFailure)
        );

      const stopCollection = (collection: string) => FiberMap.remove(collectionFibers, collection);

      // The base observer runs for the join's whole lifetime; foreign
      // observers come and go with `applyBase`'s targeted-set diff below.
      yield* Effect.forkScoped(
        Stream.runForEach(view.observe(subset), (rows) =>
          Queue.offer(events, { _tag: "base", rows })
        ).pipe(endOnFailure)
      );

      yield* Effect.forkScoped(
        Effect.forever(
          Queue.take(events).pipe(
            Effect.flatMap((event) =>
              P.isTagged(event, "base")
                ? Effect.gen(function* () {
                    const { added, removed, result } = engine.applyBase(event.rows);
                    yield* Effect.forEach(removed, stopCollection, {
                      concurrency: 1,
                      discard: true,
                    });
                    yield* Effect.forEach(added, startCollection, {
                      concurrency: 1,
                      discard: true,
                    });
                    yield* emit(result);
                  })
                : emit(engine.applyForeign(event.collection, event.rows).result)
            )
          )
        ).pipe(endOnFailure)
      );
    });
  }).pipe(Stream.changesWith(sameJoin));

/**
 * The narrowed subsets a base page's targets pin: one `foreignField IN (...)`
 * subset per unwindowed target; for windowed targets, one
 * `(foreignField = value, orderBy, limit)` subset **per pinned value** — the
 * per-parent sync windows of ADR-0024. A target pinned through other rows (a
 * through edge's targets) is pinned by the rows `rowsOf` holds for them.
 */
const desiredSubsets = <E>(
  rowsOf: RowsOf<E>,
  strategy: Strategy,
  base: ReadonlyArray<LocalRow>
): Effect.Effect<ReadonlyArray<Subset.Subset>, E> => {
  const direct = strategy.targets(base);
  return hasIndirect(direct)
    ? Effect.map(primeIndex(rowsOf, strategy, base), ({ targets }) => subsetsForTargets(targets))
    : Effect.succeed(subsetsForTargets(direct));
};

/**
 * The foreign windows a relational read holds for the root rows it reads: the
 * windows {@link related}'s reconcile subscribes for `baseRows` under the
 * declared edges (ADR-0024). A read whose rows link to them depends on exactly
 * these windows, so coverage asks only for them (ADR-0029 section 3). A
 * through edge's target window is keyed by its join rows, read through `rowsOf`.
 */
export const windowsFor = <E>(
  registry: Collection.CollectionRegistry,
  collectionName: string,
  edges: ReadonlyArray<string | EdgeSelect>,
  baseRows: ReadonlyArray<LocalRow>,
  rowsOf: RowsOf<E>
): Effect.Effect<ReadonlyArray<Subset.Subset>, E> =>
  desiredSubsets(
    rowsOf,
    fieldMappingStrategy(selectRelationships(registry, collectionName, edges)),
    baseRows
  );

/** The narrowed subsets a set of targets pins (see {@link desiredSubsets}). */
const subsetsForTargets = (
  targets: Iterable<readonly [string, Target]>
): ReadonlyArray<Subset.Subset> =>
  [...targets]
    .filter(([, target]) => target.ids.size > 0)
    .flatMap(([collection, target]) => {
      const window = target.window;
      return window === undefined
        ? [
            Subset.make({
              collection,
              where: conditioned(target, Predicate.isIn(target.field, [...target.ids])),
            }),
          ]
        : [...target.ids].map((id) =>
            Subset.make({
              collection,
              where: conditioned(target, Predicate.eq(target.field, id)),
              orderBy: window.orderBy,
              limit: window.limit,
            })
          );
    });

const hasSubset = (list: ReadonlyArray<Subset.Subset>, subset: Subset.Subset): boolean =>
  list.some((other) => Subset.hash(other) === Subset.hash(subset));

/** Diff subscribed vs desired foreign subsets; returns whether anything changed. */
const reconcile = Effect.fnUntraced(function* (
  engine: ClientEngine,
  subscribed: Ref.Ref<ReadonlyArray<Subset.Subset>>,
  desired: ReadonlyArray<Subset.Subset>
): Effect.fn.Return<boolean> {
  const previous = yield* Ref.get(subscribed);
  const stale = Arr.filter(previous, (subset) => !hasSubset(desired, subset));
  const fresh = Arr.filter(desired, (subset) => !hasSubset(previous, subset));
  yield* Effect.forEach(stale, (subset) => engine.unsubscribe(subset), {
    concurrency: 1,
    discard: true,
  });
  yield* Effect.forEach(fresh, (subset) => engine.subscribe(subset), {
    concurrency: 1,
    discard: true,
  });
  yield* Ref.set(subscribed, desired);
  return Arr.isReadonlyArrayNonEmpty(stale) || Arr.isReadonlyArrayNonEmpty(fresh);
});

/** Whether a background pull is running, and whether another is wanted after it. */
interface PullState {
  readonly running: boolean;
  readonly wanted: boolean;
}

/**
 * A pull request that never blocks its caller: the pull runs on a fiber of
 * `scope`, at most one at a time, and a request made while one runs queues
 * exactly one more (so a subset registered mid-pull is still fetched). A
 * failed pull (an offline transport, a server away) only delays rows: the
 * engine's own sync loop recovers — local is always an answer.
 */
const makePullSoon = (
  engine: ClientEngine,
  scope: Scope.Scope
): Effect.Effect<Effect.Effect<void>> =>
  Effect.map(Ref.make<PullState>({ running: false, wanted: false }), (state) => {
    const worker: Effect.Effect<void> = engine.pull.pipe(
      Effect.ignore,
      Effect.andThen(
        Ref.modify(state, (current) =>
          current.wanted
            ? ([true, { running: true, wanted: false }] as const)
            : ([false, { running: false, wanted: false }] as const)
        )
      ),
      Effect.flatMap((again) => (again ? worker : Effect.void))
    );
    return Ref.modify(state, (current) =>
      current.running
        ? ([false, { running: true, wanted: true }] as const)
        : ([true, { running: true, wanted: false }] as const)
    ).pipe(
      Effect.flatMap((start) => (start ? Effect.asVoid(Effect.forkIn(worker, scope)) : Effect.void))
    );
  });

/**
 * Keep a base subset's narrowed foreign subsets registered for the scope's
 * lifetime — the reconcile loop alone, no join: the base is subscribed,
 * the foreign subsets are reconciled from its rows now and on every change
 * to it, and everything is released when the scope closes. The
 * registration is complete when this returns; the pulls that bring the
 * rows in run in the background ({@link makePullSoon}), so a stalled
 * transport delays rows and never blocks the caller.
 */
const trackWith = Effect.fnUntraced(function* (
  engine: ClientEngine,
  strategy: Strategy,
  subset: Subset.Subset
): Effect.fn.Return<void, never, Scope.Scope> {
  const scope = yield* Effect.scope;
  const subscribed = yield* Ref.make<ReadonlyArray<Subset.Subset>>([]);
  yield* engine.subscribe(subset);
  yield* Effect.addFinalizer(() =>
    Ref.get(subscribed).pipe(
      Effect.flatMap((subs) =>
        Effect.forEach([subset, ...subs], (s) => engine.unsubscribe(s), {
          concurrency: 1,
          discard: true,
        })
      )
    )
  );
  const pullSoon = yield* makePullSoon(engine, scope);
  // A replica read that fails leaves the foreign subscriptions as they
  // were; the next change to the base rows reconciles them again.
  const refresh = Effect.fnUntraced(
    function* () {
      const base = yield* engine.query(subset);
      const desired = yield* desiredSubsets(engine.query, strategy, base);
      const changed = yield* reconcile(engine, subscribed, desired);
      if (changed) yield* pullSoon;
    },
    Effect.catch((error) =>
      Effect.logWarning(
        "Related: reading the base rows to reconcile the foreign windows failed",
        error
      )
    )
  );
  // The base syncs in the background; the derivation runs over what the
  // replica holds now and again on every change to the base rows, and, when
  // a target is pinned through other rows (a through edge's join rows), to
  // the collections those rows are in.
  const declared = strategy.targets([]);
  const linking = hasIndirect(declared)
    ? [...declared].flatMap(([collection, target]) =>
        target.indirect === true ? [] : [engine.observe(Subset.make({ collection }))]
      )
    : [];
  yield* pullSoon;
  yield* refresh();
  yield* Effect.forkIn(
    Stream.runForEach(
      (Arr.isReadonlyArrayNonEmpty(linking)
        ? Stream.mergeAll([engine.observe(subset), ...linking], { concurrency: "unbounded" })
        : engine.observe(subset)
      ).pipe(Stream.orDie),
      () => refresh()
    ).pipe(Background.reported("Related: the linkage tracker")),
    scope
  );
});

/**
 * Auto-subscribing relational read: subscribes the base subset and, from its
 * rows, the narrowed `foreignField IN (...)` subsets of each targeted
 * collection — so the related rows sync without the caller wiring subscriptions.
 * The subscriptions track the live linkage (re-derived on every change to the
 * base rows) and are torn down when the scope closes. Returns a stream that
 * emits the resolved rows and re-emits on any change.
 */
export const relatedWith = (
  engine: ClientEngine,
  strategy: Strategy,
  subset: Subset.Subset
): Effect.Effect<
  Stream.Stream<ReadonlyArray<RelatedRow>, ClientView.ClientViewError>,
  never,
  Scope.Scope
> => trackWith(engine, strategy, subset).pipe(Effect.as(observeWith(engine, strategy, subset)));

/** A row from an external source, tagged with its collection. */
export interface SourcedRow {
  readonly collection: string;
  readonly id: Collection.RowId;
  readonly value: unknown;
}

/**
 * One-shot relational read over an **external row source** — the
 * server-fallthrough tier (ADR-0025). Fetches the base subset, derives the
 * foreign subsets exactly as the auto-subscribing read would (including
 * ADR-0024's per-parent windows), fetches them in one batch, and assembles
 * the join with the same field-mapping resolution. Nothing is subscribed
 * and nothing enters the replica.
 */
export const queryVia: <E>(
  fetchRows: (subsets: ReadonlyArray<Subset.Subset>) => Effect.Effect<ReadonlyArray<SourcedRow>, E>,
  registry: Collection.CollectionRegistry,
  collectionName: string,
  subset: Subset.Subset,
  edges: ReadonlyArray<string | EdgeSelect>
) => Effect.Effect<ReadonlyArray<RelatedRow>, E> = Effect.fnUntraced(function* <E>(
  fetchRows: (subsets: ReadonlyArray<Subset.Subset>) => Effect.Effect<ReadonlyArray<SourcedRow>, E>,
  registry: Collection.CollectionRegistry,
  collectionName: string,
  subset: Subset.Subset,
  edges: ReadonlyArray<string | EdgeSelect>
) {
  const strategy = fieldMappingStrategy(selectRelationships(registry, collectionName, edges));
  const base = (yield* fetchRows([subset]))
    .filter((row) => row.collection === subset.collection)
    .map(({ id, value }) => ({ id, value }));
  const index = new Map<string, ReadonlyMap<Predicate.Literal, ReadonlyArray<LocalRow>>>();
  const fetchInto = (targets: Iterable<readonly [string, Target]>) => {
    const foreignSubsets = subsetsForTargets(targets);
    return (
      Arr.isReadonlyArrayEmpty(foreignSubsets)
        ? Effect.succeed<ReadonlyArray<SourcedRow>>([])
        : fetchRows(foreignSubsets)
    ).pipe(
      Effect.map((foreign) =>
        Arr.forEach(targets, ([collection, target]) =>
          index.set(
            collection,
            groupByField(
              foreign
                .filter((row) => row.collection === collection)
                .map(({ id, value }) => ({ id, value })),
              target.field
            )
          )
        )
      )
    );
  };
  const direct = strategy.targets(base);
  yield* fetchInto(direct);
  // A through edge's targets are keyed by the join rows the first batch found.
  if (hasIndirect(direct)) yield* fetchInto(indirectOf(strategy.targets(base, index)));
  return hydrate(strategy, base, index);
});

// ─── Public API (declared field mappings) ────────────────────────────────────

/** Resolve a subset's declared relationships against the mirror (one-shot). */
export const query = (
  view: ClientView.Reader,
  registry: Collection.CollectionRegistry,
  collectionName: string,
  subset: Subset.Subset,
  edges: ReadonlyArray<string | EdgeSelect>
): Effect.Effect<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> =>
  queryWith(
    view,
    fieldMappingStrategy(selectRelationships(registry, collectionName, edges)),
    subset
  );

/**
 * {@link query} over base rows the caller has already read from the view:
 * the same join, judged and answered from one snapshot of the root.
 * Never reads the subset itself, so a caller that judged coverage over
 * `base` answers from exactly those rows.
 */
export const queryRows = (
  view: ClientView.Reader,
  registry: Collection.CollectionRegistry,
  collectionName: string,
  base: ReadonlyArray<LocalRow>,
  edges: ReadonlyArray<string | EdgeSelect>
): Effect.Effect<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> =>
  joinRowsWith(
    view,
    fieldMappingStrategy(selectRelationships(registry, collectionName, edges)),
    base
  );

/**
 * Live, incrementally-maintained join over a subset's declared relationships.
 * A read of the base or a targeted collection that fails ends the stream
 * with that {@link ClientView.ClientViewError}.
 */
export const observe = (
  view: ClientView.Reader,
  registry: Collection.CollectionRegistry,
  collectionName: string,
  subset: Subset.Subset,
  edges: ReadonlyArray<string | EdgeSelect>
): Stream.Stream<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> =>
  observeWith(
    view,
    fieldMappingStrategy(selectRelationships(registry, collectionName, edges)),
    subset
  );

/**
 * Keep the foreign windows of a subset's selected edges registered for the
 * scope's lifetime, without resolving the join — what an explicit pin with
 * `include` holds (ADR-0029 section 2): {@link related}'s reconcile loop
 * alone, no rows materialised.
 */
export const trackEdges = (
  engine: ClientEngine,
  registry: Collection.CollectionRegistry,
  collectionName: string,
  subset: Subset.Subset,
  edges: ReadonlyArray<string | EdgeSelect>
): Effect.Effect<void, never, Scope.Scope> =>
  trackWith(
    engine,
    fieldMappingStrategy(selectRelationships(registry, collectionName, edges)),
    subset
  );

/**
 * Auto-subscribing relational read over a subset's declared relationships: syncs
 * the base and the narrowed foreign subsets, tracks the live linkage, and tears
 * the subscriptions down when the scope closes. The stream fails with the
 * {@link ClientView.ClientViewError} of a read it is joined from.
 */
export const related = (
  engine: ClientEngine,
  registry: Collection.CollectionRegistry,
  collectionName: string,
  subset: Subset.Subset,
  edges: ReadonlyArray<string | EdgeSelect>
): Effect.Effect<
  Stream.Stream<ReadonlyArray<RelatedRow>, ClientView.ClientViewError>,
  never,
  Scope.Scope
> =>
  relatedWith(
    engine,
    fieldMappingStrategy(selectRelationships(registry, collectionName, edges)),
    subset
  );

/**
 * Rewrite every `Predicate.exists` node over a locally-synced collection to an
 * `In` over its `localField`, materialising the matching `foreignField` values
 * from the engine's local rows — the client-side analogue of the server's
 * `Predicate.resolveExists`. Once the foreign collection is synced, a subset
 * filtered by `Predicate.exists` evaluates correctly on the client.
 */
export const resolveExistsLocally = (
  view: ClientView.Reader,
  predicate: Predicate.Predicate
): Effect.Effect<Predicate.Predicate, ClientView.ClientViewError> =>
  Predicate.resolveExists(predicate, (node) =>
    view.query(Subset.make({ collection: node.collection })).pipe(
      Effect.map((rows) =>
        Predicate.existsValues(
          node,
          rows.map((row) => row.value)
        )
      )
    )
  );
