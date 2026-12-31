/**
 * What one caller can make the sync server do or keep: requests over a limit are
 * refused before anything else happens, a repeated subset is evaluated once, and
 * the groups, poke hubs and CVRs a caller leaves behind are bounded.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import * as Defined from "../Defined.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as PokeHub from "../PokeHub.js";
import * as Predicate from "../Predicate.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";
import * as RequestLimits from "../RequestLimits.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { idOf } from "./shapes.js";

const handlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const group = ClientGroupId.make("g");
const todos = Subset.make({ collection: "todos" });
const mutation = (mutationId: number, clientId = "c") => ({
  clientId,
  mutationId: MutationId.make(mutationId),
  mutator: "todo/set",
  args: { id: String(mutationId) },
  createdAt: 0,
});

/** A server over a backend that counts the subsets it evaluates, with its identity lookups counted. */
const makeServer = Effect.fn("makeServer")(function* (options?: SyncServer.SyncServerOptions) {
  const memory = yield* MemoryBackend.make(handlers);
  const counts = { evaluated: 0, resolved: 0 };
  const cvrs = yield* Cvr.makeMemoryStore;
  const built = yield* SyncServer.makeWithIntrospectionWith(options).pipe(
    Effect.provideService(Backend, {
      ...memory,
      evaluateCounted: undefined,
      evaluateMany: undefined,
      evaluate: (context, subset) => {
        counts.evaluated += 1;
        return memory.evaluate(context, subset);
      },
    }),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Authorization.IdentityResolver, {
      resolve: ({ clientGroupId }) =>
        Effect.sync(() => {
          counts.resolved += 1;
          return clientGroupId === "other-user" ? "u2" : "u1";
        }),
    }),
    Effect.provideService(Cvr.CvrStore, cvrs),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );

  return { ...built, counts, cvrs };
});

const reasonOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isFailure(result) ? result.failure : "answered"
  );

const where = (nodes: number) =>
  Predicate.and(...Array.makeBy(nodes - 1, (index) => Predicate.eq("id", String(index))));
const pullOf = (
  subscriptions: ReadonlyArray<Subset.Subset>,
  more: { readonly clientGroupId?: ClientGroupId; readonly cookie?: string } = {}
) => ({ clientGroupId: group, subscriptions, ...more });
const sized = (nodes: number) => Subset.make({ collection: "todos", where: where(nodes) });

describe("request limits", () => {
  const limits = {
    mutations: 2,
    subsets: 2,
    filterNodes: 4,
    requestFilterNodes: 6,
    listValues: 3,
    orderBy: 1,
    idLength: 8,
  };

  it.effect.each([
    ["subscriptions", pullOf([todos, todos, todos])],
    ["one filter's size", pullOf([sized(5)])],
    ["every filter's size together", pullOf([sized(4), sized(4)])],
    [
      "list values, however deep",
      pullOf([
        Subset.make({
          collection: "todos",
          where: Predicate.not(Predicate.isIn("id", ["1", "2", "3", "4"])),
        }),
      ]),
    ],
    [
      "sort terms",
      pullOf([
        Subset.make({
          collection: "todos",
          orderBy: [
            { field: "id", direction: "asc" },
            { field: "id", direction: "desc" },
          ],
        }),
      ]),
    ],
    ["a group id's length", pullOf([todos], { clientGroupId: ClientGroupId.make("g".repeat(9)) })],
    ["a cookie's length", pullOf([todos], { cookie: "c".repeat(9) })],
  ] as const)("refuses a pull over %s before it resolves an identity", ([, request]) =>
    Effect.gen(function* () {
      const { handler, counts } = yield* makeServer({ limits });
      expect(yield* reasonOf(handler.handlePull(request))).toMatchObject({
        _tag: "SyncRejectedError",
        reason: "Invalid",
      });
      expect(counts).toEqual({ evaluated: 0, resolved: 0 });
    })
  );

  it.effect("refuses a push and a read over a limit, and answers what is at it", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer({ limits });
      const push = (mutations: ReadonlyArray<ReturnType<typeof mutation>>) =>
        reasonOf(handler.handlePush({ clientGroupId: group, mutations }));
      const read = (subsets: ReadonlyArray<Subset.Subset>) =>
        reasonOf(handler.handleRead({ clientGroupId: group, subsets }));
      const invalid = { reason: "Invalid" };
      expect(yield* push([mutation(1), mutation(2), mutation(3)])).toMatchObject(invalid);
      expect(yield* push([mutation(1, "c".repeat(9))])).toMatchObject(invalid);
      expect(yield* push([mutation(1), mutation(2)])).toBe("answered");
      expect(yield* read([todos, todos, todos])).toMatchObject(invalid);
      expect(yield* read([sized(4)])).toBe("answered");
    })
  );

  it.effect(
    "counts a read's rows once per subset, so overlapping subsets cannot multiply them",
    () =>
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ limits: { readRows: 3 } });
        yield* handler.handlePush({ clientGroupId: group, mutations: [mutation(1), mutation(2)] });
        const read = (limit: number) =>
          handler.handleRead({
            clientGroupId: group,
            subsets: [todos, Subset.make({ collection: "todos", limit })],
          });
        expect((yield* read(1)).rows).toHaveLength(3);
        expect(yield* reasonOf(read(2))).toMatchObject({ reason: "Invalid" });
      })
  );

  it.effect("evaluates a repeated subscription once, and answers each copy", () =>
    Effect.gen(function* () {
      const { handler, counts } = yield* makeServer();
      yield* handler.handlePush({ clientGroupId: group, mutations: [mutation(1)] });
      const one = Subset.make({ collection: "todos", limit: 1 });
      const read = yield* handler.handleRead({
        clientGroupId: group,
        subsets: [one, todos, one, one],
      });
      expect(counts.evaluated).toBe(2);
      expect(read.rows.map((row) => row.id)).toEqual(["1", "1", "1", "1"]);
    })
  );

  it("measures a filter nested deeper than the stack", () => {
    const deep = Array.reduce(Array.range(1, 20_000), Predicate.eq("id", "1"), (inner) => ({
      _tag: "Not" as const,
      predicate: inner,
    }));
    expect(
      RequestLimits.pull(
        RequestLimits.defaults,
        pullOf([{ ...Subset.make({ collection: "todos" }), where: deep }])
      )
    ).toMatchObject({ _tag: "Some" });
  });
});

