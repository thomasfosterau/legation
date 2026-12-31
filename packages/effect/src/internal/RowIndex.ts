/**
 * The chunked per-collection row id index of the key-value `ClientStore`
 * (layout 3): a collection's ids are hashed into a power-of-two number of
 * bucket values, so a write rewrites the buckets it touches, never every id.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { StoreError } from "../Errors.js";
import * as Hash from "../Hash.js";
import { RowId } from "../Protocol.js";

/** A typed read of one key: the value decoded through `codec`, or `undefined` when absent. */
export type KeyReader = <A>(
  key: string,
  codec: Schema.Codec<A, string>
) => Effect.Effect<A | undefined, StoreError>;

/** The reads and writes the index runs through: the store's own keys, or a staged batch. */
export interface KeyIo {
  readonly read: KeyReader;
  /** Writes `value` as JSON. */
  readonly put: (key: string, value: unknown) => Effect.Effect<void, StoreError>;
  readonly drop: (key: string) => Effect.Effect<void, StoreError>;
}

/**
 * A write that takes a bucket past this many ids splits it (every bucket doubled), so one write
 * rewrites at most about this many. A bucket the split cannot be justified for ({@link mayGrow})
 * stays whole, and is asked about again each time it doubles.
 */
const MAX_BUCKET = 1024;
/** The mean bucket size a freshly built index aims for, half the split point. */
const TARGET_BUCKET = MAX_BUCKET / 2;
/** No index grows past this many buckets; past it a bucket only grows (2^16 × 1 024 ids). */
const MAX_BUCKETS = 65_536;

/** The bucket directory: how many buckets the collection's ids are hashed into. */
const Directory = Schema.Struct({ buckets: Schema.Int });
const DirectoryFromJson = Schema.fromJsonString(Directory);
const IdsFromJson = Schema.fromJsonString(Schema.Array(RowId));

/** The layout-3 directory key. */
const directoryKey = (collection: string) => `rowDir/${collection}`;
/** The layout-3 bucket key. The bucket number is the last segment, so collections cannot collide. */
const bucketKey = (collection: string, bucket: number) => `rowBucket/${collection}/${bucket}`;
/** The layout-2 whole-collection id array, read and folded in until a collection is migrated. */
const layout2Key = (collection: string) => `rowIndex/${collection}`;

/**
 * The bucket `id` belongs to among `buckets` (a power of two). It is part of the storage format, so
 * the hash behind it must never change.
 */
const bucketOf = (id: string, buckets: number): number => Hash.fnv1a(id) & (buckets - 1);

/** The fewest buckets (a power of two) that hold `size` ids at the target mean. */
const bucketsFor = (size: number): number =>
  Math.min(MAX_BUCKETS, 2 ** Math.max(0, Math.ceil(Math.log2(size / TARGET_BUCKET))));

/**
 * How many times over the target count of buckets an index may have. Ids are hashed with a function
 * anyone can find collisions for, so ids chosen to share a bucket would double the index without
 * end if a full bucket alone could; this ties its size to the ids it holds.
 */
const MAX_SPREAD = 4;

/** Whether an index of `buckets` holding `size` ids may double. */
const mayGrow = (buckets: number, size: number): boolean =>
  buckets < MAX_BUCKETS && buckets * 2 <= MAX_SPREAD * bucketsFor(size);

/** Whether a bucket growing from `before` ids to `after` passes the split point, or a doubling of it. */
const passesSplit = (before: number, after: number): boolean =>
  after > MAX_BUCKET &&
  after > before &&
  Math.ceil(Math.log2(after / MAX_BUCKET)) >
    Math.max(0, Math.ceil(Math.log2(Math.max(before, 1) / MAX_BUCKET)));

/** `ids` with each change applied: `true` adds the id, `false` removes it. */
const applyChanges = (
  ids: Iterable<RowId>,
  changes: Iterable<readonly [RowId, boolean]>
): ReadonlySet<RowId> =>
  Array.reduce(Array.fromIterable(changes), new Set(ids), (set, [id, present]) => {
    if (present) set.add(id);
    else set.delete(id);
    return set;
  });

