/**
 * The SQL backend's change log (ADR-0040): counters that each push bumps, in its own transaction,
 * for every collection its hints name. A position is the counts it saw; a collection whose count
 * has moved since was written.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import type { Backend, BackendError } from "../index.js";
import type * as Sql from "./Sql.js";
import type { SqlExecutor } from "./SqlBackend.js";

/**
 * The reserved row holding the log's epoch: a random number written when the table is created,
 * so a position taken before the table was dropped and recreated is not compared against it.
 */
export const epochKey = "";

const prefix = "sql1:";

/** The change log table unless the config names another. */
export const defaultTable = "legation_change_log";

/**
 * How many rows a collection's count is spread over where pushes run at SERIALIZABLE. There, two
 * overlapping pushes that bump one row cannot both commit, so with one row per collection a busy
 * client would keep failing everyone else's pushes.
 */
const SHARDS = 16;

/** The counter row of one shard of a collection's count. */
const shardKey = (collection: string, shard: number): string => `${shard}#${collection}`;

/** The collection a counter row counts for: the row is a shard's, or the whole count's. */
const collectionOf = (key: string): string => key.replace(/^\d+#/, "");

/** Each collection's count: the sum over its rows, which moves whenever any of them does. */
const countsOf = (
  rows: ReadonlyArray<{ readonly key: string; readonly version: string }>
): Readonly<Record<string, string>> =>
  Record.map(
    Array.groupBy(rows, (row) => collectionOf(row.key)),
    (own) => globalThis.String(Array.reduce(own, 0n, (sum, row) => sum + BigInt(row.version)))
  );

const Counters = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeCounters = Schema.decodeUnknownOption(Counters);
const encodeCounters = Schema.encodeSync(Counters);

/** The collections whose counter moved, or `none` when the log was reset since `before`. */
const changedSince = (
  before: Readonly<Record<string, string>>,
  now: Readonly<Record<string, string>>
): Option.Option<HashSet.HashSet<string>> => {
  const reset =
    !Equal.equals(Record.get(before, epochKey), Record.get(now, epochKey)) ||
    Array.some(Record.keys(before), (collection) => !Record.has(now, collection));
  if (reset) return Option.none();
  return Option.some(
    HashSet.fromIterable(
      Array.filter(
        Record.keys(now),
        (collection) =>
          collection !== epochKey &&
          !Equal.equals(Record.get(before, collection), Record.get(now, collection))
      )
    )
  );
};

/** The SQL change log over `table`: the push's `record` step and the backend's `changeLog`. */
export const make = (options: {
  readonly executor: SqlExecutor;
  readonly dialect: Sql.Dialect;
  readonly table: string;
}) => {
  const { executor, dialect, table } = options;
  const quote = dialect.quote;

  const counters = executor
    .query({
      text: `SELECT ${quote("collection")}, ${quote("version")} FROM ${quote(table)}`,
      params: [],
    })
    .pipe(
      Effect.map((rows) =>
        countsOf(
          rows.map((row) => ({
            key: globalThis.String(row.collection),
            version: globalThis.String(row.version),
          }))
        )
      )
    );

  // One shard for the whole push, at random so that no client group shares its shard with a busy
  // one for good. In collection order, so two pushes writing the same collections take their row
  // locks in the same order.
  const record = Effect.fnUntraced(function* (
    collections: Iterable<string>
  ): Effect.fn.Return<void, BackendError> {
    const shard = yield* Random.nextIntBetween(0, SHARDS);
    yield* Effect.forEach(
      Array.sort(Array.dedupe(Array.fromIterable(collections)), String.Order),
      (collection) =>
        executor.run({
          text:
            `INSERT INTO ${quote(table)} (${quote("collection")}, ${quote("version")}) VALUES (${dialect.placeholder(1)}, 1) ` +
            `ON CONFLICT (${quote("collection")}) DO UPDATE SET ${quote("version")} = ${quote(table)}.${quote("version")} + 1`,
          params: [dialect.serializable === undefined ? collection : shardKey(collection, shard)],
        }),
      { concurrency: 1, discard: true }
    );
  });

  const changeLog: Backend.ChangeLog = {
    position: () => Effect.map(counters, (now) => `${prefix}${encodeCounters(now)}`),
    changedSince: (_context, position) =>
      Option.match(
        String.startsWith(prefix)(position)
          ? decodeCounters(position.slice(prefix.length))
          : Option.none(),
        {
          onNone: () => Effect.succeedNone,
          onSome: (before) => Effect.map(counters, (now) => changedSince(before, now)),
        }
      ),
  };

  return { record, changeLog };
};
