/**
 * The platform-compatible IndexedDB key-value seam under {@link IndexedDbClientStore}. Not part of
 * the package's public surface: the store and the tests import it from here, and nothing re-exports it.
 *
 * It opens the platform's database without a version, keeps one connection per layer, and gives the
 * store a `KeyValueStore` whose records the platform's `BrowserKeyValueStore` reads back, plus the
 * `AtomicKeyValue` batch over the same entries store.
 */

import { IndexedDb } from "@effect/platform-browser";
import { StoreError } from "@thomasfosterau/legation";
import { AtomicKeyValue, Defined } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import { KeyValueStore } from "effect/persistence";

/**
 * The database and object store this module reads and writes: the database
 * platform-browser's `BrowserKeyValueStore.layerIndexedDb` (4.0.2) also uses,
 * by default `effect_key_value_store`, with an `entries` store keyed by `key`
 * whose records are `{ key, value }`. Both are written here in the same layout,
 * so the store and the atomic batch read one database.
 *
 * The database is opened without a version. The platform's layer opens
 * at version 1, which fails with a `VersionError` on a database a later version
 * created, and that failure kills the layer. Opening at whatever version exists
 * keeps the layer alive. A database without the `entries` store cannot be fixed
 * from here (creating it needs a version upgrade), so its reads and its batch
 * fail with an error that names it.
 */
const PLATFORM_DATABASE = "effect_key_value_store";
const ENTRIES_STORE = "entries";

/**
 * What every call on a store whose database another connection upgraded fails with. The
 * connection is closed by then, so the call cannot run; the message says why.
 */
const UPGRADED_MESSAGE =
  "the IndexedDB database was upgraded by another connection; reload to continue";

/** One open connection to the platform database, and whether another connection has closed it. */
interface Connection {
  readonly db: IDBDatabase;
  /** Set when another connection asks for a newer version and this one closes itself. */
  upgraded: boolean;
}

/**
 * Open the platform's database at the version it has, creating the entries
 * store only when the database is new. The connection closes itself when
 * another connection asks for a newer version, rather than blocking that
 * connection's upgrade (`onversionchange`); after that, its calls fail with
 * {@link UPGRADED_MESSAGE}.
 */
const openDatabase = Effect.fn("legation-browser/IndexedDbKeyValue.openDatabase")(function* (
  database: string
): Effect.fn.Return<Connection, StoreError, IndexedDb.IndexedDb> {
  const idb = (yield* IndexedDb.IndexedDb).indexedDB;
  return yield* Effect.callback<Connection, StoreError>((resume) => {
    const fail = (cause: unknown) =>
      resume(Effect.fail(new StoreError({ message: "Failed to open the IndexedDB store", cause })));
    const opened = Result.try(() => idb.open(database));
    if (Result.isFailure(opened)) {
      fail(opened.failure);
      return;
    }
    const request = opened.success;
    request.addEventListener("upgradeneeded", () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
        db.createObjectStore(ENTRIES_STORE, { keyPath: "key" });
      }
    });
    request.addEventListener("success", () => {
      const connection: Connection = { db: request.result, upgraded: false };
      connection.db.addEventListener("versionchange", () => {
        connection.upgraded = true;
        connection.db.close();
      });
      resume(Effect.succeed(connection));
    });
    request.addEventListener("error", () => fail(request.error));
  });
});

/**
 * Abort `transaction`, ignoring the `InvalidStateError` an already-finished
 * transaction throws: there is nothing left to abort then.
 */
const abortQuietly = (transaction: IDBTransaction): void => {
  Result.try(() => transaction.abort());
};

/** A clear error for a database that lacks the entries store (see the module note above). */
const missingEntriesStore = (db: IDBDatabase, method: string, key?: string) =>
  new KeyValueStore.KeyValueStoreError({
    method,
    message: `IndexedDB database "${db.name}" has no "${ENTRIES_STORE}" object store`,
    ...Defined.fields({ key }),
  });

