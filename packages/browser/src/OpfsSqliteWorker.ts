/**
 * OpfsSqliteWorker
 *
 * The dedicated-worker half of the OPFS/SQLite `ClientStore` prototype (ADR-0042): it opens a
 * wa-sqlite database on the Origin Private File System, which only a dedicated worker can do
 * (`createSyncAccessHandle`), and serves its entries to stores on other threads over
 * `MessagePort`s. A page spawns the worker and connects a port to it with
 * `OpfsSqliteClientStore.connect`; the worker runs {@link listen}.
 *
 * ```ts
 * // sqlite-worker.ts, started with `new Worker(url, { type: "module" })`
 * import * as OpfsSqliteWorker from "@thomasfosterau/legation-browser/OpfsSqliteWorker";
 *
 * Effect.runFork(
 *   Effect.scoped(
 *     Effect.andThen(OpfsSqliteWorker.listen(OpfsSqliteWorker.open({ wasmUrl })), Effect.never)
 *   )
 * );
 * ```
 *
 * A prototype: `IndexedDbClientStore` stays the default store. Needs the optional peer
 * `@journeyapps/wa-sqlite`.
 */

import SQLiteESMFactory from "@journeyapps/wa-sqlite/dist/wa-sqlite.mjs";
import * as SQLite from "@journeyapps/wa-sqlite";
import { OPFSCoopSyncVFS } from "@journeyapps/wa-sqlite/src/examples/OPFSCoopSyncVFS.js";
import { ClientStore, StoreError } from "@thomasfosterau/legation";
import type { AtomicKeyValue } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Protocol from "./internal/OpfsSqliteProtocol.js";
import { type Entries, clientStoreLayer } from "./internal/SqliteEntries.js";

/** The wa-sqlite calls this module makes, so its types never name the peer's. */
export interface SqliteApi {
  statements(db: number, sql: string): AsyncIterable<number>;
  bind_collection(stmt: number, bindings: Array<string | number>): number;
  step(stmt: number): Promise<number>;
  row(stmt: number): Array<unknown>;
  close(db: number): Promise<number>;
}

/** An open database: the API and its connection handle. */
export interface Database {
  readonly sqlite3: SqliteApi;
  readonly db: number;
}

/** Options for {@link open}. */
export interface OpenOptions {
  /** The database's file name in OPFS. Defaults to `"legation.sqlite3"`. */
  readonly filename?: string;
  /**
   * Where wa-sqlite's synchronous build fetches its `.wasm` from, for a bundler that does not
   * resolve wa-sqlite's own `new URL(…, import.meta.url)`. Vite: import
   * `@journeyapps/wa-sqlite/dist/wa-sqlite.wasm?url`.
   */
  readonly wasmUrl?: string;
  /** The `.wasm` bytes themselves, in place of {@link wasmUrl} (Node, tests). */
  readonly wasmBinary?: ArrayBuffer | Uint8Array;
  /**
   * `"opfs"` (the default) opens the file through wa-sqlite's `OPFSCoopSyncVFS`, which needs a
   * dedicated worker. `"memory"` keeps the database in the worker's memory, for tests.
   */
  readonly storage?: "opfs" | "memory";
}

/** The VFS name {@link open} registers. */
const VFS_NAME = "legation-opfs";

/** `SQLITE_ROW`: `step` returned a row. */
const SQLITE_ROW = 100;

/** A failure of wa-sqlite, as the store's error. */
const failed = (message: string) => (cause: unknown) => new StoreError({ message, cause });

/** The arguments wa-sqlite's Emscripten module takes from {@link OpenOptions}. */
interface ModuleArgs {
  wasmBinary?: ArrayBuffer | Uint8Array;
  locateFile?: () => string;
}

const moduleArgs = (options: OpenOptions): ModuleArgs => {
  const args: ModuleArgs = {};
  if (options.wasmBinary !== undefined) args.wasmBinary = options.wasmBinary;
  const { wasmUrl } = options;
  if (wasmUrl !== undefined) args.locateFile = () => wasmUrl;
  return args;
};

