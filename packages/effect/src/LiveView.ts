/**
 * LiveView
 *
 * A modular, incrementally-maintained materialized view: a subset's result
 * (filtered, sorted, windowed) kept current by row deltas instead of
 * re-scanning the collection. This is the caching/live-view primitive behind
 * paginated live queries, and the window is sliced from the maintained order,
 * so a change outside the page never re-sorts it.
 *
 * The maintained order lives in an {@link OrderedTree}, not a
 * copied array: `Subset.comparator`'s id tie-break makes every row's sort key
 * distinct, so locating the row a `put`/`del` touches is genuinely *O(log
 * n)* — including for an empty `orderBy`, where every row used to tie and
 * `indexOf` degraded to a full scan. The tree's own insert/remove are
 * *O(log n)* node allocations (path-copying, not an array rebuild), and
 * `result` reslices the window from it in *O(log n + window)* — so a change
 * outside the visible page costs the same as one inside it: locate, no
 * rebuild. The id index (`byId`) is a *second* tree, ordered by id instead of
 * by the subset's comparator: an absent id is an O(log n) no-op, and —
 * unlike a `Map`, whose `new Map(bigMap)` is O(n) — updating one entry never
 * touches the rest, which is what keeps a genuine-change `put`/`del` at
 * O(log n) instead of silently degrading to O(n) on a large collection.
 *
 * The view holds the *full* filtered + sorted matching set so the window
 * stays correct across the limit boundary (an insert can push a row out of
 * the page; a delete can pull the next one in) and so `retarget` can widen
 * or advance the window over the *same* maintained order — no
 * re-materialization, the TanStack-DB-style `setWindowFn` analogue for
 * `Subset`'s cursor/limit widening (`useConnection`'s "load more"). It is
 * pure data: every update returns a new view (or the same reference when
 * nothing changed), composing cleanly with an `Effect` `Stream`.
 *
 * In-window rows carry a stable {@link FractionalIndex} `position`: assigned
 * when a row enters the window, dropped when it leaves, and left untouched
 * when neither the row nor its immediate neighbors moved — so a downstream
 * delta consumer (`RowChange.diff`, driving `ClientEngine.observeChanges`)
 * can tell "entered"/"left"/"moved" apart without diffing pages, the way
 * TanStack DB's `topKWithFractionalIndex` does for its own maintained window.
 */

import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type { RowId } from "./Collection.js";
import type * as Index from "./CollectionIndex.js";
import * as FractionalIndex from "./FractionalIndex.js";
import * as Ids from "./internal/Ids.js";
import * as OrderedTree from "./OrderedTree.js";
import * as Predicate from "./Predicate.js";
import * as Subset from "./Subset.js";

/** A materialized `(id, value)` row, as a subset produces it. */
export type Row = Subset.Row;

/**
 * A materialized row whose value is an `A`: what a view over `A` rows holds
 * and pages out (a {@link Row} at `A = unknown`).
 */
export interface ValueRow<A> {
  readonly id: RowId;
  readonly value: A;
}

/** A {@link ValueRow} carrying its stable in-window position (see the module doc). */
export interface PositionedRow<A = unknown> extends ValueRow<A> {
  readonly position: string;
}

/**
 * One subset's incrementally maintained window over rows with `A` values: the
 * matching rows in subset order, plus an id index over the same rows. The
 * engine's views hold untyped store rows (`A = unknown`).
 */
export interface LiveView<A = unknown> {
  readonly subset: Subset.Subset;
  /** The full filtered + sorted matching set, maintained as an ordered tree. */
  readonly order: OrderedTree.Tree<ValueRow<A>>;
  /**
   * The same rows, maintained as a second tree ordered by id — an id index
   * that supports an O(log n) presence check and O(log n) update, unlike a
   * `Map` (see the module doc for why that distinction matters here).
   */
  readonly byId: OrderedTree.Tree<ValueRow<A>>;
  /** id → stable position, for rows currently inside the window only. */
  readonly positions: ReadonlyMap<string, string>;
}

// Ids order by code point, the same order `Subset.comparator`'s tie-break uses (ADR-0028).
const byIdCompare = (left: Row, right: Row): number => Predicate.compareText(left.id, right.id);
const findById = <A>(byId: OrderedTree.Tree<ValueRow<A>>, id: RowId): ValueRow<A> | undefined =>
  OrderedTree.findBy(byId, id, (key, row) => Predicate.compareText(key, row.id));

