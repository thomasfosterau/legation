/**
 * The seam between the OPFS/SQLite store's two halves (ADR-0042): the entries a SQLite database
 * holds, as the client side sees them. The worker implements it over SQLite; the client implements
 * it over a `MessagePort` to that worker. Either way, core's key-value `ClientStore` runs over it
 * unchanged, so the store keeps core's key layout.
 */

import { ClientStore, StoreError } from "@thomasfosterau/legation";
import { AtomicKeyValue } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { KeyValueStore } from "effect/persistence";

/** The entries of one database: string keys to string values, with an atomic batch. */
export interface Entries {
  /** The value under `key`, if any. */
  readonly get: (key: string) => Effect.Effect<Option.Option<string>, StoreError>;
  /** Commit `ops` in order as one transaction: all of them or none. */
  readonly apply: (
    ops: ReadonlyArray<AtomicKeyValue.KeyValueOp>
  ) => Effect.Effect<void, StoreError>;
  /** Every entry whose key starts with `prefix` (all of them for `""`), read in one transaction. */
  readonly readPrefix: (
    prefix: string
  ) => Effect.Effect<ReadonlyArray<AtomicKeyValue.KeyValueEntry>, StoreError>;
  /** Remove every entry. */
  readonly clear: Effect.Effect<void, StoreError>;
  /** How many entries there are. */
  readonly size: Effect.Effect<number, StoreError>;
}

/** A `StoreError` as the `KeyValueStoreError` the key-value seam speaks. */
const asKeyValueError =
  (method: string, key?: string) =>
  (error: StoreError): KeyValueStore.KeyValueStoreError =>
    key === undefined
      ? new KeyValueStore.KeyValueStoreError({ method, message: error.message, cause: error })
      : new KeyValueStore.KeyValueStoreError({ method, message: error.message, cause: error, key });

/**
 * `KeyValueStore.makeStringOnly`'s options with `keys` spelled out, so this module type-checks at
 * both ends of the `effect ^4.0.0` peer (see `IndexedDbKeyValue`).
 */
type StringOptions = KeyValueStore.MakeStringOptions & {
  readonly keys: Effect.Effect<ReadonlyArray<string>, KeyValueStore.KeyValueStoreError>;
};

/** The `KeyValueStore` over `entries`: each call is one transaction. */
const keyValueStore = (entries: Entries): KeyValueStore.KeyValueStore => {
  const options: StringOptions = {
    get: (key) =>
      entries
        .get(key)
        .pipe(Effect.map(Option.getOrUndefined), Effect.mapError(asKeyValueError("get", key))),
    set: (key, value) =>
      entries
        .apply([{ _tag: "Set", key, value }])
        .pipe(Effect.mapError(asKeyValueError("set", key))),
    remove: (key) =>
      entries
        .apply([{ _tag: "Remove", key }])
        .pipe(Effect.mapError(asKeyValueError("remove", key))),
    clear: entries.clear.pipe(Effect.mapError(asKeyValueError("clear"))),
    size: entries.size.pipe(Effect.mapError(asKeyValueError("size"))),
    keys: entries
      .readPrefix("")
      .pipe(Effect.map(Array.map((entry) => entry.key)), Effect.mapError(asKeyValueError("keys"))),
  };
  return KeyValueStore.makeStringOnly(options);
};

/** The atomic batch over `entries`, with its one-transaction reads. */
const atomicKeyValue = (entries: Entries): AtomicKeyValue.AtomicKeyValue =>
  AtomicKeyValue.AtomicKeyValue.of({
    apply: (ops) => (Array.isReadonlyArrayEmpty(ops) ? Effect.void : entries.apply(ops)),
    readAll: entries.readPrefix(""),
    readPrefix: entries.readPrefix,
  });

/** Core's key-value `ClientStore` over `entries`, with the atomic batch in context. */
export const clientStoreLayer = <R>(
  entries: Effect.Effect<Entries, StoreError, R>,
  options?: ClientStore.KeyValueOptions
): Layer.Layer<ClientStore.ClientStore, StoreError, Exclude<R, Scope.Scope>> =>
  ClientStore.layerKeyValue(options).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.map(entries, (opened) =>
          Layer.merge(
            Layer.succeed(KeyValueStore.KeyValueStore)(keyValueStore(opened)),
            Layer.succeed(AtomicKeyValue.AtomicKeyValue)(atomicKeyValue(opened))
          )
        )
      )
    )
  );
