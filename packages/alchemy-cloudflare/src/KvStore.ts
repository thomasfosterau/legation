/**
 * KvStore
 *
 * Effect's `KeyValueStore` over a Workers KV namespace, through Alchemy's KV
 * client: the store `ReadThroughCache` runs on in a Worker. KV is eventually
 * consistent between locations and takes about one write a second per key;
 * `ReadThroughCache`'s generation tokens and retries are built for both.
 */
import type { ReadWriteNamespaceClient } from "@alchemy.run/cloudflare/KV";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { ReadThroughCache } from "@thomasfosterau/legation/internal";

/** Cloudflare KV refuses an `expirationTtl` below this many seconds. */
export const minimumTtlSeconds = 60;

/** One page of a KV key listing, as the provider's `list` resolves it. */
type ListPage = { readonly keys: ReadonlyArray<{ readonly name: string }> } & (
  | { readonly list_complete: true }
  | { readonly list_complete: false; readonly cursor: string }
);

/** Options for {@link make}. */
export interface Options {
  /**
   * The expiry, in seconds, of the value written under a key; `None` for
   * none. Values below {@link minimumTtlSeconds} are raised to it.
   */
  readonly expirationTtl?: (key: string) => Option.Option<number>;
}

/**
 * Expiry for a `ReadThroughCache`: entries live `entrySeconds`, and
 * generation tokens twice as long (at least), so a token outlives every entry
 * that recorded it.
 */
export const readThroughTtl =
  (entrySeconds: number, tokenSeconds: number = 2 * entrySeconds) =>
  (key: string): Option.Option<number> =>
    Option.some(
      ReadThroughCache.isTokenKey(key) ? Math.max(tokenSeconds, entrySeconds) : entrySeconds
    );

/**
 * A `KeyValueStore` over a bound KV namespace. Needs the `RuntimeContext` of
 * the Worker it runs in, captured when it is built. A failed call, typed or
 * reported by the provider as a defect, is a `KeyValueStoreError`.
 */
export const make = (
  namespace: ReadWriteNamespaceClient,
  options: Options = {}
): Effect.Effect<KeyValueStore.KeyValueStore, never, RuntimeContext> =>
  Effect.map(Effect.service(RuntimeContext), (runtime) => {
    const call = <A, E>(
      method: string,
      key: string,
      operation: Effect.Effect<A, E, RuntimeContext>
    ): Effect.Effect<A, KeyValueStore.KeyValueStoreError> =>
      operation.pipe(
        Effect.provideService(RuntimeContext, runtime),
        Effect.catchCause((cause) =>
          Effect.fail(
            new KeyValueStore.KeyValueStoreError({
              message: `Workers KV ${method} failed`,
              method,
              key,
              cause,
            })
          )
        )
      );

    /** Every key in the namespace from `cursor` on, following the list cursor. */
    const listKeys = (
      cursor: Option.Option<string>,
      acc: ReadonlyArray<string>
    ): Effect.Effect<ReadonlyArray<string>, KeyValueStore.KeyValueStoreError> =>
      Effect.flatMap(
        call<ListPage, unknown>(
          "list",
          "",
          Option.match(cursor, {
            onNone: () => namespace.list(),
            onSome: (from) => namespace.list({ cursor: from }),
          })
        ),
        (page): Effect.Effect<ReadonlyArray<string>, KeyValueStore.KeyValueStoreError> => {
          const keys = [...acc, ...page.keys.map((entry) => entry.name)];
          return page.list_complete
            ? Effect.succeed(keys)
            : listKeys(Option.some(page.cursor), keys);
        }
      );
    const keys = listKeys(Option.none(), []);

    return KeyValueStore.makeStringOnly({
      get: (key) =>
        call("get", key, namespace.get(key)).pipe(Effect.map((value) => value ?? undefined)),
      set: (key, value) => {
        const ttl = options.expirationTtl?.(key) ?? Option.none();
        return call(
          "put",
          key,
          Option.match(ttl, {
            onNone: () => namespace.put(key, value),
            onSome: (seconds) =>
              namespace.put(key, value, {
                expirationTtl: Math.max(minimumTtlSeconds, seconds),
              }),
          })
        );
      },
      remove: (key) => call("delete", key, namespace.delete(key)),
      keys,
      size: Effect.map(keys, (all) => all.length),
      clear: Effect.flatMap(keys, (all) =>
        Effect.forEach(all, (key) => call("delete", key, namespace.delete(key)), {
          concurrency: 8,
          discard: true,
        })
      ),
    });
  });
