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
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Record from "effect/Record";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Collection from "./Collection.js";
import * as Background from "./internal/Background.js";
import type { ClientEngine, LocalRow } from "./ClientEngine.js";
import type * as ClientView from "./ClientView.js";
import * as RowPredicate from "./Predicate.js";
import * as Subset from "./Subset.js";

/** A resolved relationship: a row value, a list of them, `null`, or `undefined`. */
export type RelatedValue = LocalRow["value"] | ReadonlyArray<LocalRow["value"]> | null | undefined;

/**
 * A row reached through a reference that may name any of several types (a
 * `oneOf` or `links` edge), with the type and id the reference holds: what
 * tells one type's row from another's.
 */
export interface Linked<Type extends string = string, Value = LocalRow["value"]> {
  readonly type: Type;
  readonly id: string;
  readonly value: Value;
}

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
  readonly collection: string;
  readonly field: string;
  readonly ids: ReadonlySet<RowPredicate.Literal>;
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
  readonly where?: RowPredicate.Predicate;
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
  Predicate.isString(input) ? { name: input } : input;

/**
 * What a target is keyed by: its collection and the field its rows are
 * matched on. Two edges of one read may reach the same collection by
 * different fields (a node's `parent`, by id, and its `children`, by
 * `parentId`), and each is its own target.
 */
export const targetKey = (collection: string, field: string): string => `${collection}\0${field}`;

/** Targets, each under its {@link targetKey}. */
export const targetsOf = (targets: ReadonlyArray<Target>): ReadonlyMap<string, Target> =>
  new Map(targets.map((target) => [targetKey(target.collection, target.field), target]));

/** The rows of one target, grouped by the pinned field's value. */
type Buckets = ReadonlyMap<JoinKey, ReadonlyArray<LocalRow>>;

/**
 * The lookup the plumbing maintains: for each target, by its
 * {@link targetKey}, the collection's current rows grouped by the pinned
 * `foreignField` value. A `resolveRow` strategy reads related rows out of it
 * by the base row's join key.
 */
export type CollectionIndex = ReadonlyMap<string, Buckets>;

/**
 * The resolution strategy the generic plumbing is parameterised by. `targets`
 * decides which foreign rows to pin (a collection, a `foreignField` and its
 * values, under their {@link targetKey}); `resolveRow` turns the maintained {@link CollectionIndex} into a base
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

/**
 * A join key: the literal value of the pinned field (ADR-0028), or `null`
 * for a NULL, absent or non-literal one.
 */
type JoinKey = RowPredicate.Literal;

const keyOfValue = (value: LocalRow["value"], field: string): JoinKey => {
  const key = RowPredicate.fieldValue(value, field);
  return RowPredicate.isLiteral(key) ? key : null;
};

/** Group a collection's rows by the value of one field (the pinned join key). */
const groupByField = (
  rows: ReadonlyArray<LocalRow>,
  field: string
): Map<JoinKey, ReadonlyArray<LocalRow>> =>
  Array.reduce(rows, new Map<JoinKey, Array<LocalRow>>(), (map, row) => {
    const key = keyOfValue(row.value, field);
    const bucket = map.get(key);
    if (bucket === undefined) map.set(key, [row]);
    else bucket.push(row);
    return map;
  });

/** Two resolved relationship values are equal when they share row references. */
const sameRelated = (left: RelatedValue, right: RelatedValue): boolean => {
  if (left === right) return true;
  if (globalThis.Array.isArray(left) && globalThis.Array.isArray(right)) {
    return left.length === right.length && left.every((row, index) => row === right[index]);
  }
  return false;
};

/** Two joins are equal when base rows and every resolved relationship match by reference. */
const sameJoin = (left: ReadonlyArray<RelatedRow>, right: ReadonlyArray<RelatedRow>): boolean =>
  left.length === right.length &&
  left.every((row, index) => {
    const other = right[index];
    if (other === undefined || row.id !== other.id || row.value !== other.value) return false;
    const names = Record.keys(row.related);
    return (
      names.length === Record.keys(other.related).length &&
      names.every((name) => sameRelated(row.related[name], other.related[name]))
    );
  });

// ─── Field-mapping strategy ──────────────────────────────────────────────────

/** The per-parent window a selected relationship pins, when it does. */
const windowOf = (
  relationship: Collection.KeyedRelationship & { readonly first?: number }
): Option.Option<NonNullable<Target["window"]>> =>
  relationship.kind === "paginated" &&
  relationship.first !== undefined &&
  relationship.order !== undefined &&
  Array.isReadonlyArrayNonEmpty(relationship.order)
    ? Option.some({ orderBy: relationship.order, limit: relationship.first })
    : Option.none();

