/**
 * MemoryBackend atomicity (Backend guarantee 1): a mutation's
 * writes become visible only together with its lastMutationId bump, a
 * `BackendError` discards its writes, and a handler reads back its own staged
 * writes.
 *
 * The concurrency sections cover overlapping copies of one mutation and
 * the committed outcome a losing copy reports, at the backend and
 * through a ClientEngine whose two push responses arrive in either order.
 */
import * as Predicate from "effect/Predicate";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Fiber from "effect/Fiber";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Authorization from "../Authorization.js";
import { Backend, type SyncContext } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import { BackendError, MutationRejected } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import type { Mutation } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory } from "../Transport.js";
import { defined } from "./defined.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";

const context: SyncContext = { clientGroupId: ClientGroupId.make("memory-atomicity-group") };
const clientId = "memory-atomicity-client";
const rows = "rows";

const mutation = (mutationId: number, mutator: string, args: unknown): Mutation => ({
  clientId,
  mutationId: MutationId.make(mutationId),
  mutator,
  args,
  createdAt: 0,
});

const argsOf = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, n: Schema.Finite }));

/** Plain sets, plus the failure and parking shapes each test needs. */
const handlersFor = (hooks: {
  readonly written: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly observed: Ref.Ref<ReadonlyArray<unknown>>;
}) =>
  ({
    "test/set": (raw, writer) => {
      const { id, n: count } = argsOf(raw);
      return writer.put(rows, RowId.make(id), { n: count });
    },
    // Write, then park before returning: the window a pull or evaluate can hit.
    "test/park": (raw, writer) => {
      const { id, n: count } = argsOf(raw);
      return writer
        .put(rows, RowId.make(id), { n: count })
        .pipe(
          Effect.andThen(Deferred.succeed(hooks.written, undefined)),
          Effect.andThen(Deferred.await(hooks.release))
        );
    },
    // Write, park, then reject permanently.
    "test/park-reject": (raw, writer) => {
      const { id, n: count } = argsOf(raw);
      return writer
        .put(rows, RowId.make(id), { n: count })
        .pipe(
          Effect.andThen(Deferred.succeed(hooks.written, undefined)),
          Effect.andThen(Deferred.await(hooks.release)),
          Effect.andThen(Effect.fail(new MutationRejected({ reason: "parked and rejected" })))
        );
    },
    // Write, then fail transiently.
    "test/fail-after-write": (raw, writer) => {
      const { id, n: count } = argsOf(raw);
      return writer
        .put(rows, RowId.make(id), { n: count })
        .pipe(Effect.andThen(Effect.fail(new BackendError({ message: "transient after write" }))));
    },
    // Write, read it back, delete it, read again.
    "test/read-back": (raw, writer) => {
      const { id, n: count } = argsOf(raw);
      return Effect.gen(function* () {
        yield* writer.put(rows, RowId.make(id), { n: count });
        const afterPut = yield* writer.get(rows, RowId.make(id));
        yield* writer.del(rows, RowId.make(id));
        const afterDel = yield* writer.get(rows, RowId.make(id));
        yield* Ref.set(hooks.observed, [afterPut, afterDel]);
      });
    },
  }) satisfies Record<string, MemoryBackend.BackendHandler>;

const makeHooks = Effect.fn("makeHooks")(function* () {
  return {
    written: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
    observed: yield* Ref.make<ReadonlyArray<unknown>>([]),
  };
});