const readBucket = Effect.fnUntraced(function* (
  read: KeyReader,
  collection: string,
  bucket: number,
  buckets: number
): Effect.fn.Return<ReadonlyArray<RowId>, StoreError> {
  const ids = (yield* read(bucketKey(collection, bucket), IdsFromJson)) ?? [];

  // A bucket left over from an interrupted split can still hold ids that now hash elsewhere: the
  // bucket they hash to holds them, so they are skipped here rather than listed twice.
  return Array.filter(ids, (id) => bucketOf(id, buckets) === bucket);
});

const readAllBuckets = Effect.fnUntraced(function* (
  read: KeyReader,
  collection: string,
  buckets: number
): Effect.fn.Return<ReadonlyArray<RowId>, StoreError> {
  const perBucket = yield* Effect.forEach(
    Array.makeBy(buckets, (bucket) => bucket),
    (bucket) => readBucket(read, collection, bucket, buckets),
    { concurrency: 1 }
  );

  return Array.flatten(perBucket);
});

/**
 * Every id the collection's index holds, or `undefined` when it has none (neither a layout-3
 * directory nor a layout-2 array), so the caller can fall back to the layout-1 blob. `under`, where
 * the store can read a key prefix at once, reads every bucket in one call instead of one per bucket.
 */
export const readIds = Effect.fnUntraced(function* (
  read: KeyReader,
  collection: string,
  under?: (prefix: string) => Effect.Effect<KeyReader, StoreError>
): Effect.fn.Return<ReadonlyArray<RowId> | undefined, StoreError> {
  const directory = yield* read(directoryKey(collection), DirectoryFromJson);
  if (directory === undefined) return yield* read(layout2Key(collection), IdsFromJson);
  const buckets = under === undefined ? read : yield* under(`rowBucket/${collection}/`);
  return yield* readAllBuckets(buckets, collection, directory.buckets);
});

// Write a whole index over `buckets` buckets: the buckets first and the directory last, so a crash
// before the directory leaves the previous index (or the layout-2 array) in force.
const writeFresh = Effect.fnUntraced(function* (
  io: KeyIo,
  collection: string,
  ids: Iterable<RowId>,
  buckets: number,
  previousBuckets: number
) {
  const grouped = Array.groupBy(Array.fromIterable(ids), (id) => String(bucketOf(id, buckets)));
  // The buckets the previous directory did not cover are invisible until the directory moves, so
  // they go first; the ones it did cover go after it. Every read in between filters each bucket
  // to the ids that hash to it, so no id is lost or listed twice at any step.
  const writeBucket = (bucket: number) => {
    const members = grouped[String(bucket)] ?? [];
    return Array.isReadonlyArrayEmpty(members)
      ? io.drop(bucketKey(collection, bucket))
      : io.put(bucketKey(collection, bucket), members);
  };
  const all = Array.makeBy(buckets, (bucket) => bucket);
  yield* Effect.forEach(
    Array.filter(all, (bucket) => bucket >= previousBuckets),
    writeBucket,
    { concurrency: 1, discard: true }
  );
  yield* io.put(directoryKey(collection), { buckets });
  yield* Effect.forEach(
    Array.filter(all, (bucket) => bucket < previousBuckets),
    writeBucket,
    { concurrency: 1, discard: true }
  );
});

/**
 * Apply `changes` to the collection's index in order: `true` adds the id, `false` removes it. Only
 * the buckets whose contents change are rewritten. A bucket that would pass the split point doubles
 * the bucket count when the collection holds enough ids for it, which rewrites every bucket once
 * (amortised over the writes that filled them). A collection with no layout-3 index yet is built
 * from its layout-2 array, which is then removed.
 */
