/**
 * The ordered index of the key-value `ClientStore`'s journal: ids only, never the bodies. One value,
 * `journalIndex`, commits every change. A short journal is an array there; past {@link BUCKET} entries
 * the oldest move to `journalBucket/{n}` values it names, so an append rewrites at most a bucket's worth.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { StoreError } from "../Errors.js";
import { MutationId } from "../Protocol.js";
import type { KeyIo, KeyReader } from "./RowIndex.js";

/** An index entry: the client and mutation id of one pending mutation. */
export const Entry = Schema.Struct({ clientId: Schema.String, mutationId: MutationId });
export type Entry = typeof Entry.Type;

/** How many entries a bucket takes, and the most that stay out of one. */
const BUCKET = 128;

const KEY = "journalIndex";
const BUCKETS = "journalBucket/";
const bucketKey = (count: number) => `${BUCKETS}${count}`;

const EntriesFromJson = Schema.fromJsonString(Schema.Array(Entry));

/** Each bucket's number and how many entries it holds, oldest first, then the newest entries. */
const Split = Schema.Struct({
  buckets: Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])),
  tail: Schema.Array(Entry),
});

/**
 * An engine from before buckets reads the array and refuses the other form, which is why they differ:
 * it must not push, or set aside for another user, the newest entries of a journal it sees part of.
 */
const HeadFromJson = Schema.fromJsonString(Schema.Union([Schema.Array(Entry), Split]));

/** The committed value. An array of any length is read, as an earlier engine may have written it. */
export interface Head {
  readonly buckets: ReadonlyArray<readonly [n: number, count: number]>;
  /** The newest entries. */
  readonly tail: ReadonlyArray<Entry>;
}

interface Bucket {
  readonly n: number;
  readonly entries: ReadonlyArray<Entry>;
}

/** The whole index, read. */
export interface Loaded {
  readonly buckets: ReadonlyArray<Bucket>;
  readonly tail: ReadonlyArray<Entry>;
}

/** The writes the index runs through. */
export interface Io extends KeyIo {
  /**
   * Raises each client's id counter to the highest id among the entries. It runs before entries move
   * to a bucket, so an append need look at no more than the counter and the head for the next id.
   */
  readonly reserve: (entries: ReadonlyArray<Entry>) => Effect.Effect<void, StoreError>;
}

const empty: Head = { buckets: [], tail: [] };

/** The committed value, or `None` where the store has none (an un-migrated legacy blob). */
export const readHead = (read: KeyReader): Effect.Effect<Option.Option<Head>, StoreError> =>
  Effect.map(read(KEY, HeadFromJson), (head) =>
    Option.map(Option.fromUndefinedOr(head), (value) =>
      "tail" in value ? value : { buckets: [], tail: value }
    )
  );

/** How many entries the index holds. */
export const size = (head: Option.Option<Head>): number =>
  Option.match(head, {
    onNone: () => 0,
    onSome: ({ buckets, tail }) =>
      Array.reduce(buckets, tail.length, (sum, [, count]) => sum + count),
  });

/** The newest entries, which with the id counters say what the next id is. */
export const tailOf = (head: Option.Option<Head>): ReadonlyArray<Entry> =>
  Option.match(head, { onNone: () => [], onSome: ({ tail }) => tail });

/** Every bucket `head` names. `under` reads them in one call where the store can. */
export const load = Effect.fnUntraced(function* (
  read: KeyReader,
  head: Head,
  under?: (prefix: string) => Effect.Effect<KeyReader, StoreError>
): Effect.fn.Return<Loaded, StoreError> {
  if (Array.isReadonlyArrayEmpty(head.buckets)) return { buckets: [], tail: head.tail };
  const reader = under === undefined ? read : yield* under(BUCKETS);
  const buckets = yield* Effect.forEach(
    head.buckets,
    Effect.fnUntraced(function* ([count]): Effect.fn.Return<Bucket, StoreError> {
      const entries = yield* reader(bucketKey(count), EntriesFromJson);
      // Read as empty, it would lose writes without a word, and leave a gap no server accepts.
      if (entries === undefined) {
        return yield* new StoreError({
          message: `Missing persisted state at "${bucketKey(count)}"`,
        });
      }

      return { n: count, entries };
    }),
    { concurrency: 1 }
  );

  return { buckets, tail: head.tail };
});

/** The entries, in order. */
export const entriesOf = ({ buckets, tail }: Loaded): ReadonlyArray<Entry> =>
  Array.isReadonlyArrayEmpty(buckets)
    ? tail
    : [...Array.flatMap(buckets, ({ entries }) => entries), ...tail];