describe("MemoryBackend atomicity", () => {
  it.effect("keeps a handler's writes and its bump invisible until the mutation commits", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks();
      const backend = yield* MemoryBackend.make(handlersFor(hooks));

      const push = yield* Effect.forkChild(
        backend.applyMutations(context, [mutation(1, "test/park", { id: "a", n: 1 })])
      );
      // The handler has written and is parked before it returns.
      yield* Deferred.await(hooks.written);

      expect(yield* backend.getRows(context, rows, [RowId.make("a")])).toEqual([]);
      expect(yield* backend.evaluate(context, Subset.make({ collection: rows }))).toEqual([]);
      expect(yield* backend.lastMutationIds(context)).toEqual({});

      yield* Deferred.succeed(hooks.release, undefined);
      const result = yield* Fiber.join(push);

      // After the mutation finishes, the write and the bump are both visible.
      expect(result.lastMutationIds[clientId]).toBe(1);
      const [row] = yield* backend.getRows(context, rows, [RowId.make("a")]);
      expect(row?.value).toEqual({ n: 1 });
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 1 });
    })
  );

  it.effect("discards a rejected mutation's writes and bumps only after it parks", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks();
      const backend = yield* MemoryBackend.make(handlersFor(hooks));

      const push = yield* Effect.forkChild(
        backend.applyMutations(context, [mutation(1, "test/park-reject", { id: "a", n: 1 })])
      );
      yield* Deferred.await(hooks.written);

      expect(yield* backend.getRows(context, rows, [RowId.make("a")])).toEqual([]);
      expect(yield* backend.lastMutationIds(context)).toEqual({});

      yield* Deferred.succeed(hooks.release, undefined);
      const result = yield* Fiber.join(push);

      expect(result.lastMutationIds[clientId]).toBe(1);
      expect(result.rejected?.map((entry) => entry.mutationId)).toEqual([1]);
      expect(yield* backend.getRows(context, rows, [RowId.make("a")])).toEqual([]);
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 1 });
    })
  );

  it.effect("leaves a row unchanged and bumps nothing when a handler fails after a write", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks();
      const backend = yield* MemoryBackend.make(handlersFor(hooks));

      yield* backend.applyMutations(context, [mutation(1, "test/set", { id: "a", n: 1 })]);
      const [before] = yield* backend.getRows(context, rows, [RowId.make("a")]);

      const exit = yield* Effect.exit(
        backend.applyMutations(context, [mutation(2, "test/fail-after-write", { id: "a", n: 2 })])
      );
      expect(exit._tag).toBe("Failure");

      // The failed write is gone: same value, same version, no bump.
      const [after] = yield* backend.getRows(context, rows, [RowId.make("a")]);
      expect(after).toEqual(before);
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 1 });

      // The client's retry of mutation 2 then applies and bumps, with a newer version.
      const retry = yield* backend.applyMutations(context, [
        mutation(2, "test/set", { id: "a", n: 2 }),
      ]);
      expect(retry.lastMutationIds[clientId]).toBe(2);
      const [retried] = yield* backend.getRows(context, rows, [RowId.make("a")]);
      expect(retried?.value).toEqual({ n: 2 });
      expect(Number(retried?.version)).toBeGreaterThan(Number(before?.version));
    })
  );

  it.effect("lets a handler read back its own staged writes and deletes", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks();
      const backend = yield* MemoryBackend.make(handlersFor(hooks));

      yield* backend.applyMutations(context, [mutation(1, "test/read-back", { id: "a", n: 7 })]);

      expect(yield* Ref.get(hooks.observed)).toEqual([{ n: 7 }, undefined]);
      expect(yield* backend.getRows(context, rows, [RowId.make("a")])).toEqual([]);
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 1 });
    })
  );
});

/** Names of the parked copies a concurrency test drives. */
const GateName = Schema.Literals(["a", "b", "first", "stale", "fresh", "next"]);
type GateName = typeof GateName.Type;

const decodeGated = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, n: Schema.Finite, gate: GateName })
);

/** The shared counter row, absent before its first count. */
const decodeTally = Schema.decodeUnknownSync(
  Schema.UndefinedOr(Schema.Struct({ count: Schema.Finite }))
);

/**
 * A copy parks at `release` after it has entered its handler, so the test
 * decides when it resumes and commits.
 */