/** The rows of a bucket that meet an edge's `where` (all of them without one). */
const meeting = (
  rows: ReadonlyArray<LocalRow>,
  where: Option.Option<RowPredicate.Predicate>
): ReadonlyArray<LocalRow> =>
  Option.match(where, {
    onNone: () => rows,
    onSome: (condition) =>
      Array.filter(rows, (row) =>
        Option.getOrElse(RowPredicate.evaluate(condition, row.value), () => false)
      ),
  });

/** A target's key condition, ANDed with its `where` when it has one. */
const conditioned = (target: Target, key: RowPredicate.Predicate): RowPredicate.Predicate =>
  target.where === undefined ? key : RowPredicate.and(key, target.where);

/** Collect the non-null `localField` values a relationship pins. */
const pinIds = (
  ids: Set<RowPredicate.Literal>,
  baseRows: ReadonlyArray<LocalRow>,
  localField: string
): void => {
  for (const row of baseRows) {
    const value = RowPredicate.fieldValue(row.value, localField);
    if (RowPredicate.isLiteral(value)) ids.add(value);
  }
};

/**
 * A resolution strategy over declared field mappings: `targets` pins each
 * relationship's foreign collection by its `foreignField` and the base rows'
 * `localField` values; `resolveRow` looks each base row up in the index by its
 * `localField` value, yielding the single foreign row (`"one"`) or the array of
 * them (`"many"`). A linked relationship pins and resolves the rows its base
 * rows reference, each as a {@link Linked}.
 *
 * A `"paginated"` relationship carrying a `first` pins a **windowed** target
 * (its declared order + the read's limit — ADR-0024). When two relationships
 * pin the same collection by the same field, the target falls back to the
 * unwindowed superset: sound, merely over-syncs.
 */
