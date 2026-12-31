/**
 * A server's refusal (`SyncRejectedError`) is not carrier trouble: SyncServer
 * classes each failure by `reason`, the RPC carrier delivers it as itself with
 * a fixed message unless told to expose the server's, the engine retries only
 * `Unavailable` and surfaces the rest at once, and `withFallback` never changes
 * carriers over one.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { RpcTest } from "effect/rpc";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import { ClientStore } from "../ClientStore.js";
import * as ClientStoreModule from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import { BackendError, SyncRejectedError, TransportError } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, MutationId } from "../Protocol.js";
import * as RpcTransport from "../RpcTransport.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import * as Transport from "../Transport.js";
import { ClientTransport } from "../Transport.js";

const mutators = Mutator.registry([]);
const allTodos = Subset.make({ collection: "todos" });
const secrets = Subset.make({ collection: "secrets" });
const group = ClientGroupId.make("group-refused");

/** A statement a failing backend names, which must never reach a client. */
const statement = "query failed: SELECT password FROM users";

const failed = () => Effect.fail(new BackendError({ message: statement }));

/** A memory backend whose evaluation fails as a SQL executor's would, when `failing`. */
const backendLayer = (failing: boolean) =>
  Layer.effect(Backend)(
    Effect.map(MemoryBackend.make({}), (backend): Backend =>
      failing
        ? { ...backend, evaluate: failed, evaluateMany: failed, evaluateCounted: failed }
        : backend
    )
  );

/** A sync server over `todos` (allowed) and nothing else: `secrets` is denied by default. */
const serverLayer = (failing: boolean) =>
  SyncServer.layer.pipe(
    Layer.provide(Cvr.layerMemoryStore),
    Layer.provide(InvalidationBus.layerInProcess),
    Layer.provide(backendLayer(failing)),
    Layer.provide(
      Layer.succeed(Authorization.AuthPolicy)(
        Authorization.policy(
          { todos: Authorization.allowAll },
          { collections: Authorization.filtersUnchecked }
        )
      )
    )
  );

const makeRpcEngine = Effect.fn("makeRpcEngine")(function* () {
  const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs);
  const transport = RpcTransport.fromRpcClient(client, { clientGroupId: group });
  return yield* ClientEngineModule.make({ clientId: "c", clientGroupId: group, mutators }).pipe(
    Effect.provideService(ClientStore, yield* ClientStoreModule.makeMemory),
    Effect.provideService(ClientTransport, transport)
  );
});

const refusalOf = Schema.decodeUnknownSync(
  Schema.TaggedStruct("SyncRejectedError", { reason: Schema.String })
);

describe("SyncServer's refusals", () => {
  layer(serverLayer(false))((scoped) => {
    scoped.effect("a denied subscription is Forbidden, with the policy's message in process", () =>
      Effect.gen(function* () {
        const handler = yield* Transport.ServerHandler;
        const failure = yield* Effect.flip(
          handler.handlePull({ clientGroupId: group, subscriptions: [secrets] })
        );
        expect(refusalOf(failure).reason).toBe("Forbidden");
        expect(failure.message).toContain("secrets");
      })
    );

    scoped.effect("a push for an unknown mutator is Invalid, so the client does not retry it", () =>
      Effect.gen(function* () {
        const handler = yield* Transport.ServerHandler;
        const failure = yield* Effect.flip(
          handler.handlePush({
            clientGroupId: group,
            mutations: [
              {
                clientId: "c",
                mutationId: MutationId.make(1),
                mutator: "todo/unregistered",
                args: {},
                createdAt: 0,
              },
            ],
          })
        );
        expect(refusalOf(failure).reason).toBe("Invalid");
      })
    );
  });

  layer(serverLayer(true))((scoped) => {
    scoped.effect("a backend failure is Unavailable, carrying the backend's error as cause", () =>
      Effect.gen(function* () {
        const handler = yield* Transport.ServerHandler;
        const failure = yield* Effect.flip(
          handler.handleRead({ clientGroupId: group, subsets: [allTodos] })
        );
        expect(refusalOf(failure).reason).toBe("Unavailable");
        expect(failure).toMatchObject({ cause: { _tag: "BackendError", message: statement } });
      })
    );
  });
});