interface Gate {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

const makeGate = Effect.fn("makeGate")(function* () {
  return {
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
  } satisfies Gate;
});

const makeGates = Effect.all(
  {
    a: makeGate(),
    b: makeGate(),
    first: makeGate(),
    stale: makeGate(),
    fresh: makeGate(),
    next: makeGate(),
  },
  { concurrency: 1 }
);

/**
 * `test/gated`: park, then read the counter and increment it, then write the
 * row. The read happens after the park, so a copy that resumes late sees
 * whatever committed while it was parked; a counter that moves twice means
 * the mutation applied twice.
 */
const gatedHandlers = (gates: Record<GateName, Gate>) =>
  ({
    "test/gated": (raw, writer) => {
      const { id, n: count, gate } = decodeGated(raw);
      const hook = gates[gate];
      return Effect.gen(function* () {
        yield* Deferred.succeed(hook.entered, undefined);
        yield* Deferred.await(hook.release);
        const current = decodeTally(yield* writer.get(rows, RowId.make("counter")));
        yield* writer.put(rows, RowId.make("counter"), { count: (current?.count ?? 0) + 1 });
        yield* writer.put(rows, RowId.make(id), { n: count });
      });
    },
  }) satisfies Record<string, MemoryBackend.BackendHandler>;

const gatedMutation = (mutationId: number, gate: GateName, id: string, count: number): Mutation =>
  mutation(mutationId, "test/gated", { id, n: count, gate });

describe("MemoryBackend concurrent applyMutations", () => {
  it.effect("applies a mutation once when two in-flight copies of it race", () =>
    Effect.gen(function* () {
      const gates = yield* makeGates;
      const backend = yield* MemoryBackend.make(gatedHandlers(gates));

      // Both copies of (c1, 1) pass the start-of-mutation check and park.
      const copyA = yield* Effect.forkChild(
        backend.applyMutations(context, [gatedMutation(1, "a", "x", 1)])
      );
      const copyB = yield* Effect.forkChild(
        backend.applyMutations(context, [gatedMutation(1, "b", "x", 1)])
      );
      yield* Deferred.await(gates.a.entered);
      yield* Deferred.await(gates.b.entered);

      // B commits first; then A resumes holding a stale copy of the same mutation.
      yield* Deferred.succeed(gates.b.release, undefined);
      const resultB = yield* Fiber.join(copyB);
      expect(resultB.lastMutationIds[clientId]).toBe(1);
      const afterB = yield* backend.getRows(context, rows, [
        RowId.make("x"),
        RowId.make("counter"),
      ]);
      expect(afterB.map((row) => row.value)).toEqual([{ n: 1 }, { count: 1 }]);

      yield* Deferred.succeed(gates.a.release, undefined);
      const resultA = yield* Fiber.join(copyA);

      // A's copy is a replay: the rows keep B's versions, and it reports no effects.
      expect(
        yield* backend.getRows(context, rows, [RowId.make("x"), RowId.make("counter")])
      ).toEqual(afterB);
      expect(resultA.lastMutationIds[clientId]).toBe(1);
      expect(resultA.hints).toEqual([]);
      expect(resultA.rejected).toBeUndefined();
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 1 });
    })
  );

  it.effect("does not move lastMutationIds backwards when a stale copy commits last", () =>
    Effect.gen(function* () {
      const gates = yield* makeGates;
      const backend = yield* MemoryBackend.make(gatedHandlers(gates));

      // Mutation 1 commits, so mutation 2 passes the gap check.
      yield* Deferred.succeed(gates.first.release, undefined);
      yield* backend.applyMutations(context, [gatedMutation(1, "first", "x", 1)]);

      // Copy A of mutation 2 parks; copy B of mutation 2 and mutation 3 run to commit.
      const staleCopy = yield* Effect.forkChild(
        backend.applyMutations(context, [gatedMutation(2, "stale", "x", 2)])
      );
      yield* Deferred.await(gates.stale.entered);
      yield* Deferred.succeed(gates.fresh.release, undefined);
      yield* Deferred.succeed(gates.next.release, undefined);
      yield* backend.applyMutations(context, [gatedMutation(2, "fresh", "x", 2)]);
      const committed = yield* backend.applyMutations(context, [gatedMutation(3, "next", "x", 3)]);
      expect(committed.lastMutationIds[clientId]).toBe(3);
      const beforeStale = yield* backend.getRows(context, rows, [
        RowId.make("x"),
        RowId.make("counter"),
      ]);
      expect(beforeStale.map((row) => row.value)).toEqual([{ n: 3 }, { count: 3 }]);

      // The stale copy of mutation 2 resumes last.
      yield* Deferred.succeed(gates.stale.release, undefined);
      const staleResult = yield* Fiber.join(staleCopy);

      // The watermark stays at 3, and the stale writes do not land over
      // mutation 3's row or bump the counter again.
      expect(staleResult.lastMutationIds[clientId]).toBe(3);
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 3 });
      expect(
        yield* backend.getRows(context, rows, [RowId.make("x"), RowId.make("counter")])
      ).toEqual(beforeStale);

      // A later retry of mutation 3 is a replay and stays a no-op.
      const retry = yield* backend.applyMutations(context, [gatedMutation(3, "next", "x", 3)]);
      expect(retry.lastMutationIds[clientId]).toBe(3);
      expect(
        yield* backend.getRows(context, rows, [RowId.make("x"), RowId.make("counter")])
      ).toEqual(beforeStale);
    })
  );
});