export const fieldMappingStrategy = (
  relationships: ReadonlyArray<Collection.Relationship & { readonly first?: number }>
): Strategy => ({
  targets: (baseRows, index) => {
    const entries = new Map<string, TargetEntry>();
    const pin = (first: Omit<TargetEntry, "ids" | "indirect">, indirect: boolean): TargetEntry => {
      const key = targetKey(first.collection, first.field);
      const existing = entries.get(key);
      if (existing === undefined) {
        const entry = { ...first, ids: new Set<RowPredicate.Literal>(), indirect };
        entries.set(key, entry);
        return entry;
      }
      // A second relationship pinning the same rows by the same field: fall
      // back to the unwindowed, unconditioned superset (sound, merely over-syncs).
      existing.window = Option.none();
      existing.where = Option.none();
      existing.indirect = existing.indirect || indirect;
      return existing;
    };
    for (const relationship of relationships) {
      if (Collection.isLinked(relationship)) {
        // Only the collections the references name: the others hold no row to join.
        pinLinks(relationship, baseRows, (target) =>
          pin(
            {
              collection: target.collection,
              field: target.foreignField,
              window: Option.none(),
              where: Option.none(),
            },
            false
          )
        );
        continue;
      }
      const through = relationship.through;
      if (through === undefined) {
        const entry = pin(
          {
            collection: relationship.collection,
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
        {
          collection: through.collection,
          field: through.parentField,
          window: Option.none(),
          where: Option.fromUndefinedOr(through.where),
        },
        false
      );
      pinIds(join.ids, baseRows, relationship.localField);
      // The targets are pinned by the join rows held, read through the index.
      const targets = pin(
        {
          collection: relationship.collection,
          field: relationship.foreignField,
          window: Option.none(),
          where: Option.none(),
        },
        true
      );
      const buckets = index?.get(targetKey(through.collection, through.parentField));
      if (buckets !== undefined) {
        Array.forEach(baseRows, (row) =>
          pinIds(targets.ids, joinRowsOf(buckets, row, relationship, through), through.targetField)
        );
      }
    }
    const map = new Map<string, Target>();
    for (const [key, entry] of entries) {
      map.set(key, {
        collection: entry.collection,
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
      if (Collection.isLinked(relationship)) {
        const linked = linkedRows(index, baseRow, relationship);
        related[relationship.name] = relationship.kind === "oneOf" ? (linked[0] ?? null) : linked;
        continue;
      }
      const through = relationship.through;
      if (through !== undefined) {
        related[relationship.name] = throughValues(index, baseRow, relationship, through);
        continue;
      }
      const bucket = index
        .get(targetKey(relationship.collection, relationship.foreignField))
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

/** Pin the rows a linked relationship's base rows reference, each in the collection its type names. */
const pinLinks = (
  relationship: Collection.LinkedRelationship,
  baseRows: ReadonlyArray<LocalRow>,
  pin: (target: Collection.LinkTarget) => { readonly ids: Set<RowPredicate.Literal> }
): void => {
  const links = Array.groupBy(
    baseRows.flatMap((row) => Collection.linksOf(relationship, row)),
    (link) => link.type
  );
  for (const target of relationship.targets) {
    const named = links[target.collection];
    if (named === undefined) continue;
    const { ids } = pin(target);
    for (const link of named) ids.add(link.id);
  }
};

/**
 * The {@link Linked} form of a row, one object per row value, so a join that
 * resolves the same row twice compares equal by reference.
 */
const linkedForms = new WeakMap<object, Linked>();

const linkedOf = (link: Collection.Link, value: LocalRow["value"]): Linked => {
  const known = Predicate.isObject(value) ? linkedForms.get(value) : undefined;
  if (known !== undefined && known.type === link.type && known.id === link.id) return known;
  const linked = { type: link.type, id: link.id, value };
  if (Predicate.isObject(value)) linkedForms.set(value, linked);
  return linked;
};

/** The rows a base row references for a linked relationship, in its order; one not held yet contributes nothing. */
const linkedRows = (
  index: CollectionIndex,
  baseRow: LocalRow,
  relationship: Collection.LinkedRelationship
): ReadonlyArray<Linked> =>
  Collection.linksOf(relationship, baseRow).flatMap((link) => {
    const target = relationship.targets.find(({ collection }) => collection === link.type);
    const row =
      target === undefined
        ? undefined
        : index.get(targetKey(target.collection, target.foreignField))?.get(link.id)?.[0];
    return row === undefined ? [] : [linkedOf(link, row.value)];
  });

/** One target as {@link fieldMappingStrategy} gathers it. */
interface TargetEntry {
  collection: string;
  field: string;
  ids: Set<RowPredicate.Literal>;
  window: Option.Option<NonNullable<Target["window"]>>;
  where: Option.Option<RowPredicate.Predicate>;
  indirect: boolean;
}

/** A base row's join rows for a through relationship: its bucket, those meeting the join `where`. */
const joinRowsOf = (
  buckets: Buckets,
  baseRow: LocalRow,
  relationship: Collection.KeyedRelationship,
  through: Collection.Through
): ReadonlyArray<LocalRow> => {
  const bucket = buckets.get(joinKey(baseRow.value, relationship.localField));
  return meeting(bucket ?? [], Option.fromUndefinedOr(through.where));
};

/** A row's join key: the raw literal of `field`, as `groupByField` keys its buckets. */
const joinKey = keyOfValue;

/**
 * A base row's through-edge targets: its join rows, in their order, each
 * mapped to the target row its `targetField` names, each target once. A join
 * row whose target is not held yet contributes nothing.
 */
const throughValues = (
  index: CollectionIndex,
  baseRow: LocalRow,
  relationship: Collection.KeyedRelationship,
  through: Collection.Through
): ReadonlyArray<unknown> => {
  const buckets = index.get(targetKey(through.collection, through.parentField));
  const targets = index.get(targetKey(relationship.collection, relationship.foreignField));
  if (buckets === undefined || targets === undefined) return [];
  const joins = Collection.applySelect(
    joinRowsOf(buckets, baseRow, relationship, through),
    relationship.select
  );
  const reached = joins.flatMap((join) => {
    const target = targets.get(joinKey(join.value, through.targetField))?.[0];
    return target === undefined ? [] : [target];
  });
  return Array.dedupeWith(reached, (left, right) => left.id === right.id).map(
    (target) => target.value
  );
};

/** The declared relationships an edge selection picks (unknown names skipped). */
const selectRelationships = (
  registry: Collection.CollectionRegistry,
  collectionName: string,
  edges: ReadonlyArray<string | EdgeSelect>
): ReadonlyArray<Collection.Relationship & { readonly first?: number }> => {
  const all = Collection.relationshipsOf(registry, collectionName);
  return Array.flatMap(edges, (input) => {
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
 * Prime one index entry per target from the current local view:
 * only the pinned `foreignField IN (...)` rows, not the whole collection
 * — exactly what `resolveRow` ever looks up, and an `eq`/`In`
 * lookup the engine's secondary index can resolve without a full scan when
 * `target.field` is indexed. A target with no pinned ids needs no query.
 */
const primeInto = <E>(
  rowsOf: RowsOf<E>,
  targets: Iterable<readonly [string, Target]>,
  index: Map<string, Buckets>
): Effect.Effect<void, E> =>
  Effect.forEach(
    targets,
    ([key, target]) =>
      (target.ids.size === 0
        ? Effect.succeed<ReadonlyArray<LocalRow>>([])
        : rowsOf(
            Subset.make({
              collection: target.collection,
              where: RowPredicate.isIn(target.field, [...target.ids]),
            })
          )
      ).pipe(Effect.map((rows) => index.set(key, groupByField(rows, target.field)))),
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
    readonly index: Map<string, Buckets>;
    readonly targets: ReadonlyMap<string, Target>;
  },
  E
> {
  const index = new Map<string, Buckets>();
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
   * Apply a new base-page snapshot. `added`/`removed` are the targets, by
   * {@link targetKey}, whose collections the caller must start/stop
   * observing. `result` is the freshly hydrated page, or `undefined` while
   * any new target's collection has not yet delivered
   * its first snapshot (the join isn't fully primed yet).
   */
  readonly applyBase: (rows: ReadonlyArray<LocalRow>) => {
    readonly added: ReadonlyArray<ObservedTarget>;
    readonly removed: ReadonlyArray<string>;
    readonly result: ReadonlyArray<RelatedRow> | undefined;
  };
  /** Apply a new snapshot of one current target's collection. */
  readonly applyForeign: (
    key: string,
    rows: ReadonlyArray<LocalRow>
  ) => { readonly result: ReadonlyArray<RelatedRow> | undefined };
}

/** A target to observe: its {@link targetKey} and the collection its rows are in. */
export interface ObservedTarget {
  readonly key: string;
  readonly collection: string;
}

/** The targets a diff starts and stops observing. */
interface TargetDiff {
  readonly added: ReadonlyArray<ObservedTarget>;
  readonly removed: ReadonlyArray<string>;
}

/** One target's incrementally-maintained state. */
interface ForeignState {
  target: Target;
  /** Last-seen full snapshot, diffed against the next one to find the delta. */
  rowsById: Map<Collection.RowId, LocalRow>;
  /** `fk value → (row id → row)`, updated for only the touched key(s). */
  buckets: Map<JoinKey, Map<Collection.RowId, LocalRow>>;
  /** `fk value → rows`: the {@link CollectionIndex} entry, cached from `buckets`. */
  results: Map<JoinKey, ReadonlyArray<LocalRow>>;
}

/** The key set a base row pins in each target. */
const rowKeysOf = (
  strategy: Strategy,
  row: LocalRow
): ReadonlyMap<string, ReadonlySet<JoinKey>> => {
  const map = new Map<string, ReadonlySet<JoinKey>>();
  for (const [key, target] of strategy.targets([row])) map.set(key, target.ids);
  return map;
};

/** {@inheritDoc JoinEngine} */
export const makeJoinEngine = (strategy: Strategy): JoinEngine => {
  let baseOrder: ReadonlyArray<Collection.RowId> = [];
  const baseRowsById = new Map<Collection.RowId, LocalRow>();
  const baseKeysById = new Map<Collection.RowId, ReadonlyMap<string, ReadonlySet<JoinKey>>>();
  const resolvedById = new Map<Collection.RowId, RelatedRow>();
  const foreignByTarget = new Map<string, ForeignState>();
  const reverseIndex = new Map<string, Map<JoinKey, Set<Collection.RowId>>>();
  // New targets whose first snapshot hasn't arrived yet: while
  // non-empty the join is incompletely primed, so `result` stays `undefined`.
  const pendingTargets = new Set<string>();

  const indexView = (): CollectionIndex => {
    const map = new Map<string, Buckets>();
    for (const [key, state] of foreignByTarget) map.set(key, state.results);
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

  // Visit every (target, key) a row's key set touches, skipping targets
  // that aren't (or are no longer) held. `indexRow` and
  // `unindexRow` differ only in what they do at each (byKey, key) — this is
  // the shared traversal.
  const forEachIndexed = (
    keys: ReadonlyMap<string, ReadonlySet<JoinKey>>,
    transform: (byKey: Map<JoinKey, Set<Collection.RowId>>, key: JoinKey) => void
  ): void => {
    for (const [target, ids] of keys) {
      const byKey = reverseIndex.get(target);
      if (byKey === undefined) continue;
      for (const key of ids) transform(byKey, key);
    }
  };

  const indexRow = (id: Collection.RowId, keys: ReadonlyMap<string, ReadonlySet<JoinKey>>): void =>
    forEachIndexed(keys, (byKey, key) => {
      const set = byKey.get(key) ?? new Set<Collection.RowId>();
      set.add(id);
      byKey.set(key, set);
    });

  const unindexRow = (
    id: Collection.RowId,
    keys: ReadonlyMap<string, ReadonlySet<JoinKey>>
  ): void =>
    forEachIndexed(keys, (byKey, key) => {
      const set = byKey.get(key);
      if (set === undefined) return;
      set.delete(id);
      if (set.size === 0) byKey.delete(key);
    });

  const addTarget = (key: string, target: Target): void => {
    foreignByTarget.set(key, {
      target,
      rowsById: new Map(),
      buckets: new Map(),
      results: new Map(),
    });
    reverseIndex.set(key, new Map());
    pendingTargets.add(key);
  };

  const removeTarget = (key: string): void => {
    foreignByTarget.delete(key);
    reverseIndex.delete(key);
    pendingTargets.delete(key);
  };

  const currentOutput = (): ReadonlyArray<RelatedRow> =>
    baseOrder.flatMap((id) => {
      const row = resolvedById.get(id);
      return row === undefined ? [] : [row];
    });

  /**
   * Diff the target set (the `reconcile` pattern): start observing new
   * targets' collections, stop observing stale ones', leave the rest untouched.
   */
  const diffTargets = (nextTargets: ReadonlyMap<string, Target>): TargetDiff => {
    const added: Array<ObservedTarget> = [];
    const removed: Array<string> = [];
    for (const [key, target] of nextTargets) {
      const existing = foreignByTarget.get(key);
      if (existing === undefined) {
        addTarget(key, target);
        added.push({ key, collection: target.collection });
      } else {
        existing.target = target;
      }
    }
    for (const key of foreignByTarget.keys()) {
      if (!nextTargets.has(key)) {
        removeTarget(key);
        removed.push(key);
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
    return { added, removed, result: pendingTargets.size === 0 ? currentOutput() : undefined };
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
  ): ReadonlySet<JoinKey> => {
    const changedKeys = new Set<JoinKey>();
    const keyOf = (row: LocalRow): JoinKey => keyOfValue(row.value, state.target.field);
    const putInto = (key: JoinKey, row: LocalRow): void => {
      const bucket = state.buckets.get(key) ?? new Map<Collection.RowId, LocalRow>();
      bucket.set(row.id, row);
      state.buckets.set(key, bucket);
      state.results.set(key, [...bucket.values()]);
      changedKeys.add(key);
    };
    const removeFrom = (key: JoinKey, id: Collection.RowId): void => {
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

  /** The base row ids that depend on any of `changedKeys` in `target`. */
  const affectedByKeys = (
    target: string,
    changedKeys: ReadonlySet<JoinKey>
  ): ReadonlySet<Collection.RowId> => {
    const affected = new Set<Collection.RowId>();
    const byKey = reverseIndex.get(target);
    if (byKey === undefined) return affected;
    for (const key of changedKeys) {
      const ids = byKey.get(key);
      if (ids !== undefined) for (const id of ids) affected.add(id);
    }
    return affected;
  };

  const applyForeign: JoinEngine["applyForeign"] = (key, rows) => {
    const state = foreignByTarget.get(key);
    // A stale event for a target this base page no longer has.
    if (state === undefined) return { result: undefined };

    const changedKeys = diffForeignRows(state, rows);
    // The first snapshot for a new target always primes it,
    // even if it touches no base row yet (e.g. an empty foreign collection).
    const justPrimed = pendingTargets.delete(key);
    // Which base rows an indirect target touches goes through another
    // collection's rows: re-hydrate the page when one of its keys changes.
    const affected = Array.fromIterable(
      state.target.indirect === true && changedKeys.size > 0
        ? baseRowsById.keys()
        : affectedByKeys(key, changedKeys)
    );
    for (const id of affected) rehydrateById(id);

    if (pendingTargets.size > 0) return { result: undefined };
    if (Array.isReadonlyArrayEmpty(affected) && !justPrimed) return { result: undefined };
    return { result: currentOutput() };
  };

  return { applyBase, applyForeign };
};

/**
 * Pure from-scratch join: group every target's collection's given rows by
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
  const index = new Map<string, Buckets>();
  Array.forEach(targets, ([key, target]) =>
    index.set(key, groupByField(foreignRows.get(target.collection) ?? [], target.field))
  );
  return hydrate(strategy, base, index);
};

/** One raw snapshot arriving from the base subset or a targeted foreign collection. */
type JoinEvent =
  | { readonly _tag: "base"; readonly rows: ReadonlyArray<LocalRow> }
  | {
      readonly _tag: "foreign";
      readonly key: string;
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
      // One observer per target's collection; the stream's scope interrupts the rest.
      const collectionFibers = yield* FiberMap.make<string, void>();

      const startCollection = ({ collection, key }: ObservedTarget) =>
        FiberMap.run(
          collectionFibers,
          key,
          Stream.runForEach(view.observe(Subset.make({ collection })), (rows) =>
            Queue.offer(events, { _tag: "foreign", key, rows })
          ).pipe(endOnFailure)
        );

      const stopCollection = (key: string) => FiberMap.remove(collectionFibers, key);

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
              Predicate.isTagged(event, "base")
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
                : emit(engine.applyForeign(event.key, event.rows).result)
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
    .flatMap(([, target]) => {
      const { collection, window } = target;
      return window === undefined
        ? [
            Subset.make({
              collection,
              where: conditioned(target, RowPredicate.isIn(target.field, [...target.ids])),
            }),
          ]
        : [...target.ids].map((id) =>
            Subset.make({
              collection,
              where: conditioned(target, RowPredicate.eq(target.field, id)),
              orderBy: window.orderBy,
              limit: window.limit,
            })
          );
    });

/** The subsets of `list` that `others` lacks. A list may hold one per base row, so each is hashed once. */
const missingFrom = (
  list: ReadonlyArray<Subset.Subset>,
  others: ReadonlyArray<Subset.Subset>
): ReadonlyArray<Subset.Subset> => {
  const held = HashSet.fromIterable(others.map(Subset.hash));
  return Array.filter(list, (subset) => !HashSet.has(held, Subset.hash(subset)));
};

/** Diff subscribed vs desired foreign subsets; returns whether anything changed. */
const reconcile = Effect.fnUntraced(function* (
  engine: ClientEngine,
  subscribed: Ref.Ref<ReadonlyArray<Subset.Subset>>,
  desired: ReadonlyArray<Subset.Subset>
): Effect.fn.Return<boolean> {
  const previous = yield* Ref.get(subscribed);
  const stale = missingFrom(previous, desired);
  const fresh = missingFrom(desired, previous);
  yield* Effect.forEach(stale, (subset) => engine.unsubscribe(subset), {
    concurrency: 1,
    discard: true,
  });
  yield* Effect.forEach(fresh, (subset) => engine.subscribe(subset), {
    concurrency: 1,
    discard: true,
  });
  yield* Ref.set(subscribed, desired);

  return Array.isReadonlyArrayNonEmpty(stale) || Array.isReadonlyArrayNonEmpty(fresh);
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
        Effect.forEach([subset, ...subs], (state) => engine.unsubscribe(state), {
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
    ? [...declared.values()].flatMap((target) =>
        target.indirect === true
          ? []
          : [engine.observe(Subset.make({ collection: target.collection }))]
      )
    : [];
  yield* pullSoon;
  yield* refresh();
  yield* Effect.forkIn(
    Stream.runForEach(
      (Array.isReadonlyArrayNonEmpty(linking)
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
  const index = new Map<string, Buckets>();
  const fetchInto = (targets: Iterable<readonly [string, Target]>) => {
    const foreignSubsets = subsetsForTargets(targets);
    return (
      Array.isReadonlyArrayEmpty(foreignSubsets)
        ? Effect.succeed<ReadonlyArray<SourcedRow>>([])
        : fetchRows(foreignSubsets)
    ).pipe(
      Effect.map((foreign) =>
        Array.forEach(targets, ([key, target]) =>
          index.set(
            key,
            groupByField(
              foreign
                .filter((row) => row.collection === target.collection)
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
  predicate: RowPredicate.Predicate
): Effect.Effect<RowPredicate.Predicate, ClientView.ClientViewError> =>
  RowPredicate.resolveExists(predicate, (node) =>
    view.query(Subset.make({ collection: node.collection })).pipe(
      Effect.map((rows) =>
        RowPredicate.existsValues(
          node,
          rows.map((row) => row.value)
        )
      )
    )
  );