const compareOf = (subset: Subset.Subset) => Subset.comparator(subset.orderBy);

/** The window's start rank (0 if no cursor, or the row after it) and length. */
const windowSlice = <A>(
  order: OrderedTree.Tree<ValueRow<A>>,
  byId: OrderedTree.Tree<ValueRow<A>>,
  subset: Subset.Subset
): ReadonlyArray<ValueRow<A>> => {
  let from = 0;
  if (subset.after !== undefined) {
    const after = Subset.afterKey(subset);
    if (Option.isNone(after)) return [];
    from = OrderedTree.upperBound(order, after.value, Subset.comparatorAfter(subset.orderBy));
  } else if (subset.cursor !== undefined) {
    const cursorRow = findById(byId, Ids.rowId(subset.cursor));
    if (cursorRow !== undefined) {
      const rank = OrderedTree.rankOf(order, cursorRow, compareOf(subset));
      from = rank < 0 ? 0 : rank + 1;
    }
  }
  const count = subset.limit === undefined ? OrderedTree.size(order) - from : subset.limit;
  return OrderedTree.slice(order, from, Math.max(count, 0));
};

/**
 * Whether row `i`'s previous position is still ordered correctly against its
 * *previous* immediate neighbors — cheap to check, and exactly the "row
 * didn't move relative to what's next to it" condition that lets a position
 * survive unchanged.
 */
const stillOrdered = (
  windowRows: ReadonlyArray<Row>,
  previous: ReadonlyMap<string, string>,
  index: number,
  position: string
): boolean => {
  const left = windowRows[index - 1];
  const right = windowRows[index + 1];
  const leftPrev = left === undefined ? undefined : previous.get(left.id);
  const rightPrev = right === undefined ? undefined : previous.get(right.id);
  const okLeft = leftPrev === undefined || FractionalIndex.compare(leftPrev, position) < 0;
  const okRight = rightPrev === undefined || FractionalIndex.compare(position, rightPrev) < 0;
  return okLeft && okRight;
};

/** Each window row's reusable previous position, or `undefined` where a fresh one is needed. */
const reusablePositions = (
  windowRows: ReadonlyArray<Row>,
  previous: ReadonlyMap<string, string>
): ReadonlyArray<string | undefined> =>
  windowRows.map((row, index) => {
    const existing = previous.get(row.id);
    return existing !== undefined && stillOrdered(windowRows, previous, index, existing)
      ? existing
      : undefined;
  });

/** Fill every gap between reused positions with a fresh, evenly-spaced batch. */
const fillGaps = (
  windowRows: ReadonlyArray<Row>,
  reused: ReadonlyArray<string | undefined>
): ReadonlyMap<string, string> => {
  const count = windowRows.length;
  const next = new Map<string, string>();
  let left: string | undefined;
  let index = 0;
  while (index < count) {
    const kept = reused[index];
    if (kept !== undefined) {
      const row = windowRows[index];
      if (row !== undefined) next.set(row.id, kept);
      left = kept;
      index++;
      continue;
    }
    let innerIndex = index;
    while (innerIndex < count && reused[innerIndex] === undefined) innerIndex++;
    const right = innerIndex < count ? reused[innerIndex] : undefined;
    // A change moves at most one row and every other row keeps its relative
    // order, so the reused positions either side of a gap are in window
    // order: a refusal of the bounds is a defect.
    const fresh = Result.getOrThrowWith(
      FractionalIndex.generateNBetween(left, right, innerIndex - index),
      identity
    );
    fresh.forEach((position, offset) => {
      const row = windowRows[index + offset];
      if (row !== undefined) next.set(row.id, position);
    });
    left = right;
    index = innerIndex;
  }
  return next;
};

/**
 * Assign positions to a freshly-computed window, reusing a row's previous
 * position whenever it is still ordered correctly against its previous
 * neighbors — everything else (freshly entered rows, and runs of rows whose
 * old position no longer fits) gets a batch of fresh keys spanning the gap
 * between the nearest reused neighbors, via
 * {@link FractionalIndex.generateNBetween}. O(window).
 */
const positionsFor = (
  windowRows: ReadonlyArray<Row>,
  previous: ReadonlyMap<string, string>
): ReadonlyMap<string, string> => fillGaps(windowRows, reusablePositions(windowRows, previous));