/** The gated handlers, plus a mutator that rejects at once and a plain set. */
const outcomeHandlers = (gates: Record<GateName, Gate>) =>
  ({
    ...gatedHandlers(gates),
    "test/reject": () => Effect.fail(new MutationRejected({ reason: "forbidden" })),
    "test/set": (raw, writer) => {
      const { id, n: count } = argsOf(raw);
      return writer.put(rows, RowId.make(id), { n: count });
    },
  }) satisfies Record<string, MemoryBackend.BackendHandler>;

const rejectedMutation = (mutationId: number): Mutation => mutation(mutationId, "test/reject", {});

const rejection = (mutationId: number) => ({
  clientId,
  mutationId: MutationId.make(mutationId),
  reason: "forbidden",
});

describe("MemoryBackend committed outcome of a copy that loses the race", () => {
  it.effect("a skipped copy of N does not stop N+1 from applying, in order", () =>
    Effect.gen(function* () {
      const gates = yield* makeGates;
      const backend = yield* MemoryBackend.make(gatedHandlers(gates));

      // Copy A of [1, 2] parks inside mutation 1.
      const copyA = yield* Effect.forkChild(
        backend.applyMutations(context, [
          gatedMutation(1, "a", "x", 1),
          gatedMutation(2, "next", "y", 2),
        ])
      );
      yield* Deferred.await(gates.a.entered);

      // Copy B of mutation 1 commits first.
      yield* Deferred.succeed(gates.b.release, undefined);
      yield* backend.applyMutations(context, [gatedMutation(1, "b", "x", 1)]);

      // A resumes: its mutation 1 is skipped at commit, and mutation 2 still applies after it.
      yield* Deferred.succeed(gates.a.release, undefined);
      yield* Deferred.succeed(gates.next.release, undefined);
      const resultA = yield* Fiber.join(copyA);

      expect(resultA.lastMutationIds[clientId]).toBe(2);
      expect(resultA.rejected).toBeUndefined();
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 2 });
      const stored = yield* backend.getRows(context, rows, [
        RowId.make("x"),
        RowId.make("counter"),
        RowId.make("y"),
      ]);
      expect(stored.map((row) => row.value)).toEqual([{ n: 1 }, { count: 2 }, { n: 2 }]);
      const version = (id: string) => Number(stored.find((row) => row.id === id)?.version);
      expect(version("x")).toBeLessThan(version("counter"));
      expect(version("counter")).toBeLessThan(version("y"));
    })
  );

  it.effect("a copy of a mutation committed as rejected reports the rejection", () =>
    Effect.gen(function* () {
      const gates = yield* makeGates;
      const backend = yield* MemoryBackend.make(outcomeHandlers(gates));

      // Copy A of an applied mutation 1 parks.
      const copyA = yield* Effect.forkChild(
        backend.applyMutations(context, [gatedMutation(1, "a", "x", 1)])
      );
      yield* Deferred.await(gates.a.entered);

      // Copy B of mutation 1 is rejected, and it commits first.
      const copyB = yield* backend.applyMutations(context, [rejectedMutation(1)]);
      expect(copyB.rejected).toEqual([rejection(1)]);

      // A resumes and loses. Its response reports the committed rejection, so it agrees with B.
      yield* Deferred.succeed(gates.a.release, undefined);
      const resultA = yield* Fiber.join(copyA);
      expect(resultA.rejected).toEqual([rejection(1)]);
      expect(resultA.hints).toEqual([]);
      expect(resultA.lastMutationIds[clientId]).toBe(1);

      // Neither copy's effects are visible, and the id is bumped once.
      expect(
        yield* backend.getRows(context, rows, [RowId.make("x"), RowId.make("counter")])
      ).toEqual([]);
      expect(yield* backend.lastMutationIds(context)).toEqual({ [clientId]: 1 });
    })
  );

  it.effect("a replay reports a committed rejection until the client's next push passes it", () =>
    Effect.gen(function* () {
      const backend = yield* MemoryBackend.make(outcomeHandlers(yield* makeGates));

      yield* backend.applyMutations(context, [rejectedMutation(1)]);

      // A retry after a lost response is a replay: no effects, and the same outcome.
      const replay = yield* backend.applyMutations(context, [rejectedMutation(1)]);
      expect(replay.rejected).toEqual([rejection(1)]);
      expect(replay.hints).toEqual([]);

      // The client's next push starts at 2, so it has already seen the outcome of 1. The
      // rejection is forgotten then, which bounds what a backend keeps (see Backend.ts).
      yield* backend.applyMutations(context, [mutation(2, "test/set", { id: "y", n: 2 })]);
      const late = yield* backend.applyMutations(context, [rejectedMutation(1)]);
      expect(late.rejected).toBeUndefined();
      expect(late.lastMutationIds[clientId]).toBe(2);
    })
  );
});

