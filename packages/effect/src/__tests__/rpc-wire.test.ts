/**
 * The sync RPCs over a real server: `NodeHttpServer` serving them over a
 * WebSocket and plain HTTP, NDJSON-framed, as an app's carriers do, with
 * clients from `RpcTransport.fromOrigin`. What only the serialized wire
 * shows: what a dying handler sends, how many poke subscriptions a client
 * holds, and what a client built before an error variant existed decodes.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { Rpc, RpcClient, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Authorization from "../Authorization.js";
import * as Defined from "../Defined.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import {
  ClientGroupId,
  MutationId,
  PushRequest,
  PushResponse,
  RowId,
  type Poke,
} from "../Protocol.js";
import * as RpcTransport from "../RpcTransport.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ServerHandler } from "../Transport.js";
import { TestFailure } from "./test-failure.js";

const Todo = Schema.Struct({ id: Schema.String, title: Schema.String });
const todoSet = Mutator.make("todo/set", Todo);
const secret = "secret: SELECT * FROM users WHERE password = 'x'";
const allTodos = Subset.make({ collection: "todos" });

/**
 * A room that refuses `schemaVersion` "v1", dies on any push from
 * `group-doomed`, and counts the poke subscriptions it holds.
 */
const room = (activePokes: Ref.Ref<number>) =>
  Layer.effect(ServerHandler)(
    Effect.map(Effect.service(ServerHandler), (handler) => ({
      ...handler,
      handlePush: (request: PushRequest, options?: Parameters<typeof handler.handlePush>[1]) =>
        request.clientGroupId === "group-doomed"
          ? Effect.die(new TestFailure({ message: secret }))
          : handler.handlePush(request, options),
      pokes: (group: ClientGroupId) =>
        Stream.unwrap(
          Effect.as(
            Ref.update(activePokes, (count) => count + 1),
            handler.pokes(group)
          )
        ).pipe(Stream.ensuring(Ref.update(activePokes, (count) => count - 1))),
    }))
  ).pipe(
    Layer.provide(SyncServer.layerWith({ acceptSchemaVersion: (version) => version !== "v1" })),
    Layer.provide(Cvr.layerMemoryStore),
    Layer.provide(InvalidationBus.layerInProcess),
    Layer.provide(
      MemoryBackend.layer(
        MemoryBackend.validatedHandlers([
          MemoryBackend.handler(todoSet, (args, writer) =>
            writer.put("todos", RowId.make(args.id), args)
          ),
        ])
      )
    ),
    Layer.provide(
      Layer.succeed(Authorization.AuthPolicy)(
        Authorization.policy(
          { todos: Authorization.allowAll },
          { collections: Authorization.filtersUnchecked }
        )
      )
    )
  );

const carrier = (
  protocol: Layer.Layer<
    RpcServer.Protocol,
    never,
    RpcSerialization.RpcSerialization | HttpRouter.HttpRouter
  >
) =>
  RpcServer.layer(RpcTransport.SyncRpcs, { disableFatalDefects: true }).pipe(
    Layer.provide(RpcTransport.layerHandlers),
    Layer.provide(RpcTransport.sameOrigin(protocol)),
    Layer.provide(RpcSerialization.layerNdjson)
  );

/** Serve the sync RPCs on an ephemeral port; answer the origin and the live poke count. */
const serve = Effect.fn("serve")(function* () {
  const activePokes = yield* Ref.make(0);
  const context = yield* Layer.build(
    HttpRouter.serve(
      Layer.mergeAll(
        carrier(RpcServer.layerProtocolWebsocket({ path: "/sync-ws" })),
        carrier(RpcServer.layerProtocolHttp({ path: "/sync" }))
      ),
      { disableListenLog: true, disableLogger: true }
    ).pipe(Layer.provide(room(activePokes)), Layer.provideMerge(NodeHttpServer.layerTest))
  );
  const { address } = yield* Effect.provideContext(Effect.service(HttpServer.HttpServer), context);
  if (Predicate.isTagged(address, "UnixPathAddress")) {
    return yield* Effect.die(new TestFailure({ message: "expected a TCP address" }));
  }

  return { origin: `http://127.0.0.1:${address.port}`, activePokes };
});

/** Polls `condition` in real time until it holds, dying after two seconds. */
const eventually = (condition: Effect.Effect<boolean>) =>
  condition.pipe(
    Effect.flatMap((done) =>
      done ? Effect.void : Effect.fail(new TestFailure({ message: "not yet" }))
    ),
    Effect.retry({ times: 200, schedule: Schedule.spaced("10 millis") }),
    Effect.orDie // a condition that never holds is the test's failure
  );

const pushTodo = (group: string, id: string, schemaVersion?: string): PushRequest => ({
  clientGroupId: ClientGroupId.make(group),
  mutations: [
    {
      clientId: `${group}-client`,
      mutationId: MutationId.make(1),
      mutator: "todo/set",
      args: { id, title: id },
      createdAt: 0,
    },
  ],
  ...Defined.fields({ schemaVersion }),
});

