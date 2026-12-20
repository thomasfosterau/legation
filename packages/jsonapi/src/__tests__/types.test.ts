import { describe, it, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { decodeDocument } from "../schema.js";
import type { JsonApiDocument, ResourceObject, JsonApiError } from "../types.js";

describe("JSON:API Types", () => {
  it("should create a valid resource object", () => {
    const resource: ResourceObject = {
      type: "users",
      id: "1",
      attributes: {
        name: "John Doe",
        email: "john@example.com",
      },
    };

    expect(resource.type).toBe("users");
    expect(resource.id).toBe("1");
    expect(resource.attributes?.name).toBe("John Doe");
  });

  it("should create a resource with relationships", () => {
    const resource: ResourceObject = {
      type: "articles",
      id: "1",
      attributes: {
        title: "Test Article",
      },
      relationships: {
        author: {
          data: { type: "users", id: "1" },
        },
      },
    };

    expect(resource.relationships?.author?.data).toEqual({
      type: "users",
      id: "1",
    });
  });

  it("should create a valid JSON:API document", () => {
    const document: JsonApiDocument = {
      data: {
        type: "users",
        id: "1",
        attributes: {
          name: "John Doe",
        },
      },
      meta: {
        version: "1.0",
      },
    };

    expect(document.data).toBeDefined();
    expect(document.meta?.version).toBe("1.0");
  });

  it("should create a document with errors", () => {
    const error: JsonApiError = {
      status: "400",
      title: "Invalid Request",
      detail: "The request body is invalid",
    };

    const document: JsonApiDocument = {
      errors: [error],
    };

    expect(document.errors).toHaveLength(1);
    expect(document.errors?.[0]?.status).toBe("400");
  });

  it("should create a document with included resources", () => {
    const document: JsonApiDocument = {
      data: {
        type: "articles",
        id: "1",
        attributes: {
          title: "Test Article",
        },
        relationships: {
          author: {
            data: { type: "users", id: "1" },
          },
        },
      },
      included: [
        {
          type: "users",
          id: "1",
          attributes: {
            name: "John Doe",
          },
        },
      ],
    };

    expect(document.included).toHaveLength(1);
    expect(document.included?.[0]?.type).toBe("users");
  });
});

describe("JSON:API document validation", () => {
  it.effect("rejects mixed shapes and accepts each top-level form on its own", () =>
    Effect.gen(function* () {
      const error = { status: "400", title: "Invalid Request" };
      yield* Effect.forEach(
        [
          { data: null, errors: [error] },
          { included: [] },
          { data: null, included: [], errors: [error] },
          {},
          { errors: [] },
        ],
        (document) =>
          Effect.map(Effect.flip(decodeDocument(document)), (failure) => {
            expect(failure._tag).toBe("ParseError");
          }),
        { concurrency: 1, discard: true }
      );
      expect(yield* decodeDocument({ data: null })).toEqual({ data: null });
      expect(yield* decodeDocument({ errors: [error] })).toEqual({ errors: [error] });
      expect(yield* decodeDocument({ meta: { total: 0 } })).toEqual({ meta: { total: 0 } });
    })
  );
});