/**
 * A push gate: the test sees when the backend has answered a push, and decides
 * when that response reaches the client.
 */
interface PushGate {
  readonly returned: Deferred.Deferred<void>;
  readonly deliver: Deferred.Deferred<void>;
}

const pushGate = Effect.fn("pushGate")(function* () {
  return {
    returned: yield* Deferred.make<void>(),
    deliver: yield* Deferred.make<void>(),
  } satisfies PushGate;
});

/** Wraps the in-memory transport so the test chooses the order responses reach the client. */
const racingTransport = (
  inner: ClientTransport,
  pushes: Ref.Ref<number>,
  gates: ReadonlyArray<PushGate>
): ClientTransport => ({
  ...inner,
  push: (request) =>
    Effect.gen(function* () {
      const gate = defined(gates[(yield* Ref.updateAndGet(pushes, (count) => count + 1)) - 1]);
      const response = yield* inner.push(request);
      yield* Deferred.succeed(gate.returned, undefined);
      yield* Deferred.await(gate.deliver);

      return response;
    }),
});

const raceContext: SyncContext = { clientGroupId: ClientGroupId.make("group-a") };

const raceMutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/race", Schema.Unknown),
    local: (args: { readonly id: string }, writer) =>
      writer.put("todos", RowId.make(args.id), args),
  },
]);

/**
 * `todo/race`: the first copy to reach the backend parks, then applies once the
 * second copy has committed. The second copy is rejected at once.
 */
const raceHandlers = (
  copies: Ref.Ref<number>,
  parked: { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
) =>
  ({
    "todo/race": (args, writer) =>
      Effect.gen(function* () {
        const copy = yield* Ref.updateAndGet(copies, (count) => count + 1);
        if (copy > 1) return yield* new MutationRejected({ reason: "forbidden" });
        yield* Deferred.succeed(parked.entered, undefined);
        yield* Deferred.await(parked.release);
        return yield* writer.put("todos", RowId.make(idOf(args)), args);
      }),
  }) satisfies Record<string, MemoryBackend.BackendHandler>;

const serverFor = (backend: Backend) =>
  Effect.gen(function* () {
    const cvrStore = yield* Cvr.makeMemoryStore;
    const bus = yield* InvalidationBus.makeInProcess;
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
      Effect.provideService(InvalidationBus.InvalidationBus, bus)
    );
  });

/** The client's mutation state for one id, read as a snapshot. */
const stateOf = (engine: ClientEngineModule.ClientEngine, mutationId: number) =>
  Stream.runHead(engine.mutationStates).pipe(
    Effect.map((head) =>
      Option.isSome(head) ? Option.getOrUndefined(HashMap.get(head.value, mutationId)) : undefined
    )
  );

/** Runs `step` until `done` holds, checking before each step. */
const runUntil = <E, R>(
  done: Effect.Effect<boolean, E, R>,
  step: Effect.Effect<unknown, E, R>
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    if (yield* done) return;
    yield* step;
    yield* runUntil(done, step);
  });

/**
 * Subscribes to the engine's events now, before the mutation under test, and
 * returns `read`: every event emitted before its call, once it has returned.
 *
 * `Stream.toPull` subscribes on its first pull, so a reader forked here
 * subscribes only when it first runs, and events emitted before that are lost.
 * The set-up therefore pulls until the reader has seen one of the `PullCompleted`
 * events those pulls emit, which proves the subscription is live. `read` pulls
 * once more and waits for the reader to reach that event, so it never misses one
 * and needs no wall-clock wait.
 */
const openEngineEvents = (engine: ClientEngineModule.ClientEngine) =>
  Effect.gen(function* () {
    const pull = yield* Stream.toPull(engine.engineEvents);
    const seen = yield* Ref.make<ReadonlyArray<ClientEngineModule.EngineEvent>>([]);
    const pullsSeen = Ref.get(seen).pipe(
      Effect.map(
        (events) => events.filter((event) => Predicate.isTagged(event, "PullCompleted")).length
      )
    );
    yield* Effect.forkScoped(
      Effect.forever(
        pull.pipe(Effect.flatMap((chunk) => Ref.update(seen, (prior) => [...prior, ...chunk])))
      )
    );
    yield* runUntil(
      Effect.map(pullsSeen, (count) => count !== 0),
      Effect.andThen(engine.pull, Effect.yieldNow)
    );

    return {
      read: Effect.gen(function* () {
        const before = yield* pullsSeen;
        yield* engine.pull;
        yield* runUntil(
          Effect.map(pullsSeen, (count) => count !== before),
          Effect.yieldNow
        );
        return yield* Ref.get(seen);
      }),
    };
  });

