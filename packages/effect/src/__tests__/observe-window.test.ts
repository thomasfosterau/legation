/**
 * ClientEngine.observeWindow / Subscriptions.acquireWindow:
 * reactive window retargeting. `retarget` widens/advances an open
 * observation's `limit`/`cursor` by reusing `LiveView`'s maintained order
 * (`LiveView.retarget`) instead of the caller re-subscribing with a wider
 * subset (which would tear the observation down and rebuild the maintained
 * order from scratch). These tests assert the *observable* consequence of
 * "reuses the maintained tree": retargeting over rows already locally synced
 * resolves the wider page with no additional `ViewRebuilt` engine event —
 * were it re-subscribing/rebuilding, a `Rebuild` (and its `ViewRebuilt`)
 * would fire.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Subscriptions from "../Subscriptions.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { defined } from "./defined.js";
import { eventually } from "./wait.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

interface Item {
  readonly id: string;
  readonly rank: number;
}

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("item/set", Schema.Unknown),
    local: (args: Item, writer) => writer.put("items", RowId.make(args.id), args),
  },
]);

const handlers = {
  "item/set": (args, writer) => Effect.asVoid(writer.put("items", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const makeServer = Effect.fn("makeServer")(function* () {
  const backend = yield* MemoryBackend.make(handlers);
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { items: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
});

const makeClient = (handler: ServerHandler, group: string) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    const transport = yield* makeInMemory(handler, ClientGroupId.make(group));
    return yield* ClientEngineModule.make({
      clientId: group,
      clientGroupId: ClientGroupId.make(group),
      mutators,
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );
  });

const ranked = Subset.make({
  collection: "items",
  orderBy: [{ field: "rank", direction: "asc" }],
  limit: 3,
});

const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);

describe("ClientEngine.observeWindow", () => {
  it.effect(
    "retarget widens the page without an extra rebuild, over rows already synced",
    () =>
      Effect.gen(function* () {
        const handler = yield* makeServer();
        const writer = yield* makeClient(handler, "writer-window");
        const reader = yield* makeClient(handler, "reader-window");
        yield* reader.subscribe(Subset.make({ collection: "items" }));

        // Seed 6 rows on the server, then pull them all locally before ever
        // observing — retargeting from here on is a pure local reslice.
        yield* Effect.forEach(
          Array.range(0, 5),
          (index) => writer.mutate("item/set", { id: `i${index}`, rank: index }),
          { concurrency: 1, discard: true }
        );
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(
          reader.query(Subset.make({ collection: "items" })),
          (rows) => rows.length === 6
        );

        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(reader.engineEvents, (event) =>
            Ref.update(events, (seen) => [...seen, event._tag])
          ).pipe(Effect.ignore),
          { startImmediately: true }
        );

        const observation = yield* reader.observeWindow(ranked);
        const pages = yield* Ref.make<Array<ReadonlyArray<{ readonly id: string }>>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(observation.rows, (page) =>
            Ref.update(pages, (lower) => [...lower, page])
          ).pipe(Effect.ignore)
        );
        const initial = yield* eventually(Ref.get(pages), Array.isReadonlyArrayNonEmpty);
        expect(ids(defined(initial[initial.length - 1]))).toEqual(["i0", "i1", "i2"]);

        yield* observation.retarget({ limit: 6 });
        yield* eventually(
          Ref.get(pages),
          (seen) => ids(defined(seen[seen.length - 1])).length === 6
        );

        const widened = yield* Ref.get(pages);
        expect(ids(defined(widened[widened.length - 1]))).toEqual([
          "i0",
          "i1",
          "i2",
          "i3",
          "i4",
          "i5",
        ]);

        // The whole point: reslicing the maintained order, not a re-subscribe
        // + rebuild — no extra `ViewRebuilt` fired for the retarget itself.
        // A later local write is the sentinel: the events stream is ordered,
        // so a rebuild the retarget caused would arrive before its journal event.
        yield* reader.mutate("item/set", { id: "sentinel", rank: 99 });
        const seen = yield* eventually(Ref.get(events), (tags) =>
          tags.includes("MutationJournaled")
        );
        expect(seen.slice(0, seen.indexOf("MutationJournaled"))).not.toContain("ViewRebuilt");
      }),
    10000
  );

  it.effect(
    "advancing legacy and keyed cursors slides the window forward, reusing the maintained order",
    () =>
      Effect.gen(function* () {
        const handler = yield* makeServer();
        const writer = yield* makeClient(handler, "writer-cursor");
        const reader = yield* makeClient(handler, "reader-cursor");
        yield* reader.subscribe(Subset.make({ collection: "items" }));

        yield* Effect.forEach(
          Array.range(0, 5),
          (index) => writer.mutate("item/set", { id: `i${index}`, rank: index }),
          { concurrency: 1, discard: true }
        );
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(
          reader.query(Subset.make({ collection: "items" })),
          (rows) => rows.length === 6
        );

        const observation = yield* reader.observeWindow(ranked);
        const pages = yield* Ref.make<Array<ReadonlyArray<{ readonly id: string }>>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(observation.rows, (page) =>
            Ref.update(pages, (lower) => [...lower, page])
          ).pipe(Effect.ignore)
        );
        const initial = yield* eventually(Ref.get(pages), Array.isReadonlyArrayNonEmpty);
        expect(ids(defined(initial[initial.length - 1]))).toEqual(["i0", "i1", "i2"]);

        // Advance the cursor past "i2" — the window slides to the next 3.
        yield* observation.retarget({ cursor: "i2" });
        yield* eventually(
          Ref.get(pages),
          (seen) => ids(defined(seen[seen.length - 1]))[0] === "i3"
        );
        const advanced = yield* Ref.get(pages);
        expect(ids(defined(advanced[advanced.length - 1]))).toEqual(["i3", "i4", "i5"]);

        yield* observation.retarget({ after: { id: "i4", values: [4] } });
        yield* eventually(
          Ref.get(pages),
          (seen) => ids(defined(seen[seen.length - 1])).join() === "i5"
        );
        const keyed = yield* Ref.get(pages);
        expect(ids(defined(keyed[keyed.length - 1]))).toEqual(["i5"]);
      }),
    10000
  );

  it.effect(
    "a genuine engine change after a retarget is folded over the retargeted window",
    () =>
      Effect.gen(function* () {
        const handler = yield* makeServer();
        const writer = yield* makeClient(handler, "writer-mixed");
        const reader = yield* makeClient(handler, "reader-mixed");
        yield* reader.subscribe(Subset.make({ collection: "items" }));

        yield* Effect.forEach(
          Array.range(0, 3),
          (index) => writer.mutate("item/set", { id: `i${index}`, rank: index }),
          { concurrency: 1, discard: true }
        );
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(
          reader.query(Subset.make({ collection: "items" })),
          (rows) => rows.length === 4
        );

        const observation = yield* reader.observeWindow(ranked); // limit 3
        const pages = yield* Ref.make<Array<ReadonlyArray<{ readonly id: string }>>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(observation.rows, (page) =>
            Ref.update(pages, (lower) => [...lower, page])
          ).pipe(Effect.ignore)
        );
        yield* eventually(Ref.get(pages), Array.isReadonlyArrayNonEmpty);

        yield* observation.retarget({ limit: 10 }); // widen past the current 4 rows
        yield* eventually(
          Ref.get(pages),
          (seen) => ids(defined(seen[seen.length - 1])).length === 4
        );

        // A row inserted after the retarget must show up in the *widened*
        // window — proving the retargeted subset (not the original limit 3)
        // drives subsequent Rebuild/Patch handling.
        yield* writer.mutate("item/set", { id: "i4", rank: 4 });
        yield* writer.push;
        yield* reader.pull;
        yield* eventually(
          Ref.get(pages),
          (seen) => ids(defined(seen[seen.length - 1])).length === 5
        );
        const final = yield* Ref.get(pages);
        expect(ids(defined(final[final.length - 1]))).toEqual(["i0", "i1", "i2", "i3", "i4"]);
      }),
    10000
  );
});

describe("Subscriptions.acquireWindow", () => {
  it.effect(
    "retarget keeps the engine's tracked subscription in step, and release drops the current one",
    () =>
      Effect.gen(function* () {
        const handler = yield* makeServer();
        const engine = yield* makeClient(handler, "subs-window");
        const subs = yield* Subscriptions.make(engine, { ttl: Duration.minutes(5) });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* subs.acquireWindow(ranked);
            const activeAfterAcquire = yield* engine.activeSubscriptions;
            expect(
              activeAfterAcquire.some((state) => Subset.hash(state) === Subset.hash(ranked))
            ).toBe(true);

            yield* handle.retarget({ limit: 9 });
            const widened = Subset.make({
              collection: ranked.collection,
              orderBy: ranked.orderBy,
              limit: 9,
            });
            const activeAfterRetarget = yield* engine.activeSubscriptions;
            expect(
              activeAfterRetarget.some((state) => Subset.hash(state) === Subset.hash(widened))
            ).toBe(true);
            expect(
              activeAfterRetarget.some((state) => Subset.hash(state) === Subset.hash(ranked))
            ).toBe(false);

            yield* handle.release;
            const activeAfterRelease = yield* engine.activeSubscriptions;
            expect(
              activeAfterRelease.some((state) => Subset.hash(state) === Subset.hash(widened))
            ).toBe(false);
          })
        );
      }),
    10000
  );
});
