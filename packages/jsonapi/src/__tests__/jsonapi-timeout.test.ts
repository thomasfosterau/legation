/**
 * JsonApiBackend bounds each request with `requestTimeout`: a server that accepts the request and
 * never answers fails the read or write as a `BackendError` once the bound passes on the
 * `TestClock`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";
import { BackendError, Collection } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import * as JsonApiBackend from "../JsonApiBackend.js";
import * as JsonApiSync from "../JsonApiSync.js";

const idParam = { params: Schema.Struct({ id: Schema.String }) };
const api = HttpApi.make("app").add(
  HttpApiGroup.make("todos")
    .add(HttpApiEndpoint.get("getOne", "/todos/:id", { ...idParam, success: Schema.Unknown }))
    .add(
      HttpApiEndpoint.post("create", "/todos", { payload: Schema.Unknown, success: Schema.Unknown })
    )
);
const inspected = JsonApiSync.inspect(api);

/** A server that takes every request and never answers. */
const hungServer = HttpClient.make(() => Effect.never);

const backendWith = (config: Partial<JsonApiBackend.JsonApiBackendConfig>) =>
  JsonApiBackend.make({
    authorizeWrite: JsonApiBackend.upstreamAuthorizes,
    baseUrl: "http://api.test",
    resources: inspected.resources,
    mutators: inspected.registry.mutators,
    operations: inspected.operations,
    ...config,
  }).pipe(Effect.provideService(HttpClient.HttpClient, hungServer));

const context = { clientGroupId: Protocol.ClientGroupId.make("group-1") };
const settle = Effect.repeat(Effect.yieldNow, { times: 20 });

describe("JsonApiBackend request timeout", () => {
  it.effect("a hung read fails as a BackendError after the default 30 seconds", () =>
    Effect.gen(function* () {
      const backend = yield* backendWith({});
      const fiber = yield* backend
        .getRows(context, "todos", [Collection.RowId.make("1")])
        .pipe(Effect.flip, Effect.forkChild);
      yield* settle;
      yield* TestClock.adjust("29 seconds");
      yield* settle;
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(fiber);
      expect(error).toBeInstanceOf(BackendError);
      expect(error.message).toBe("Failed to fetch todos/1: timed out after 30s");
    })
  );

  it.effect("a hung write fails the push as a BackendError after the configured bound", () =>
    Effect.gen(function* () {
      const backend = yield* backendWith({ requestTimeout: "5 seconds" });
      const create = {
        clientId: "client-1",
        mutationId: Protocol.MutationId.make(1),
        mutator: "todos/create",
        args: { type: "todos", id: "1", attributes: { title: "x" } },
        createdAt: 0,
      };
      const fiber = yield* backend
        .applyMutations(context, [create])
        .pipe(Effect.flip, Effect.forkChild);
      yield* settle;
      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error).toBeInstanceOf(BackendError);
      expect(error.message).toBe("JSON:API write failed: timed out after 5s");
    })
  );
});