/**
 * Open the database, registering the OPFS VFS first unless `storage` is `"memory"`. Closed with the
 * scope. Fails with a `StoreError` when the wasm cannot load or the file cannot be opened (another
 * worker holds it, or OPFS is unavailable here).
 */
export const open = Effect.fn("legation-browser/OpfsSqliteWorker.open")(function* (
  options: OpenOptions = {}
): Effect.fn.Return<Database, StoreError, Scope.Scope> {
  const sqlite3 = yield* Effect.tryPromise({
    try: async () => {
      const module = await SQLiteESMFactory(moduleArgs(options));
      const api = SQLite.Factory(module);
      if (options.storage !== "memory") {
        api.vfs_register(await OPFSCoopSyncVFS.create(VFS_NAME, module), true);
      }
      return api;
    },
    catch: failed("Failed to load wa-sqlite"),
  });
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async (): Promise<Database> => ({
        sqlite3,
        db: await sqlite3.open_v2(options.filename ?? "legation.sqlite3"),
      }),
      catch: failed("Failed to open the SQLite database"),
    }),
    (database) =>
      Effect.tryPromise({
        try: () => database.sqlite3.close(database.db),
        catch: failed("Failed to close the SQLite database"),
      }).pipe(Effect.ignore)
  );
});

/** Run `sql`, binding `bindings` when given, and collect every row it returns. */
const query = async (
  database: Database,
  sql: string,
  bindings?: Array<string | number>
): Promise<ReadonlyArray<ReadonlyArray<unknown>>> => {
  const rows: Array<ReadonlyArray<unknown>> = [];
  for await (const stmt of database.sqlite3.statements(database.db, sql)) {
    if (bindings !== undefined) database.sqlite3.bind_collection(stmt, bindings);
    // oxlint-disable-next-line no-await-in-loop -- each step waits on the one before it
    while ((await database.sqlite3.step(stmt)) === SQLITE_ROW) {
      rows.push(database.sqlite3.row(stmt));
    }
  }
  return rows;
};

/**
 * The first key past every key that starts with `prefix`, in SQLite's text order (UTF-8 bytes,
 * which is code-point order): `prefix` with its last code point raised by one, after dropping
 * trailing U+10FFFF. None for a prefix of nothing else, since then every key at or past it starts
 * with it.
 */
export const prefixEnd = (prefix: string): Option.Option<string> => {
  const points = Array.fromIterable(prefix);
  const last = Array.findLastIndex(points, (point) => point !== "\u{10FFFF}");
  return Option.flatMap(last, (index) =>
    Option.map(Option.fromNullishOr(points[index]?.codePointAt(0)), (code) =>
      [...points.slice(0, index), String.fromCodePoint(code + 1)].join("")
    )
  );
};

/**
 * The entries table and its layout version (`PRAGMA user_version`). Deleted content is overwritten,
 * so what an identity reset clears does not stay readable in the file.
 */
const SCHEMA = [
  "PRAGMA secure_delete = ON",
  "CREATE TABLE IF NOT EXISTS legation_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
  "PRAGMA user_version = 1",
];

const encodeSets = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String])))
);
const encodeKeys = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * A run of consecutive operations of one kind as one statement over a JSON array, so a batch costs
 * a statement per run rather than per operation. Sets apply in order, so a key set twice keeps
 * the later value.
 */
const runStatement = (run: Array.NonEmptyReadonlyArray<AtomicKeyValue.KeyValueOp>) =>
  Array.headNonEmpty(run)._tag === "Set"
    ? Effect.map(
        encodeSets(
          Array.flatMap(run, (op) =>
            Predicate.isTagged(op, "Set") ? [[op.key, op.value] as const] : []
          )
        ),
        (json) => ({
          sql: "INSERT INTO legation_entries (key, value) SELECT value ->> 0, value ->> 1 FROM json_each(?) WHERE true ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          bindings: [json],
        })
      )
    : Effect.map(encodeKeys(Array.map(run, (op) => op.key)), (json) => ({
        sql: "DELETE FROM legation_entries WHERE key IN (SELECT value FROM json_each(?))",
        bindings: [json],
      }));

