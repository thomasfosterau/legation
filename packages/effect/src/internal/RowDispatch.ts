/**
 * RowDispatch
 *
 * The engine's tag dispatches that stay `switch` statements because a `Match`
 * measured slower where they run. Each runs per row, or per emission and
 * group, on a hot path. This module is private: `Aggregate` and
 * `Predicate` call into it, and its functions keep their public names
 * there. `effect/prefer-match-over-switch` and `effect/avoid-direct-tag-checks` are off for this module alone, in
 * the root `vite.config.ts`, which records the measurements. Re-measured on
 * Effect 4.1.4 against matchers built once at module scope (Node, 100k rows):
 * `bucketValue` 14 ns vs 35 ns (`Match.tagsExhaustive`), `addNumber` 3.5 ns
 * vs 20 ns, `holds` 5.4 ns vs 21 ns (`Match.when`).
 */

import * as Array from "effect/Array";
import { absurd } from "effect/Function";
import type { Aggregate, AggregateValue } from "../Aggregate.js";
import type { Comparison } from "../Predicate.js";

// ─── Aggregate ───────────────────────────────────────────────────────────────

/** One aggregate's running fold, mutated in place by {@link addNumber} / {@link removeNumber}. */
export type Bucket =
  | { readonly _tag: "Count"; count: number }
  | { readonly _tag: "Sum"; sum: number }
  | { readonly _tag: "Avg"; sum: number; count: number }
  | {
      readonly _tag: "MinMax";
      readonly pick: (a: number, b: number) => number;
      current: number | undefined;
    };

/** A bucket that folds a numeric field (every bucket but `Count`'s). */
export type NumericBucket = Exclude<Bucket, { readonly _tag: "Count" }>;

/**
 * Fold the numeric values of a non-`Count` aggregate to its value. Runs once
 * per `compute`, after the page's values are collected.
 */
export const foldNumeric = (
  agg: Exclude<Aggregate, { _tag: "Count" }>,
  values: ReadonlyArray<number>
): AggregateValue => {
  switch (agg._tag) {
    case "Sum":
      return values.reduce((total, value) => total + value, 0);
    case "Avg":
      return Array.isReadonlyArrayEmpty(values)
        ? undefined
        : values.reduce((total, value) => total + value, 0) / values.length;
    case "Min":
      return Array.isReadonlyArrayEmpty(values)
        ? undefined
        : values.reduce((total, value) => (total < value ? total : value));
    case "Max":
      return Array.isReadonlyArrayEmpty(values)
        ? undefined
        : values.reduce((total, value) => (total > value ? total : value));
  }
  return absurd(agg._tag);
};

/**
 * A fresh, empty bucket for `agg`. Runs once per incremental state: when a
 * live aggregate is built or rebuilt, and when a grouped put opens a group.
 */
export const emptyBucket = (agg: Aggregate): Bucket => {
  switch (agg._tag) {
    case "Count":
      return { _tag: "Count", count: 0 };
    case "Sum":
      return { _tag: "Sum", sum: 0 };
    case "Avg":
      return { _tag: "Avg", sum: 0, count: 0 };
    case "Min":
      return {
        _tag: "MinMax",
        pick: (left, right) => (left < right ? left : right),
        current: undefined,
      };
    case "Max":
      return {
        _tag: "MinMax",
        pick: (left, right) => (left > right ? left : right),
        current: undefined,
      };
  }
  return absurd(agg);
};

/** A bucket's current value. Runs per emission, once per group of a grouped aggregate. */
export const bucketValue = (bucket: Bucket): AggregateValue => {
  switch (bucket._tag) {
    case "Count":
      return bucket.count;
    case "Sum":
      return bucket.sum;
    case "Avg":
      return bucket.count === 0 ? undefined : bucket.sum / bucket.count;
    case "MinMax":
      return bucket.current;
  }
  return absurd(bucket);
};

/** Fold a row's numeric field value `count` into `bucket`: per row, on every insert and update. */
export const addNumber = (bucket: NumericBucket, count: number): void => {
  switch (bucket._tag) {
    case "Sum":
      bucket.sum += count;
      return;
    case "Avg":
      bucket.sum += count;
      bucket.count += 1;
      return;
    case "MinMax":
      bucket.current = bucket.current === undefined ? count : bucket.pick(bucket.current, count);
      return;
  }
};

/**
 * Retract a row's numeric field value `count` from `bucket`: per row, on every
 * removal and update. `remainingValues` is called only when `Min` / `Max`
 * loses its current extremum, and returns the values still present after the
 * removal.
 */
export const removeNumber = (
  bucket: NumericBucket,
  count: number,
  remainingValues: () => ReadonlyArray<number>
): void => {
  switch (bucket._tag) {
    case "Sum":
      bucket.sum -= count;
      return;
    case "Avg":
      bucket.sum -= count;
      bucket.count -= 1;
      return;
    case "MinMax": {
      if (count !== bucket.current) return; // not the extremum: O(1), no refold needed
      const rest = remainingValues();
      bucket.current = Array.isReadonlyArrayEmpty(rest) ? undefined : rest.reduce(bucket.pick);
      return;
    }
  }
};

// ─── Predicate ───────────────────────────────────────────────────────────────

/** `Predicate.holds`: per row and per `Compare` node, in `evaluate` and `CollectionIndex`. */
export const holds = (op: Comparison, ordered: number): boolean => {
  switch (op) {
    case "eq":
      return ordered === 0;
    case "ne":
      return ordered !== 0;
    case "gt":
      return ordered > 0;
    case "gte":
      return ordered >= 0;
    case "lt":
      return ordered < 0;
    case "lte":
      return ordered <= 0;
  }
  return absurd(op);
};
