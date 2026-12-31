/**
 * Tab-side backend outcomes: `Mirror.mutateWithAck` resolves with the
 * mutation's authoritative outcome (applied or permanently rejected), forwarded
 * from the host over the mirror. Wiring mirrors `tab-mirror.test.ts`; the
 * rejecting backend mirrors the engine's `poison-mutations.test.ts`.
 */
import {
  Authorization,
  Backend,
  ClientStore,
  MemoryBackend,
  MutationRejected,
  Mutation,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  EngineHost,
  InvalidationBus,
  MirrorChannel,
  SyncServer,
  Mirror,
  Protocol,
} from "@thomasfosterau/legation/internal";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { TestFailure } from "./test-failure.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const mutators = Mutation.registry([
  {
    mutator: Mutation.make("todo/set", Schema.Unknown),
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
  {
    mutator: Mutation.make("todo/forbidden", Schema.Unknown),
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
]);

const backendHandlers = {
  "todo/set": (args, writer) =>
    Effect.asVoid(writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args)),
  "todo/forbidden": (args, writer) =>
    writer
      .put("todos", Protocol.RowId.make(decodeIdentified(args).id), args)
      .pipe(Effect.andThen(Effect.fail(new MutationRejected({ reason: "permission revoked" })))),
} satisfies Record<string, MemoryBackend.BackendHandler>;

/** Real timers, independent of the test clock. */
const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

const eventually = <A, E>(read: Effect.Effect<A, E>, until: (value: A) => boolean) => {
  const attempt = (count: number): Effect.Effect<A, E> =>
    count === 200
      ? Effect.die(new TestFailure({ message: "eventually: condition never held" }))
      : Effect.filterOrElse(read, until, () => Effect.andThen(sleepReal(5), attempt(count + 1)));
  return attempt(0);
};

const makeEngine = Effect.fn("makeEngine")(function* () {
  const backend = yield* MemoryBackend.make(backendHandlers);
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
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
  const store = yield* ClientStore.makeMemory;
  const transport = yield* Transport.makeInMemory(handler, Protocol.ClientGroupId.make("group-a"));
  const engine = yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: Protocol.ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );

  return { engine, store };
});

describe("Mirror.mutateWithAck", () => {
  it.effect("resolves applied once the host forwards the backend outcome", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* makeEngine();
      const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
      yield* EngineHost.run({ channel: host, engine });
      const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });

      // The call blocks on the backend outcome, so run it on a fibre and drive
      // the push once the host has journaled it.
      const outcome = yield* Effect.forkChild(
        mirror.mutateWithAck("todo/set", { id: "1", title: "kept", done: false })
      );
      yield* eventually(store.pendingMutations, (pending) => pending.length === 1);
      yield* engine.push;

      expect(yield* Fiber.join(outcome)).toEqual({ _tag: "applied" });
    })
  );

  it.effect("resolves rejected with the backend reason", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* makeEngine();
      const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
      yield* EngineHost.run({ channel: host, engine });
      const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });

      const outcome = yield* Effect.forkChild(
        mirror.mutateWithAck("todo/forbidden", { id: "x", title: "doomed", done: false })
      );
      yield* eventually(store.pendingMutations, (pending) => pending.length === 1);
      yield* engine.push;

      expect(yield* Fiber.join(outcome)).toEqual({
        _tag: "rejected",
        reason: "permission revoked",
      });
    })
  );
});