const countOf = ({ n: count, entries }: Bucket) => [count, entries.length] as const;

/** A number no bucket among `buckets` has, so writing it changes nothing committed. */
const nextNumber = (buckets: Head["buckets"]): number =>
  Array.reduce(buckets, 0, (next, [count]) => Math.max(next, count + 1));

// Write `head`, first moving all but the newest entries of a long tail to buckets numbered from `first`.
const commit = Effect.fnUntraced(function* (io: Io, head: Head, first: number) {
  const closing = Math.max(0, Math.ceil(head.tail.length / BUCKET) - 1) * BUCKET;
  const closed = Array.take(head.tail, closing);
  const added = Array.map(Array.chunksOf(closed, BUCKET), (entries, at): Bucket => ({
    n: first + at,
    entries,
  }));
  if (Array.isReadonlyArrayNonEmpty(closed)) yield* io.reserve(closed);
  yield* Effect.forEach(added, ({ n: count, entries }) => io.put(bucketKey(count), entries), {
    concurrency: 1,
    discard: true,
  });
  const buckets = [...head.buckets, ...Array.map(added, countOf)];
  const tail = Array.drop(head.tail, closing);
  yield* io.put(KEY, Array.isReadonlyArrayEmpty(buckets) ? tail : { buckets, tail });
});

const dropBuckets = (io: Io, buckets: ReadonlyArray<Bucket>) =>
  Effect.forEach(buckets, ({ n: count }) => io.drop(bucketKey(count)), {
    concurrency: 1,
    discard: true,
  });

/** Add `entries` at the end of `head`, reading no bucket. */
export const append = (
  io: Io,
  head: Option.Option<Head>,
  entries: ReadonlyArray<Entry>
): Effect.Effect<void, StoreError> => {
  const { buckets, tail } = Option.getOrElse(head, () => empty);
  return commit(io, { buckets, tail: [...tail, ...entries] }, nextNumber(buckets));
};

/**
 * Keep only the entries `keep` admits. A bucket that loses some is written again under a new number
 * and the old one removed after the commit, so a crash leaves the index as it was before or after.
 */
export const retain = Effect.fnUntraced(function* (
  io: Io,
  loaded: Loaded,
  keep: (entry: Entry) => boolean
): Effect.fn.Return<void, StoreError> {
  const first = nextNumber(Array.map(loaded.buckets, countOf));
  const next = Array.map(loaded.buckets, (bucket, at) => {
    const entries = Array.filter(bucket.entries, keep);
    return entries.length === bucket.entries.length
      ? { bucket, isChanged: false }
      : { bucket: { n: first + at, entries }, isChanged: true };
  });
  const kept = Array.filter(next, ({ bucket }) => Array.isReadonlyArrayNonEmpty(bucket.entries));
  yield* Effect.forEach(
    Array.filter(kept, ({ isChanged }) => isChanged),
    ({ bucket }) => io.put(bucketKey(bucket.n), bucket.entries),
    { concurrency: 1, discard: true }
  );
  yield* commit(
    io,
    {
      buckets: Array.map(kept, ({ bucket }) => countOf(bucket)),
      tail: Array.filter(loaded.tail, keep),
    },
    first + next.length
  );
  yield* dropBuckets(
    io,
    Array.filter(loaded.buckets, (_, at) => next[at]?.isChanged === true)
  );
});

const isSame = Array.makeEquivalence<Entry>(
  (left, right) => left.clientId === right.clientId && left.mutationId === right.mutationId
);

/** Make the index hold `entries`, keeping the leading buckets they leave as they are. */
export const replace = Effect.fnUntraced(function* (
  io: Io,
  loaded: Loaded,
  entries: ReadonlyArray<Entry>
): Effect.fn.Return<void, StoreError> {
  const starts = Array.scan(loaded.buckets, 0, (start, bucket) => start + bucket.entries.length);
  const [kept, stale] = Array.span(Array.zip(loaded.buckets, starts), ([bucket, start]) =>
    isSame(bucket.entries, entries.slice(start, start + bucket.entries.length))
  );
  const held = Array.reduce(kept, 0, (sum, [bucket]) => sum + bucket.entries.length);
  // Numbered past the stale buckets, which the committed index still names.
  const first = nextNumber(Array.map(loaded.buckets, countOf));
  yield* commit(
    io,
    { buckets: Array.map(kept, ([bucket]) => countOf(bucket)), tail: Array.drop(entries, held) },
    first
  );
  yield* dropBuckets(
    io,
    Array.map(stale, ([bucket]) => bucket)
  );
});
