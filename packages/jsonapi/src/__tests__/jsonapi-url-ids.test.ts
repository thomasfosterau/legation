/**
 * JsonApiBackend fills a route's id parameter with one percent-encoded path
 * segment: an id that is empty or a dot segment (`.` / `..`), which URL
 * parsing would resolve to another path, never reaches the upstream server.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { BackendError, Collection } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import * as JsonApiBackend from "../JsonApiBackend.js";
import * as JsonApiSync from "../JsonApiSync.js";

const idParam = { params: Schema.Struct({ id: Schema.String }) };
const api = HttpApi.make("app").add(
  HttpApiGroup.make("todos")
    .add(HttpApiEndpoint.get("getOne", "/todos/:id", { ...idParam, success: Schema.Unknown }))
    .add(
      HttpApiEndpoint.patch("update", "/todos/:id", {
        ...idParam,
        payload: Schema.Unknown,
        success: Schema.Unknown,
      })
    )
);
const inspected = JsonApiSync.inspect(api);

const context = { clientGroupId: Protocol.ClientGroupId.make("group-1") };

/** A backend over a server that records each request's URL and answers 404. */
const recordingBackend = Effect.fnUntraced(function* () {
  const urls = yield* Ref.make<ReadonlyArray<string>>([]);
  const client = HttpClient.make((request) =>
    Ref.update(urls, (all) => [...all, request.url]).pipe(
      Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })))
    )
  );
  const backend = yield* JsonApiBackend.make({
    authorizeWrite: JsonApiBackend.upstreamAuthorizes,
    baseUrl: "http://api.test/v1",
    resources: inspected.resources,
    mutators: inspected.registry.mutators,
    operations: inspected.operations,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));

  return { backend, urls };
});

const update = (id: string) => ({
  clientId: "client-1",
  mutationId: Protocol.MutationId.make(1),
  mutator: "todos/update",
  args: { type: "todos", id, attributes: { title: "x" } },
  createdAt: 0,
});

describe("JsonApiBackend row ids in URLs", () => {
  it.effect("getRows treats a dot-segment or empty id as absent and sends nothing for it", () =>
    Effect.gen(function* () {
      const { backend, urls } = yield* recordingBackend();
      const rows = yield* backend.getRows(
        context,
        "todos",
        ["..", ".", "", "a/b"].map((id) => Collection.RowId.make(id))
      );
      expect(rows).toEqual([]);
      // Only the id that is a path segment once encoded is requested.
      expect(yield* Ref.get(urls)).toEqual(["http://api.test/v1/todos/a%2Fb"]);
    })
  );

  it.effect.each(["..", ".", ""])("a write to row %j fails the push before any request", (id) =>
    Effect.gen(function* () {
      const { backend, urls } = yield* recordingBackend();
      const error = yield* Effect.flip(backend.applyMutations(context, [update(id)]));
      expect(error).toBeInstanceOf(BackendError);
      expect(error.message).toContain("cannot name a resource in a URL");
      expect(yield* Ref.get(urls)).toEqual([]);
    })
  );
});
