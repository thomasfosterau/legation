/**
 * ReadThroughCache
 *
 * A read-through cache of rows and collection pages over Effect's
 * `KeyValueStore` (Workers KV through `legation-alchemy-cloudflare`, memory in
 * tests). Every entry records the generation tokens of what it depends on;
 * a write bumps those tokens, and an entry whose recorded tokens no longer
 * match is a miss. A read-through that raced a write stores its result under
 * the tokens it read before loading, which no later reader accepts, so the
 * race is safe without a compare-and-set, which KV lacks.
 *
 * It is for public reads only: entries are shared by every caller and carry no
 * viewer, so never cache a read whose result depends on who asks.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Schema from "effect/Schema";
import type { Touched } from "./HttpCache.js";
import type { InvalidationSink } from "./InvalidationSink.js";

/** Options for {@link make}. */
export interface Options {
  /**
   * Prefixes every key, so several caches share one store. Default
   * `"legation"`.
   */
  readonly namespace?: string;
  /**
   * The key layout version. Change it to orphan every entry written under the
   * previous one (after a change to a cached value's shape the schema can't
   * read). Default `"v1"`.
   */
  readonly version?: string;
  /** How many token bumps one invalidation runs at once. Default 8. */
  readonly concurrency?: number;
}

/** Options for a {@link ReadThroughCache.page} read. */
export interface PageOptions {
  /**
   * Every collection the page's contents depend on, besides its own: the
   * collections of included or related rows. A write to any of them misses
   * the page.
   */
  readonly dependsOn?: ReadonlyArray<string>;
}

/** A read-through cache of rows and pages, keyed per collection. */
export interface ReadThroughCache {
  /**
   * One row through the cache: a hit when an entry exists and no change has
   * named the row, or its collection without naming rows, since it was
   * stored; `load` otherwise. A `None` from `load` is not cached.
   */
  readonly row: <A, I, E, R>(
    collection: string,
    id: string,
    schema: Schema.Codec<A, I>,
    load: Effect.Effect<Option.Option<A>, E, R>
  ) => Effect.Effect<Option.Option<A>, E, R>;
  /**
   * A page of a collection through the cache, under `key`: the caller's
   * canonical spelling of the read (filter, sort, cursor and snapped size; see
   * `PageSizes`). A hit when no write touched the collection, or a
   * `dependsOn` collection, since the page was stored.
   */
  readonly page: <A, I, E, R>(
    collection: string,
    key: string,
    schema: Schema.Codec<A, I>,
    load: Effect.Effect<A, E, R>,
    options?: PageOptions
  ) => Effect.Effect<A, E, R>;
  /**
   * Bump the tokens of every touched collection and row, so their entries
   * miss: every row's, for a collection in `anyRowOf`. Never fails: a bump
   * that fails twice is logged, and the entry's TTL is the backstop.
   */
  readonly invalidate: (touched: Touched) => Effect.Effect<void>;
}

/** The tokens an entry depends on, by token key; `null` for a token that was absent. */
const Tokens = Schema.Record(Schema.String, Schema.NullOr(Schema.String));
type Tokens = typeof Tokens.Type;

/** The stored form of an entry: the tokens it was loaded under, and its value. */
const entryCodec = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.fromJsonString(Schema.toCodecJson(Schema.Struct({ tokens: Tokens, value: schema })));

/** Whether an entry's recorded tokens are the current ones: every current token recorded, and equal. */
const sameTokens = (stored: Tokens, current: Tokens): boolean =>
  Record.keys(current).every((key) => Object.hasOwn(stored, key) && stored[key] === current[key]);

/** The marker in a token key: `{namespace}:{version}:t:…`. */
const tokenMarker = ":t:";

/**
 * Whether `key` names a generation token rather than an entry. A store with
 * expiry gives tokens a TTL at least as long as any entry's, so a token never
 * expires while an entry that recorded its absence is still stored.
 */
export const isTokenKey = (key: string): boolean => key.includes(tokenMarker);

