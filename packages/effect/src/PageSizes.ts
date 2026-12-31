/**
 * PageSizes
 *
 * A fixed ladder of page sizes that requested limits snap up to, so reads of
 * nearby sizes share one cache entry: a request for 30 rows reads the 50-row
 * page and keeps its first 30. The server's read-through cache
 * (`ReadThroughCache`) and the browser's page cache key pages by the snapped
 * size, so both sides agree on which pages exist.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type * as Query from "./Query.js";

/** A validated ladder of page sizes: distinct positive integers, ascending. */
export interface Ladder {
  readonly sizes: Array.NonEmptyReadonlyArray<number>;
}

/** What to read for a requested limit: the snapped page size to fetch, and how many of its rows to keep. */
export interface Snapped {
  /** The ladder size to read and cache. */
  readonly fetch: number;
  /** How many rows of that page the caller asked for: at most `fetch`. */
  readonly take: number;
}

/** The ladder used when none is given: 10, 25, 50 and 100. */
export const defaultSizes: Array.NonEmptyReadonlyArray<number> = [10, 25, 50, 100];

/**
 * A ladder over `sizes`, sorted and deduplicated. Sizes that are not positive
 * integers are dropped; if none is left, the ladder is {@link defaultSizes}.
 */
export const make = (sizes: ReadonlyArray<number> = defaultSizes): Ladder => {
  const valid = Array.sort(
    Array.dedupe(sizes.filter((size) => Number.isSafeInteger(size) && size > 0)),
    Order.Number
  );
  return { sizes: Array.isReadonlyArrayNonEmpty(valid) ? valid : defaultSizes };
};

/** The largest page the ladder serves: a request for more is clamped to it. */
export const max = (ladder: Ladder): number => Array.lastNonEmpty(ladder.sizes);

/**
 * Snap a requested limit up to the smallest ladder size that holds it. A
 * request above the largest size is clamped to it, and one below 1 (or not a
 * finite number) asks for a single row.
 *
 * @example
 * ```ts
 * import { PageSizes } from "@thomasfosterau/legation/internal";
 *
 * PageSizes.snap(PageSizes.make(), 30); // { fetch: 50, take: 30 }
 * ```
 */
export const snap = (ladder: Ladder, requested: number): Snapped => {
  const top = max(ladder);
  const take = Number.isFinite(requested) ? Math.min(top, Math.max(1, Math.floor(requested))) : 1;
  const fetch = ladder.sizes.find((size) => size >= take) ?? top;
  return { fetch, take };
};

/** An offset window snapped onto the ladder: the aligned page to fetch, and the slice of it the caller asked for. */
export interface SnappedWindow {
  /** The ladder size to read and cache. */
  readonly limit: number;
  /** The aligned offset to read from: a multiple of `limit`. */
  readonly offset: number;
  /** How many leading rows of the fetched page to skip. */
  readonly skip: number;
  /** How many rows to keep after skipping. */
  readonly take: number;
}

/**
 * Snap an offset window (`offset`, `limit`) onto the ladder: the smallest
 * size whose aligned page (an offset that is a multiple of the size) holds the
 * whole window. `None` when no size does, because the window straddles the
 * boundary of even the largest page: read it uncached. The limit is clamped as
 * in {@link snap}; a negative or non-finite offset counts as 0.
 *
 * @example
 * ```ts
 * import { PageSizes } from "@thomasfosterau/legation/internal";
 *
 * PageSizes.snapWindow(PageSizes.make(), 20, 20);
 * // Option.some({ limit: 50, offset: 0, skip: 20, take: 20 })
 * ```
 */
export const snapWindow = (
  ladder: Ladder,
  offset: number,
  limit: number
): Option.Option<SnappedWindow> => {
  const take = snap(ladder, limit).take;
  const start = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  return Option.fromUndefinedOr(
    ladder.sizes.find((size) => Math.floor(start / size) * size + size >= start + take)
  ).pipe(
    Option.map((size) => {
      const aligned = Math.floor(start / size) * size;
      return { limit: size, offset: aligned, skip: start - aligned, take };
    })
  );
};

/**
 * The read to subscribe so the replica covers `read` on the ladder: offset
 * dropped and `first` raised to the ladder size that holds `offset + first`
 * (a multiple of the largest size past it). Its window starts where the
 * server's snapped pages do, so the browser's and the server's pages line up,
 * and every nearby page of the same read is covered by one subscription. A
 * read with no `first` is unwindowed and returned as it is.
 *
 * @example
 * ```ts
 * import { PageSizes } from "@thomasfosterau/legation/internal";
 *
 * PageSizes.subscription(PageSizes.make(), { collection: "posts", offset: 20, first: 20 });
 * // { collection: "posts", first: 50 }
 * ```
 */
export const subscription = <R extends Query.Read>(
  ladder: Ladder,
  read: R
): Omit<R, "offset" | "first"> & { readonly first?: number } => {
  const { offset, first, ...rest } = read;
  if (first === undefined) return read;
  const end = Math.max(1, Math.floor(first)) + Math.max(0, Math.floor(offset ?? 0));
  const top = max(ladder);
  const size = ladder.sizes.find((candidate) => candidate >= end) ?? Math.ceil(end / top) * top;
  return { ...rest, first: size };
};
