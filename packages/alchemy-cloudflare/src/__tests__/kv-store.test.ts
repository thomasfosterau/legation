/**
 * KvStore over a fake Alchemy KV client: TTLs (with KV's 60-second floor and
 * the read-through token rule), the paged key listing, and failures, typed or
 * defects, becoming `KeyValueStoreError`.
 */
import type { ReadWriteNamespaceClient } from "@alchemy.run/cloudflare/KV";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { ReadThroughCache } from "@thomasfosterau/legation/internal";
import * as KvStore from "../KvStore.js";
import { fakeBinding, runtimeContext } from "./harness.js";

interface Fake {
  readonly client: ReadWriteNamespaceClient;
  readonly values: MutableHashMap.MutableHashMap<string, string>;
  readonly ttls: MutableHashMap.MutableHashMap<string, Option.Option<number>>;
}

const fake = (options: { readonly pageSize?: number; readonly failGet?: boolean } = {}): Fake => {
  const values = MutableHashMap.empty<string, string>();
  const ttls = MutableHashMap.empty<string, Option.Option<number>>();
  const pageSize = options.pageSize ?? 1000;
  const client = {
    get: (key: string) =>
      options.failGet === true
        ? Effect.die("KV down")
        : Effect.succeed(Option.getOrNull(MutableHashMap.get(values, key))),
    put: (key: string, value: string, putOptions?: { expirationTtl?: number }) =>
      Effect.sync(() => {
        MutableHashMap.set(values, key, value);
        MutableHashMap.set(ttls, key, Option.fromUndefinedOr(putOptions?.expirationTtl));
      }),
    delete: (key: string) => Effect.sync(() => void MutableHashMap.remove(values, key)),
    list: (listOptions?: { cursor?: string }) =>
      Effect.sync(() => {
        const all = Array.sort(MutableHashMap.keys(values), Order.String);
        const start = Number(listOptions?.cursor ?? 0);
        const names = all.slice(start, start + pageSize);
        const keys = names.map((name) => ({ name }));
        return start + pageSize >= all.length
          ? { keys, list_complete: true as const }
          : { keys, list_complete: false as const, cursor: String(start + pageSize) };
      }),
  };
  return { client: fakeBinding<ReadWriteNamespaceClient>(client), values, ttls };
};

const build = (namespace: Fake, options?: KvStore.Options) =>
  KvStore.make(namespace.client, options).pipe(
    Effect.provideService(RuntimeContext, runtimeContext)
  );

describe("KvStore", () => {
  it.effect("round-trips values, applying the expiry with KV's 60-second floor", () =>
    Effect.gen(function* () {
      const namespace = fake();
      const store = yield* build(namespace, {
        expirationTtl: (key) => (key === "short" ? Option.some(5) : Option.none()),
      });
      yield* store.set("short", "a");
      yield* store.set("forever", "b");
      expect(yield* store.get("short")).toBe("a");
      expect(yield* store.get("missing")).toBeUndefined();
      expect(MutableHashMap.get(namespace.ttls, "short")).toEqual(Option.some(Option.some(60)));
      expect(MutableHashMap.get(namespace.ttls, "forever")).toEqual(Option.some(Option.none()));
      yield* store.remove("short");
      expect(yield* store.has("short")).toBe(false);
    })
  );

  it.effect("lists and clears every key across list pages", () =>
    Effect.gen(function* () {
      const namespace = fake({ pageSize: 2 });
      const store = yield* build(namespace);
      yield* Effect.forEach(["a", "b", "c", "d", "e"], (key) => store.set(key, key), {
        concurrency: 1,
        discard: true,
      });
      expect(yield* store.size).toBe(5);
      yield* store.clear;
      expect(MutableHashMap.size(namespace.values)).toBe(0);
    })
  );

  it.effect("reports a defect from the provider as a KeyValueStoreError", () =>
    Effect.gen(function* () {
      const store = yield* build(fake({ failGet: true }));
      const exit = yield* Effect.exit(store.get("k"));
      expect(Exit.isFailure(exit) && Option.isSome(Exit.findErrorOption(exit))).toBe(true);
    })
  );

  it.effect("gives read-through tokens a longer expiry than entries", () =>
    Effect.gen(function* () {
      const namespace = fake();
      const store = yield* build(namespace, { expirationTtl: KvStore.readThroughTtl(60) });
      const cache = ReadThroughCache.make(store);
      yield* cache.page("posts", "k", Schema.String, Effect.succeed("page"));
      yield* cache.invalidate({ collections: ["posts"], rows: [] });
      const ttlOf = (token: boolean) =>
        Array.findFirst(
          Array.fromIterable(namespace.ttls),
          ([key]) => ReadThroughCache.isTokenKey(key) === token
        ).pipe(Option.map(([, ttl]) => ttl));
      expect(ttlOf(false)).toEqual(Option.some(Option.some(60)));
      expect(ttlOf(true)).toEqual(Option.some(Option.some(120)));
    })
  );
});