describe("the RPC carrier", () => {
  layer(
    RpcTransport.layerHandlers.pipe(
      Layer.provide([serverLayer(true), RpcTransport.originUnchecked])
    )
  )((scoped) => {
    scoped.effect("delivers a refusal as itself, with the fixed message for its reason", () =>
      Effect.gen(function* () {
        const engine = yield* makeRpcEngine();
        yield* engine.subscribe(allTodos);
        const failure = yield* Effect.flip(engine.pull);
        expect(failure).toBeInstanceOf(SyncRejectedError);
        expect(refusalOf(failure).reason).toBe("Unavailable");
        expect(failure.message).toBe("the sync server could not reach its backend");
        expect(failure).not.toHaveProperty("cause");
      })
    );
  });

  layer(
    RpcTransport.layerHandlersWith({ exposeErrorMessages: true }).pipe(
      Layer.provide([serverLayer(true), RpcTransport.originUnchecked])
    )
  )((scoped) => {
    scoped.effect("sends the server's own message when exposeErrorMessages is set", () =>
      Effect.gen(function* () {
        const engine = yield* makeRpcEngine();
        yield* engine.subscribe(allTodos);
        const failure = yield* Effect.flip(engine.pull);
        expect(refusalOf(failure).reason).toBe("Unavailable");
        expect(failure.message).toBe(statement);
      })
    );
  });
});

/** A transport whose pull counts its calls and fails with `error`. */
const refusing = (error: TransportError | SyncRejectedError) =>
  Effect.map(Ref.make(0), (calls) => ({
    calls,
    transport: {
      ...Transport.offline,
      push: () => Effect.succeed({ lastMutationIds: {} }),
      pull: () => Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(Effect.fail(error))),
      status: Effect.succeed("connected" as const),
      statusChanges: Stream.succeed("connected" as const),
    } satisfies Transport.ClientTransport,
  }));

const fast = Schedule.max([Schedule.spaced(Duration.millis(10)), Schedule.recurs(3)]);

/** Run the sync loop over a transport whose pull fails with `error`: its pull calls, and the first failure surfaced. */
const firstFailure = Effect.fn("firstFailure")(function* (
  error: TransportError | SyncRejectedError
) {
  const { calls, transport } = yield* refusing(error);
  const engine = yield* ClientEngineModule.make({
    clientId: "c",
    clientGroupId: group,
    mutators,
    retry: { pull: fast },
  }).pipe(
    Effect.provideService(ClientStore, yield* ClientStoreModule.makeMemory),
    Effect.provideService(ClientTransport, transport)
  );
  yield* engine.subscribe(allTodos);
  const failure = yield* Effect.forkChild(Stream.runHead(engine.syncFailures));
  yield* engine.runSync;
  yield* TestClock.adjust(Duration.millis(200));
  const surfaced = yield* Fiber.join(failure);

  return {
    calls: yield* Ref.get(calls),
    surfaced: Option.map(surfaced, (syncFailure) => syncFailure.error),
  };
});

describe("the sync loop", () => {
  it.effect("surfaces a Forbidden refusal at once, without retrying it", () =>
    Effect.gen(function* () {
      const refusal = new SyncRejectedError({ reason: "Forbidden", message: "denied" });
      const { calls, surfaced } = yield* firstFailure(refusal);
      expect(calls).toBe(1);
      expect(surfaced).toEqual(Option.some(refusal));
    })
  );

  it.effect("retries an Unavailable refusal as it retries carrier trouble", () =>
    Effect.gen(function* () {
      const refusal = new SyncRejectedError({ reason: "Unavailable", message: "down" });
      const { calls, surfaced } = yield* firstFailure(refusal);
      expect(calls).toBe(4);
      expect(surfaced).toEqual(Option.some(refusal));
    })
  );
});

describe("withFallback", () => {
  it.effect(
    "returns a refusal from the primary without sidelining it or calling the fallback",
    () =>
      Effect.gen(function* () {
        const refusal = new SyncRejectedError({ reason: "Invalid", message: "bad filter" });
        const primary = yield* refusing(refusal);
        const fallback = yield* refusing(new TransportError({ message: "fallback reached" }));
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport);
        const request = { clientGroupId: group, subscriptions: [] };
        expect(yield* Effect.flip(combined.pull(request))).toBe(refusal);
        expect(yield* Effect.flip(combined.pull(request))).toBe(refusal);
        expect([yield* Ref.get(primary.calls), yield* Ref.get(fallback.calls)]).toEqual([2, 0]);
      })
  );
});
