/**
 * Cvr — Client View Record
 *
 * The server-side record of exactly which row versions a client group
 * holds (ADR-0008). Each pull: evaluate the client's authorized subsets to
 * the current (id, version) sets, diff against the CVR identified by the
 * presented cookie, send the difference as a patch, store the new CVR under
 * a fresh cookie.
 *
 * CVR storage may be ephemeral: an unrecognized cookie degrades safely to a
 * reset patch (Clear + full Puts).
 */

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Iterable from "effect/Iterable";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import type { RowId, RowVersion } from "./Collection.js";
import { StoreError } from "./Errors.js";
import * as Defined from "./Defined.js";
import * as Json from "./internal/Json.js";
import { ClientGroupId, RowId as RowIdSchema } from "./Protocol.js";

/** What one client group holds: collection → row id → row version. */
export interface Cvr {
  readonly rows: ReadonlyMap<string, ReadonlyMap<RowId, RowVersion>>;
  /**
   * The client group the cookie was minted for. The server treats the cookie as
   * unknown when another group presents it, or when this is absent (a CVR
   * stored before it existed), and answers with a reset patch.
   */
  readonly clientGroupId?: ClientGroupId;
  /**
   * The cookie whose CVR this one was diffed against, when the pull found one.
   * The server removes that CVR's own `previous` when it stores this one, so a
   * lineage keeps only its two newest CVRs. Absent on CVRs stored before it existed.
   */
  readonly previous?: string;
  /**
   * The backend's change-log position the view was evaluated at, when the
   * backend keeps a change log (ADR-0040). Absent otherwise, and on CVRs stored
   * before it existed: the next pull then evaluates every subscription.
   */
  readonly position?: string;
  /**
   * Each evaluated subscription's own answer, by `Subset.hash` of the
   * authorized subset, stored beside `position` so the next pull can keep the
   * answer of a subscription over collections nobody wrote since.
   */
  readonly subsets?: HashMap.HashMap<string, SubsetAnswer>;
}

/** One subscription's answer as a CVR keeps it: its entries in order, and its total. */
export interface SubsetAnswer {
  readonly entries: ReadonlyArray<readonly [RowId, RowVersion]>;
  readonly total?: number;
}

/** The CVR of a group that holds nothing yet. */
export const empty: Cvr = { rows: new Map() };

/** The desired next view, computed from evaluated subsets + fetched rows. */
export interface NextView {
  readonly rows: ReadonlyMap<string, ReadonlyMap<RowId, RowVersion>>;
}

/** A diff between a CVR and the next view, in row-id terms. */
export interface CvrDiff {
  /** Rows the client is missing or holds at a stale version. */
  readonly puts: ReadonlyArray<{ readonly collection: string; readonly id: RowId }>;
  /** Rows the client holds that left the view. */
  readonly dels: ReadonlyArray<{ readonly collection: string; readonly id: RowId }>;
}

/** Pure CVR diff: what to put (missing/stale) and what to delete (gone). */
export const diff = (previous: Cvr, next: NextView): CvrDiff => {
  const puts: Array<{ collection: string; id: RowId }> = [];
  const dels: Array<{ collection: string; id: RowId }> = [];

  Array.forEach(next.rows, ([collection, nextRows]) => {
    const prevRows = previous.rows.get(collection);
    Array.forEach(nextRows, ([id, version]) => {
      if (prevRows?.get(id) !== version) puts.push({ collection, id });
    });
  });
  Array.forEach(previous.rows, ([collection, prevRows]) => {
    const nextRows = next.rows.get(collection);
    Array.forEach(prevRows.keys(), (id) => {
      if (!nextRows?.has(id)) dels.push({ collection, id });
    });
  });
  return { puts, dels };
};

/** CVR persistence, keyed by cookie. */
export interface CvrStore {
  readonly get: (cookie: string) => Effect.Effect<Cvr | undefined, StoreError>;
  readonly set: (cookie: string, cvr: Cvr) => Effect.Effect<void, StoreError>;
  /**
   * Forget a CVR the server no longer needs. The server calls it after each
   * pull for the CVR two steps behind, so a store holds about two per lineage. A
   * client that never returns leaves its two behind, so a store must bound or
   * expire what it holds; a missing CVR costs its client a reset patch.
   */
  readonly remove: (cookie: string) => Effect.Effect<void, StoreError>;
}

