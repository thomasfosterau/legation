/**
 * RestHandlers
 *
 * Derived JSON:API `list` / `get` handlers over the sync engine's read path.
 * A JSON:API `GET` is ADR-0025's `read` operation with a
 * document body: the URL is parsed into a `Query.Read` by the one grammar
 * (`JsonApiQuery.parseParams`), the request's identity becomes a
 * `SyncContext`, the read runs through `Query.plan` → the filterable check
 * and the deny-by-default auth filters (`Authorization.authorize`) →
 * `Backend.evaluate` + `getRows` with ADR-0025's two-phase include
 * resolution (`Query.runVia` over `SyncServer.readSubsets` — the very
 * function the protocol's `handleRead` runs), and the rows are serialised
 * by {@link DocumentWriter}. Two carriers, one evaluator, one auth path:
 * what the sync tier syncs for a window is what the REST tier answers for
 * the same URL, so a façade serving that URL from the replica (ADR-0029 §6)
 * can match it.
 *
 * Scoping is the auth policy's, never the handler's: a request without
 * identity to a private collection sees the policy's empty allow-set —
 * an empty collection for `list`, a 404 for `get` — exactly as the sync
 * tier's `isIn(field, [])` behaves. No `WHERE userId` lives here.
 *
 * Sorting and paging are `Subset.apply`'s (ADR-0026 / ADR-0028): code-point
 * text order, NULLs last, the id tie-break, `page[after]` as the cursor —
 * the REST tier inherits them by construction.
 *
 * **A `list` is always paged** unless its options say otherwise
 * (`JsonApiQuery.PageSize`): a request naming no `page[limit]` is answered with the
 * default page (and `links.next` when it is full), and one naming more than
 * the maximum is a 400 on `page[limit]`, so no request makes the backend read
 * and serialise a whole collection.
 *
 * **Linkage follows the resource's declaration** ({@link Linkage}, shared
 * with the replica-side writer): beside the URL's includes, the rows of
 * every `Relationship.many` the endpoint's resource declares are resolved —
 * on the primary resource, and on each included resource's own declaration
 * — and written as linkage, not `included`; nothing the resource does not
 * declare is touched. A paginated node edge under `Relationship.paginated`
 * carries `links` only, and the endpoint's own codec refuses `include=`
 * for it. A declaration the node graph cannot serve is a definition-time
 * defect, thrown when the handler is built.
 *
 * **Outcomes the derivation owns.** A URL the grammar rejects is answered
 * with the codec's 400 error document, `source.parameter` naming the
 * offending key, before any backend call; a collection the policy denies
 * (no auth filter declared) is a 403, and within a batch every subset is
 * authorized before any is evaluated. Both are written as JSON:API error
 * responses by the handler — effect-jsonapi's `ApiError` classes carry no
 * `source` member, and every endpoint already declares the 400. A `get`
 * that matches no row fails with the error the caller declares on the
 * endpoint (`notFound`), so the api's own 404 class is what the client
 * decodes. A backend failure is a defect (500), as the hand-written
 * handlers' `orDie` made it.
 *
 * Derivation is opt-in per endpoint: `handlers.handle("list", rest.list(Product))`
 * beside hand-written handlers on the same api.
 */

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  ApiError,
  type Document,
  MEDIA_TYPE,
  Middleware,
  type Resource,
} from "@thomasfosterau/effect-jsonapi";
import {
  Authorization,
  AuthorizationError,
  Backend,
  BackendError,
  type Node,
  Query,
  QueryError,
} from "@thomasfosterau/legation";
import { type Subset, SyncServer, Defined } from "@thomasfosterau/legation/internal";
import * as DocumentWriter from "./DocumentWriter.js";
import * as JsonApiQuery from "./JsonApiQuery.js";
import * as Linkage from "./Linkage.js";

/** Thrown for a resource with no node in the graph: a definition defect. */
class UnknownNode extends Schema.TaggedError<UnknownNode, { readonly brand: unique symbol }>()(
  "UnknownNode",
  { message: Schema.String }
) {}

// ─── Options ─────────────────────────────────────────────────────────────────

/** What every form of {@link Options} carries: the graph, the read path's seams and the mount path. */
export interface BaseOptions {
  /** The node graph the URLs are parsed against and the rows are written by. */
  readonly nodes: Node.NodeRegistry;
  /** The storage contract the read evaluates through. */
  readonly backend: Backend.Backend;
  /** The deny-by-default auth policy, with the filterable declarations. */
  readonly policy: Authorization.AuthPolicy;
  /** The interception seam around reads (`onRead`); absent means passthrough. */
  readonly middleware?: Authorization.SyncMiddleware;
  /** The api's mount path, prepended to every link (`/jsonapi`); default `""`. */
  readonly prefix?: string;
  /**
   * The page size every `list` enforces, unless the `list` names its own;
   * default `JsonApiQuery.defaultPageSize`. `"unbounded"` takes no default and no
   * maximum: a request without `page[limit]` gets every row its auth filter
   * admits, as before pages were enforced.
   */
  readonly pageSize?: JsonApiQuery.PageSize | "unbounded";
}

