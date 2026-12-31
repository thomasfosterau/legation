/**
 * RPC transport tests: the engine syncing over the default RPC seam — the
 * full RpcClient/RpcServer machinery via RpcTest (typed routing, streaming
 * pokes, error mapping), with the byte-level carrier skipped.
 */
import { expect, layer, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Defined from "../Defined.js";
import { TestFailure } from "./test-failure.js";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { RpcClient, RpcTest } from "effect/rpc";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as SyncServer from "../SyncServer.js";
import { SyncRejectedError, TransportError } from "../Errors.js";
import * as Authorization from "../Authorization.js";
import * as Client from "../Client.js";
import * as ClientEngineModule from "../ClientEngine.js";
import { ClientStore } from "../ClientStore.js";
import * as ClientStoreModule from "../ClientStore.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Node from "../Node.js";
import * as RpcTransport from "../RpcTransport.js";
import * as Subset from "../Subset.js";
import * as SyncRoom from "../SyncRoom.js";
import * as Transport from "../Transport.js";
import { ClientTransport, ServerHandler } from "../Transport.js";
import { titleOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  isDone: Schema.Boolean,
});
type Todo = typeof Todo.Type;

const todoSet = Mutator.make("todo/set", Todo);

const mutators = Mutator.registry([
  {
    mutator: todoSet,
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);

const backendLayer = MemoryBackend.layer(
  MemoryBackend.validatedHandlers([
    MemoryBackend.handler(todoSet, (args, writer) =>
      writer.put("todos", RowId.make(args.id), args)
    ),
  ])
);
const authLayer = Layer.succeed(Authorization.AuthPolicy)(
  Authorization.policy(
    { todos: Authorization.allowAll },
    { collections: Authorization.filtersUnchecked }
  )
);

/** One sync room, its ServerHandler, fresh per provided layer. */
const roomLayer = SyncRoom.layer.pipe(Layer.provide(backendLayer), Layer.provide(authLayer));

/** One sync room behind the RPC handlers, fresh per provided layer. */
const serverLayer = RpcTransport.layerHandlers.pipe(
  Layer.provide([roomLayer, RpcTransport.originUnchecked])
);

/** A secret a dying handler carries, which must never reach a client. */
const secret = "secret: SELECT * FROM users WHERE password = 'x'";

/** The room, except that a push from the `group-doomed` client group dies. */
const dyingPushLayer = RpcTransport.layerHandlers.pipe(
  Layer.provide(RpcTransport.originUnchecked),
  Layer.provide(
    Layer.effect(ServerHandler)(
      Effect.map(Effect.service(ServerHandler), (handler) => ({
        ...handler,
        handlePush: (request, options) =>
          request.clientGroupId === "group-doomed"
            ? Effect.die(new TestFailure({ message: secret }))
            : handler.handlePush(request, options),
      }))
    ).pipe(Layer.provide(roomLayer))
  )
);

/** A room that refuses every `schemaVersion` but `v2`. */
const versionedServerLayer = RpcTransport.layerHandlers.pipe(
  Layer.provide(RpcTransport.originUnchecked),
  Layer.provide(
    SyncServer.layerWith({ acceptSchemaVersion: (version) => version === "v2" }).pipe(
      Layer.provide(Cvr.layerMemoryStore),
      Layer.provide(InvalidationBus.layerInProcess),
      Layer.provide(backendLayer),
      Layer.provide(authLayer)
    )
  )
);

const makeEngine = (name: string, schemaVersion?: string) =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs);
    const transport = RpcTransport.fromRpcClient(client, {
      clientGroupId: ClientGroupId.make(`group-${name}`),
    });
    const store = yield* ClientStoreModule.makeMemory;
    const engine = yield* ClientEngineModule.make({
      clientId: `client-${name}`,
      clientGroupId: ClientGroupId.make(`group-${name}`),
      mutators,
      ...Defined.fields({ schemaVersion }),
    }).pipe(
      Effect.provideService(ClientStore, store),
      Effect.provideService(ClientTransport, transport)
    );

    return { engine, store, transport };
  });