/** The {@link CvrStore} service the sync server keeps CVRs in. */
export const CvrStore = Context.Service<CvrStore>("@thomasfosterau/legation/CvrStore");

/**
 * How much an in-memory CVR store holds. Over either, it drops the CVR read or
 * written longest ago; a client that comes back to a dropped one gets a reset patch.
 */
export interface MemoryStoreOptions {
  /** The most CVRs. A client group being pulled holds about two. Default 20,000. */
  readonly maxCvrs?: number;
  /** The most rows in all of them together. Default 2,000,000. */
  readonly maxRows?: number;
}

const DEFAULT_MAX_CVRS = 20_000;
const DEFAULT_MAX_ROWS = 2_000_000;

/** What a CVR costs to keep, in rows: its own, and those of the answers beside them. */
const weightOf = (cvr: Cvr): number =>
  Array.reduce(Array.fromIterable(cvr.rows.values()), 0, (sum, rows) => sum + rows.size) +
  (cvr.subsets === undefined
    ? 0
    : HashMap.reduce(cvr.subsets, 0, (sum, answer) => sum + answer.entries.length));

/** {@link makeMemoryStore} with its bounds given. */
export const makeMemoryStoreWith = (options?: MemoryStoreOptions): Effect.Effect<CvrStore> =>
  Effect.sync(() => {
    const maxCvrs = options?.maxCvrs ?? DEFAULT_MAX_CVRS;
    const maxRows = options?.maxRows ?? DEFAULT_MAX_ROWS;
    // Insertion order is the order of use: a read or write moves its CVR to the end.
    const held = new Map<string, { readonly cvr: Cvr; readonly weight: number }>();
    let rows = 0;
    const drop = (cookie: string) => {
      rows -= held.get(cookie)?.weight ?? 0;
      held.delete(cookie);
    };
    // The newest is always kept, however large: its client holds the cookie.
    const isOver = () => held.size > 1 && (held.size > maxCvrs || rows > maxRows);
    const trim = () => Iterable.forEach(Iterable.takeWhile(held.keys(), isOver), drop);
    return CvrStore.of({
      get: (cookie) =>
        Effect.sync(() => {
          const found = held.get(cookie);
          if (found === undefined) return undefined;
          held.delete(cookie);
          held.set(cookie, found);
          return found.cvr;
        }),
      set: (cookie, cvr) =>
        Effect.sync(() => {
          drop(cookie);
          const weight = weightOf(cvr);
          held.set(cookie, { cvr, weight });
          rows += weight;
          trim();
        }),
      remove: (cookie) => Effect.sync(() => drop(cookie)),
    });
  }).pipe(Effect.withSpan("legation/Cvr.makeMemoryStore"));

/**
 * In-memory CVR store (tests, single-instance servers, sync rooms), bounded by
 * {@link MemoryStoreOptions}'s defaults.
 */
export const makeMemoryStore: Effect.Effect<CvrStore> = makeMemoryStoreWith();

/** A layer providing {@link makeMemoryStore}. */
export const layerMemoryStore: Layer.Layer<CvrStore> = Layer.effect(CvrStore)(makeMemoryStore);

/** A layer providing {@link makeMemoryStoreWith}. */
export const layerMemoryStoreWith = (options?: MemoryStoreOptions): Layer.Layer<CvrStore> =>
  Layer.effect(CvrStore)(makeMemoryStoreWith(options));

// ─── Shared-storage CVR store (distributed) ──────────────────────────────────

/**
 * The JSON-serializable shape of a CVR on disk: rows as nested entry pairs.
 * The schema is the source of truth for the on-disk form and for decoding
 * untrusted stored bytes; `WireCvr` is derived from it.
 */