/** The mutation-lifecycle event tags emitted for one mutation id, in order. */
const mutationTagsOf = (
  events: ReadonlyArray<ClientEngineModule.EngineEvent>,
  mutationId: number
) =>
  events.flatMap((event) =>
    "mutationId" in event && event.mutationId === mutationId ? [event._tag] : []
  );

/**
 * One mutation, two copies racing at the backend. The first copy parks
 * and applies only after the second, which is rejected and commits first. The
 * client receives the two responses in the given order; either way it must
 * settle the mutation as the server committed it, and emit that outcome once:
 * both responses report the rejection, but the second repeats it.
 */
const runRace = (order: "rejected-first" | "losing-first") =>
  Effect.gen(function* () {
    const copies = yield* Ref.make(0);
    const parked = {
      entered: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    const backend = yield* MemoryBackend.make(raceHandlers(copies, parked));
    const handler = yield* serverFor(backend);
    const store = yield* ClientStoreModule.makeMemory;
    const pushes = yield* Ref.make(0);
    const gates = [yield* pushGate(), yield* pushGate()] as const;
    const transport = yield* makeInMemory(handler, ClientGroupId.make("group-a"));
    const engine = yield* ClientEngineModule.make({
      clientId: "client-a",
      clientGroupId: ClientGroupId.make("group-a"),
      mutators: raceMutators,
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, racingTransport(transport, pushes, gates))
    );
    yield* engine.subscribe(Subset.make({ collection: "todos" }));
    const events = yield* openEngineEvents(engine);

    const handle = yield* engine.mutateWithAck("todo/race", {
      id: "x",
      title: "doomed",
      done: false,
    });
    // Copy A reaches the backend first and parks inside its handler.
    const pushA = yield* Effect.forkChild(engine.push);
    yield* Deferred.await(parked.entered);
    // Copy B is a second push of the same entry. It is rejected and commits first.
    const pushB = yield* Effect.forkChild(engine.push);
    yield* Deferred.await(gates[1].returned);
    // A resumes and loses. Its response is ready but has not reached the client.
    yield* Deferred.succeed(parked.release, undefined);
    yield* Deferred.await(gates[0].returned);

    const pushFibers = [pushA, pushB] as const;
    yield* Effect.forEach(
      order === "rejected-first" ? [1, 0] : [0, 1],
      (index) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(defined(gates[index]).deliver, undefined);
          yield* Fiber.join(defined(pushFibers[index]));
        }),
      { concurrency: 1, discard: true }
    );

    // The client settles as the server committed: rejected, with no effects shown.
    expect(yield* handle.acknowledged).toEqual({ _tag: "rejected", reason: "forbidden" });
    expect(yield* stateOf(engine, 1)).toMatchObject({ phase: "rejected", reason: "forbidden" });
    expect(yield* store.pendingMutations).toEqual([]);
    expect(yield* engine.query(Subset.make({ collection: "todos" }))).toEqual([]);

    // The server agrees: no effects, and the id is bumped.
    expect(yield* backend.getRows(raceContext, "todos", [RowId.make("x")])).toEqual([]);
    expect(yield* backend.lastMutationIds(raceContext)).toEqual({ "client-a": 1 });

    // A pull changes nothing the client shows.
    yield* engine.pull;
    expect(yield* engine.query(Subset.make({ collection: "todos" }))).toEqual([]);

    // Both responses reported the rejection, but the outcome is emitted once.
    expect(mutationTagsOf(yield* events.read, 1)).toEqual([
      "MutationJournaled",
      "MutationRejected",
    ]);
  });

/**
 * Adds one more rejected entry to the response of the push numbered `pushNumber`
 * (1-based): a report the client has already seen contradicted, or repeated.
 */
