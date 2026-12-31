/**
 * CollectionLoader tests: mapping JSON:API resources/documents into
 * collection rows, and loading them over a mocked HttpClient.
 */
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import { assert, describe, expect, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Filter } from "@thomasfosterau/effect-jsonapi";
import * as CollectionLoader from "../CollectionLoader.js";
import * as Schema from "effect/Schema";

const decodeTitled = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }));

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonText);

describe("resourceToRow", () => {
  it("maps attributes and relationship linkage", () => {
    const row = CollectionLoader.resourceToRow({
      type: "articles",
      id: "1",
      attributes: { title: "Hello" },
      relationships: {
        author: { data: { type: "people", id: "9" } },
        comments: {
          data: [
            { type: "comments", id: "5" },
            { type: "comments", id: "12" },
          ],
        },
        cover: { data: null },
        // No `data` member → omitted entirely.
        links: {},
      },
    });
    expect(row.collection).toBe("articles");
    expect(row.id).toBe("1");
    expect(row.value.attributes).toEqual({ title: "Hello" });
    expect(row.value.relationships).toEqual({
      author: { type: "people", id: "9" },
      comments: [
        { type: "comments", id: "5" },
        { type: "comments", id: "12" },
      ],
      cover: null,
    });
  });

  it("defaults missing attributes to an empty object", () => {
    const row = CollectionLoader.resourceToRow({ type: "tags", id: "t1" });
    expect(row.value).toEqual({ type: "tags", id: "t1", attributes: {}, relationships: {} });
  });
});

describe("documentToRows", () => {
  it("maps single, collection, and included data", () => {
    const single = CollectionLoader.documentToRows({
      data: { type: "users", id: "1", attributes: { name: "A" } },
      included: [{ type: "teams", id: "t", attributes: { name: "Core" } }],
    });
    expect(single.rows.map((row) => row.id)).toEqual(["1"]);
    expect(single.included.map((collectionRow) => collectionRow.collection)).toEqual(["teams"]);

    const collection = CollectionLoader.documentToRows({
      data: [
        { type: "users", id: "1" },
        { type: "users", id: "2" },
      ],
    });
    expect(collection.rows.map((row) => row.id)).toEqual(["1", "2"]);

    expect(CollectionLoader.documentToRows({ data: null }).rows).toEqual([]);
  });
});

describe("buildQueryString", () => {
  it("encodes include, sort, fields, filter, and page", () => {
    const query = CollectionLoader.buildQueryString({
      include: ["author"],
      sort: [{ field: "createdAt", direction: "desc" }],
      fields: { articles: ["title", "body"] },
      filter: Filter.and(Filter.eq("status", "published"), Filter.gt("rating", 3)),
      page: { number: 2, size: 10 },
    });
    expect(query).toContain("include=author");
    expect(query).toContain("sort=-createdAt");
    expect(query).toContain("fields[articles]=title%2Cbody");
    // The filter is the grammar's exact form: the operator reaches the wire.
    expect(query).toContain("filter[rating][gt]=3&filter[status]=published");
    expect(query).toContain("page[number]=2");
  });

  it("is empty without options", () => {
    expect(CollectionLoader.buildQueryString()).toBe("");
  });
});

const respondWith = (status: number, body: unknown) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(body === undefined ? null : encodeJson(body), {
            status,
            headers: { "Content-Type": "application/vnd.api+json" },
          })
        )
      )
    )
  );

const source = Layer.succeed(CollectionLoader.JsonApiSource)({ baseUrl: "https://api.test" });

describe("load / loadOne", () => {
  layer(
    respondWith(200, {
      data: [
        { type: "todos", id: "1", attributes: { title: "one" } },
        { type: "todos", id: "2", attributes: { title: "two" } },
      ],
    }).pipe(Layer.merge(source))
  )((scoped) => {
    scoped.effect("loads a collection into rows", () =>
      Effect.gen(function* () {
        const loaded = yield* CollectionLoader.load("todos");
        expect(loaded.rows.map((row) => decodeTitled(row.value.attributes).title)).toEqual([
          "one",
          "two",
        ]);
      })
    );
  });

  layer(
    respondWith(200, { data: { type: "todos", id: "1", attributes: {} } }).pipe(Layer.merge(source))
  )((scoped) => {
    scoped.effect("loadOne returns the single row", () =>
      Effect.gen(function* () {
        const row = yield* CollectionLoader.loadOne("todos", "1");
        expect(Option.map(row, (loaded) => loaded.id)).toEqual(Option.some("1"));
      })
    );
  });

  layer(
    respondWith(403, { errors: [{ status: "403", title: "Forbidden" }] }).pipe(Layer.merge(source))
  )((scoped) => {
    scoped.effect("non-2xx responses become ApiError carrying the error objects", () =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(CollectionLoader.load("todos"));
        expect(failure._tag).toBe("ApiError");
        assert(Predicate.isTagged(failure, "ApiError"));
        expect(failure.errors[0]?.title).toBe("Forbidden");
      })
    );
  });

  layer(
    respondWith(200, { errors: [{ status: "422", title: "Unprocessable" }] }).pipe(
      Layer.merge(source)
    )
  )((scoped) => {
    scoped.effect("a document carrying errors becomes ApiError", () =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(CollectionLoader.load("todos"));
        expect(failure._tag).toBe("ApiError");
      })
    );
  });

  layer(respondWith(200, { data: 42 }).pipe(Layer.merge(source)))((scoped) => {
    scoped.effect("a malformed document body becomes ParseError", () =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(CollectionLoader.load("todos"));
        expect(failure._tag).toBe("ParseError");
      })
    );
  });
});

describe("loadOne request", () => {
  it.effect("asks for no id a URL would resolve to another resource", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const client = HttpClient.make((request, url) =>
        Effect.sync(() => {
          sent.push(url.href);
          return HttpClientResponse.fromWeb(
            request,
            new Response(encodeJson({ data: null }), { status: 200 })
          );
        })
      );
      const rows = yield* Effect.forEach(
        [".", "..", "%2e%2e", "", "\ud800"],
        (id) => CollectionLoader.loadOne("todos", id),
        { concurrency: 1 }
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(CollectionLoader.JsonApiSource, { baseUrl: "https://api.test" })
      );
      expect(Array.getSomes(rows)).toEqual([]);
      // Escaped once more, `%2e%2e` is an ordinary id.
      expect(sent).toEqual(["https://api.test/todos/%252e%252e"]);
    })
  );

  it.effect("encodes the id and sends Accept only", () =>
    Effect.gen(function* () {
      const sent: Array<{ readonly url: string; readonly hasContentType: boolean }> = [];
      const client = HttpClient.make((request, url) =>
        Effect.sync(() => {
          sent.push({ url: url.href, hasContentType: "content-type" in request.headers });
          return HttpClientResponse.fromWeb(
            request,
            new Response(encodeJson({ data: { type: "todos", id: "a/b?c", attributes: {} } }), {
              status: 200,
            })
          );
        })
      );
      const row = yield* CollectionLoader.loadOne("todos", "a/b?c").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(CollectionLoader.JsonApiSource, { baseUrl: "https://api.test" })
      );
      expect(Option.map(row, (loaded) => loaded.id)).toEqual(Option.some("a/b?c"));
      expect(sent).toEqual([{ url: "https://api.test/todos/a%2Fb%3Fc", hasContentType: false }]);
    })
  );
});
