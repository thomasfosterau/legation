/**
 * Idle client groups: a group that has not pulled for `groupIdleTtl`, with no
 * poke listener, is forgotten, and its next pull registers it again; a group
 * with a listener is kept; a reconnecting poke stream of an evicted group
 * starts with a poke.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";

const handlers = {
  "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const todos = Subset.make({ collection: "todos" });
const idle = ClientGroupId.make("idle");
const listening = ClientGroupId.make("listening");

const makeServer = Effect.fn("makeServer")(function* () {
  const backend = yield* MemoryBackend.make(handlers);
  return yield* SyncServer.makeWithIntrospectionWith({ groupIdleTtl: Duration.minutes(10) }).pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
});

const groupsOf = (introspection: SyncServer.ServerIntrospection) =>
  Effect.map(introspection.groups, (groups) =>
    groups.map((group) => group.clientGroupId).toSorted()
  );

describe("idle client groups", () => {
  it.effect(
    "forgets a group with no listener after the TTL, and its next pull registers it again",
    () =>
      Effect.gen(function* () {
        const { handler, introspection } = yield* makeServer();
        const first = yield* handler.handlePull({ clientGroupId: idle, subscriptions: [todos] });
        // Keep the second group's poke stream open.
        const listener = yield* Effect.forkChild(Stream.runDrain(handler.pokes(listening)));
        yield* handler.handlePull({ clientGroupId: listening, subscriptions: [todos] });
        expect(yield* groupsOf(introspection)).toEqual(["idle", "listening"]);

        yield* TestClock.adjust(Duration.minutes(11));
        yield* handler.handlePull({ clientGroupId: listening, subscriptions: [todos] });
        expect(yield* groupsOf(introspection)).toEqual(["listening"]);

        const again = yield* handler.handlePull({
          clientGroupId: idle,
          cookie: first.cookie,
          subscriptions: [todos],
        });
        expect(again.lastMutationIds).toEqual(first.lastMutationIds);
        expect(yield* groupsOf(introspection)).toEqual(["idle", "listening"]);
        yield* Fiber.interrupt(listener);
      })
  );

  it.effect("keeps a group that pulled within the TTL", () =>
    Effect.gen(function* () {
      const { handler, introspection } = yield* makeServer();
      yield* handler.handlePull({ clientGroupId: idle, subscriptions: [todos] });
      yield* TestClock.adjust(Duration.minutes(6));
      yield* handler.handlePull({ clientGroupId: idle, subscriptions: [todos] });
      yield* TestClock.adjust(Duration.minutes(6));
      yield* handler.handlePull({ clientGroupId: listening, subscriptions: [todos] });
      expect(yield* groupsOf(introspection)).toEqual(["idle", "listening"]);
    })
  );

  it.effect("pokes an evicted group's poke stream when it reconnects", () =>
    Effect.gen(function* () {
      const { handler, introspection } = yield* makeServer();
      yield* handler.handlePull({ clientGroupId: idle, subscriptions: [todos] });
      // A write the idle group's hub holds a poke for.
      yield* handler.handlePush({
        clientGroupId: listening,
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
      yield* Stream.runHead(handler.pokes(idle));
      yield* TestClock.adjust(Duration.minutes(11));
      yield* handler.handlePull({ clientGroupId: listening, subscriptions: [todos] });
      expect(yield* groupsOf(introspection)).toEqual(["listening"]);
      // The evicted hub's poke is gone; the new hub starts with one.
      const poke = yield* Stream.runHead(handler.pokes(idle));
      expect(poke._tag).toBe("Some");
    })
  );
});