/** How {@link transact} reports each way a transaction can fail to commit. */
interface TransactionErrors<E> {
  /** Another connection upgraded the database, so this one is closed. */
  readonly upgraded: (cause?: unknown) => E;
  /** The database has no entries store (see the module note above). */
  readonly missingStore: (db: IDBDatabase) => E;
  /** The transaction could not begin, a request failed, or it aborted. */
  readonly failed: (cause: unknown) => E;
}

/**
 * One transaction on the entries store, resolved when it completes, so a write is durable before
 * the caller continues. `issue` makes every request synchronously (IndexedDB commits a transaction
 * once control returns to the event loop with no request pending, so nothing may wait between
 * them), may report a request's own failure, and returns how to read the result once the
 * transaction has completed. Interrupted before the commit point, the transaction is aborted, so
 * none of it lands.
 */
const transact = <A, E>(
  connection: Connection,
  mode: IDBTransactionMode,
  errors: TransactionErrors<E>,
  issue: (store: IDBObjectStore, fail: (cause: unknown) => void) => () => A
): Effect.Effect<A, E> =>
  Effect.callback<A, E>((resume) => {
    let settled = false;
    const finish = (effect: Effect.Effect<A, E>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };
    const fail = (cause: unknown) =>
      finish(Effect.fail(connection.upgraded ? errors.upgraded(cause) : errors.failed(cause)));
    if (connection.upgraded) {
      finish(Effect.fail(errors.upgraded()));
      return undefined;
    }
    const db = connection.db;
    if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
      finish(Effect.fail(errors.missingStore(db)));
      return undefined;
    }
    const began = Result.try(() => db.transaction(ENTRIES_STORE, mode));
    if (Result.isFailure(began)) {
      fail(began.failure);
      return undefined;
    }
    const transaction = began.success;
    const issued = Result.try(() => issue(transaction.objectStore(ENTRIES_STORE), fail));
    if (Result.isFailure(issued)) {
      fail(issued.failure);
      abortQuietly(transaction);
      return undefined;
    }
    const read = issued.success;
    transaction.addEventListener("complete", () => finish(Effect.sync(read)));
    transaction.addEventListener("error", () => fail(transaction.error));
    transaction.addEventListener("abort", () => fail(transaction.error));
    return Effect.sync(() => {
      if (settled) return;
      settled = true;
      abortQuietly(transaction);
    });
  });

/** One request in its own transaction (see {@link transact}), failing as the platform store does. */
const runRequest = <A>(
  connection: Connection,
  mode: IDBTransactionMode,
  failure: { readonly method: string; readonly message: string; readonly key?: string },
  evaluate: (store: IDBObjectStore) => IDBRequest<A>
): Effect.Effect<A, KeyValueStore.KeyValueStoreError> =>
  transact(
    connection,
    mode,
    {
      upgraded: (cause) =>
        new KeyValueStore.KeyValueStoreError({
          method: failure.method,
          message: UPGRADED_MESSAGE,
          ...Defined.fields({ key: failure.key, cause }),
        }),
      missingStore: (db) => missingEntriesStore(db, failure.method, failure.key),
      failed: (cause) => new KeyValueStore.KeyValueStoreError({ ...failure, cause }),
    },
    (store, fail) => {
      const request = evaluate(store);
      request.addEventListener("error", () => fail(request.error));
      // A transaction completes only after its one request succeeded, so the result is there.
      return () => request.result;
    }
  );

/**
 * `KeyValueStore.make`'s options with `keys` spelled out, so this module type-checks at both ends
 * of the `effect ^4.0.0` peer. From effect 4.1 `keys` is a required option (and derives
 * `clearPrefix`); 4.0's `MakeOptions` doesn't declare it, but its `make` spreads the options onto
 * the store, so the store lists its keys at runtime on 4.0 as well.
 */
