/**
 * MaintainedView over the in-memory KeyValueStore. The randomized case drives
 * a model collection through puts, moves and deletes, applies each change as a
 * hint, and checks every read served from the store against a from-scratch
 * recompute of the same window.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type { ChangeHint } from "../Backend.js";
import * as MaintainedView from "../MaintainedView.js";
import * as Predicate from "../Predicate.js";
import { RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";

const Link = Schema.Struct({ target: Schema.String, at: Schema.Finite, isPublic: Schema.Boolean });
type Link = typeof Link.Type;

const where = Predicate.eq("isPublic", true);
const orderBy = Subset.parseOrder(["-at"]);

const memoryStore = Effect.scoped(
  Effect.map(Layer.build(KeyValueStore.layerMemory), (context) =>
    Context.get(context, KeyValueStore.KeyValueStore)
  )
);

/** The window a from-scratch recompute gives over the model. */
const scratch = (
  model: MutableHashMap.MutableHashMap<string, Link>,
  group?: string
): ReadonlyArray<MaintainedView.Row<Link>> =>
  Subset.apply(
    Array.fromIterable(model)
      .filter(([, value]) => group === undefined || value.target === group)
      .map(([id, value]) => ({ id: RowId.make(id), value })),
    Subset.make({ collection: "links", where, orderBy })
  ).map((row) => ({ id: row.id, value: row.value }));

const hint = (
  ids: ReadonlyArray<string>,
  values: MutableHashMap.MutableHashMap<string, Link>
): ChangeHint => ({
  collection: "links",
  ids: ids.map((id) => RowId.make(id)),
  values: Array.getSomes(
    ids.map((id) =>
      Option.map(MutableHashMap.get(values, id), (value) => ({ id: RowId.make(id), value }))
    )
  ),
});

const setup = Effect.fn("setup")(function* (options: {
  readonly grouped: boolean;
  readonly capacity: number;
}) {
  const store = yield* memoryStore;
  const view = MaintainedView.make(store, {
    name: "links",
    collection: "links",
    where,
    orderBy,
    capacity: options.capacity,
    schema: Link,
    groupBy: options.grouped ? (value: Link) => value.target : () => "",
  });
  const model = MutableHashMap.empty<string, Link>();
  const loads = yield* Ref.make(0);

  const load = (group?: string) => (count: number) =>
    Effect.andThen(
      Ref.update(loads, (total) => total + 1),
      Effect.sync(() => scratch(model, group).slice(0, count))
    );
  const change = (id: string, value: Option.Option<Link>) =>
    Effect.suspend(() => {
      Option.match(value, {
        onNone: () => MutableHashMap.remove(model, id),
        onSome: (link) => MutableHashMap.set(model, id, link),
      });
      return view.apply([hint([id], model)]);
    });
  const write = (id: string, value: Link) => change(id, Option.some(value));
  const remove = (id: string) => change(id, Option.none());
  return { store, view, model, loads, load, write, remove, change };
});

const link = (target: string, at: number, isPublic = true): Link => ({
  target,
  at,
  isPublic,
});