describe("the sync RPCs over a real server", () => {
  it.live("a fromOrigin client holds one poke subscription and sees each poke once", () =>
    Effect.gen(function* () {
      const { origin, activePokes } = yield* serve();
      const group = ClientGroupId.make("group-reader");
      const reader = yield* RpcTransport.fromOrigin({ origin, clientGroupId: group });
      yield* reader.pull({ clientGroupId: group, subscriptions: [allTodos] });
      const pokes = yield* Queue.unbounded<Poke>();
      yield* Stream.runForEach(reader.pokes, (poke) => Queue.offer(pokes, poke)).pipe(
        Effect.forkScoped
      );
      yield* eventually(Effect.map(Ref.get(activePokes), (count) => count === 1));

      const writer = yield* RpcTransport.fromOrigin({
        origin,
        clientGroupId: ClientGroupId.make("group-writer"),
      });
      yield* writer.push(pushTodo("group-writer", "1"));
      yield* Queue.take(pokes);
      yield* Effect.sleep("200 millis");
      expect(yield* Queue.size(pokes)).toBe(0);
      expect(yield* Ref.get(activePokes)).toBe(1);
    }).pipe(Effect.scoped)
  );

  it.live("a dying handler sends nothing of its defect and leaves the client's pokes up", () =>
    Effect.gen(function* () {
      const { origin, activePokes } = yield* serve();
      const group = ClientGroupId.make("group-doomed");
      const doomed = yield* RpcTransport.fromOrigin({ origin, clientGroupId: group });
      yield* doomed.pull({ clientGroupId: group, subscriptions: [allTodos] });
      const pokes = yield* Queue.unbounded<Poke>();
      yield* Stream.runForEach(doomed.pokes, (poke) => Queue.offer(pokes, poke)).pipe(
        Effect.forkScoped
      );
      yield* eventually(Effect.map(Ref.get(activePokes), (count) => count === 1));

      const failure = yield* Effect.flip(doomed.push(pushTodo("group-doomed", "1")));
      expect(failure._tag).toBe("TransportError");
      expect(failure.message).not.toContain("password");
      expect(String(failure.cause)).not.toContain("password");

      const writer = yield* RpcTransport.fromOrigin({
        origin,
        clientGroupId: ClientGroupId.make("group-writer"),
      });
      yield* writer.push(pushTodo("group-writer", "1"));
      yield* Queue.take(pokes);
    }).pipe(Effect.scoped)
  );

  it.live("another website's page reaches neither carrier", () =>
    Effect.gen(function* () {
      const { origin } = yield* serve();
      const foreign = "https://evil.example.com";
      const client = yield* Effect.provideContext(
        Effect.service(HttpClient.HttpClient),
        yield* Layer.build(FetchHttpClient.layer)
      );
      // An RPC call's own headers never stand in for the request's.
      const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        _tag: "Request",
        id: "1",
        tag: "pull",
        payload: {},
        headers: [["origin", origin]],
      });
      const post = (from: string) =>
        client
          .execute(
            HttpClientRequest.post(`${origin}/sync`).pipe(
              HttpClientRequest.setHeader("origin", from),
              HttpClientRequest.bodyText(`${body}\n`)
            )
          )
          .pipe(Effect.map(({ status }) => status));
      expect(yield* post(foreign)).toBe(403);
      expect(yield* post("null")).toBe(403);
      expect(yield* post(origin)).toBe(200);
      const upgrade = yield* client.execute(
        HttpClientRequest.get(`${origin}/sync-ws`).pipe(
          HttpClientRequest.setHeader("origin", foreign)
        )
      );
      expect(upgrade.status).toBe(403);
    }).pipe(Effect.scoped)
  );

  it.live("a schema-version rejection reaches a fromOrigin client as itself", () =>
    Effect.gen(function* () {
      const { origin } = yield* serve();
      const transport = yield* RpcTransport.fromOrigin({
        origin,
        clientGroupId: ClientGroupId.make("group-old"),
      });
      const failure = yield* Effect.flip(transport.push(pushTodo("group-old", "1", "v1")));
      expect(failure._tag).toBe("VersionNotSupportedError");
    }).pipe(Effect.scoped)
  );

  it.live("a client built before the version variant fails only that call, with a defect", () =>
    Effect.gen(function* () {
      const { origin } = yield* serve();
      // The push RPC as builds before the version variant declared it.
      const OldPush = RpcGroup.make(
        Rpc.make("push", {
          payload: PushRequest,
          success: PushResponse,
          error: RpcTransport.SyncRpcError,
        })
      );
      const protocol = yield* Layer.build(
        RpcClient.layerProtocolHttp({ url: `${origin}/sync` }).pipe(
          Layer.provide(RpcSerialization.layerNdjson),
          Layer.provide(FetchHttpClient.layer)
        )
      );
      const client = yield* RpcClient.make(OldPush).pipe(Effect.provideContext(protocol));
      const rejected = yield* Effect.exit(client.push(pushTodo("group-old", "1", "v1")));
      // The answer doesn't decode: a defect on this call alone, which this
      // build's `fromRpcClient` maps to a `TransportError`.
      expect(Exit.isFailure(rejected) && Cause.hasDies(rejected.cause)).toBe(true);
      const accepted = yield* client.push(pushTodo("group-old", "1", "v2"));
      expect(accepted.lastMutationIds).toBeDefined();
    }).pipe(Effect.scoped)
  );
});