type KeyValueOptions = KeyValueStore.MakeOptions & {
  readonly keys: Effect.Effect<ReadonlyArray<string>, KeyValueStore.KeyValueStoreError>;
};

/**
 * The platform's `KeyValueStore` semantics over the database {@link openDatabase}
 * opened: a string value reads back as a string, a `Uint8Array` as bytes, and
 * every call is its own transaction, as the platform's store makes them.
 */
const keyValueOver = (connection: Connection): KeyValueStore.KeyValueStore => {
  /** A stored record: the `{ key, value }` the platform writes. */
  type StoredRecord = { readonly key: string; readonly value: unknown } | undefined;
  const options: KeyValueOptions = {
    get: (key) =>
      runRequest<StoredRecord>(
        connection,
        "readonly",
        { method: "get", message: "Failed to get value from backing store", key },
        (store) => store.get(key)
      ).pipe(Effect.map((found) => (Predicate.isString(found?.value) ? found.value : undefined))),
    getUint8Array: (key) =>
      runRequest<StoredRecord>(
        connection,
        "readonly",
        { method: "getUint8Array", message: "Failed to get value from backing store", key },
        (store) => store.get(key)
      ).pipe(Effect.map((found) => (found?.value instanceof Uint8Array ? found.value : undefined))),
    has: (key) =>
      runRequest(
        connection,
        "readonly",
        { method: "has", message: "Failed to check key in backing store", key },
        (store) => store.count(key)
      ).pipe(Effect.map((count) => count > 0)),
    set: (key, value) =>
      runRequest(
        connection,
        "readwrite",
        { method: "set", message: "Failed to set value in backing store", key },
        (store) => store.put({ key, value })
      ).pipe(Effect.asVoid),
    remove: (key) =>
      runRequest(
        connection,
        "readwrite",
        { method: "remove", message: "Failed to remove value from backing store", key },
        (store) => store.delete(key)
      ).pipe(Effect.asVoid),
    clear: runRequest(
      connection,
      "readwrite",
      { method: "clear", message: "Failed to clear backing store" },
      (store) => store.clear()
    ).pipe(Effect.asVoid),
    size: runRequest(
      connection,
      "readonly",
      { method: "size", message: "Failed to get backing store size" },
      (store) => store.count()
    ),
    keys: runRequest(
      connection,
      "readonly",
      { method: "keys", message: "Failed to list keys in backing store" },
      (store) => store.getAllKeys()
    ).pipe(Effect.map((keys) => keys.filter(Predicate.isString))),
  };
  // Passed as a variable, not a literal: effect 4.0's `MakeOptions` has no `keys`, and only a
  // literal is checked for excess properties.
  return KeyValueStore.make(options);
};

/**
 * Commit `ops` in one `readwrite` transaction on the entries store: IndexedDB
 * commits a transaction whole or not at all, so a failed or interrupted batch
 * leaves the store as it was.
 */
const commitOps = (
  connection: Connection,
  ops: ReadonlyArray<AtomicKeyValue.KeyValueOp>
): Effect.Effect<void, StoreError> =>
  transact(
    connection,
    "readwrite",
    {
      upgraded: (cause) =>
        new StoreError({ message: UPGRADED_MESSAGE, ...Defined.fields({ cause }) }),
      missingStore: (db) =>
        new StoreError({
          message: `Cannot commit an atomic batch: IndexedDB database "${db.name}" has no "${ENTRIES_STORE}" object store`,
        }),
      failed: (cause) =>
        new StoreError({ message: "Failed to commit an atomic batch to IndexedDB", cause }),
    },
    (entries) => {
      Array.forEach(ops, (op) => {
        if (Predicate.isTagged(op, "Set")) entries.put({ key: op.key, value: op.value });
        else entries.delete(op.key);
      });
      return () => undefined;
    }
  );

/**
 * A connection for the layer's lifetime. A database that cannot open (blocked, or refused) fails
 * the layer with the `StoreError`, so the app can recover from it (a fallback store, a retry).
 */