/** A cache over `store`. */
export const make = (
  store: KeyValueStore.KeyValueStore,
  options: Options = {}
): ReadThroughCache => {
  const base = `${options.namespace ?? "legation"}:${options.version ?? "v1"}`;
  const concurrency = options.concurrency ?? 8;
  const collectionToken = (collection: string) => `${base}${tokenMarker}c:${collection}`;
  // Moved by a change that names the collection and no rows, so it may be any of them.
  const allRowsToken = (collection: string) => `${base}${tokenMarker}a:${collection}`;
  const rowToken = (collection: string, id: string) => `${base}${tokenMarker}r:${collection}:${id}`;
  const rowEntry = (collection: string, id: string) => `${base}:e:r:${collection}:${id}`;
  const pageEntry = (collection: string, key: string) => `${base}:e:p:${collection}:${key}`;

  /** The current tokens under `keys`, or `None` when the store failed: not provably unchanged. */
  const readTokens = (keys: ReadonlyArray<string>): Effect.Effect<Option.Option<Tokens>> =>
    Effect.forEach(
      keys,
      (key) => Effect.map(store.get(key), (token) => [key, token ?? null] as const),
      {
        concurrency: "unbounded",
      }
    ).pipe(
      Effect.map((pairs) => Option.some(Record.fromEntries(pairs))),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("ReadThroughCache: reading tokens failed", error),
          Option.none()
        )
      )
    );

  const through = <A, I, E, R>(
    entryKey: string,
    tokenKeys: ReadonlyArray<string>,
    schema: Schema.Codec<A, I>,
    load: Effect.Effect<A, E, R>,
    cacheable: (value: A) => boolean
  ): Effect.Effect<A, E, R> => {
    const codec = entryCodec(schema);
    const readEntry = store.get(entryKey).pipe(
      Effect.flatMap((raw) =>
        raw === undefined ? Effect.succeedNone : Effect.asSome(Schema.decodeEffect(codec)(raw))
      ),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(`ReadThroughCache: reading "${entryKey}" failed`, error),
          Option.none()
        )
      )
    );
    const write = (tokens: Tokens, value: A) =>
      Schema.encodeEffect(codec)({ tokens, value }).pipe(
        Effect.flatMap((raw) => store.set(entryKey, raw)),
        Effect.catch((error) =>
          Effect.logWarning(`ReadThroughCache: writing "${entryKey}" failed`, error)
        )
      );
    return Effect.gen(function* () {
      const [tokens, entry] = yield* Effect.all([readTokens(tokenKeys), readEntry], {
        concurrency: "unbounded",
      });
      if (
        Option.isSome(tokens) &&
        Option.isSome(entry) &&
        sameTokens(entry.value.tokens, tokens.value)
      ) {
        return entry.value.value;
      }
      const value = yield* load;
      if (Option.isSome(tokens) && cacheable(value)) yield* write(tokens.value, value);

      return value;
    });
  };

  const bump = (key: string): Effect.Effect<void> => {
    const set = store.set(key, crypto.randomUUID());
    return set.pipe(
      // Workers KV takes about one write a second per key: retry once after that.
      Effect.catch(() => Effect.andThen(Effect.sleep("1 second"), set)),
      Effect.catch((error) =>
        Effect.logWarning(
          `ReadThroughCache: bumping "${key}" failed; the TTL is the backstop`,
          error
        )
      )
    );
  };

  return {
    row: (collection, id, schema, load) =>
      through(
        rowEntry(collection, id),
        [allRowsToken(collection), rowToken(collection, id)],
        Schema.Option(schema),
        load,
        Option.isSome
      ),
    page: (collection, key, schema, load, pageOptions = {}) =>
      through(
        pageEntry(collection, key),
        Array.dedupe([collection, ...(pageOptions.dependsOn ?? [])]).map(collectionToken),
        schema,
        load,
        () => true
      ),
    invalidate: (touched) =>
      Effect.forEach(
        Array.dedupe([
          ...touched.collections.map(collectionToken),
          ...(touched.anyRowOf ?? []).map(allRowsToken),
          ...touched.rows.map((row) => rowToken(row.collection, row.id)),
        ]),
        bump,
        { concurrency, discard: true }
      ),
  };
};

/**
 * The cache as an `InvalidationSink`: run it with `InvalidationSink.run` where
 * the bus is, so every committed write bumps what it touched.
 */
export const sink = (cache: ReadThroughCache): InvalidationSink => ({
  invalidate: cache.invalidate,
});
