/**
 * ReplicaSeal
 *
 * The synced rows of a locked account, sealed too where the app asks for it
 * (ADR-0050 decision 5): a copy in batches, so that neither sealing nor opening
 * holds more than one, and then a manifest, without which the batches count
 * for nothing.
 *
 * The rows are the server's, so nothing is lost with a copy: one that cannot be
 * written or opened is dropped, and the rows are pulled again.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import { type ClientStore, Reads } from "../ClientStore.js";
import * as Defined from "../Defined.js";
import { type SealError, StoreError } from "../Errors.js";
import type * as Identity from "../Identity.js";
import { Mutation, type PatchOp } from "../Protocol.js";
import type { Kept, Sealing } from "./AccountBook.js";
import * as Quarantine from "./Quarantine.js";
import * as RowIndex from "./RowIndex.js";
import * as Seal from "./Seal.js";

/** How many rows a batch holds. */
const BATCH_ROWS = 250;
/** How many of a batch's rows are read at once. */
const READS = 16;

const BatchFromJson = Schema.fromJsonString(
  Schema.Struct({ collection: Schema.String, rows: Schema.Array(Quarantine.StoredRow) })
);

const ManifestFromJson = Schema.fromJsonString(
  Schema.Struct({
    batches: Schema.Int,
    cookie: Schema.String,
    windows: Schema.Array(Schema.String),
    /** What they were pulled for (`ClientStore.getReads`). */
    reads: Schema.optionalKey(Reads),
    /** What the server had taken and the rows did not show yet. */
    unpulled: Schema.Array(Mutation),
    /** `ClientStore.KeyValueOptions.storeVersion`: rows of another version are not read. */
    storeVersion: Schema.optionalKey(Schema.String),
  })
);

const failed = (cause: unknown) =>
  new StoreError({ message: "Accounts: a locked account's synced rows could not be kept", cause });

const decoder = new TextDecoder();

/** Seals and opens the synced rows of an account. */
export interface ReplicaSeal {
  /**
   * Copy the rows in place, sealed, and say whether there is a whole copy. A copy already made for
   * this lock is left as it is, since the rows it was made from may be half gone.
   */
  readonly seal: (kept: Kept, sealing: Sealing) => Effect.Effect<boolean, StoreError | SealError>;
  /** Put the copy in place of an empty replica, and delete it. One that was pulled since stands. */
  readonly open: (kept: Kept, sealing: Sealing) => Effect.Effect<void, StoreError | SealError>;
  /** Delete a lock's copy. */
  readonly erase: (
    identity: Identity.Fingerprint,
    lock: Pick<Sealing, "id">
  ) => Effect.Effect<void, StoreError>;
}

const sealerFor = ({ identity }: Kept, { id, key }: Sealing) => Seal.sealer({ id, identity, key });