export const update = Effect.fnUntraced(function* (
  io: KeyIo,
  collection: string,
  changes: ReadonlyArray<readonly [RowId, boolean]>
): Effect.fn.Return<void, StoreError> {
  const directory = yield* io.read(directoryKey(collection), DirectoryFromJson);
  if (directory === undefined) {
    const ids = applyChanges((yield* io.read(layout2Key(collection), IdsFromJson)) ?? [], changes);
    if (ids.size === 0 && Array.isReadonlyArrayEmpty(changes)) return;
    yield* writeFresh(io, collection, ids, bucketsFor(ids.size), 0);
    yield* io.drop(layout2Key(collection));
    return;
  }
  const buckets = directory.buckets;
  const touched = Array.groupBy(changes, ([id]) => String(bucketOf(id, buckets)));
  // Each touched bucket's new ids, kept only when its membership changed: an update of a row the
  // index already holds rewrites nothing.
  const changed = yield* Effect.forEach(
    Record.toEntries(touched),
    Effect.fnUntraced(function* ([key, list]) {
      const bucket = Number(key);
      const before = yield* readBucket(io.read, collection, bucket, buckets);

      const ids = applyChanges(before, list);
      const same = ids.size === before.length && Array.every(before, (id) => ids.has(id));
      return same
        ? Option.none()
        : Option.some({
            bucket,
            ids: Array.fromIterable(ids),
            isSplit: passesSplit(before.length, ids.size),
          });
    }),
    { concurrency: 1 }
  );
  const rewritten = Array.getSomes(changed);
  const next = new Map(rewritten.map(({ bucket, ids }) => [bucket, ids] as const));
  if (buckets < MAX_BUCKETS && Array.some(rewritten, ({ isSplit }) => isSplit)) {
    const untouched = yield* Effect.forEach(
      Array.filter(
        Array.makeBy(buckets, (bucket) => bucket),
        (bucket) => !next.has(bucket)
      ),
      (bucket) => readBucket(io.read, collection, bucket, buckets),
      { concurrency: 1 }
    );
    const ids = [...Array.flatten(untouched), ...Array.flatten([...next.values()])];
    if (mayGrow(buckets, ids.length)) {
      const grown = Math.max(buckets * 2, bucketsFor(ids.length));
      yield* writeFresh(io, collection, ids, grown, buckets);
      return;
    }
  }
  yield* Effect.forEach(
    next,
    ([bucket, ids]) =>
      Array.isReadonlyArrayEmpty(ids)
        ? io.drop(bucketKey(collection, bucket))
        : io.put(bucketKey(collection, bucket), ids),
    { concurrency: 1, discard: true }
  );
  // A one-bucket index left empty goes altogether, so an emptied collection reads no bucket.
  const only = next.get(0);
  if (buckets === 1 && only !== undefined && Array.isReadonlyArrayEmpty(only)) {
    yield* io.drop(directoryKey(collection));
  }
});

/**
 * Remove the collection's whole index: every bucket, the directory, and any layout-2 array. The
 * directory goes last, so a crash part-way leaves a directory over buckets that read as empty.
 */
export const drop = Effect.fnUntraced(function* (
  io: KeyIo,
  collection: string
): Effect.fn.Return<void, StoreError> {
  const directory = yield* io.read(directoryKey(collection), DirectoryFromJson);
  if (directory !== undefined) {
    yield* Effect.forEach(
      Array.makeBy(directory.buckets, (bucket) => bucket),
      (bucket) => io.drop(bucketKey(collection, bucket)),
      { concurrency: 1, discard: true }
    );
    yield* io.drop(directoryKey(collection));
  }
  yield* io.drop(layout2Key(collection));
});

/**
 * Fold a layout-2 array left beside a layout-3 index (written by an older engine after the
 * migration) into the index, then remove it. A no-op when there is none.
 */
export const adoptLayout2 = Effect.fnUntraced(function* (
  io: KeyIo,
  collection: string
): Effect.fn.Return<void, StoreError> {
  const ids = yield* io.read(layout2Key(collection), IdsFromJson);
  if (ids === undefined) return;
  yield* update(
    io,
    collection,
    Array.map(ids, (id) => [id, true] as const)
  );
  yield* io.drop(layout2Key(collection));
});