const decodeValues = Schema.decodeUnknownEffect(Schema.Array(Schema.Tuple([Schema.String])));
const decodeEntries = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Tuple([Schema.String, Schema.String]))
);
const decodeCount = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Tuple([Schema.Finite])]));

/** Rows SQLite returned that are not the table's text columns: a corrupt or foreign table. */
const unexpected = failed("The entries table returned an unexpected row");

/**
 * The database's entries, creating the table on first use. Every call takes the one connection in
 * turn, so a batch is one transaction no other call interleaves with.
 */
export const entries = Effect.fn("legation-browser/OpfsSqliteWorker.entries")(function* (
  database: Database
): Effect.fn.Return<Entries, StoreError> {
  const lock = yield* Semaphore.make(1);
  const statement = (message: string, sql: string, bindings?: Array<string | number>) =>
    Effect.tryPromise({ try: () => query(database, sql, bindings), catch: failed(message) });
  yield* Effect.forEach(SCHEMA, (sql) => statement("Failed to create the entries table", sql), {
    concurrency: 1,
    discard: true,
  });

  const transaction = (ops: Array.NonEmptyReadonlyArray<AtomicKeyValue.KeyValueOp>) =>
    Effect.gen(function* () {
      const commit = "Failed to commit an atomic batch to SQLite";
      yield* statement(commit, "BEGIN IMMEDIATE");
      yield* Effect.forEach(
        Array.groupWith(ops, (left, right) => left._tag === right._tag),
        (run) =>
          Effect.flatMap(Effect.mapError(runStatement(run), failed(commit)), ({ sql, bindings }) =>
            statement(commit, sql, bindings)
          ),
        { concurrency: 1, discard: true }
      ).pipe(
        Effect.andThen(statement(commit, "COMMIT")),
        Effect.onError(() => Effect.ignore(statement(commit, "ROLLBACK")))
      );
    });
  const locked = lock.withPermits(1);
  return {
    get: (key) =>
      statement("Failed to read an entry", "SELECT value FROM legation_entries WHERE key = ?", [
        key,
      ]).pipe(
        Effect.flatMap((rows) => Effect.mapError(decodeValues(rows), unexpected)),
        Effect.map((rows) => Option.map(Array.head(rows), ([value]) => value)),
        locked
      ),
    apply: (ops) => (Array.isReadonlyArrayNonEmpty(ops) ? locked(transaction(ops)) : Effect.void),
    readPrefix: (prefix) =>
      Option.match(prefixEnd(prefix), {
        onNone: () =>
          statement(
            "Failed to read entries",
            "SELECT key, value FROM legation_entries WHERE key >= ?",
            [prefix]
          ),
        onSome: (end) =>
          statement(
            "Failed to read entries",
            "SELECT key, value FROM legation_entries WHERE key >= ? AND key < ?",
            [prefix, end]
          ),
      }).pipe(
        Effect.flatMap((rows) => Effect.mapError(decodeEntries(rows), unexpected)),
        Effect.map(Array.map(([key, value]) => ({ key, value }))),
        locked
      ),
    clear: statement("Failed to clear the entries", "DELETE FROM legation_entries").pipe(
      Effect.asVoid,
      locked
    ),
    size: statement("Failed to count the entries", "SELECT count(*) FROM legation_entries").pipe(
      Effect.flatMap((rows) => Effect.mapError(decodeCount(rows), unexpected)),
      Effect.map(([[count]]) => count),
      locked
    ),
  };
});

const decodeRequest = Schema.decodeUnknownOption(Protocol.Request);
const decodeConnect = Schema.decodeUnknownOption(Protocol.Connect);

