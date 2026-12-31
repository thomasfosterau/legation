/**
 * ReadThroughCache over the in-memory KeyValueStore, and PageSizes' ladder.
 * The race case interleaves a write between a reader's token read and its
 * store, by bumping from inside the reader's `load`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as InvalidationSink from "../InvalidationSink.js";
import * as PageSizes from "../PageSizes.js";
import { RowId } from "../Protocol.js";
import * as ReadThroughCache from "../ReadThroughCache.js";

const Post = Schema.Struct({ id: Schema.String, title: Schema.String, at: Schema.DateTimeUtc });
const Page = Schema.Array(Post);

const setup = Effect.fn("setup")(function* () {
  const store = yield* Effect.scoped(
    Effect.map(Layer.build(KeyValueStore.layerMemory), (context) =>
      Context.get(context, KeyValueStore.KeyValueStore)
    )
  );
  const loads = yield* Ref.make(0);

  const counted = <A>(value: A) =>
    Effect.as(
      Ref.update(loads, (count) => count + 1),
      value
    );
  return { store, cache: ReadThroughCache.make(store), loads, counted };
});

const post = (id: string) => ({
  id,
  title: `Post ${id}`,
  at: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
});

describe("ReadThroughCache", () => {
  it.effect("serves a second page read from the store, decoded through the schema", () =>
    Effect.gen(function* () {
      const { cache, loads, counted } = yield* setup();
      const read = cache.page("posts", "sort=-at&size=10", Page, counted([post("1")]));
      expect(yield* read).toEqual([post("1")]);
      const again = yield* read;
      expect(again).toEqual([post("1")]);
      expect(again[0]?.at).toSatisfy(DateTime.isDateTime);
      expect(yield* Ref.get(loads)).toBe(1);
    })
  );

  it.effect("misses every page of a collection after a write to one of its rows", () =>
    Effect.gen(function* () {
      const { cache, loads, counted } = yield* setup();
      const firstEffect = cache.page("posts", "a", Page, counted([post("1")]));
      const secondEffect = cache.page("posts", "b", Page, counted([post("2")]));
      const other = cache.page("notes", "a", Page, counted([post("3")]));
      yield* Effect.all([firstEffect, secondEffect, other], { concurrency: "unbounded" });
      yield* cache.invalidate({ collections: ["posts"], rows: [{ collection: "posts", id: "1" }] });
      yield* Effect.all([firstEffect, secondEffect, other], { concurrency: "unbounded" });
      expect(yield* Ref.get(loads)).toBe(5);
    })
  );

  it.effect("misses a page when a collection it depends on is written", () =>
    Effect.gen(function* () {
      const { cache, loads, counted } = yield* setup();
      const read = cache.page("posts", "include=author", Page, counted([post("1")]), {
        dependsOn: ["people"],
      });
      yield* read;
      yield* cache.invalidate({ collections: ["people"], rows: [] });
      yield* read;
      expect(yield* Ref.get(loads)).toBe(2);
    })
  );

  it.effect("keys rows by their own token, and never caches an absent row", () =>
    Effect.gen(function* () {
      const { cache, loads, counted } = yield* setup();
      const one = cache.row("posts", "1", Post, counted(Option.some(post("1"))));
      const two = cache.row("posts", "2", Post, counted(Option.some(post("2"))));
      const missing = cache.row("posts", "3", Post, counted(Option.none()));
      yield* Effect.all([one, two, missing, missing], { concurrency: "unbounded" });
      expect(yield* Ref.get(loads)).toBe(4);
      yield* cache.invalidate({ collections: [], rows: [{ collection: "posts", id: "1" }] });
      expect(yield* one).toEqual(Option.some(post("1")));
      yield* two;
      expect(yield* Ref.get(loads)).toBe(5);
    })
  );

  it.effect("misses every row of a collection a change names without its rows", () =>
    Effect.gen(function* () {
      const { cache, loads, counted } = yield* setup();
      const one = cache.row("posts", "1", Post, counted(Option.some(post("1"))));
      const other = cache.row("notes", "1", Post, counted(Option.some(post("1"))));
      yield* Effect.all([one, other], { concurrency: "unbounded" });
      // One hint names a row, another only the collection, as a bulk write's does.
      yield* cache.invalidate(
        InvalidationSink.touchedBy([
          { collection: "posts", ids: [RowId.make("2")] },
          { collection: "posts", ids: [] },
          { collection: "notes", ids: [RowId.make("2")] },
        ])
      );
      yield* Effect.all([one, other], { concurrency: "unbounded" });
      expect(yield* Ref.get(loads)).toBe(3);
    })
  );

  it.effect("does not serve what a read that raced a write stored", () =>
    Effect.gen(function* () {
      const { cache, loads, counted } = yield* setup();
      // The write commits and bumps while the first reader is loading.
      const racing = counted([post("stale")]).pipe(
        Effect.tap(() => cache.invalidate({ collections: ["posts"], rows: [] }))
      );
      expect(yield* cache.page("posts", "k", Page, racing)).toEqual([post("stale")]);
      expect(yield* cache.page("posts", "k", Page, counted([post("fresh")]))).toEqual([
        post("fresh"),
      ]);
      expect(yield* Ref.get(loads)).toBe(2);
    })
  );

  it.effect("treats an entry the schema can no longer read as a miss", () =>
    Effect.gen(function* () {
      const { store, loads, counted } = yield* setup();
      const before = ReadThroughCache.make(store);
      yield* before.page("posts", "k", Schema.Array(Schema.String), counted(["x"]));
      expect(yield* before.page("posts", "k", Page, counted([post("1")]))).toEqual([post("1")]);
      expect(yield* Ref.get(loads)).toBe(2);
    })
  );

  it.effect("falls through to the load when the store fails", () =>
    Effect.gen(function* () {
      const failing = KeyValueStore.makeStringOnly({
        get: () =>
          Effect.fail(
            new KeyValueStore.KeyValueStoreError({ message: "down", method: "get", key: "" })
          ),
        set: () =>
          Effect.fail(
            new KeyValueStore.KeyValueStoreError({ message: "down", method: "set", key: "" })
          ),
        remove: () => Effect.void,
        clear: Effect.void,
        size: Effect.succeed(0),
        keys: Effect.succeed([]),
      });
      const cache = ReadThroughCache.make(failing);
      expect(yield* cache.page("posts", "k", Page, Effect.succeed([post("1")]))).toEqual([
        post("1"),
      ]);
      yield* cache.invalidate({ collections: ["posts"], rows: [] }).pipe(Effect.forkChild);
    })
  );

  it("names token keys apart from entries", () => {
    expect(ReadThroughCache.isTokenKey("legation:v1:t:c:posts")).toBe(true);
    expect(ReadThroughCache.isTokenKey("legation:v1:e:p:posts:k")).toBe(false);
  });
});

describe("PageSizes", () => {
  const ladder = PageSizes.make();

  it("snaps a limit up to the smallest size that holds it", () => {
    expect(PageSizes.snap(ladder, 30)).toEqual({ fetch: 50, take: 30 });
    expect(PageSizes.snap(ladder, 10)).toEqual({ fetch: 10, take: 10 });
    expect(PageSizes.snap(ladder, 11)).toEqual({ fetch: 25, take: 11 });
  });

  it("clamps to the ladder's ends", () => {
    expect(PageSizes.snap(ladder, 500)).toEqual({ fetch: 100, take: 100 });
    expect(PageSizes.snap(ladder, 0)).toEqual({ fetch: 10, take: 1 });
    expect(PageSizes.snap(ladder, Number.NaN)).toEqual({ fetch: 10, take: 1 });
  });

  it("sorts and dedupes a ladder, dropping invalid sizes", () => {
    expect(PageSizes.make([50, 20, 20, -1, 2.5]).sizes).toEqual([20, 50]);
    expect(PageSizes.make([0]).sizes).toEqual(PageSizes.defaultSizes);
  });

  it("aligns an offset window to the smallest page that holds it", () => {
    expect(PageSizes.snapWindow(ladder, 0, 20)).toEqual(
      Option.some({ limit: 25, offset: 0, skip: 0, take: 20 })
    );
    expect(PageSizes.snapWindow(ladder, 20, 20)).toEqual(
      Option.some({ limit: 50, offset: 0, skip: 20, take: 20 })
    );
    expect(PageSizes.snapWindow(ladder, 120, 10)).toEqual(
      Option.some({ limit: 10, offset: 120, skip: 0, take: 10 })
    );
  });

  it("subscribes the ladder page that covers an offset read from its start", () => {
    expect(PageSizes.subscription(ladder, { collection: "posts", offset: 20, first: 20 })).toEqual({
      collection: "posts",
      first: 50,
    });
    expect(PageSizes.subscription(ladder, { collection: "posts", offset: 150, first: 20 })).toEqual(
      { collection: "posts", first: 200 }
    );
    expect(PageSizes.subscription(ladder, { collection: "posts", after: "x", first: 11 })).toEqual({
      collection: "posts",
      after: "x",
      first: 25,
    });
    const unwindowed = { collection: "posts" };
    expect(PageSizes.subscription(ladder, unwindowed)).toBe(unwindowed);
  });

  it("refuses a window that straddles even the largest page", () => {
    expect(PageSizes.snapWindow(ladder, 95, 10)).toEqual(Option.none());
  });
});