/** Options of a derived `list`. */
export interface ListOptions {
  /** This endpoint's page size, overriding the handlers' {@link BaseOptions.pageSize}. */
  readonly pageSize?: JsonApiQuery.PageSize | "unbounded";
}

/**
 * Options that resolve each request's identity through the sync tier's
 * `IdentityResolver` (ADR-0035): the request's headers become its
 * `Authorization.RequestCredentials` and the resolver is called with them, so
 * the REST and sync carriers see one identity for one session cookie.
 */
export interface IdentityOptions extends BaseOptions {
  /**
   * The identity resolver, the one the sync server runs. Absent: every request
   * is anonymous (`SyncContext.identity` undefined), as on a sync server with
   * no resolver.
   */
  readonly identity?: Authorization.IdentityResolver;
  /** The client group the resolver and the auth filters see; default `"http"`. */
  readonly clientGroupId?: Backend.ClientGroupId;
  /** Excluded: the context is built from `identity`. */
  readonly context?: never;
}

/**
 * Options that build each request's `SyncContext` by hand, for an identity the
 * `IdentityResolver` cannot see (a header a trusted proxy sets, a client group
 * read off the request).
 */
export interface ContextOptions extends BaseOptions {
  /**
   * The request's `SyncContext`. Derive `identity` from the verified session;
   * never from anything a browser can forge. `clientGroupId` names the
   * carrier (`"http"`) or the session.
   */
  readonly context: (
    request: HttpServerRequest
  ) => Effect.Effect<Backend.SyncContext, AuthorizationError>;
  /** Excluded: `context` resolves the identity itself. */
  readonly identity?: never;
  /** Excluded: `context` names the client group itself. */
  readonly clientGroupId?: never;
}

/**
 * What the derived handlers run over: the graph, the read path's seams, and
 * how a request's identity is found — through an `IdentityResolver`
 * ({@link IdentityOptions}) or a hand-written `context` ({@link ContextOptions}),
 * never both.
 */
export type Options = IdentityOptions | ContextOptions;

/** The handler input a `list` endpoint gives (the rest of the request is not needed). */
export interface ListInput {
  readonly request: HttpServerRequest;
}

/** The handler input a `get` endpoint gives: the `:id` path parameter and the request. */
export interface GetInput {
  readonly params: { readonly id: string };
  readonly request: HttpServerRequest;
}

/** The collection document type of a resource's default `Endpoint.list` success. */
export type CollectionDocumentOf<R extends Resource.Any> = Document.CollectionDocument<
  R,
  Resource.DefaultIncluded<R["relationships"]>
>["Type"];

/** The single-resource document type of a resource's default `Endpoint.get` success. */
export type DataDocumentOf<R extends Resource.Any> = Document.DataDocument<
  R,
  Resource.DefaultIncluded<R["relationships"]>
>["Type"];

/** Options of a derived `get`: the endpoint's own 404. */
export interface GetOptions<E> {
  /** The error to fail with when no row matches — the `ApiError` class the endpoint declares. */
  readonly notFound: () => E;
}

/** The derived handler factories, bound to one graph and one read path. */
export interface RestHandlers {
  /**
   * The `list` handler of a resource: `GET /{type}?…` as a read over the
   * node of the same type. Typed as the resource's default collection
   * document; the endpoint's success encoder checks the document at
   * runtime, so a resource whose declaration disagrees with the node graph
   * (an attribute the node calls an edge) fails there, not silently.
   */
  readonly list: <R extends Resource.Any>(
    resource: R,
    options?: ListOptions
  ) => (
    input: ListInput
  ) => Effect.Effect<CollectionDocumentOf<R> | HttpServerResponse.HttpServerResponse>;
  /**
   * The `get` handler of a resource: `GET /{type}/{id}?…` as the read
   * `filter[id]={id}`, first 1, taking `include` and `fields[…]` only.
   */
  readonly get: <R extends Resource.Any, E>(
    resource: R,
    options: GetOptions<E>
  ) => (
    input: GetInput
  ) => Effect.Effect<DataDocumentOf<R> | HttpServerResponse.HttpServerResponse, E>;
}

// ─── Error documents ─────────────────────────────────────────────────────────

/** A JSON:API error document value (the shape `ApiError.toDocument` produces). */
export type ErrorDocument = typeof ApiError.WireDocument.Type;

