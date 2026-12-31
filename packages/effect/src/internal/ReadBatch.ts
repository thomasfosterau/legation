/**
 * ReadBatch
 *
 * Fallthrough reads (ADR-0025) made in the same tick, sent as one read and
 * answered per caller. This module is private.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Predicate from "../Predicate.js";
import type { ReadResponse } from "../Protocol.js";
import * as Subset from "../Subset.js";

type ReadRow = ReadResponse["rows"][number];

type Send<E> = (subsets: ReadonlyArray<Subset.Subset>) => Effect.Effect<ReadonlyArray<ReadRow>, E>;

/** One caller's read: its subsets, answered with the rows its own read would have returned. */
interface Read<E> extends Request.Request<ReadonlyArray<ReadRow>, E> {
  readonly subsets: ReadonlyArray<Subset.Subset>;
}

type Entry<E> = Request.Entry<Read<E>>;

/**
 * Whether the subset's window can be cut again, exactly, from rows that hold it: no
 * `Exists` (the client can't decide it from one row) and no cursor (whether the server
 * found the cursor row is not in its answer).
 */
const reEvaluable = (subset: Subset.Subset): boolean => {
  const keyed = Option.isSome(Subset.afterKey(subset));
  return (
    ((subset.cursor === undefined && subset.after === undefined) || keyed) &&
    !Predicate.hasExists(subset.where)
  );
};

const collectionsOf = (subsets: ReadonlyArray<Subset.Subset>): ReadonlyArray<string> =>
  Array.dedupe(subsets.map((subset) => subset.collection));

// The collections more than one entry reads.
const sharedOf = (entries: ReadonlyArray<Entry<unknown>>): HashSet.HashSet<string> =>
  HashSet.fromIterable(
    Record.keys(
      Record.filter(
        Array.groupBy(
          entries.flatMap((entry) => collectionsOf(entry.request.subsets)),
          (collection) => collection
        ),
        (readers) => readers.length > 1
      )
    )
  );

/**
 * One caller's answer from the batch's rows, collection by collection in the order its
 * subsets name them. A collection only this caller reads takes the batch's rows of it as
 * they came, which is what its own read returned. A shared one is cut again per subset
 * with `Subset.apply`: each subset's window is in the batch's rows, and any other row of
 * the collection those rows hold is one the same identity may read, ordered after the
 * window by the one comparator every backend uses (ADR-0028), so the cut is the window.
 */
const answerOf = (
  subsets: ReadonlyArray<Subset.Subset>,
  rows: ReadonlyArray<ReadRow>,
  pools: Readonly<Record<string, ReadonlyArray<ReadRow>>>
): ReadonlyArray<ReadRow> =>
  collectionsOf(subsets).flatMap((collection) => {
    const pool = pools[collection];
    return pool === undefined
      ? rows.filter((row) => row.collection === collection)
      : subsets
          .filter((subset) => subset.collection === collection)
          .flatMap((subset) => Subset.apply(pool, subset));
  });

// The batch's rows of each shared collection, each row once: one snapshot, so rows with
// the same id are the same row.
const poolsOf = (
  rows: ReadonlyArray<ReadRow>,
  shared: HashSet.HashSet<string>
): Readonly<Record<string, ReadonlyArray<ReadRow>>> =>
  Record.map(
    Array.groupBy(
      rows.filter((row) => HashSet.has(shared, row.collection)),
      (row) => row.collection
    ),
    (group) => Record.values(Record.fromIterableWith(group, (row) => [row.id, row]))
  );

// The subsets sent for the batch: each subset of a collection one entry reads, as it
// asked; a shared collection's subsets once each, since they are cut again anyway.
const batchSubsets = (
  entries: ReadonlyArray<Entry<unknown>>,
  shared: HashSet.HashSet<string>
): ReadonlyArray<Subset.Subset> => {
  const all = entries.flatMap((entry) => entry.request.subsets);
  const isShared = (subset: Subset.Subset) => HashSet.has(shared, subset.collection);
  return [
    ...all.filter((subset) => !isShared(subset)),
    ...Array.dedupeWith(
      all.filter(isShared),
      (left, right) => Subset.hash(left) === Subset.hash(right)
    ),
  ];
};

const runAlone = <E>(send: Send<E>, entry: Entry<E>): Effect.Effect<void> =>
  Effect.exit(send(entry.request.subsets)).pipe(Effect.map((exit) => entry.completeUnsafe(exit)));

const runTogether = <E>(
  send: Send<E>,
  entries: Array.NonEmptyReadonlyArray<Entry<E>>
): Effect.Effect<void> => {
  if (entries.length === 1) return runAlone(send, entries[0]);
  const shared = sharedOf(entries);
  return Effect.exit(send(batchSubsets(entries, shared))).pipe(
    Effect.map((exit) =>
      Exit.match(exit, {
        onFailure: () => Array.forEach(entries, (entry) => entry.completeUnsafe(exit)),
        onSuccess: (rows) => {
          const pools = poolsOf(rows, shared);
          Array.forEach(entries, (entry) =>
            entry.completeUnsafe(Exit.succeed(answerOf(entry.request.subsets, rows, pools)))
          );
        },
      })
    )
  );
};

// An entry with a subset that can't be cut again, over a collection another entry
// reads, goes alone. Leaving entries out only shrinks the shared set, so one pass is
// enough.
const runBatch = <E>(
  send: Send<E>,
  entries: Array.NonEmptyReadonlyArray<Entry<E>>
): Effect.Effect<void> => {
  const shared = sharedOf(entries);
  const splittable = (entry: Entry<E>): boolean =>
    entry.request.subsets.every(
      (subset) => !HashSet.has(shared, subset.collection) || reEvaluable(subset)
    );
  const together = entries.filter(splittable);
  const alone = entries.filter((entry) => !splittable(entry));
  return Effect.forEach(
    [
      ...(Array.isReadonlyArrayNonEmpty(together) ? [runTogether(send, together)] : []),
      ...alone.map((entry) => runAlone(send, entry)),
    ],
    (run) => run,
    { concurrency: "unbounded", discard: true }
  );
};

/**
 * Batch a fallthrough read: the calls made in the same tick go to `send` as one read,
 * and each caller gets the rows its own read would have returned. A failed read fails
 * every caller in it with its error. A read whose subsets can't be split from a shared
 * answer (a cursor or an `Exists` over a collection another caller reads) is sent alone.
 *
 * The split assumes the server answers each subset by its own window, as `readSubsets`
 * does: a read middleware that rewrites one subset differently from another of the same
 * collection, or adds rows of a collection the read never named, can make a batched
 * caller's answer differ from the one it would have had alone.
 */
export const make = <E>(send: Send<E>): Send<E> => {
  const read = Request.of<Read<E>>();
  const resolver = RequestResolver.make<Read<E>>((entries) => runBatch(send, entries));
  return (subsets) => Effect.request(read({ subsets }), resolver);
};
