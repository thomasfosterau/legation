/**
 * CollectionIndex
 *
 * Secondary field-value indexes over a collection's confirmed rows: a hash
 * index answers `eq`/`In`/`IsNull` and an ordered index answers
 * range `Compare`s, so a subset's `where` resolves against `O(hits)`
 * candidates instead of a full collection scan. Purely in-memory
 * acceleration — never the source of truth (the confirmed rows in
 * `ClientStore` are) — rebuilt from a full snapshot (`rebuild`) or maintained
 * incrementally from the same row deltas the engine's change hub already
 * carries (`upsertRow`/`deleteRow`/`clear`).
 *
 * `evaluate` is the planner in front of `Subset.apply`'s full-scan filter: it
 * decomposes a predicate's top-level `And` conjuncts, narrows via the index
 * for every indexable one (`eq`/`In` on a hash-indexed field, `IsNull`, range
 * `Compare`s on an ordered one), intersects the hits, and runs the residual
 * (non-indexable) conjuncts through `Predicate.test` over just those
 * candidates. Range conjuncts on the same field merge into one bounded scan
 * (and into nothing beside an `eq` on that field, whose bucket is narrower).
 * A predicate with no indexable conjunct returns `undefined` — the caller's
 * cue to fall back to the full scan.
 *
 * Semantics match `Predicate.evaluate` exactly (ADR-0028), which is what the
 * property test proves over the differential corpus: NULL and absent rows
 * share one bucket (rule (b)) that no `eq`/`In`/range lookup ever returns —
 * every such comparison is unknown on a NULL field, and unknown never
 * matches — and that `IsNull` reads directly; a `Compare` with a `null`
 * literal narrows to the empty set (unknown for every row); range lookups
 * consult only same-typed rows (a number index for a number literal, a string
 * index for a string literal, the two boolean buckets for a boolean literal),
 * mirroring rule (d)'s unknown on a type mismatch; sorted runs order text by
 * code point (rule (c)). `ne`, `NotIn` and `IS NOT NULL` do not narrow — each
 * is the complement of a bucket plus three-valued handling — so they stay
 * residual conjuncts, evaluated by `Predicate.test` over the candidates.
 */

import * as Array from "effect/Array";
import * as Order from "effect/Order";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type { RowId } from "./Collection.js";
import * as RowPredicate from "./Predicate.js";

/** One sorted entry in a range index: value plus the row id it belongs to. */
interface SortedEntry {
  readonly value: number | string;
  readonly id: RowId;
}

/** A single indexed field: hash buckets plus type-partitioned sorted runs for range queries. */
interface FieldIndex {
  readonly field: string;
  /** Exact non-null value → row ids. */
  readonly byValue: Map<unknown, Set<RowId>>;
  /** Rows whose field is NULL or absent — one bucket, per ADR-0028 rule (b). */
  readonly nulls: Set<RowId>;
  /** Rows whose value is a `number`, sorted ascending (value, then id). */
  readonly numbers: Array<SortedEntry>;
  /** Rows whose value is a `string`, sorted ascending by code point (value, then id). */
  readonly strings: Array<SortedEntry>;
  /** Each indexed row's last-seen raw field value, so an update/delete finds its old bucket. */
  readonly current: Map<RowId, unknown>;
}

/** A collection's secondary index: one {@link FieldIndex} per declared/auto-discovered field. */
export interface CollectionIndex {
  readonly fields: ReadonlyMap<string, FieldIndex>;
}

const EMPTY_IDS: ReadonlySet<RowId> = new Set();

const emptyField = (field: string): FieldIndex => ({
  field,
  byValue: new Map(),
  nulls: new Set(),
  numbers: [],
  strings: [],
  current: new Map(),
});

/** Build an empty index over the given field names. */
export const empty = (fields: Iterable<string>): CollectionIndex => ({
  fields: new Map([...fields].map((field) => [field, emptyField(field)])),
});

/** The field names this index covers. */
export const fieldNames = (index: CollectionIndex): ReadonlySet<string> =>
  new Set(index.fields.keys());

// ─── Ordered maintenance (binary search insert/remove/range) ────────────────

/** Order two sorted-run values; each run holds one type, so `compareLiterals` always answers. */
const valueOrder = (left: number | string, right: number | string): number =>
  RowPredicate.compareLiterals(left, right) ?? 0;

const entryOrder = (left: SortedEntry, right: SortedEntry): number => {
  const byValue = valueOrder(left.value, right.value);
  return byValue !== 0 ? byValue : RowPredicate.compareText(left.id, right.id);
};