/**
 * The 400 error document of a URL the grammar rejects: the codec's own
 * document (`Middleware.schemaErrorDocument`, one error object per issue,
 * each with `source.parameter`) when the rejection came from decoding; the
 * same shape around the `QueryError`'s message and `parameter` when it came
 * from the graph checks that run before decoding (an undeclared include, a
 * `fields[]` type the read cannot carry). The façade answers a parse failure
 * with this document too (ADR-0029 §1).
 */
export const queryErrorDocument = (error: QueryError): ErrorDocument => {
  if (Schema.isSchemaError(error.cause)) {
    return Middleware.schemaErrorDocument("Query", error.cause);
  }
  return {
    errors: [
      {
        status: String(ApiError.BadRequest.status),
        code: ApiError.BadRequest.code,
        ...Option.match(ApiError.BadRequest.title, {
          onNone: () => ({}),
          onSome: (title) => ({ title }),
        }),
        detail: error.message,
        ...Defined.fields({
          source: error.parameter === undefined ? undefined : { parameter: error.parameter },
        }),
      },
    ],
  };
};

/** The 403 error document of a collection the policy denies. */
const forbiddenDocument = (error: AuthorizationError): ErrorDocument => ({
  errors: [
    {
      status: String(ApiError.Forbidden.status),
      code: ApiError.Forbidden.code,
      ...Option.match(ApiError.Forbidden.title, {
        onNone: () => ({}),
        onSome: (title) => ({ title }),
      }),
      detail: error.message,
    },
  ],
});