describe("what a caller leaves behind", () => {
  it.effect("keeps no more idle groups than it is told, and never forgets one that listens", () =>
    Effect.gen(function* () {
      const { handler, introspection } = yield* makeServer({ maxIdleGroups: 10 });
      const listener = yield* Effect.forkChild(Stream.runDrain(handler.pokes(group)));
      yield* Effect.yieldNow;
      yield* handler.handlePull({ clientGroupId: group, subscriptions: [todos] });
      yield* Effect.forEach(
        Array.range(1, 40),
        (count) =>
          TestClock.adjust("1 second").pipe(
            Effect.andThen(
              handler.handlePull({
                clientGroupId: ClientGroupId.make(`idle-${count}`),
                subscriptions: [todos],
              })
            )
          ),
        { concurrency: 1, discard: true }
      );
      const kept = (yield* introspection.groups).map((held) => held.clientGroupId);
      expect(kept.length).toBeLessThanOrEqual(11);
      expect(kept).toContain("g");
      expect(kept).toContain("idle-40");
      yield* Fiber.interrupt(listener);
    })
  );

  it.effect("drops the poke hub of a group it does not serve with its last listener", () =>
    Effect.gen(function* () {
      const hub = yield* PokeHub.make((id) => Effect.succeed(id === "served"));
      // A hub replays its last poke to a new subscriber; a hub that is gone does not.
      const replays = Effect.fnUntraced(function* (clientGroupId: ClientGroupId) {
        const listener = yield* Effect.forkChild(Stream.runDrain(hub.subscribe(clientGroupId)));
        yield* Effect.yieldNow;
        yield* hub.publish(clientGroupId, {});
        yield* Fiber.interrupt(listener);
        const again = yield* Effect.forkChild(Stream.runHead(hub.subscribe(clientGroupId)));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        return again.pollUnsafe() !== undefined;
      });
      expect(yield* replays(ClientGroupId.make("served"))).toBe(true);
      expect(yield* replays(ClientGroupId.make("unknown"))).toBe(false);
    })
  );

  it.effect(
    "removes the CVRs of a group that keeps pulling without a cookie, but not its replica's",
    () =>
      Effect.gen(function* () {
        const { handler, cvrs } = yield* makeServer();
        const pull = (cookie?: string) =>
          handler.handlePull({
            clientGroupId: group,
            subscriptions: [todos],
            ...Defined.fields({ cookie }),
          });
        const replica = yield* pull();
        const abandoned = yield* pull();
        // A page load: the server renders without a cookie, then the replica pulls with its own.
        yield* Effect.forEach(
          Array.range(1, 20),
          () =>
            Effect.gen(function* () {
              yield* pull();
              // Nothing changed since its cookie, so a pull that knows it sends nothing.
              expect((yield* pull(replica.cookie)).patch).toEqual([]);
            }),
          { concurrency: 1, discard: true }
        );
        expect(yield* cvrs.get(abandoned.cookie)).toBeUndefined();
        expect(yield* cvrs.get(replica.cookie)).toBeDefined();
      })
  );
});

const cvr = (rows: number): Cvr.Cvr => ({
  rows: new Map([
    ["todos", new Map(Array.makeBy(rows, (index) => [RowId.make(String(index)), 1]))],
  ]),
});

describe("Cvr.makeMemoryStoreWith", () => {
  it.effect("drops the CVR used longest ago past its count or its rows", () =>
    Effect.gen(function* () {
      const store = yield* Cvr.makeMemoryStoreWith({ maxCvrs: 2, maxRows: 10 });
      yield* store.set("a", cvr(1));
      yield* store.set("b", cvr(1));
      yield* store.get("a");
      yield* store.set("c", cvr(1));
      expect(yield* store.get("b")).toBeUndefined();
      expect(yield* store.get("a")).toBeDefined();
      // Heavier than the rest allow: only it stays, though it is over by itself.
      yield* store.set("d", cvr(20));
      expect(yield* store.get("a")).toBeUndefined();
      expect(yield* store.get("d")).toBeDefined();
      // Removing it gives its rows back.
      yield* store.remove("d");
      yield* store.set("e", cvr(5));
      yield* store.set("f", cvr(5));
      expect(yield* store.get("e")).toBeDefined();
    })
  );
});
