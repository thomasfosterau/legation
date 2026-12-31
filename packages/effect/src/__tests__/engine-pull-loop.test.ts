/**
 * Unit tests for the extracted pull loop (`internal/engine/PullLoop.ts`): coalescing queued
 * pulls, a failed pull counting for nothing, and when a streamed patch is applied, over an
 * in-memory `ClientStore` and a scripted transport.
 */
import * as IdentityGate from "../internal/IdentityGate.js";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ActivityLog from "../ActivityLog.js";
import * as ClientStoreModule from "../ClientStore.js";
import { TransportError } from "../Errors.js";
import * as EngineEvents from "../internal/engine/Events.js";
import * as EnginePullLoop from "../internal/engine/PullLoop.js";
import { ClientGroupId, type PullRequest, type PullResponse } from "../Protocol.js";
import type * as Subset from "../Subset.js";
import type { ClientTransport } from "../Transport.js";

const response = (cookie: string): PullResponse => ({ cookie, patch: [], lastMutationIds: {} });

/** A pull loop whose transport answers pull `n` with cookie `c<n>`, after `gate` if given. */
const makePullLoop = Effect.fn("makePullLoop")(function* () {
  const store = yield* ClientStoreModule.makeMemory;
  const events = yield* EngineEvents.make({
    activity: ActivityLog.noop,
    changeHubCapacity: 64,
    recentFailureLimit: 8,
    currentClientId: Effect.succeed("c1"),
  });
  const requests = yield* Ref.make<ReadonlyArray<PullRequest>>([]);
  const gate = yield* Ref.make(Option.none<Deferred.Deferred<void>>());
  const failNext = yield* Ref.make(false);
  const transport: ClientTransport = {
    push: () => Effect.die("unused"),
    pull: (request) =>
      Effect.gen(function* () {
        const sent = yield* Ref.updateAndGet(requests, (all) => [...all, request]);
        const waitFor = yield* Ref.getAndSet(gate, Option.none());
        if (Option.isSome(waitFor)) yield* Deferred.await(waitFor.value);
        if (yield* Ref.getAndSet(failNext, false)) {
          return yield* new TransportError({ message: "offline" });
        }

        return response(`c${sent.length}`);
      }),
    pokes: Stream.empty,
    status: Effect.succeed("connected"),
    statusChanges: Stream.empty,
  };
  const loop = yield* EnginePullLoop.make({
    gate: yield* IdentityGate.make,
    store,
    transport,
    clientGroupId: Effect.succeed(ClientGroupId.make("g1")),
    signedIn: Effect.succeed({}),
    asked: Effect.succeed({
      named: [],
      subsets: [],
      shareable: [],
      namedCollections: [],
      keep: Effect.void,
    }),
    applyPull: (pulled, windows) =>
      Effect.as(store.setCookie(pulled.cookie, windows), { collections: [], rows: [] }),
    totals: yield* Ref.make<
      ReadonlyArray<{ readonly subset: Subset.Subset; readonly total: number }>
    >([]),
    parkedMutations: Effect.succeed([]),
    isCoveredBy: () => false,
    currentClientId: Effect.succeed("c1"),
    emitEngineEventSeq: events.emitEngineEventSeq,
    withVersionLatch: (effect) => effect,
  });

  return { loop, store, requests, gate, failNext };
});

describe("PullLoop", () => {
  it.effect("a caller queued behind a pull that started after it entered skips its own", () =>
    Effect.gen(function* () {
      const { loop, requests, gate } = yield* makePullLoop();
      const open = yield* Deferred.make<void>();
      yield* Ref.set(gate, Option.some(open));
      const first = yield* Effect.forkChild(loop.pull);
      yield* Effect.yieldNow;
      // Both enter while the first pull is in flight, so it can't answer for them; the
      // pull the second starts after the first lands answers for the third.
      const second = yield* Effect.forkChild(loop.pull);
      const third = yield* Effect.forkChild(loop.pull);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(open, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      yield* Fiber.join(third);
      expect((yield* Ref.get(requests)).length).toBe(2);
      expect([yield* loop.started, yield* loop.applied]).toEqual([2, 2]);
    })
  );

  it.effect("a failed pull counts for nothing, so the next caller pulls", () =>
    Effect.gen(function* () {
      const { loop, store, requests, failNext } = yield* makePullLoop();
      yield* Ref.set(failNext, true);
      const failed = yield* Effect.flip(loop.pull);
      expect(failed._tag).toBe("TransportError");
      expect(yield* loop.applied).toBe(0);
      yield* loop.pull;
      expect((yield* Ref.get(requests)).length).toBe(2);
      expect(yield* store.getCookie).toBe("c2");
      expect([yield* loop.started, yield* loop.applied]).toEqual([2, 2]);
    })
  );

  it.effect("a streamed patch applies only over the cookie it was diffed from", () =>
    Effect.gen(function* () {
      const { loop, store } = yield* makePullLoop();
      // Nothing pulled yet, so there is no last pull for it to answer.
      expect(yield* loop.applyStreamed({ baseCookie: "", response: response("s0") })).toBe(false);
      yield* loop.pull;
      expect(yield* loop.applyStreamed({ baseCookie: "stale", response: response("s1") })).toBe(
        false
      );
      expect(yield* loop.applyStreamed({ baseCookie: "c1", response: response("s2") })).toBe(true);
      expect(yield* store.getCookie).toBe("s2");
      // A streamed patch is not a pull a caller waited for.
      expect(yield* loop.applied).toBe(1);
    })
  );
});