const lowerBoundOf = (arr: ReadonlyArray<SortedEntry>, probe: SortedEntry): number => {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const entry = arr[mid];
    if (entry !== undefined && entryOrder(entry, probe) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const insertSorted = (arr: Array<SortedEntry>, entry: SortedEntry): void => {
  arr.splice(lowerBoundOf(arr, entry), 0, entry);
};

const removeSorted = (arr: Array<SortedEntry>, entry: SortedEntry): void => {
  const at = lowerBoundOf(arr, entry);
  const found = arr[at];
  if (found !== undefined && found.value === entry.value && found.id === entry.id) {
    arr.splice(at, 1);
  }
};

/** First index whose value is `>= value` (or `> value` when `strict`). */
const lowerBoundValue = (
  arr: ReadonlyArray<SortedEntry>,
  value: number | string,
  strict: boolean
): number => {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const entry = arr[mid];
    const ordered = entry === undefined ? 1 : valueOrder(entry.value, value);
    if (strict ? ordered <= 0 : ordered < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** The ids of `arr`'s entries in `[start, end)`. */
const idsBetween = (
  arr: ReadonlyArray<SortedEntry>,
  start: number,
  end: number
): ReadonlySet<RowId> => {
  const ids = new Set<RowId>();
  for (let index = start; index < end; index++) {
    const entry = arr[index];
    if (entry !== undefined) ids.add(entry.id);
  }
  return ids;
};

/** One end of a range scan: the bound value and whether it excludes equality. */
interface Bound {
  readonly value: number | string;
  readonly strict: boolean;
}

/** A range over one sorted run; a `None` end is unbounded. */
interface Range {
  readonly lower: Option.Option<Bound>;
  readonly upper: Option.Option<Bound>;
}

const UNBOUNDED: Range = { lower: Option.none(), upper: Option.none() };

/** The tighter of two bounds: the one `prefer` picks by value, the strict one on a tie. */
const tighter =
  (prefer: (ordered: number) => boolean) =>
  (current: Option.Option<Bound>, next: Bound): Bound =>
    Option.match(current, {
      onNone: () => next,
      onSome: (bound) => {
        const ordered = valueOrder(next.value, bound.value);
        if (ordered !== 0) return prefer(ordered) ? next : bound;
        return next.strict ? next : bound;
      },
    });

/** The larger lower bound. */
const tighterLower = tighter((ordered) => ordered > 0);
/** The smaller upper bound. */
const tighterUpper = tighter((ordered) => ordered < 0);

/** Narrow `range` by one range operator; `eq`/`ne` leave it unchanged. */
const narrowRange = (range: Range, op: RowPredicate.Comparison, value: number | string): Range => {
  if (op === "gt" || op === "gte") {
    return {
      ...range,
      lower: Option.some(tighterLower(range.lower, { value, strict: op === "gt" })),
    };
  }
  if (op === "lt" || op === "lte") {
    return {
      ...range,
      upper: Option.some(tighterUpper(range.upper, { value, strict: op === "lt" })),
    };
  }
  return range;
};

/** The ids of the entries `range` admits, found with two binary searches. */
const scanRange = (arr: ReadonlyArray<SortedEntry>, range: Range): ReadonlySet<RowId> => {
  const start = Option.match(range.lower, {
    onNone: () => 0,
    onSome: (bound) => lowerBoundValue(arr, bound.value, bound.strict),
  });
  const end = Option.match(range.upper, {
    onNone: () => arr.length,
    onSome: (bound) => lowerBoundValue(arr, bound.value, !bound.strict),
  });
  return end <= start ? EMPTY_IDS : idsBetween(arr, start, end);
};

// ─── Field-index maintenance ─────────────────────────────────────────────────

/** Forget one row's field value, removing its sorted entry with `remove` (from a sorted run, or one not yet sorted). */
const unindexField = (
  fi: FieldIndex,
  id: RowId,
  remove: (arr: Array<SortedEntry>, entry: SortedEntry) => void
): void => {
  if (!fi.current.has(id)) return;
  const old = fi.current.get(id);
  if (RowPredicate.isNullish(old)) {
    fi.nulls.delete(id);
  } else {
    const bucket = fi.byValue.get(old);
    if (bucket !== undefined) {
      bucket.delete(id);
      if (bucket.size === 0) fi.byValue.delete(old);
    }
    if (Predicate.isNumber(old)) remove(fi.numbers, { value: old, id });
    else if (Predicate.isString(old)) remove(fi.strings, { value: old, id });
  }
  fi.current.delete(id);
};

/** {@link entryOrder} as an `Order`, the comparator `insertSorted` keeps. */
const byEntry: Order.Order<SortedEntry> = Order.make((left, right) => {
  const ordered = entryOrder(left, right);
  return ordered < 0 ? -1 : ordered > 0 ? 1 : 0;
});

/** Sort a run the index owns, writing the result back into the same array. */
const sortInPlace = (arr: Array<SortedEntry>): void => {
  Array.forEach(Array.sort(arr, byEntry), (entry, index) => {
    arr[index] = entry;
  });
};

const pushEntry = (arr: Array<SortedEntry>, entry: SortedEntry): void => {
  arr.push(entry);
};

/** Remove an entry from a run not yet sorted: a linear search, taken only for a repeated id. */
const removeUnsorted = (arr: Array<SortedEntry>, entry: SortedEntry): void => {
  const at = arr.findIndex((found) => found.value === entry.value && found.id === entry.id);
  if (at >= 0) arr.splice(at, 1);
};

/** Record one row's field value, placing a sorted entry with `place` (sorted insert, or an append the caller sorts). */
const indexField = (
  fi: FieldIndex,
  id: RowId,
  rowValue: unknown,
  place: (arr: Array<SortedEntry>, entry: SortedEntry) => void
): void => {
  const raw = RowPredicate.fieldValue(rowValue, fi.field);
  fi.current.set(id, raw);
  if (RowPredicate.isNullish(raw)) {
    fi.nulls.add(id);
    return;
  }
  const bucket = fi.byValue.get(raw);
  if (bucket === undefined) fi.byValue.set(raw, new Set([id]));
  else bucket.add(id);
  if (Predicate.isNumber(raw)) place(fi.numbers, { value: raw, id });
  else if (Predicate.isString(raw)) place(fi.strings, { value: raw, id });
};

const clearField = (fi: FieldIndex): void => {
  fi.byValue.clear();
  fi.nulls.clear();
  fi.numbers.length = 0;
  fi.strings.length = 0;
  fi.current.clear();
};

// ─── Collection-level maintenance ────────────────────────────────────────────

/** Index (or re-index) one row across every field this index covers. */
export const upsertRow = (index: CollectionIndex, id: RowId, value: unknown): void => {
  for (const fi of index.fields.values()) {
    unindexField(fi, id, removeSorted);
    indexField(fi, id, value, insertSorted);
  }
};

/** Remove one row from every field this index covers. */
export const deleteRow = (index: CollectionIndex, id: RowId): void => {
  for (const fi of index.fields.values()) unindexField(fi, id, removeSorted);
};

/** Drop every indexed row (a `Clear` patch op, or the prelude to {@link rebuild}). */
export const clear = (index: CollectionIndex): void => {
  for (const fi of index.fields.values()) clearField(fi);
};

/**
 * Rebuild the index from a full row snapshot (boot, `Rebuild`, store-version
 * bust). Equivalent to {@link upsertRow} for each row in turn (a repeated id
 * keeps its last value), but each sorted run is appended to and sorted once,
 * so the rebuild is `O(n log n)` rather than a splice per row.
 */
export const rebuild = (
  index: CollectionIndex,
  rows: Iterable<{ readonly id: RowId; readonly value: unknown }>
): void => {
  clear(index);
  const snapshot = Array.fromIterable(rows);
  Array.forEach(index.fields.values(), (fi) => {
    Array.forEach(snapshot, (row) => {
      unindexField(fi, row.id, removeUnsorted);
      indexField(fi, row.id, row.value, pushEntry);
    });
    sortInPlace(fi.numbers);
    sortInPlace(fi.strings);
  });
};

// ─── Planning ────────────────────────────────────────────────────────────────

/** A narrowed candidate set plus the predicate still to test over it. */
export interface Plan {
  readonly candidateIds: ReadonlySet<RowId>;
  readonly residual: RowPredicate.Predicate;
}

/** The rows holding exactly `value`; a `null` literal matches no row (unknown everywhere). */
const hashLookup = (fi: FieldIndex, value: RowPredicate.Literal): ReadonlySet<RowId> =>
  value === null ? EMPTY_IDS : (fi.byValue.get(value) ?? EMPTY_IDS);

const hashLookupIn = (
  fi: FieldIndex,
  values: ReadonlyArray<RowPredicate.Literal>
): ReadonlySet<RowId> => {
  if (Array.isReadonlyArrayEmpty(values)) return EMPTY_IDS;
  const ids = new Set<RowId>();
  for (const value of values) for (const id of hashLookup(fi, value)) ids.add(id);
  return ids;
};

/**
 * A range `Compare` against a boolean literal, from the two boolean buckets:
 * Postgres orders `false < true` (ADR-0028 section 3), so the matching side
 * is whichever of the two values the operator admits.
 */
const booleanRangeIds = (
  fi: FieldIndex,
  op: RowPredicate.Comparison,
  value: boolean
): ReadonlySet<RowId> =>
  hashLookupIn(
    fi,
    [false, true].filter((candidate) =>
      RowPredicate.holds(op, RowPredicate.compareLiterals(candidate, value) ?? 0)
    )
  );

type CompareNode = Extract<RowPredicate.Predicate, { readonly _tag: "Compare" }>;

/** The ids a `Compare` conjunct narrows to on an indexed field, or `undefined` for `ne`. */
const compareIds = (fi: FieldIndex, conjunct: CompareNode): ReadonlySet<RowId> | undefined => {
  if (conjunct.op === "ne") return undefined; // complement of a bucket isn't narrowing
  if (conjunct.value === null) return EMPTY_IDS; // unknown for every row (ADR-0028 §5)
  if (conjunct.op === "eq") return hashLookup(fi, conjunct.value);
  if (Predicate.isNumber(conjunct.value)) {
    return scanRange(fi.numbers, narrowRange(UNBOUNDED, conjunct.op, conjunct.value));
  }
  if (Predicate.isString(conjunct.value)) {
    return scanRange(fi.strings, narrowRange(UNBOUNDED, conjunct.op, conjunct.value));
  }
  return booleanRangeIds(fi, conjunct.op, conjunct.value);
};

/** Apply `narrow` to the field's index when the field is indexed; `undefined` otherwise. */
const onField = (
  index: CollectionIndex,
  field: string,
  narrow: (fi: FieldIndex) => ReadonlySet<RowId> | undefined
): ReadonlySet<RowId> | undefined => {
  const fi = index.fields.get(field);
  return fi === undefined ? undefined : narrow(fi);
};

const conjunctIdsOf = Match.fn(
  (conjunct: RowPredicate.Predicate, _index: CollectionIndex) => conjunct
).pipe(
  Match.tag("Compare", (conjunct, _, index) =>
    onField(index, conjunct.field, (fi) => compareIds(fi, conjunct))
  ),
  Match.tag("In", (conjunct, _, index) =>
    onField(index, conjunct.field, (fi) => hashLookupIn(fi, conjunct.values))
  ),
  Match.tag("IsNull", (conjunct, _, index) =>
    // `IS NOT NULL` is the complement of a bucket: not narrowing.
    conjunct.negated === true ? undefined : onField(index, conjunct.field, (fi) => fi.nulls)
  ),
  Match.orElse((): ReadonlySet<RowId> | undefined => undefined)
);

/**
 * The narrowed id set an indexable conjunct yields, or `undefined` when it
 * can't narrow. Only `Compare`, `In` and a non-negated `IsNull` narrow; every
 * other node (`NotIn`, `Not`, `Or`, …) is residual by default, which is also
 * the safe answer for any node added later.
 */
const conjunctIds = (
  index: CollectionIndex,
  conjunct: RowPredicate.Predicate
): ReadonlySet<RowId> | undefined => conjunctIdsOf(conjunct, index);

// ─── Range merging ───────────────────────────────────────────────────────────

const isRangeOp = (op: RowPredicate.Comparison): boolean =>
  op === "gt" || op === "gte" || op === "lt" || op === "lte";

type Run = "numbers" | "strings";

/** A number or string range `Compare` on an indexed field: the conjuncts {@link rangeGroupIds} merges. */
const isMergeableRange = (
  index: CollectionIndex,
  conjunct: RowPredicate.Predicate
): conjunct is CompareNode =>
  Predicate.isTagged(conjunct, "Compare") &&
  isRangeOp(conjunct.op) &&
  (Predicate.isNumber(conjunct.value) || Predicate.isString(conjunct.value)) &&
  index.fields.has(conjunct.field);

/** The range conjuncts on one field over one sorted run, merged into one range. */
interface RangeGroup {
  readonly field: string;
  readonly run: Run;
  readonly range: Range;
  readonly conjuncts: ReadonlyArray<CompareNode>;
}

const groupRanges = (ranges: ReadonlyArray<CompareNode>): ReadonlyArray<RangeGroup> =>
  Record.values(
    Array.groupBy(
      ranges,
      (conjunct) => `${Predicate.isNumber(conjunct.value) ? "n" : "s"}:${conjunct.field}`
    )
  ).map((conjuncts): RangeGroup => ({
    field: conjuncts[0].field,
    run: Predicate.isNumber(conjuncts[0].value) ? "numbers" : "strings",
    range: Array.reduce(conjuncts, UNBOUNDED, (range, conjunct) =>
      Predicate.isNumber(conjunct.value) || Predicate.isString(conjunct.value)
        ? narrowRange(range, conjunct.op, conjunct.value)
        : range
    ),
    conjuncts,
  }));

/** Whether `literal` satisfies every conjunct of a range group (a type mismatch never does). */
const admits = (group: RangeGroup, literal: RowPredicate.Literal): boolean =>
  group.conjuncts.every((conjunct) => {
    const ordered = RowPredicate.compareLiterals(literal, conjunct.value);
    return ordered !== undefined && RowPredicate.holds(conjunct.op, ordered);
  });

/**
 * The narrowed id sets for a conjunction's range conjuncts: one bounded scan
 * per (field, run), so `qty >= 990 and qty < 995` walks only the rows in
 * `[990, 995)` instead of intersecting two half-open scans. Where the same
 * field also has an `eq` conjunct, its hash bucket already narrows further:
 * the range then contributes nothing when every `eq` literal lies inside it,
 * and the empty set when one does not (every row holding that value fails).
 */
const rangeGroupIds = (
  index: CollectionIndex,
  conjuncts: ReadonlyArray<RowPredicate.Predicate>,
  ranges: ReadonlyArray<CompareNode>
): ReadonlyArray<ReadonlySet<RowId>> =>
  groupRanges(ranges).flatMap((group) => {
    const equals = conjuncts.flatMap((conjunct) =>
      Predicate.isTagged(conjunct, "Compare") &&
      conjunct.op === "eq" &&
      conjunct.field === group.field &&
      conjunct.value !== null
        ? [conjunct.value]
        : []
    );
    if (Array.isReadonlyArrayNonEmpty(equals)) {
      return equals.every((literal) => admits(group, literal)) ? [] : [EMPTY_IDS];
    }
    const fi = index.fields.get(group.field);
    return fi === undefined ? [] : [scanRange(fi[group.run], group.range)];
  });

const intersect = (sets: ReadonlyArray<ReadonlySet<RowId>>): ReadonlySet<RowId> => {
  const bySize = Array.sortWith(sets, (set) => set.size, Order.Number);
  const [smallest, ...rest] = bySize;
  if (smallest === undefined) return EMPTY_IDS;
  if (Array.isReadonlyArrayEmpty(rest)) return smallest;
  const result = new Set<RowId>();
  for (const id of smallest) {
    if (rest.every((set) => set.has(id))) result.add(id);
  }
  return result;
};

/**
 * Plan a predicate's evaluation against this index: decompose top-level `And`
 * conjuncts, narrow every indexable one, and intersect. Returns `undefined`
 * when no conjunct narrows — the caller's cue to fall back to a full scan.
 */
export const plan = (
  index: CollectionIndex,
  predicate: RowPredicate.Predicate
): Plan | undefined => {
  const conjuncts = Predicate.isTagged(predicate, "And") ? predicate.predicates : [predicate];
  const ranges = conjuncts.filter((conjunct) => isMergeableRange(index, conjunct));
  const narrowing: Array<ReadonlySet<RowId>> = [...rangeGroupIds(index, conjuncts, ranges)];
  const residual: Array<RowPredicate.Predicate> = [];
  for (const conjunct of conjuncts) {
    if (isMergeableRange(index, conjunct)) continue;
    const ids = conjunctIds(index, conjunct);
    if (ids === undefined) residual.push(conjunct);
    else narrowing.push(ids);
  }
  if (Array.isReadonlyArrayEmpty(narrowing)) return undefined;
  return {
    candidateIds: intersect(narrowing),
    residual: Array.isReadonlyArrayEmpty(residual)
      ? RowPredicate.always
      : RowPredicate.and(...residual),
  };
};

/**
 * Evaluate a predicate against `rowsById` using the index: `undefined` when
 * the predicate has no indexable conjunct (full-scan fallback), otherwise the
 * exact rows `rowsById` values filtered by `predicate` would yield — just
 * computed from `O(hits)` candidates instead of every row.
 */
export const evaluate = <R extends { readonly id: RowId; readonly value: unknown }>(
  index: CollectionIndex,
  rowsById: ReadonlyMap<RowId, R>,
  predicate: RowPredicate.Predicate
): ReadonlyArray<R> | undefined => {
  const found = plan(index, predicate);
  if (found === undefined) return undefined;
  const results: Array<R> = [];
  for (const id of found.candidateIds) {
    const row = rowsById.get(id);
    if (row !== undefined && RowPredicate.test(found.residual, row.value)) results.push(row);
  }
  return results;
};