const allTodos = Subset.make({ collection: "todos" });

/**
 * Answer the RPC HTTP carrier's requests with `fetch` for the scope. A `FetchHttpClient.Fetch`
 * provided around a test does not reach the protocol's request fiber, and the reference's default
 * keeps the first global fetch it reads, so the global is swapped for one that calls whichever
 * fetch the running test set.
 */
let currentFetch: typeof globalThis.fetch = globalThis.fetch;
const delegatingFetch: typeof globalThis.fetch = (input, init) => currentFetch(input, init);
const useFetch = (fetch: typeof globalThis.fetch) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = { global: globalThis.fetch, current: currentFetch };
      globalThis.fetch = delegatingFetch;
      currentFetch = fetch;
      return original;
    }),
    (original) =>
      Effect.sync(() => {
        globalThis.fetch = original.global;
        currentFetch = original.current;
      })
  );

describe("RpcTransport", () => {
  layer(serverLayer)((scoped) => {
    scoped.effect("syncs end to end over the RPC machinery", () =>
      Effect.gen(function* () {
        const { engine, store } = yield* makeEngine("a");
        yield* engine.subscribe(allTodos);

        yield* engine.mutate("todo/set", { id: "1", title: "over rpc", isDone: false });
        yield* engine.push;
        yield* engine.pull;

        expect(yield* store.pendingMutations).toEqual([]);
        const confirmed = yield* store.listRows("todos");
        expect(confirmed.map((row) => titleOf(row.value))).toEqual(["over rpc"]);
      })
    );
  });

  layer(serverLayer)((scoped) => {
    scoped.effect("streams pokes to subscribed client groups after a push", () =>
      Effect.gen(function* () {
        const firstEngine = yield* makeEngine("a");
        const secondEngine = yield* makeEngine("b");
        yield* secondEngine.engine.subscribe(allTodos);
        // Registering the subscription server-side happens on pull.
        yield* secondEngine.engine.pull;

        const firstPoke = yield* Stream.runHead(Stream.take(secondEngine.transport.pokes, 1)).pipe(
          Effect.forkChild
        );
        yield* firstEngine.engine.mutate("todo/set", { id: "1", title: "poke me", isDone: false });
        yield* firstEngine.engine.push;

        expect((yield* Fiber.join(firstPoke))._tag).toBe("Some");
        yield* secondEngine.engine.pull;
        const seen = yield* secondEngine.engine.query(allTodos);
        expect(seen.map((row) => titleOf(row.value))).toEqual(["poke me"]);
      })
    );
  });

  layer(serverLayer)((scoped) => {
    scoped.effect("delivers a server refusal as itself, with its reason and a fixed message", () =>
      Effect.gen(function* () {
        const { engine } = yield* makeEngine("a");
        yield* engine.subscribe(Subset.make({ collection: "secrets" }));
        const failure = yield* Effect.flip(engine.pull);
        expect(failure).toBeInstanceOf(SyncRejectedError);
        expect(failure).toMatchObject({ reason: "Forbidden" });
        expect(failure.message).toBe("the sync server denied the request");
        expect(failure.message).not.toContain("secrets");
      })
    );
  });

  layer(serverLayer)((scoped) => {
    scoped.effect("sends a transport's own headers with every call, read as each is made", () =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<string>>([]);
        const resolver: Authorization.IdentityResolver = {
          resolve: ({ credentials }) =>
            Ref.update(seen, (all) => [
              ...all,
              Option.getOrElse(credentials.header("Authorization"), () => "none"),
            ]),
        };
        const served = yield* Layer.build(
          Layer.fresh(
            serverLayer.pipe(Layer.provide(Layer.succeed(Authorization.IdentityResolver)(resolver)))
          )
        );
        const token = yield* Ref.make("first");
        const clientGroupId = ClientGroupId.make("group-a");
        yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs);
          const inner = RpcTransport.fromRpcClient(client, { clientGroupId });
          // The server asks who listens only where it streams patches, so look at what was sent.
          const pokes = Stream.unwrap(
            Effect.flatMap(RpcClient.CurrentHeaders, ({ authorization = "none" }) =>
              Effect.as(
                Ref.update(seen, (all) => [...all, authorization]),
                Stream.empty
              )
            )
          );
          const transport = RpcTransport.withHeaders(
            Effect.map(Ref.get(token), (authorization) => ({ authorization }))
          )({ ...inner, pokes });
          yield* transport.push({ clientGroupId, mutations: [] });
          yield* Ref.set(token, "second");
          yield* transport.pull({ clientGroupId, subscriptions: [allTodos] });
          yield* Stream.runDrain(transport.pokes);
        }).pipe(Effect.provideContext(served));
        expect(yield* Ref.get(seen)).toEqual(["first", "second", "second"]);
      })
    );
  });

  layer(serverLayer)((scoped) => {
    scoped.effect("presents each call's headers to the IdentityResolver as its credentials", () =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<Option.Option<string>>>([]);
        const resolver: Authorization.IdentityResolver = {
          resolve: ({ credentials }) =>
            Ref.update(seen, (all) => [...all, credentials.header("Authorization")]),
        };
        // `Layer.fresh`: the suite's memo map already holds `serverLayer`; this test needs its own copy
        // wired to its resolver.
        const served = yield* Layer.build(
          Layer.fresh(
            serverLayer.pipe(Layer.provide(Layer.succeed(Authorization.IdentityResolver)(resolver)))
          )
        );
        yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs);
          const withKey = RpcClient.withHeaders({ authorization: "Bearer api-key-1" });
          yield* client
            .push({ clientGroupId: ClientGroupId.make("group-a"), mutations: [] })
            .pipe(withKey, Effect.orDie);
          yield* client
            .pull({ clientGroupId: ClientGroupId.make("group-a"), subscriptions: [allTodos] })
            .pipe(withKey, Effect.orDie);
          yield* client
            .read({ clientGroupId: ClientGroupId.make("group-a"), subsets: [allTodos] })
            .pipe(Effect.orDie);
        }).pipe(Effect.provideContext(served));
        expect(yield* Ref.get(seen)).toEqual([
          Option.some("Bearer api-key-1"),
          Option.some("Bearer api-key-1"),
          Option.none(),
        ]);
      })
    );
  });

  layer(serverLayer)((scoped) => {
    scoped.effect("an uncovered Client.query falls through over withFallback's RPC leg", () =>
      Effect.gen(function* () {
        const writer = yield* makeEngine("writer");
        yield* writer.engine.mutate("todo/set", {
          id: "1",
          title: "on the server",
          isDone: false,
        });
        yield* writer.engine.push;

        // A primary that is down (every call a TransportError) over the RPC carrier.
        const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs);
        const transport = yield* Transport.withFallback(
          Transport.offline,
          RpcTransport.fromRpcClient(client, { clientGroupId: ClientGroupId.make("group-reader") })
        );
        const { client: reader } = yield* Client.make({
          nodes: Node.registry([Node.make("todos", { attributes: Todo.fields })]),
          mutations: mutators,
          transport,
          sync: false,
        });

        // Nothing is subscribed, so nothing is in the replica: the server answers.
        const rows = yield* reader.query({ collection: "todos" });
        expect(rows.map((row) => row.value)).toEqual([
          { id: "1", title: "on the server", isDone: false },
        ]);
      })
    );

    scoped.effect("fromOrigin builds the WebSocket transport with an HTTP fallback", () =>
      Effect.gen(function* () {
        // Nothing listens on the discard port: the build succeeds and the status is
        // not yet "disconnected", since no call has failed.
        const transport = yield* RpcTransport.fromOrigin({
          origin: "http://127.0.0.1:9",
          clientGroupId: ClientGroupId.make("group-origin"),
          httpPath: "/rpc",
          wsPath: "/rpc-ws",
          fallback: { restoreAfter: "1 second", primaryTimeout: "1 second" },
        });
        expect(["connecting", "connected"]).toContain(yield* transport.status);
        // Both carriers are RPC clients with `read`, so the fallthrough tier survives.
        expect(transport.read).toBeDefined();
      }).pipe(Effect.scoped)
    );

    scoped.effect("fromOrigin's HTTP fallback sends no trace headers", () =>
      Effect.gen(function* () {
        const sent: Array<ReadonlyArray<string>> = [];
        const fetch: typeof globalThis.fetch = (_input, init) => {
          sent.push([...new Headers(init?.headers).keys()]);
          return Promise.resolve(new Response(null, { status: 503 }));
        };
        yield* useFetch(fetch);
        const transport = yield* RpcTransport.fromOrigin({
          origin: "http://127.0.0.1:9",
          clientGroupId: ClientGroupId.make("group-origin"),
          fallback: { restoreAfter: "1 second", primaryTimeout: "1 second" },
        });
        // Nothing listens on the discard port, so the pull falls to the HTTP carrier.
        yield* Effect.exit(
          transport.pull({ clientGroupId: ClientGroupId.make("group-origin"), subscriptions: [] })
        );
        expect(sent.length).toBeGreaterThan(0);
        expect(sent.flat()).not.toContain("b3");
        expect(sent.flat()).not.toContain("traceparent");
      }).pipe(Effect.scoped)
    );

    scoped.effect("fromOrigin's HTTP carrier fails a call the server never answers", () =>
      Effect.gen(function* () {
        const called = yield* Deferred.make<void>();
        // Hangs until the transport aborts the request.
        const hung: typeof globalThis.fetch = (_input, init) => {
          Deferred.doneUnsafe(called, Exit.void);
          return new Promise((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
          );
        };
        yield* useFetch(hung);
        const transport = yield* RpcTransport.fromOrigin({
          origin: "http://127.0.0.1:9",
          clientGroupId: ClientGroupId.make("group-origin"),
          fallback: { restoreAfter: "1 minute", primaryTimeout: "1 second" },
          requestTimeout: "5 seconds",
        });
        const fiber = yield* transport
          .pull({ clientGroupId: ClientGroupId.make("group-origin"), subscriptions: [] })
          .pipe(Effect.flip, Effect.forkChild);
        // Nothing answers the WebSocket: step the clock past its budget, in real-time
        // ticks so the steps also land after the call has started, until the pull
        // falls to HTTP.
        yield* Effect.raceFirst(
          Deferred.await(called),
          Effect.forever(
            Effect.andThen(
              TestClock.adjust("1 second"),
              TestClock.withLive(Effect.sleep("10 millis"))
            )
          )
        );
        yield* TestClock.adjust("5 seconds");
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(TransportError);
        expect(failure.message).toBe("the sync HTTP pull timed out after 5s");
      }).pipe(Effect.scoped)
    );
  });
  layer(dyingPushLayer)((scoped) => {
    scoped.effect(
      "a dying handler fails only its call, as a TransportError without the server's message",
      () =>
        Effect.gen(function* () {
          const doomed = yield* makeEngine("doomed");
          const writer = yield* makeEngine("writer");
          yield* doomed.engine.subscribe(allTodos);
          yield* doomed.engine.pull;

          // The doomed client's poke stream is open on the same RPC client as its push.
          const pokes = yield* Queue.unbounded<unknown>();
          yield* Stream.runForEach(doomed.transport.pokes, (poke) => Queue.offer(pokes, poke)).pipe(
            Effect.forkChild
          );
          yield* writer.engine.mutate("todo/set", { id: "1", title: "before", isDone: false });
          yield* writer.engine.push;
          yield* Queue.take(pokes);

          const failure = yield* Effect.flip(
            doomed.transport.push({
              clientGroupId: ClientGroupId.make("group-doomed"),
              mutations: [],
            })
          );
          expect(failure._tag).toBe("TransportError");
          expect(failure.message).not.toContain("secret");

          // A later write still pokes it, and its own pulls still work.
          yield* writer.engine.mutate("todo/set", { id: "1", title: "after", isDone: false });
          yield* writer.engine.push;
          yield* Queue.take(pokes);
          yield* doomed.engine.pull;
          const seen = yield* doomed.engine.query(allTodos);
          expect(seen.map((row) => titleOf(row.value))).toEqual(["after"]);
        })
    );
  });

  layer(
    RpcTransport.SyncRpcs.toLayer(
      Effect.succeed(
        RpcTransport.SyncRpcs.of({
          push: () => Effect.die(new TestFailure({ message: secret })),
          pull: () => Effect.die(new TestFailure({ message: secret })),
          read: () => Effect.die(new TestFailure({ message: secret })),
          pokes: () => Stream.die(new TestFailure({ message: secret })),
        })
      )
    )
  )((scoped) => {
    scoped.effect("the client maps a defect that still crosses the wire to TransportError", () =>
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs);
        const transport = RpcTransport.fromRpcClient(client, {
          clientGroupId: ClientGroupId.make("group-a"),
        });
        const push = yield* Effect.flip(
          transport.push({ clientGroupId: ClientGroupId.make("group-a"), mutations: [] })
        );
        expect(push._tag).toBe("TransportError");
        const pokes = yield* Effect.flip(Stream.runDrain(transport.pokes));
        expect(pokes._tag).toBe("TransportError");
      })
    );
  });

  layer(versionedServerLayer)((scoped) => {
    scoped.effect(
      "a schema-version rejection crosses as itself: onUpdateNeeded fires and nothing falls back",
      () =>
        Effect.gen(function* () {
          const updates = yield* Ref.make(0);
          const fallbackCalls = yield* Ref.make(0);
          const fallbackCall = Ref.update(fallbackCalls, (count) => count + 1).pipe(
            Effect.andThen(Effect.fail(new TransportError({ message: "fallback reached" })))
          );
          const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs);
          const transport = yield* Transport.withFallback(
            RpcTransport.fromRpcClient(client, { clientGroupId: ClientGroupId.make("group-old") }),
            { ...Transport.offline, push: () => fallbackCall, pull: () => fallbackCall }
          );
          const store = yield* ClientStoreModule.makeMemory;
          const engine = yield* ClientEngineModule.make({
            clientId: "client-old",
            clientGroupId: ClientGroupId.make("group-old"),
            mutators,
            schemaVersion: "v1",
            onUpdateNeeded: () => Ref.update(updates, (count) => count + 1),
          }).pipe(
            Effect.provideService(ClientStore, store),
            Effect.provideService(ClientTransport, transport)
          );
          const updateNeeded = yield* Stream.runHead(
            Stream.filter(engine.engineEvents, (event) => Predicate.isTagged(event, "UpdateNeeded"))
          ).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* engine.subscribe(allTodos);

          const pull = yield* Effect.flip(engine.pull);
          expect(pull._tag).toBe("VersionNotSupportedError");
          yield* engine.mutate("todo/set", { id: "1", title: "kept", isDone: false });
          const push = yield* Effect.flip(engine.push);
          expect(push._tag).toBe("VersionNotSupportedError");

          expect(yield* Ref.get(updates)).toBe(1);
          expect((yield* Fiber.join(updateNeeded))._tag).toBe("Some");
          expect(yield* Ref.get(fallbackCalls)).toBe(0);
          expect(yield* store.pendingMutations).toHaveLength(1);
        })
    );
  });
});