/** Build it over the device's store. */
export const make = (options: {
  readonly device: KeyValueStore.KeyValueStore;
  /** Where a lock's copy goes, among the shared keys. */
  readonly keyOf: (identity: Identity.Fingerprint, lock: string, record: string) => string;
  readonly base: string;
  readonly storeOf: (
    prefix: string,
    identity: Identity.Fingerprint
  ) => Effect.Effect<ClientStore, StoreError>;
  readonly storeVersion?: string;
}): ReplicaSeal => {
  const { base, storeOf, storeVersion } = options;
  const device = KeyValueStore.prefix(options.device, base);
  const at = (identity: Identity.Fingerprint, { id }: Pick<Sealing, "id">, record: string) =>
    options.keyOf(identity, id, `replica/${record}`);
  const has = (key: string) => Effect.mapError(device.has(key), failed);

  const put = Effect.fnUntraced(function* (by: Seal.Sealer, key: string, text: string) {
    yield* Effect.mapError(device.set(key, yield* by.seal(key, Seal.bytesOf(text))), failed);
  });
  const take = Effect.fnUntraced(function* <A>(
    by: Seal.Sealer,
    key: string,
    codec: Schema.Codec<A, string>
  ) {
    const sealed = yield* Effect.mapError(device.getUint8Array(key), failed);
    if (sealed === undefined) return yield* failed(`"${key}" is missing`);
    const text = decoder.decode(yield* by.open(key, sealed));
    return yield* Effect.mapError(Schema.decodeEffect(codec)(text), failed);
  });

  // The batches are written in order and deleted from the last, so what is there has no gap, and
  // the first one missing is the end. The manifest goes first: without it, none of them counts.
  const erase: ReplicaSeal["erase"] = Effect.fnUntraced(function* (identity, lock) {
    const countFrom = (total: number): Effect.Effect<number, StoreError> =>
      Effect.flatMap(has(at(identity, lock, String(total))), (isThere) =>
        isThere ? countFrom(total + 1) : Effect.succeed(total)
      );
    yield* Effect.mapError(device.remove(at(identity, lock, "manifest")), failed);
    const count = yield* countFrom(0);
    yield* Effect.forEach(
      Array.reverse(Array.makeBy(count, String)),
      (name) => Effect.mapError(device.remove(at(identity, lock, name)), failed),
      { concurrency: 1, discard: true }
    );
  });

  /** The ids of each collection's rows, in batches. */
  const batchesOf = Effect.fnUntraced(function* (kept: Kept, store: ClientStore) {
    const replica = KeyValueStore.prefix(options.device, kept.prefix);
    const read: RowIndex.KeyReader = (key, codec) =>
      Effect.flatMap(replica.get(key), (raw) =>
        raw === undefined ? Effect.undefined : Schema.decodeEffect(codec)(raw)
      ).pipe(Effect.mapError(failed));
    const collections = yield* Effect.forEach(
      yield* store.listCollections,
      (collection) =>
        Effect.map(RowIndex.readIds(read, collection), (ids = []) =>
          Array.map(Array.chunksOf(ids, BATCH_ROWS), (batch) => ({ collection, ids: batch }))
        ),
      { concurrency: 1 }
    );

    return Array.flatten(collections);
  });

  const copy = Effect.fnUntraced(function* (kept: Kept, sealing: Sealing) {
    const { identity, prefix } = kept;
    // Opening it finishes a pull that was cut short.
    const store = yield* storeOf(prefix, identity);
    const cookie = yield* store.getCookie;
    if (cookie === undefined) return false;
    const by = yield* sealerFor(kept, sealing);
    const batches = yield* batchesOf(kept, store);
    yield* Effect.forEach(
      batches,
      Effect.fnUntraced(function* ({ collection, ids }, count) {
        const read = yield* Effect.forEach(ids, (id) => store.getRow(collection, id), {
          concurrency: READS,
        });
        const rows = Array.filter(read, (row) => row !== undefined);
        const text = yield* Effect.mapError(
          Schema.encodeEffect(BatchFromJson)({ collection, rows }),
          failed
        );
        yield* put(by, at(identity, sealing, String(count)), text);
      }),
      { concurrency: 1, discard: true }
    );
    const manifest = yield* Effect.mapError(
      Schema.encodeEffect(ManifestFromJson)({
        batches: batches.length,
        cookie,
        windows: yield* store.getPulledWindows ?? Effect.succeed([]),
        unpulled: yield* store.unpulled,
        ...Defined.fields({
          storeVersion,
          reads: Option.getOrUndefined(yield* store.getReads ?? Effect.succeedNone),
        }),
      }),
      failed
    );
    yield* put(by, at(identity, sealing, "manifest"), manifest);

    return true;
  });

  const install = Effect.fnUntraced(function* (kept: Kept, sealing: Sealing, store: ClientStore) {
    const { identity } = kept;
    const by = yield* sealerFor(kept, sealing);
    const manifest = yield* take(by, at(identity, sealing, "manifest"), ManifestFromJson);
    if (manifest.storeVersion !== storeVersion) return;
    // What an install that was cut short left.
    yield* store.clearRows;
    yield* store.clearUnpulled;
    yield* Effect.forEach(
      Array.makeBy(manifest.batches, String),
      Effect.fnUntraced(function* (name) {
        const { collection, rows } = yield* take(by, at(identity, sealing, name), BatchFromJson);
        const patch = Array.map(rows, ({ id, version, value }): PatchOp => ({
          _tag: "Put",
          collection,
          id,
          version,
          value,
        }));
        // As one write where the store can: it covers no mutation and brings no cookie.
        yield* store.commitPull?.({ lastMutationIds: {}, patch }) ?? store.applyRowOps(patch);
      }),
      { concurrency: 1, discard: true }
    );
    yield* store.parkUnpulled(manifest.unpulled);
    if (manifest.reads !== undefined) yield* store.setReads?.(manifest.reads) ?? Effect.void;
    // Last, as it vouches for the rows.
    yield* store.setCookie(manifest.cookie, manifest.windows);
  });

  const isWhole = (kept: Kept, sealing: Sealing) => has(at(kept.identity, sealing, "manifest"));

  return {
    seal: Effect.fnUntraced(function* (kept, sealing) {
      if (yield* isWhole(kept, sealing)) return true;
      // A replica that is empty, or that a lock cut short has begun to empty, is not opened again.
      const cookie = yield* Effect.mapError(options.device.has(`${kept.prefix}cookie`), failed);
      if (!cookie) return false;
      return yield* copy(kept, sealing).pipe(
        Effect.catch((error) =>
          // Nobody is kept from signing out by a full disk.
          Effect.logWarning(
            "Accounts: the rows are not kept, and will be pulled again",
            error
          ).pipe(Effect.andThen(erase(kept.identity, sealing)), Effect.as(false))
        )
      );
    }),
    open: Effect.fnUntraced(function* (kept, sealing) {
      if (yield* isWhole(kept, sealing)) {
        const store = yield* storeOf(kept.prefix, kept.identity);
        const isPulled = (yield* store.getCookie) !== undefined;
        if (!isPulled) {
          yield* install(kept, sealing, store).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Accounts: the rows kept for the account do not open, and will be pulled again",
                error
              ).pipe(
                Effect.andThen(store.clearCookie),
                Effect.andThen(store.clearRows),
                Effect.andThen(store.clearUnpulled)
              )
            )
          );
        }
      }
      yield* erase(kept.identity, sealing);
    }),
    erase,
  };
};
