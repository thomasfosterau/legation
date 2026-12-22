/**
 * OpfsSqliteClientStore
 *
 * The client half of the OPFS/SQLite `ClientStore` prototype (ADR-0042): core's key-value store,
 * kept in a wa-sqlite database that a dedicated worker owns, reached over a `MessagePort`. Only a
 * dedicated worker can open OPFS files synchronously, and a service worker cannot start one, so a
 * page spawns the worker (which runs `OpfsSqliteWorker.listen`), {@link connect}s a port to it, and
 * hands the port to whichever thread hosts the engine.
 *
 * ```ts
 * // In a page.
 * const worker = new Worker(new URL("./sqlite-worker.ts", import.meta.url), { type: "module" });
 * const port = OpfsSqliteClientStore.connect(worker);
 * navigator.serviceWorker.controller?.postMessage({ type: "store-port", port }, [port]);
 *
 * // Where the engine runs, once it has the port.
 * const store = OpfsSqliteClientStore.layer(port);
 * ```
 *
 * The keys and values are core's key-value layout, the same as `IndexedDbClientStore`'s, so the
 * two stores hold the same entries; a pull commits as one SQLite transaction. A prototype:
 * `IndexedDbClientStore` stays the default store. This module does not import wa-sqlite.
 */

import { type ClientStore, StoreError } from "@thomasfosterau/legation";
import type { AtomicKeyValue } from "@thomasfosterau/legation/internal";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Protocol from "./internal/OpfsSqliteProtocol.js";
import { type Entries, clientStoreLayer } from "./internal/SqliteEntries.js";

/** Something a connect message can be posted to: a `Worker`, or a port to one. */
export interface Connectable {
  postMessage(message: Protocol.Connect, transfer: Array<Transferable>): void;
}

/**
 * Give the worker behind `target` a new port to serve, and return the other end. Transfer the
 * returned port to the thread that hosts the engine, or pass it to {@link layer} here.
 */
export const connect = (target: Connectable): MessagePort => {
  const channel = new MessageChannel();
  target.postMessage({ _tag: Protocol.CONNECT, version: Protocol.VERSION, port: channel.port2 }, [
    channel.port2,
  ]);
  return channel.port1;
};

/** Options for {@link layer}: core's store options, and how long to wait for the worker. */
export interface OpfsSqliteClientStoreOptions extends ClientStore.KeyValueOptions {
  /**
   * How long opening the store waits for the worker's first answer before failing with a
   * `StoreError`: a port nobody serves would otherwise hang every call. Defaults to 10 seconds.
   */
  readonly connectTimeout?: Duration.Input;
}

const decodeResponse = Schema.decodeUnknownOption(Protocol.Response);
const decodeGet = Schema.decodeUnknownEffect(Schema.NullOr(Schema.String));
const decodeEntries = Schema.decodeUnknownEffect(Schema.Array(Protocol.Entry));
const decodeSize = Schema.decodeUnknownEffect(Schema.Int);

/** A malformed answer, as the store's error. */
const malformed = (cause: unknown) =>
  new StoreError({ message: "The SQLite worker sent a malformed answer", cause });

/** The entries behind `port`, answered by the worker; the port closes with the scope. */
const entriesOver = Effect.fnUntraced(function* (port: MessagePort) {
  const pending = MutableHashMap.empty<number, (response: Protocol.Response) => void>();
  const counter = { next: 0 };
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromEventListener<MessageEvent>(port, "message"), (event) =>
      Effect.sync(() =>
        Option.map(decodeResponse(event.data), (response) =>
          Option.map(MutableHashMap.get(pending, response.id), (resume) => resume(response))
        )
      )
    ),
    { startImmediately: true }
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => port.close()));
  port.start();

  const ask = (
    request: (id: number) => Protocol.Request
  ): Effect.Effect<Protocol.Value, StoreError> =>
    Effect.callback<Protocol.Value, StoreError>((resume) => {
      const id = counter.next++;
      MutableHashMap.set(pending, id, (response) => {
        MutableHashMap.remove(pending, id);
        resume(
          Match.valueTags(response, {
            Ok: ({ value }) => Effect.succeed(value),
            Failed: ({ message }) => Effect.fail(new StoreError({ message })),
          })
        );
      });
      port.postMessage(request(id));
      return Effect.sync(() => MutableHashMap.remove(pending, id));
    });

  const entries: Entries = {
    get: (key) =>
      ask((id) => ({ _tag: "Get", id, key })).pipe(
        Effect.flatMap((value) => Effect.mapError(decodeGet(value), malformed)),
        Effect.map(Option.fromNullOr)
      ),
    apply: (ops: ReadonlyArray<AtomicKeyValue.KeyValueOp>) =>
      Effect.asVoid(ask((id) => ({ _tag: "Apply", id, ops }))),
    readPrefix: (prefix) =>
      ask((id) => ({ _tag: "ReadPrefix", id, prefix })).pipe(
        Effect.flatMap((value) => Effect.mapError(decodeEntries(value), malformed))
      ),
    clear: Effect.asVoid(ask((id) => ({ _tag: "Clear", id }))),
    size: ask((id) => ({ _tag: "Size", id })).pipe(
      Effect.flatMap((value) => Effect.mapError(decodeSize(value), malformed))
    ),
  };
  return entries;
});

/**
 * The `ClientStore` over the database the worker behind `port` serves. Fails with a `StoreError`
 * when the worker does not answer within `connectTimeout`, so an app can fall back
 * (`Layer.catch(() => IndexedDbClientStore.layerWindow())`, say).
 */
export const layer = (
  port: MessagePort,
  options?: OpfsSqliteClientStoreOptions
): Layer.Layer<ClientStore.ClientStore, StoreError> => {
  const { connectTimeout, ...storeOptions } = options ?? {};
  const opened: Effect.Effect<Entries, StoreError, Scope.Scope> = Effect.tap(
    entriesOver(port),
    (entries) =>
      entries.size.pipe(
        Effect.timeoutOrElse({
          duration: connectTimeout ?? Duration.seconds(10),
          orElse: () =>
            Effect.fail(new StoreError({ message: "The SQLite worker did not answer" })),
        })
      )
  );
  return clientStoreLayer(opened, storeOptions);
};