const withLateRejection = (
  inner: ClientTransport,
  pushNumber: number,
  report: { readonly clientId: string; readonly mutationId: MutationId; readonly reason: string }
): Effect.Effect<ClientTransport> =>
  Effect.gen(function* () {
    const pushes = yield* Ref.make(0);

    return {
      ...inner,
      push: (request) =>
        Effect.gen(function* () {
          const response = yield* inner.push(request);
          const sent = yield* Ref.updateAndGet(pushes, (count) => count + 1);

          return sent === pushNumber
            ? { ...response, rejected: [...(response.rejected ?? []), report] }
            : response;
        }),
    };
  });

const setMutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (args: { readonly id: string }, writer) =>
      writer.put("todos", RowId.make(args.id), args),
  },
]);

describe("ClientEngine outcome of a race between a rejected and an applied copy", () => {
  it.effect("the rejected copy's response arrives first", () => runRace("rejected-first"));

  it.effect("the losing copy's response arrives first", () => runRace("losing-first"));
});

describe("ClientEngine settled outcomes are not re-settled", () => {
  it.effect("a rejection reported after the entry was acknowledged is ignored", () =>
    Effect.gen(function* () {
      const backend = yield* MemoryBackend.make({
        "todo/set": (args, writer) => writer.put("todos", RowId.make(idOf(args)), args),
      });
      const handler = yield* serverFor(backend);
      const store = yield* ClientStoreModule.makeMemory;
      const transport = yield* makeInMemory(handler, ClientGroupId.make("group-a"));
      // The second push's response reports mutation 1 rejected, though the client already has it applied.
      const contradicting = yield* withLateRejection(transport, 2, {
        clientId: "client-a",
        mutationId: MutationId.make(1),
        reason: "forbidden",
      });
      const engine = yield* ClientEngineModule.make({
        clientId: "client-a",
        clientGroupId: ClientGroupId.make("group-a"),
        mutators: setMutators,
      }).pipe(
        Effect.provideService(ClientStore, store),
        Effect.provideService(ClientTransport, contradicting)
      );
      yield* engine.subscribe(Subset.make({ collection: "todos" }));
      const events = yield* openEngineEvents(engine);

      const first = yield* engine.mutateWithAck("todo/set", { id: "x", title: "a", done: false });
      yield* engine.push;
      expect(yield* first.acknowledged).toEqual({ _tag: "applied" });

      yield* engine.mutate("todo/set", { id: "y", title: "b", done: false });
      yield* engine.push;

      // The applied outcome stands: no phase change, no event, and the second entry settles normally.
      expect(yield* stateOf(engine, 1)).toMatchObject({ phase: "acknowledged" });
      expect((yield* stateOf(engine, 1))?.reason).toBeUndefined();
      expect(yield* stateOf(engine, 2)).toMatchObject({ phase: "acknowledged" });
      expect(yield* store.pendingMutations).toEqual([]);

      yield* engine.pull;
      expect(mutationTagsOf(yield* events.read, 1)).toEqual([
        "MutationJournaled",
        "MutationAcknowledged",
      ]);
      expect(yield* backend.lastMutationIds(raceContext)).toEqual({ "client-a": 2 });
    })
  );
});

/** One write to the `hot` row, pushed by one client of one group. */
const hotMutation = (client: string): Mutation => ({
  clientId: client,
  mutationId: MutationId.make(1),
  mutator: "test/hot",
  args: {},
  createdAt: 0,
});

/** One increment of the shared counter, pushed by one client of one group. */
const countMutation = (client: string): Mutation => ({
  clientId: client,
  mutationId: MutationId.make(1),
  mutator: "test/count",
  args: {},
  createdAt: 0,
});