const acquireConnection = (
  database?: string
): Effect.Effect<Connection, StoreError, IndexedDb.IndexedDb | Scope.Scope> =>
  Effect.acquireRelease(openDatabase(database ?? PLATFORM_DATABASE), (opened) =>
    Effect.sync(() => opened.db.close())
  );

/**
 * The platform `KeyValueStore` over IndexedDB, opened without a version (see
 * the module note above). Keys are the full keys the store holds.
 */
export const keyValueLayer = (
  database?: string
): Layer.Layer<KeyValueStore.KeyValueStore, StoreError, IndexedDb.IndexedDb> =>
  Layer.effect(KeyValueStore.KeyValueStore)(
    Effect.gen(function* () {
      const connection = yield* acquireConnection(database);

      return keyValueOver(connection);
    })
  );

/** The string entries among `records`: the platform store writes only strings for the keys this layer reads. */
const stringEntries = (
  records: ReadonlyArray<{ readonly key: string; readonly value: unknown }>
): ReadonlyArray<AtomicKeyValue.KeyValueEntry> =>
  records.flatMap((record) =>
    Predicate.isString(record.value) ? [{ key: record.key, value: record.value }] : []
  );

/**
 * Every string entry in the entries store, or only those in `range`, read in one `readonly`
 * transaction: a single request, so the records are one state of the database and a batch another
 * connection commits is either wholly in them or wholly absent. Other values are left out.
 */
const readEntries = (
  connection: Connection,
  range?: IDBKeyRange
): Effect.Effect<ReadonlyArray<AtomicKeyValue.KeyValueEntry>, StoreError> =>
  runRequest<Array<{ readonly key: string; readonly value: unknown }>>(
    connection,
    "readonly",
    { method: "getAll", message: "Failed to read the IndexedDB store" },
    (store) => store.getAll(range)
  ).pipe(
    Effect.map(stringEntries),
    Effect.mapError((error) => new StoreError({ message: error.message, cause: error }))
  );

/**
 * The keys that start with `prefix`, exactly: from `prefix` up to, and not including, the prefix
 * with its last UTF-16 code unit raised by one. String keys compare by code unit, so that bound sits
 * past every key that starts with `prefix` and before every other. Trailing U+FFFF units cannot be
 * raised, so they are dropped first; a prefix of nothing else (or the empty prefix) has no upper
 * bound, since every string at or past it starts with it.
 */
const prefixRange = (keyRange: typeof IDBKeyRange, prefix: string): IDBKeyRange => {
  const stem = prefix.replace(/\uffff+$/, "");
  if (stem === "") return keyRange.lowerBound(prefix);
  const last = stem.charCodeAt(stem.length - 1);
  const upper = stem.slice(0, -1) + String.fromCharCode(last + 1);
  return keyRange.bound(prefix, upper, false, true);
};

/**
 * The atomic batch over the same IndexedDB database as the `KeyValueStore`,
 * with its one-transaction reads of the entries (all of them, or those under a key prefix). Keys arrive in
 * full, namespace prefix included, as the store holds them, so the batch needs
 * no knowledge of the prefix.
 */
export const atomicKeyValueLayer = (
  database?: string
): Layer.Layer<AtomicKeyValue.AtomicKeyValue, StoreError, IndexedDb.IndexedDb> =>
  Layer.effect(AtomicKeyValue.AtomicKeyValue)(
    Effect.gen(function* () {
      const keyRange = (yield* IndexedDb.IndexedDb).IDBKeyRange;
      const connection = yield* acquireConnection(database);

      return AtomicKeyValue.AtomicKeyValue.of({
        apply: (ops) =>
          Array.isReadonlyArrayEmpty(ops) ? Effect.void : commitOps(connection, ops),
        readAll: readEntries(connection),
        readPrefix: (prefix) => readEntries(connection, prefixRange(keyRange, prefix)),
      });
    })
  );