const WireCvr = Schema.fromJsonString(
  Schema.Struct({
    rows: Schema.Array(
      Schema.Tuple([
        Schema.String,
        Schema.Array(Schema.Tuple([RowIdSchema, Schema.Union([Schema.String, Schema.Finite])])),
      ])
    ),
    /** Added later; a CVR stored before it decodes without it, and is not used. */
    clientGroupId: Schema.optional(ClientGroupId),
    /** Added later; a CVR stored before it decodes without it. */
    previous: Schema.optional(Schema.String),
    /** Added with ADR-0040; a CVR stored before it decodes without them. */
    position: Schema.optional(Schema.String),
    subsets: Schema.optional(
      Schema.Array(
        Schema.Tuple([
          Schema.String,
          Schema.Struct({
            entries: Schema.Array(
              Schema.Tuple([RowIdSchema, Schema.Union([Schema.String, Schema.Finite])])
            ),
            total: Schema.optionalKey(Schema.Finite),
          }),
        ])
      )
    ),
  })
);

type WireCvr = typeof WireCvr.Type;

const decodeCvr = Schema.decodeUnknownEffect(WireCvr);

const toWire = (cvr: Cvr): WireCvr => ({
  rows: [...cvr.rows].map(([collection, versions]) => [collection, [...versions]] as const),
  ...Defined.fields({
    clientGroupId: cvr.clientGroupId,
    previous: cvr.previous,
    position: cvr.position,
    subsets: cvr.subsets === undefined ? undefined : HashMap.toEntries(cvr.subsets),
  }),
});

/** A CVR's rows from `(collection, (id, version) pairs)` entries. */
export const rowsOf = (
  entries: Iterable<readonly [string, Iterable<readonly [RowId, RowVersion]>]>
): Cvr["rows"] =>
  new Map(
    Array.map(Array.fromIterable(entries), ([collection, versions]) => [
      collection,
      new Map(versions),
    ])
  );

const fromWire = (wire: WireCvr): Cvr => ({
  rows: rowsOf(wire.rows),
  ...Defined.fields({
    clientGroupId: wire.clientGroupId,
    previous: wire.previous,
    position: wire.position,
    subsets: wire.subsets === undefined ? undefined : HashMap.fromIterable(wire.subsets),
  }),
});

/**
 * Options for a {@link CvrStore} over an Effect `KeyValueStore` (a store shared across instances).
 */
export interface KeyValueCvrOptions {
  /** Key namespace inside the store. Defaults to `"legation/cvr/"`. */
  readonly prefix?: string;
}

const storeError = (message: string) => (cause: unknown) => new StoreError({ message, cause });

/**
 * A CVR store over `effect/persistence` KeyValueStore (ADR-0009):
 * back it with a *shared* KVS — Redis, SQL, a Durable Object's storage — and
 * every server instance reads the same client view records, so a client can
 * present a cookie minted by one instance and pull a minimal patch from
 * another. The server removes superseded CVRs itself (two per lineage are
 * kept), but it never learns that a client is gone for good, so give the
 * backing store an expiry of a few weeks: a client that returns after its CVR
 * expired gets a reset patch.
 */
export const makeKeyValueStore: (
  options?: KeyValueCvrOptions
) => Effect.Effect<CvrStore, never, KeyValueStore.KeyValueStore> = Effect.fn(
  "legation/Cvr.makeKeyValueStore"
)(function* (options) {
  const store = KeyValueStore.prefix(
    yield* KeyValueStore.KeyValueStore,
    options?.prefix ?? "legation/cvr/"
  );

  return CvrStore.of({
    get: (cookie) =>
      store.get(cookie).pipe(
        Effect.mapError(storeError(`Failed to read CVR "${cookie}"`)),
        Effect.flatMap((raw) =>
          raw === undefined
            ? Effect.undefined
            : decodeCvr(raw).pipe(
                Effect.map(fromWire),
                Effect.mapError(storeError(`Corrupt CVR at "${cookie}"`))
              )
        )
      ),
    set: (cookie, cvr) =>
      store
        .set(cookie, Json.stringify(toWire(cvr)))
        .pipe(Effect.mapError(storeError(`Failed to write CVR "${cookie}"`))),
    remove: (cookie) =>
      store.remove(cookie).pipe(Effect.mapError(storeError(`Failed to remove CVR "${cookie}"`))),
  });
});

/** Layer providing the KeyValueStore-backed CVR store. */
export const layerKeyValueStore = (
  options?: KeyValueCvrOptions
): Layer.Layer<CvrStore, never, KeyValueStore.KeyValueStore> =>
  Layer.effect(CvrStore)(makeKeyValueStore(options));