describe("MemoryBackend serialisable isolation across client groups", () => {
  it.effect("keeps group X's increment when group Y commits between X's read and its write", () =>
    Effect.gen(function* () {
      const seen = yield* Deferred.make<number>();
      const release = yield* Deferred.make<void>();
      const parked = yield* Ref.make(false);
      const runs = yield* Ref.make(0);
      const backend = yield* MemoryBackend.make({
        // Read the counter, then write it plus one. Group x's first run parks
        // between the read and the write, reporting the value it read.
        "test/count": (_raw, writer, callContext) =>
          Effect.gen(function* () {
            yield* Ref.update(runs, (total) => total + 1);
            const current = decodeTally(yield* writer.get(rows, RowId.make("counter")));
            const count = current?.count ?? 0;
            if (callContext.clientGroupId === "group-x" && !(yield* Ref.getAndSet(parked, true))) {
              yield* Deferred.succeed(seen, count);
              yield* Deferred.await(release);
            }
            yield* writer.put(rows, RowId.make("counter"), { count: count + 1 });
          }),
      });

      const fiber = yield* Effect.forkChild(
        backend.applyMutations({ clientGroupId: ClientGroupId.make("group-x") }, [
          countMutation("x-client"),
        ])
      );
      expect(yield* Deferred.await(seen)).toBe(0);

      // Group Y commits its increment while X is parked after its read. Under a
      // lock this call would wait for X; without one it commits at once.
      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("group-y") }, [
        countMutation("y-client"),
      ]);

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(fiber);

      // Both increments land. X's read was stale when it committed, so X ran
      // again on Y's value (three runs in all: X, Y, X's retry).
      const [counter] = yield* backend.getRows(
        { clientGroupId: ClientGroupId.make("group-x") },
        rows,
        [RowId.make("counter")]
      );
      expect(counter?.value).toEqual({ count: 2 });
      expect(yield* Ref.get(runs)).toBe(3);
    })
  );

  it.effect("fails transiently, writing nothing, when a read goes stale on every attempt", () =>
    Effect.gen(function* () {
      // Group x reads `hot`, then group y commits to `hot` while x is still
      // running, so every run of x is stale at its commit.
      let backend = Option.none<Backend>();
      const xRuns = yield* Ref.make(0);
      const yCommits = yield* Ref.make(0);
      const built = yield* MemoryBackend.make({
        "test/hot": (_raw, writer, callContext) =>
          Effect.gen(function* () {
            yield* writer.get(rows, RowId.make("hot"));
            if (callContext.clientGroupId !== "group-x") {
              return yield* writer.put(rows, RowId.make("hot"), { by: callContext.clientGroupId });
            }
            yield* Ref.update(xRuns, (count) => count + 1);
            const yValue = yield* Ref.updateAndGet(yCommits, (count) => count + 1);
            if (Option.isNone(backend)) return yield* Effect.die("backend not built");
            yield* backend.value.applyMutations({ clientGroupId: ClientGroupId.make("group-y") }, [
              hotMutation(`y-client-${yValue}`),
            ]);
            return yield* writer.put(rows, RowId.make("out"), { run: yValue });
          }),
      });
      backend = Option.some(built);

      // Flipped so the failure is the success value; a success would die here.
      const error = yield* Effect.flip(
        built.applyMutations({ clientGroupId: ClientGroupId.make("group-x") }, [
          hotMutation("x-client"),
        ])
      ).pipe(Effect.orDie);

      // MemoryBackend's cap is 16 attempts: X ran that many times, each run's
      // commit was refused, and the batch failed with a transient BackendError.
      expect(error).toBeInstanceOf(BackendError);
      expect(error.message).toContain("serialization conflict");
      expect(yield* Ref.get(xRuns)).toBe(16);
      expect(yield* Ref.get(yCommits)).toBe(16);
      // Nothing of X's committed: no write, and the ledger did not move.
      expect(
        yield* built.getRows({ clientGroupId: ClientGroupId.make("group-x") }, rows, [
          RowId.make("out"),
        ])
      ).toEqual([]);
      expect(
        yield* built.lastMutationIds({ clientGroupId: ClientGroupId.make("group-x") })
      ).toEqual({});
      // Group y's own commits, one per run, did land.
      expect(
        Record.keys(yield* built.lastMutationIds({ clientGroupId: ClientGroupId.make("group-y") }))
      ).toHaveLength(16);
    })
  );

  it.effect("runs a handler once when no row it read changed before its commit", () =>
    Effect.gen(function* () {
      const runs = yield* Ref.make(0);
      const backend = yield* MemoryBackend.make({
        "test/count": (_raw, writer) =>
          Effect.gen(function* () {
            yield* Ref.update(runs, (count) => count + 1);
            const current = decodeTally(yield* writer.get(rows, RowId.make("counter")));
            yield* writer.put(rows, RowId.make("counter"), { count: (current?.count ?? 0) + 1 });
          }),
      });

      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("group-x") }, [
        countMutation("x-client"),
      ]);
      yield* backend.applyMutations({ clientGroupId: ClientGroupId.make("group-y") }, [
        countMutation("y-client"),
      ]);

      const [counter] = yield* backend.getRows(
        { clientGroupId: ClientGroupId.make("group-x") },
        rows,
        [RowId.make("counter")]
      );
      expect(counter?.value).toEqual({ count: 2 });
      expect(yield* Ref.get(runs)).toBe(2);
    })
  );
});