describe("MaintainedView", () => {
  it.effect("serves a seeded window from the store and keeps it current", () =>
    Effect.gen(function* () {
      const { view, loads, load, write, remove, model } = yield* setup({
        grouped: false,
        capacity: 5,
      });
      yield* write("a", link("t", 1));
      yield* write("b", link("t", 2));
      expect(yield* view.read({ limit: 2 }, load())).toEqual(scratch(model));
      yield* write("c", link("t", 3));
      yield* write("a", link("t", 4));
      yield* remove("b");
      yield* write("d", link("t", 5, false));
      expect(yield* view.read({ limit: 3 }, load())).toEqual(scratch(model));
      expect(yield* Ref.get(loads)).toBe(1);
    })
  );

  it.effect("keeps a row that sorts past an incomplete window out of it", () =>
    Effect.gen(function* () {
      const { view, loads, load, write, remove, model } = yield* setup({
        grouped: false,
        capacity: 2,
      });
      yield* Effect.forEach(
        [
          ["a", 10],
          ["b", 9],
          ["c", 8],
        ] as const,
        ([id, at]) => write(id, link("t", at)),
        { concurrency: 1, discard: true }
      );
      expect(yield* view.read({ limit: 2 }, load())).toEqual(scratch(model).slice(0, 2));
      yield* remove("a");
      yield* write("d", link("t", 1));
      // The window holds only "b" now: one row, so a two-row read reloads.
      expect(yield* view.read({ limit: 1 }, load())).toEqual(scratch(model).slice(0, 1));
      expect(yield* Ref.get(loads)).toBe(1);
      expect(yield* view.read({ limit: 2 }, load())).toEqual(scratch(model).slice(0, 2));
      expect(yield* Ref.get(loads)).toBe(2);
    })
  );

  it.effect("reloads every window after a change without values", () =>
    Effect.gen(function* () {
      const { view, loads, load, write } = yield* setup({ grouped: false, capacity: 5 });
      yield* write("a", link("t", 1));
      yield* view.read({ limit: 1 }, load());
      yield* view.apply([{ collection: "links", ids: [RowId.make("a")] }]);
      yield* view.read({ limit: 1 }, load());
      expect(yield* Ref.get(loads)).toBe(2);
    })
  );

  it.effect("does not keep what a load that raced a change stored", () =>
    Effect.gen(function* () {
      const { view, loads, load, write, model } = yield* setup({ grouped: false, capacity: 5 });
      yield* write("a", link("t", 1));
      const racing = (count: number) =>
        load()(count).pipe(Effect.tap(() => write("b", link("t", 2))));
      yield* view.read({ limit: 5 }, racing);
      expect(yield* view.read({ limit: 5 }, load())).toEqual(scratch(model));
      expect(yield* Ref.get(loads)).toBe(2);
    })
  );

  it.effect("does not fold a later change into a window that missed an earlier one", () =>
    Effect.gen(function* () {
      const { view, load, write, model } = yield* setup({ grouped: false, capacity: 5 });
      yield* write("a", link("t", 1));
      // "a" turns private while the load that read it public is under way.
      const racing = (count: number) =>
        load()(count).pipe(Effect.tap(() => write("a", link("t", 1, false))));
      yield* view.read({ limit: 5 }, racing);
      yield* write("b", link("t", 2));
      expect(yield* view.read({ limit: 5 }, load())).toEqual(scratch(model));
    })
  );

  it.effect("moves rows between groups, and drops them on delete", () =>
    Effect.gen(function* () {
      const { view, loads, load, write, remove, model } = yield* setup({
        grouped: true,
        capacity: 5,
      });
      yield* write("a", link("x", 1));
      yield* write("b", link("y", 2));
      yield* view.read({ group: "x", limit: 5 }, load("x"));
      yield* view.read({ group: "y", limit: 5 }, load("y"));
      yield* write("a", link("y", 3));
      yield* write("c", link("x", 4));
      yield* remove("b");
      expect(yield* view.read({ group: "x", limit: 5 }, load("x"))).toEqual(scratch(model, "x"));
      expect(yield* view.read({ group: "y", limit: 5 }, load("y"))).toEqual(scratch(model, "y"));
      expect(yield* Ref.get(loads)).toBe(2);
    })
  );

  it.effect.each([
    { capacity: 4, rows: 12 },
    { capacity: 2, rows: 24 },
  ])(
    "matches a from-scratch recompute through random changes ($capacity, $rows)",
    ({ capacity, rows }) =>
      Effect.gen(function* () {
        const { view, load, loads, change, model } = yield* setup({ grouped: true, capacity });
        let seed = 7;
        const next = (count: number) => {
          seed = (seed * 1103515245 + 12345) % 2147483648;
          return Math.floor(seed / 65536) % count;
        };
        yield* Effect.forEach(
          Array.range(1, 400),
          () =>
            Effect.gen(function* () {
              const id = `r${next(rows)}`;
              const value =
                next(5) === 0
                  ? Option.none()
                  : Option.some(link(`g${next(3)}`, next(20), next(4) !== 0));
              yield* change(id, value);
              const group = `g${next(3)}`;
              const offset = next(2);
              const limit = 1 + next(2);
              const served = yield* view.read({ group, offset, limit }, load(group));
              expect(served).toEqual(scratch(model, group).slice(offset, offset + limit));
            }),
          { concurrency: 1, discard: true }
        );
        // Most reads come from the maintained windows, not the load.
        expect(yield* Ref.get(loads)).toBeLessThan(200);
      })
  );

  it.effect("serves a page past its capacity whole, and keeps no claim to hold every row", () =>
    Effect.gen(function* () {
      const { view, load, write, model } = yield* setup({ grouped: false, capacity: 2 });
      yield* Effect.forEach(Array.range(1, 5), (count) => write(`r${count}`, link("t", count)), {
        concurrency: 1,
        discard: true,
      });
      expect(yield* view.read({ limit: 6 }, load())).toEqual(scratch(model));
      expect(yield* view.read({ limit: 4 }, load())).toEqual(scratch(model).slice(0, 4));
    })
  );

  it.effect("does not keep a row deleted while the group's first load ran", () =>
    Effect.gen(function* () {
      const { view, load, model, remove } = yield* setup({ grouped: true, capacity: 5 });
      // Written before the view existed, so its index has never seen the row.
      MutableHashMap.set(model, "a", link("x", 1));
      const racing = (count: number) => Effect.tap(load("x")(count), () => remove("a"));
      yield* view.read({ group: "x", limit: 5 }, racing);
      expect(yield* view.read({ group: "x", limit: 5 }, load("x"))).toEqual([]);
    })
  );

  it.effect("stores nothing for a group with no rows", () =>
    Effect.gen(function* () {
      const { store, view, load } = yield* setup({ grouped: true, capacity: 5 });
      yield* view.read({ group: "made-up", limit: 5 }, load("made-up"));
      expect(yield* store.size).toBe(0);
    })
  );

  it.effect("reads through the view while a change it cannot follow could not be recorded", () =>
    Effect.gen(function* () {
      const base = yield* setup({ grouped: false, capacity: 5 });
      const isFull = yield* Ref.make(false);
      const failing: KeyValueStore.KeyValueStore = {
        ...base.store,
        set: (key, value) =>
          Effect.flatMap(Ref.get(isFull), (full) =>
            full
              ? Effect.fail(
                  new KeyValueStore.KeyValueStoreError({ message: "429", method: "set", key })
                )
              : base.store.set(key, value)
          ),
      };
      const view = MaintainedView.make(failing, {
        name: "links",
        collection: "links",
        where,
        orderBy,
        capacity: 5,
        schema: Link,
      });
      MutableHashMap.set(base.model, "a", link("t", 1));
      yield* view.read({ limit: 5 }, base.load());

      yield* Ref.set(isFull, true);
      MutableHashMap.set(base.model, "b", link("t", 2));
      const applied = yield* Effect.forkChild(
        view.apply([{ collection: "links", ids: [RowId.make("b")] }])
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(applied);
      expect(yield* view.read({ limit: 5 }, base.load())).toEqual(scratch(base.model));

      // Once the store takes writes again the view does too.
      yield* Ref.set(isFull, false);
      yield* view.read({ limit: 5 }, base.load());
      const before = yield* Ref.get(base.loads);
      expect(yield* view.read({ limit: 5 }, base.load())).toEqual(scratch(base.model));
      expect(yield* Ref.get(base.loads)).toBe(before);
    })
  );
});