/** The value an `Ok` carries for `request`. */
const valueOf = (
  served: Entries,
  request: Protocol.Request
): Effect.Effect<Protocol.Value, StoreError> =>
  Match.value(request).pipe(
    Match.tagsExhaustive({
      Get: ({ key }) => Effect.map(served.get(key), Option.getOrNull),
      Apply: ({ ops }) => Effect.as(served.apply(ops), null),
      ReadPrefix: ({ prefix }) => served.readPrefix(prefix),
      Clear: () => Effect.as(served.clear, null),
      Size: () => served.size,
    })
  );

/** The response to one request, its failure carried as `Failed`. */
const answer = (served: Entries, request: Protocol.Request): Effect.Effect<Protocol.Response> =>
  Effect.match(valueOf(served, request), {
    onSuccess: (value): Protocol.Response => ({ _tag: "Ok", id: request.id, value }),
    onFailure: (error): Protocol.Response => ({
      _tag: "Failed",
      id: request.id,
      message: error.message,
    }),
  });

/** A target `Stream.fromEventListener` can listen to for `message` events. */
type MessageTarget = Pick<MessagePort, "addEventListener" | "removeEventListener">;

/** Every `message` event on `target`. */
const messages = (target: MessageTarget): Stream.Stream<MessageEvent> =>
  Stream.fromEventListener<MessageEvent>(target, "message");

/**
 * Serve `served` on `port` until the scope closes: answer each request in the order it arrives.
 * A message that is not a request is ignored.
 */
export const serve = (
  port: MessagePort,
  served: Entries
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(messages(port), (event) =>
        Option.match(decodeRequest(event.data), {
          onNone: () => Effect.void,
          onSome: (request) =>
            Effect.flatMap(answer(served, request), (response) =>
              Effect.sync(() => port.postMessage(response))
            ),
        })
      ),
      { startImmediately: true }
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => port.close()));
    port.start();
  });

/** The port a connect message hands over, when it is one this worker speaks. */
const connectedPort = (event: MessageEvent): Option.Option<MessagePort> =>
  Option.flatMap(decodeConnect(event.data), (connect) =>
    connect.version === Protocol.VERSION && connect.port instanceof MessagePort
      ? Option.some(connect.port)
      : Option.none()
  );

/**
 * Serve the database `opening` opens to every port a page connects with
 * `OpfsSqliteClientStore.connect`, until the scope closes. Run it at the top of the worker's module:
 * it starts listening before `opening` loads the wasm, since a connect message that arrives with no
 * listener is lost, and serves the ports it collected once the database is open. Every connection
 * shares the one database and its one connection, so each batch stays atomic; which connection
 * writes is the host's concern (ADR-0010's single writer, ADR-0042).
 */
export const listen = Effect.fn("legation-browser/OpfsSqliteWorker.listen")(function* <E, R>(
  opening: Effect.Effect<Database, E, R>,
  target: MessageTarget = globalThis
): Effect.fn.Return<void, E | StoreError, R | Scope.Scope> {
  const ports = yield* Queue.unbounded<MessagePort>();
  yield* Effect.forkScoped(
    Stream.runForEach(messages(target), (event) =>
      Option.match(connectedPort(event), {
        onNone: () => Effect.void,
        onSome: (port) => Queue.offer(ports, port),
      })
    ),
    { startImmediately: true }
  );
  const served = yield* Effect.flatMap(opening, entries);
  const scope = yield* Effect.scope;
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.flatMap(Queue.take(ports), (port) => serve(port, served).pipe(Scope.provide(scope)))
    )
  );
});

/**
 * The `ClientStore` over `database` in this thread, with no port between: for an engine that runs
 * in the same dedicated worker as the database, and for tests.
 */
export const layer = (
  database: Database,
  options?: ClientStore.KeyValueOptions
): Layer.Layer<ClientStore.ClientStore, StoreError> => clientStoreLayer(entries(database), options);
