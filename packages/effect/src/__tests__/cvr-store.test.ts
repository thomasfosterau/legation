/**
 * KeyValueStore-backed CVR store tests: round-trips through shared storage,
 * and — the distributed payoff — two SyncServer instances sharing one CVR
 * store give a client cross-instance pull continuity (a cookie minted by
 * instance A is recognized by instance B, so no reset).
 */
import * as Predicate from "effect/Predicate";
import { expect, layer, describe } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { KeyValueStore } from "effect/persistence";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import * as Schema from "effect/Schema";
import type { ServerHandler } from "../Transport.js";
import type { PatchOp } from "../Protocol.js";
import { defined } from "./defined.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";

describe("Cvr.makeKeyValueStore", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("round-trips a CVR through shared storage", () =>
      Effect.gen(function* () {
        const writer = yield* Cvr.makeKeyValueStore();
        const cvr: Cvr.Cvr = {
          rows: new Map<string, Map<RowId, string | number>>([
            ["todos", new Map([[RowId.make("1"), 7]])],
            ["notes", new Map([[RowId.make("n1"), "v-abc"]])],
          ]),
        };
        yield* writer.set("cookie-1", cvr);

        // A second store instance over the same KVS sees it (cross-instance).
        const reader = yield* Cvr.makeKeyValueStore();
        const read = yield* reader.get("cookie-1");
        expect(read).toBeDefined();
        expect(defined(read).rows.get("todos")?.get(RowId.make("1"))).toBe(7);
        expect(defined(read).rows.get("notes")?.get(RowId.make("n1"))).toBe("v-abc");

        yield* writer.remove("cookie-1");
        expect(yield* reader.get("cookie-1")).toBeUndefined();
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("an unknown cookie reads back as undefined (safe reset)", () =>
      Effect.gen(function* () {
        const store = yield* Cvr.makeKeyValueStore();
        expect(yield* store.get("never-written")).toBeUndefined();
      })
    );
  });
});

const todoSet = Mutator.make("todo/set", Schema.Struct({ id: Schema.String }));
const allTodos = Subset.make({ collection: "todos" });

describe("shared CVR store across instances", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("a cookie minted by instance A is recognized by instance B", () =>
      Effect.gen(function* () {
        // One backend and one CVR store, shared by two SyncServer instances.
        const backend = yield* MemoryBackend.make(
          MemoryBackend.validatedHandlers([
            MemoryBackend.handler(todoSet, (args, backendWriter) =>
              backendWriter.put("todos", RowId.make(args.id), { id: args.id })
            ),
          ])
        );
        const cvrStore = yield* Cvr.makeKeyValueStore();
        const authPolicy = Authorization.policy(
          { todos: Authorization.allowAll },
          { collections: Authorization.filtersUnchecked }
        );

        const instance: Effect.Effect<ServerHandler, never, Scope.Scope> = SyncServer.make.pipe(
          Effect.provideService(Backend, backend),
          Effect.provideService(Authorization.AuthPolicy, authPolicy),
          Effect.provideService(Cvr.CvrStore, cvrStore),
          Effect.provideServiceEffect(
            InvalidationBus.InvalidationBus,
            InvalidationBus.makeInProcess
          )
        );
        const instanceA = yield* instance;
        const instanceB = yield* instance;

        // Commit a row through A.
        yield* instanceA.handlePush({
          clientGroupId: ClientGroupId.make("g"),
          mutations: [
            {
              clientId: "c",
              mutationId: MutationId.make(1),
              mutator: "todo/set",
              args: { id: "1" },
              createdAt: 0,
            },
          ],
        });

        // Pull from A: full patch + cookie stored in the shared CVR store.
        const first = yield* instanceA.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          cookie: undefined,
          subscriptions: [allTodos],
        });
        expect(first.patch.some((op: PatchOp) => Predicate.isTagged(op, "Put"))).toBe(true);

        // Pull from B presenting A's cookie: B finds the CVR in shared storage,
        // so the view is unchanged — no reset (no Clear), no redundant puts.
        const second = yield* instanceB.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          cookie: first.cookie,
          subscriptions: [allTodos],
        });
        expect(second.patch.some((op: PatchOp) => Predicate.isTagged(op, "Clear"))).toBe(false);
        expect(second.patch).toEqual([]);
      })
    );
  });
});

/** A memory CVR store that also reports which cookies it holds. */
const makeCountingStore = Effect.fn("makeCountingStore")(function* () {
  const inner = yield* Cvr.makeMemoryStore;

  const held = MutableHashSet.empty<string>();
  const store = Cvr.CvrStore.of({
    get: inner.get,
    set: (cookie, cvr) =>
      inner
        .set(cookie, cvr)
        .pipe(Effect.tap(() => Effect.sync(() => MutableHashSet.add(held, cookie)))),
    remove: (cookie) =>
      inner
        .remove(cookie)
        .pipe(Effect.tap(() => Effect.sync(() => MutableHashSet.remove(held, cookie)))),
  });
  return { store, held };
});

const serverOver = Effect.fn("serverOver")(function* (cvrStore: Cvr.CvrStore) {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(todoSet, (args, backendWriter) =>
        backendWriter.put("todos", RowId.make(args.id), { id: args.id })
      ),
    ])
  );
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvrStore),
    Effect.provideServiceEffect(InvalidationBus.InvalidationBus, InvalidationBus.makeInProcess)
  );
});

const push = (server: ServerHandler, id: number) =>
  server.handlePush({
    clientGroupId: ClientGroupId.make("g"),
    mutations: [
      {
        clientId: "c",
        mutationId: MutationId.make(id),
        mutator: "todo/set",
        args: { id: String(id) },
        createdAt: 0,
      },
    ],
  });

const pull = (server: ServerHandler, cookie: Option.Option<string>) =>
  server.handlePull({
    clientGroupId: ClientGroupId.make("g"),
    cookie: Option.getOrUndefined(cookie),
    subscriptions: [allTodos],
  });

describe("superseded CVRs", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("a run of pulls keeps at most two CVRs per lineage", () =>
      Effect.gen(function* () {
        const { store, held } = yield* makeCountingStore();
        const server = yield* serverOver(store);
        const first = (yield* pull(server, Option.none())).cookie;
        const last = yield* Effect.reduce(
          Array.range(1, 6),
          () => first,
          (cookie, index) =>
            push(server, index).pipe(
              Effect.andThen(pull(server, Option.some(cookie))),
              Effect.map((response) => response.cookie),
              Effect.tap(() =>
                Effect.sync(() => expect(MutableHashSet.size(held)).toBeLessThanOrEqual(2))
              )
            )
        );
        expect(MutableHashSet.has(held, last)).toBe(true);
      })
    );

    scoped.effect("re-presenting the previous cookie after a lost response is incremental", () =>
      Effect.gen(function* () {
        const { store } = yield* makeCountingStore();
        const server = yield* serverOver(store);
        yield* push(server, 1);
        const first = yield* pull(server, Option.none());
        yield* push(server, 2);
        yield* pull(server, Option.some(first.cookie)); // its response is lost
        yield* push(server, 3);
        const retried = yield* pull(server, Option.some(first.cookie));
        expect(retried.patch.some((op: PatchOp) => Predicate.isTagged(op, "Clear"))).toBe(false);
        expect(retried.patch.filter((op: PatchOp) => Predicate.isTagged(op, "Put"))).toHaveLength(
          2
        );
      })
    );
  });
});
