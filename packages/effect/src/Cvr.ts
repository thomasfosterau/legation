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

import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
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

  Arr.forEach(next.rows, ([collection, nextRows]) => {
    const prevRows = previous.rows.get(collection);
    Arr.forEach(nextRows, ([id, version]) => {
      if (prevRows?.get(id) !== version) puts.push({ collection, id });
    });
  });
  Arr.forEach(previous.rows, ([collection, prevRows]) => {
    const nextRows = next.rows.get(collection);
    Arr.forEach(prevRows.keys(), (id) => {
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
   * pull for the CVR two steps behind, so a store holds about two per lineage.
   */
  readonly remove: (cookie: string) => Effect.Effect<void, StoreError>;
}

/** The {@link CvrStore} service the sync server keeps CVRs in. */
export const CvrStore = Context.Service<CvrStore>("@thomasfosterau/legation/CvrStore");

/** In-memory CVR store (tests, single-instance servers, sync rooms). */
export const makeMemoryStore: Effect.Effect<CvrStore> = Effect.gen(function* () {
  const state = yield* Ref.make(HashMap.empty<string, Cvr>());
  return CvrStore.of({
    get: (cookie) =>
      Ref.get(state).pipe(Effect.map((m) => Option.getOrUndefined(HashMap.get(m, cookie)))),
    set: (cookie, cvr) => Ref.update(state, HashMap.set(cookie, cvr)),
    remove: (cookie) => Ref.update(state, HashMap.remove(cookie)),
  });
}).pipe(Effect.withSpan("legation/Cvr.makeMemoryStore"));

/** A layer providing {@link makeMemoryStore}. */
export const layerMemoryStore: Layer.Layer<CvrStore> = Layer.effect(CvrStore)(makeMemoryStore);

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
    Arr.map(Arr.fromIterable(entries), ([collection, versions]) => [collection, new Map(versions)])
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
 * kept), so the backing store needs no TTL.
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