/** An error document as a JSON:API response. */
const errorResponse = (
  status: number,
  document: ErrorDocument
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(document, { status, contentType: MEDIA_TYPE });

// ─── URL → read ──────────────────────────────────────────────────────────────

/** `HttpServerRequest.url` is path + query; any origin makes it parseable. */
const searchParamsOf = (request: HttpServerRequest): URLSearchParams =>
  new URL(request.url, "http://localhost").searchParams;

// ─── Failures ────────────────────────────────────────────────────────────────

/** An outcome the derivation owns, as a response; a backend failure is a defect. */
const respondToFailures = <A, E>(
  effect: Effect.Effect<A, E | QueryError | AuthorizationError | BackendError>
): Effect.Effect<A | HttpServerResponse.HttpServerResponse, E> =>
  Effect.catch(effect, (error) => {
    if (error instanceof QueryError) {
      return Effect.succeed(errorResponse(ApiError.BadRequest.status, queryErrorDocument(error)));
    }
    if (error instanceof AuthorizationError) {
      return Effect.succeed(errorResponse(ApiError.Forbidden.status, forbiddenDocument(error)));
    }
    if (error instanceof BackendError) return Effect.die(error);
    return Effect.fail(error);
  });

// ─── The handlers ────────────────────────────────────────────────────────────

/** The client group a REST request runs in when the options name none. */
const HTTP_GROUP = Backend.ClientGroupId.make("http");

/**
 * How a request becomes its `SyncContext`: the app's own `context`, or the
 * request's headers through the identity resolver (ADR-0035), as every sync
 * carrier presents them.
 */
const requestContext = (
  options: Options
): ((request: HttpServerRequest) => Effect.Effect<Backend.SyncContext, AuthorizationError>) => {
  if (options.context !== undefined) return options.context;
  const resolver = Option.fromUndefinedOr(options.identity);
  const clientGroupId = options.clientGroupId ?? HTTP_GROUP;
  return (request) =>
    Authorization.resolveContext(resolver, {
      clientGroupId,
      credentials: Authorization.credentialsFromHeaders(request.headers),
    });
};

/**
 * Bind the derived handlers to a graph and a read path. The node of a
 * resource is looked up by its `type` when the handler is built and the
 * resource's relationships are checked against the node's edges then, so a
 * declaration the graph cannot serve is a definition-time defect, never a
 * 500.
 */
export const make = (options: Options): RestHandlers => {
  const { nodes, backend, policy } = options;
  const contextOf = requestContext(options);
  const prefix = Option.fromUndefinedOr(options.prefix);
  const deps: SyncServer.ReadDeps = {
    backend,
    authPolicy: policy,
    ...Option.match(Option.fromUndefinedOr(options.middleware), {
      onNone: () => ({}),
      onSome: (middleware) => ({ middleware }),
    }),
  };

  const nodeOf = (resource: Resource.Any): Node.AnyNode => {
    const node = nodes.nodes.get(resource.type);
    if (node === undefined) {
      throw new UnknownNode({
        message: `RestHandlers: no node "${resource.type}" in the graph for the resource`,
      });
    }
    return node;
  };

  // ADR-0025's read behind the request's identity: `readSubsets` per batch
  // (filterable check, middleware, auth filters, evaluate + getRows) is the
  // row source; the two phases, the edge windows and the included
  // resources' linkage batch are `Linkage.resolve`'s — the same steps the
  // replica-side writer (`ReplicaDocuments`) runs over the local view.
  const run = (
    context: Backend.SyncContext,
    node: Node.AnyNode,
    plan: Linkage.Plan,
    read: Query.Read
  ): Effect.Effect<Linkage.Resolved, AuthorizationError | BackendError> =>
    Linkage.resolve(
      (subsets: ReadonlyArray<Subset.Subset>) =>
        SyncServer.readSubsets(deps, context, { clientGroupId: context.clientGroupId, subsets }),
      nodes,
      node,
      plan,
      read
    );

  // `run` with the root's total: the first fetch `Related.queryVia` makes is
  // the root subset alone, so it goes through `readSubsetsCounted` and its
  // total is the one the rows came with (one auth pass, one statement).
  const runCounted = Effect.fnUntraced(function* (
    context: Backend.SyncContext,
    node: Node.AnyNode,
    plan: Linkage.Plan,
    read: Query.Read
  ): Effect.fn.Return<
    { readonly resolved: Linkage.Resolved; readonly total: number },
    AuthorizationError | BackendError
  > {
    const total = yield* Ref.make(Option.none<number>());
    const resolved = yield* Linkage.resolve(
      (subsets: ReadonlyArray<Subset.Subset>) =>
        Effect.flatMap(Ref.get(total), (counted) => {
          const request = { clientGroupId: context.clientGroupId, subsets };
          return Option.isSome(counted)
            ? SyncServer.readSubsets(deps, context, request)
            : SyncServer.readSubsetsCounted(deps, context, request).pipe(
                Effect.tap((answer) => Ref.set(total, Option.some(answer.total))),
                Effect.map((answer) => answer.rows)
              );
        }),
      nodes,
      node,
      plan,
      read
    );
    return { resolved, total: Option.getOrElse(yield* Ref.get(total), () => 0) };
  });

  /** The writer's input for a read's rows (the projection and prefix only when given). */
  const input = (
    read: Query.Read,
    resolved: Linkage.Resolved,
    fields: Option.Option<JsonApiQuery.Projection>
  ): DocumentWriter.Input => ({
    nodes,
    read,
    rows: resolved.rows,
    linkage: resolved.linkage,
    ...Option.match(fields, {
      onNone: () => ({}),
      onSome: (projection) => ({ fields: projection }),
    }),
    ...Option.match(prefix, { onNone: () => ({}), onSome: (mount) => ({ prefix: mount }) }),
  });

  const list = <R extends Resource.Any>(resource: R, listOptions: ListOptions = {}) => {
    const node = nodeOf(resource);
    const pageSize = listOptions.pageSize ?? options.pageSize ?? JsonApiQuery.defaultPageSize;
    const plan = Linkage.planOf(nodes, resource, node);
    return ({ request }: ListInput) =>
      respondToFailures<CollectionDocumentOf<R>, never>(
        Effect.gen(function* () {
          const context = yield* contextOf(request);
          const parsed = yield* JsonApiQuery.parseParams(nodes, node.type, searchParamsOf(request));
          const { fields } = parsed;
          const read = yield* JsonApiQuery.pageRead(parsed.read, pageSize);
          // `meta.total`: the read's filter counted behind the same auth
          // path as its rows, whatever the page, so it matches the total a pull
          // reports for the same subscription and the façade writes for the URL.
          const { resolved, total } = yield* runCounted(context, node, plan, read);
          // The endpoint's success encoder checks the document against the
          // resource at runtime; the type here is the default collection
          // document the resource declares.
          return DocumentWriter.collection({
            ...input(read, resolved, fields),
            // The URL's identity is the request as asked, not as paged.
            self: parsed.read,
            meta: { total },
          });
        })
      );
  };

  const get = <R extends Resource.Any, E>(resource: R, { notFound }: GetOptions<E>) => {
    const node = nodeOf(resource);
    const plan = Linkage.planOf(nodes, resource, node);
    return ({ params, request }: GetInput) =>
      respondToFailures<DataDocumentOf<R>, E>(
        Effect.gen(function* () {
          const context = yield* contextOf(request);
          const single = yield* JsonApiQuery.singleRowParams(
            node.type,
            params.id,
            searchParamsOf(request)
          );
          const { read, fields } = yield* JsonApiQuery.parseParams(nodes, node.type, single);
          const resolved = yield* run(context, node, plan, read);
          if (Arr.isReadonlyArrayEmpty(resolved.rows)) return yield* Effect.fail(notFound());
          // SAFETY: as for `list`: the endpoint's success encoder checks the
          // document against the resource at runtime; `R` only types it.
          return DocumentWriter.data({
            ...input(read, resolved, fields),
            id: params.id,
          }) as DataDocumentOf<R>;
        })
      );
  };

  return { list, get };
};
