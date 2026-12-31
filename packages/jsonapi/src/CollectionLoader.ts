/**
 * CollectionLoader
 *
 * The JSON:API package's place in the v2 model (ADR-0008): a *collection
 * loader*. A JSON:API `type` is a collection, each resource's `id` is a row
 * id, and a resource maps to a row value (attributes + resolved
 * relationship references). Loaders read documents into collection rows;
 * they do not own a sync model of their own.
 *
 * This is a read-side adapter. Writes in the v2 engine are named mutators
 * (ADR-0008), not ad-hoc REST calls, so the former conflict-strategy
 * push/pull helpers are gone. To sync a JSON:API upstream, back a `Backend`
 * (or a read-only collection) with `load`/`loadOne` and emit row versions
 * from the upstream's own change token (ETag, `meta.version`, …).
 */

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { ApiError, ParseError } from "./errors.js";
import { buildQueryString } from "./JsonApiQuery.js";
import { pathSegment } from "./internal/PathSegment.js";
import type * as StoredLinkage from "./internal/StoredLinkage.js";
import { decodeDocument } from "./schema.js";
import type {
  JsonApiDocument,
  JsonApiRequestOptions,
  ResourceIdentifier,
  ResourceObject,
} from "./types.js";

// ─── Row mapping ─────────────────────────────────────────────────────────────

/**
 * A relationship as it lands in a row value: linkage only, no documents. An
 * empty to-one is `null`, as JSON:API's resource linkage spells it.
 */
export type RelationshipRef = StoredLinkage.RelationshipRef;

/** The value a JSON:API resource takes as a collection row. */
export interface ResourceValue {
  readonly type: string;
  readonly id: string;
  readonly attributes: Record<string, unknown>;
  readonly relationships: Record<string, RelationshipRef>;
}

/** A collection row materialized from a resource: (collection, id, value). */
export interface CollectionRow {
  readonly collection: string;
  readonly id: string;
  readonly value: ResourceValue;
}

/** The rows a document yields: its primary data and its compound `included`. */
export interface LoadedRows {
  readonly rows: ReadonlyArray<CollectionRow>;
  readonly included: ReadonlyArray<CollectionRow>;
}

const identifier = (ref: ResourceIdentifier) => ({ type: ref.type, id: ref.id });

/**
 * `Array.isArray` types its guard as `any[]`, so it does not narrow the
 * `ReadonlyArray` members the schema-derived document types use. This guard
 * narrows them correctly.
 */
const isReadonlyArray = <A>(value: A | ReadonlyArray<A>): value is ReadonlyArray<A> =>
  globalThis.Array.isArray(value);

/** Map a resource (or bare identifier) to a collection row. */
export const resourceToRow = (resource: ResourceObject | ResourceIdentifier): CollectionRow => {
  const full: ResourceObject = resource;
  const relationships = Record.filterMap(full.relationships ?? {}, ({ data }) =>
    data === undefined
      ? Result.failVoid
      : Result.succeed<RelationshipRef>(
          data === null ? null : isReadonlyArray(data) ? data.map(identifier) : identifier(data)
        )
  );
  return {
    collection: resource.type,
    id: resource.id,
    value: {
      type: resource.type,
      id: resource.id,
      attributes: full.attributes ?? {},
      relationships,
    },
  };
};

const dataResources = (
  data: JsonApiDocument["data"]
): ReadonlyArray<ResourceObject | ResourceIdentifier> =>
  data === undefined || data === null ? [] : isReadonlyArray(data) ? data : [data];

/** Map a whole document to its primary rows and its `included` rows. */
export const documentToRows = (document: JsonApiDocument): LoadedRows => ({
  rows: dataResources(document.data).map(resourceToRow),
  included: (document.included ?? []).map(resourceToRow),
});

// ─── Loading ─────────────────────────────────────────────────────────────────

/** The JSON:API endpoint a loader reads from. */
export interface JsonApiSource {
  readonly baseUrl: string;
}

/** The {@link JsonApiSource} service loaders read from. */
export const JsonApiSource = Context.Service<JsonApiSource>(
  "@thomasfosterau/legation-jsonapi/JsonApiSource"
);

// Accept only: a bodiless request has no content type, and naming one would
// preflight every cross-origin read.
const acceptHeaders = { Accept: "application/vnd.api+json" } as const;

/** The query string of a request's options; see `JsonApiQuery.buildQueryString`. */
export { buildQueryString };

/** Validate a JSON:API response into a document (non-2xx / `errors` → ApiError). */
export const parseResponse: (
  response: HttpClientResponse.HttpClientResponse
) => Effect.Effect<JsonApiDocument, ParseError | ApiError | HttpClientError.HttpClientError> =
  Effect.fn("legation-jsonapi/CollectionLoader.parseResponse")(function* (response) {
    if (response.status < 200 || response.status >= 300) {
      const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
      const candidate = Predicate.isObject(body) ? body.errors : undefined;
      const errors = globalThis.Array.isArray(candidate) ? candidate : [];
      return yield* new ApiError({ message: `HTTP ${response.status}`, errors });
    }
    const json = yield* response.json.pipe(
      Effect.mapError((cause) => new ParseError({ message: "Failed to parse JSON body", cause }))
    );
    const document = yield* decodeDocument(json);
    if (document.errors && Array.isReadonlyArrayNonEmpty(document.errors)) {
      return yield* new ApiError({ message: "Document carried errors", errors: document.errors });
    }

    return document;
  });

/**
 * `GET` a document. `withScope` ties the response to the scope opened here, so
 * the body is released once it is parsed, or the parse fails.
 */
const getDocument = (client: HttpClient.HttpClient, url: string) =>
  HttpClient.withScope(client)
    .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(acceptHeaders)))
    .pipe(Effect.flatMap(parseResponse), Effect.scoped);

/** Load a collection (`GET /{type}`) into rows. */
export const load: (
  type: string,
  options?: JsonApiRequestOptions
) => Effect.Effect<
  LoadedRows,
  ParseError | ApiError | HttpClientError.HttpClientError,
  HttpClient.HttpClient | JsonApiSource
> = Effect.fn("legation-jsonapi/CollectionLoader.load")(function* (type, options) {
  const source = yield* JsonApiSource;
  const client = yield* HttpClient.HttpClient;

  const url = `${source.baseUrl}/${type}${buildQueryString(options)}`;
  return documentToRows(yield* getDocument(client, url));
});

/**
 * Load a single resource (`GET /{type}/{id}`); `None` if the document has no primary data, or if
 * `id` cannot name a resource in a URL (it is empty, `.` or `..`).
 */
export const loadOne: (
  type: string,
  id: string,
  options?: JsonApiRequestOptions
) => Effect.Effect<
  Option.Option<CollectionRow>,
  ParseError | ApiError | HttpClientError.HttpClientError,
  HttpClient.HttpClient | JsonApiSource
> = Effect.fn("legation-jsonapi/CollectionLoader.loadOne")(function* (type, id, options) {
  const source = yield* JsonApiSource;
  const client = yield* HttpClient.HttpClient;

  const segment = pathSegment(id);
  if (Option.isNone(segment)) return Option.none();
  const url = `${source.baseUrl}/${type}/${segment.value}${buildQueryString(options)}`;
  return Array.head(documentToRows(yield* getDocument(client, url)).rows);
});