/** Build a view from an unordered collection snapshot. */
export const make = <A>(subset: Subset.Subset, rows: ReadonlyArray<ValueRow<A>>): LiveView<A> => {
  const sorted = Subset.sortFiltered(rows, subset);
  const order = OrderedTree.fromSorted(sorted);
  const byId = OrderedTree.fromSorted(sorted.toSorted(byIdCompare));
  const positions = positionsFor(windowSlice(order, byId, subset), new Map());
  return { subset, order, byId, positions };
};

/**
 * {@link make}, but reading rows from an id-keyed map with optional secondary-index
 * acceleration — the collection-scale rebuild path (`Rebuild`
 * view changes, a change-hub seq-gap collapse) shares the same narrowing as
 * one-shot `query`.
 */
export const makeIndexed = <A>(
  subset: Subset.Subset,
  rowsById: ReadonlyMap<RowId, ValueRow<A>>,
  index?: Index.CollectionIndex
): LiveView<A> => {
  const sorted = Subset.sortFilteredIndexed(rowsById, subset, index);
  const order = OrderedTree.fromSorted(sorted);
  const byId = OrderedTree.fromSorted(sorted.toSorted(byIdCompare));
  const positions = positionsFor(windowSlice(order, byId, subset), new Map());
  return { subset, order, byId, positions };
};

/** The visible page: the subset's cursor + limit over the maintained order. */
export const result = <A>(view: LiveView<A>): ReadonlyArray<PositionedRow<A>> =>
  windowSlice(view.order, view.byId, view.subset).flatMap(
    (row): ReadonlyArray<PositionedRow<A>> => {
      const position = view.positions.get(row.id);
      return position === undefined ? [] : [{ id: row.id, value: row.value, position }];
    }
  );

/**
 * Retarget the window — a new `limit` and/or `cursor`, e.g. "load more"
 * widening the page — without touching the maintained order: no re-fetch, no
 * re-sort, just a new O(log n + window) slice of the same tree.
 * `collection`/`where`/`orderBy` stay the view's own; only `limit`/`cursor`
 * move, matching `useConnection`'s "load more widens one window" (ADR-0024)
 * — the pure, comparator-shaped half of "widen"; the engine-level API that
 * reactively feeds a widened `limit` to an open subscription (so the client
 * never re-registers it) is `ClientEngine.observeWindow`.
 * Same-reference-on-no-op: returns `view` unchanged if neither `limit` nor
 * `cursor` moved.
 */
export const retarget = <A>(view: LiveView<A>, window: Subset.WindowRetarget): LiveView<A> => {
  const subset = Subset.retarget(view.subset, window);
  if (Subset.sameWindow(subset, view.subset)) return view;
  const positions = positionsFor(windowSlice(view.order, view.byId, subset), view.positions);
  return { ...view, subset, positions };
};

/**
 * Apply a row upsert: place it at its sorted position if it matches the
 * predicate, or remove it if it no longer does. Returns the same view
 * reference when the row neither matched before nor matches now (an O(log n)
 * `byId` check).
 */
export const put = <A>(view: LiveView<A>, row: ValueRow<A>): LiveView<A> => {
  const matches = Predicate.test(view.subset.where, row.value);
  const existing = findById(view.byId, row.id);
  if (!matches && existing === undefined) return view;
  const compare = compareOf(view.subset);
  const withoutOld =
    existing === undefined ? view.order : OrderedTree.remove(view.order, existing, compare);
  if (!matches) {
    const byId = OrderedTree.remove(view.byId, row, byIdCompare);
    const positions = positionsFor(windowSlice(withoutOld, byId, view.subset), view.positions);
    return { ...view, order: withoutOld, byId, positions };
  }
  const byId = OrderedTree.insert(view.byId, row, byIdCompare);
  const order = OrderedTree.insert(withoutOld, row, compare);
  const positions = positionsFor(windowSlice(order, byId, view.subset), view.positions);
  return { ...view, order, byId, positions };
};

/** Apply a row deletion. Returns the same view reference if the id is absent. */
export const del = <A>(view: LiveView<A>, id: RowId): LiveView<A> => {
  const existing = findById(view.byId, id);
  if (existing === undefined) return view;
  const order = OrderedTree.remove(view.order, existing, compareOf(view.subset));
  const byId = OrderedTree.remove(view.byId, existing, byIdCompare);
  const positions = positionsFor(windowSlice(order, byId, view.subset), view.positions);
  return { ...view, order, byId, positions };
};
