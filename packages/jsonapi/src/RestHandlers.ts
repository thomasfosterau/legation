/**
 * RestHandlers
 *
 * A node-backed `ResourceService` and derived JSON:API `list` / `get` handlers
 * over the sync engine's read path. A JSON:API `GET` is ADR-0025's `read` operation with a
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
 * responses by the custom read handlers, preserving `source.parameter`.
 * A `get` that matches no row fails with the error the caller declares on the
 * endpoint (`notFound`), so the api's own 404 class is what the client
 * decodes. A backend failure is a defect (500), as the hand-written
 * handlers' `orDie` made it.
 *
 * {@link layer} serves the reflected reads through `ResourceService.layer` and
 * leaves writes to its `handlers` option. {@link service} exposes the same read
 * path for composition, including `ResourceService.authorize`; {@link make} is
 * the deprecated direct-handler wrapper.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpApi from "effect/http-api/HttpApi";
import type * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import {
  HttpServerRequest as CurrentRequest,
  type HttpServerRequest,
} from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  ApiError,
  type Document,
  type Handlers,
  MEDIA_TYPE,
  Middleware,
  type Resource,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";
import {
  Authorization,
  AuthorizationError,
  Backend,
  BackendError,
  type Node,
  Predicate as RowPredicate,
  Query,
  QueryError,
} from "@thomasfosterau/legation";
import { type Subset, SyncServer, Defined } from "@thomasfosterau/legation/internal";
import * as Convention from "./Convention.js";
import * as DocumentWriter from "./DocumentWriter.js";
import * as JsonApiQuery from "./JsonApiQuery.js";
import * as Linkage from "./Linkage.js";

/** Thrown for a resource with no node in the graph: a definition defect. */
class UnknownNode extends Schema.TaggedError<UnknownNode, { readonly brand: unique symbol }>()(
  "UnknownNode",
  { message: Schema.String }
) {}

class MissingNotFound extends Schema.TaggedError<
  MissingNotFound,
  { readonly brand: unique symbol }
>()("MissingNotFound", { message: Schema.String }) {}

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

const isDocument = <R extends Resource.Any>(
  value: DocumentWriter.DataDocument | DataDocumentOf<R>
): value is DataDocumentOf<R> =>
  Predicate.hasProperty(value, "data") &&
  value.data !== null &&
  Predicate.hasProperty(value.data, "type") &&
  Predicate.hasProperty(value.data, "id");

/** Options of a derived `get`: the endpoint's own 404. */
export interface GetOptions<E> {
  /** The error to fail with when no row matches — the `ApiError` class the endpoint declares. */
  readonly notFound: (id: string) => E;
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

// ─── ResourceService ─────────────────────────────────────────────────────────

/** The failures a node-backed service can fail with beside its endpoint's own error. */
export type ServiceError<E> = QueryError | AuthorizationError | BackendError | E;

/** A service page, with the writer input that produced it for legation's document contract. */
export interface ServicePage<R extends ResourceService.Definition> extends ResourceService.Page<
  ResourceService.ValueOf<R>
> {
  readonly served: DocumentWriter.Input;
}

/** A found resource and the writer input that produced it. */
export interface FoundDocument<R extends ResourceService.Definition> {
  readonly value: ResourceService.ValueOf<R>;
  readonly input: DocumentWriter.Input;
}

/** A node-backed `ResourceService`, with the writer inputs legation's handlers need. */
export interface Service<R extends ResourceService.Definition, E> extends ResourceService.Service<
  R,
  ServiceError<E>,
  HttpServerRequest | R["DecodingServices"]
> {
  readonly findMany: (
    ids: ReadonlyArray<string>
  ) => Effect.Effect<
    ReadonlyArray<ResourceService.ValueOf<R>>,
    ServiceError<E>,
    HttpServerRequest | R["DecodingServices"]
  >;
  readonly list: (
    query: ResourceService.ListQuery
  ) => Effect.Effect<ServicePage<R>, ServiceError<E>, HttpServerRequest | R["DecodingServices"]>;
  readonly findDocument: (
    id: ResourceService.IdOf<R>,
    query: ResourceService.ReadQuery
  ) => Effect.Effect<FoundDocument<R>, ServiceError<E>, HttpServerRequest | R["DecodingServices"]>;
}

/** Options of {@link service}: the read path and the endpoint's own not-found error. */
export type ServiceOptions<E> = Options & {
  /** The error `find` fails with when no authorized row matches the id. */
  readonly notFound: (id: string) => E;
};

/** Options of {@link layer}: the service options and the upstream layer's own options. */
export type LayerOptions<
  Groups extends HttpApiGroup.Constraint,
  Id extends HttpApiGroup.Identifier<Groups>,
  E,
  Targets extends Handlers.IncludeTargets,
  NE,
  Return,
> = ServiceOptions<E> &
  ResourceService.LayerOptions<Targets, NE> &
  ResourceService.HandlersOption<HttpApiGroup.WithIdentifier<Groups, Id>, Return> & {
    /** This group's list page size, overriding {@link BaseOptions.pageSize}. */
    readonly list?: ListOptions;
  };

type LayerResult<
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  Id extends HttpApiGroup.Identifier<Groups>,
  Targets extends Handlers.IncludeTargets,
  Return,
> = Layer.Layer<
  HttpApiGroup.Service<ApiId, Id>,
  HttpApiBuilder.Handlers.Error<Return>,
  | Handlers.IncludeTargetServices<Targets>
  | Exclude<HttpApiBuilder.Handlers.Context<Return>, Scope.Scope>
>;

type UpstreamOptions<
  Groups extends HttpApiGroup.Constraint,
  Id extends HttpApiGroup.Identifier<Groups>,
  Targets extends Handlers.IncludeTargets,
  NE,
  Return,
> = ResourceService.LayerOptions<Targets, NE> &
  ResourceService.HandlersOption<HttpApiGroup.WithIdentifier<Groups, Id>, Return>;

type ReadHandlers<Group extends HttpApiGroup.Constraint> = {
  readonly [Identifier in keyof Group["endpoints"]]?: HttpApiEndpoint.Handler<
    Group["endpoints"][Identifier],
    HttpApiEndpoint.MiddlewareError<Group["endpoints"][Identifier]>,
    never
  >;
};

interface ErasedPage extends ResourceService.Page<DocumentWriter.ResourceValue> {
  readonly served: DocumentWriter.Input;
}

interface ErasedFound {
  readonly value: DocumentWriter.ResourceValue;
  readonly input: DocumentWriter.Input;
}

interface ErasedService<E> {
  readonly find: (
    id: string,
    query: ResourceService.ReadQuery
  ) => Effect.Effect<DocumentWriter.ResourceValue, ServiceError<E>, HttpServerRequest>;
  readonly findMany: (
    ids: ReadonlyArray<string>
  ) => Effect.Effect<
    ReadonlyArray<DocumentWriter.ResourceValue>,
    ServiceError<E>,
    HttpServerRequest
  >;
  readonly list: (
    query: ResourceService.ListQuery
  ) => Effect.Effect<ErasedPage, ServiceError<E>, HttpServerRequest>;
  readonly findDocument: (
    id: string,
    query: ResourceService.ReadQuery
  ) => Effect.Effect<ErasedFound, ServiceError<E>, HttpServerRequest>;
}

type LayerFactory<
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  Id extends HttpApiGroup.Identifier<Groups>,
  E,
  Targets extends Handlers.IncludeTargets,
  NE,
  Return,
  Handler,
> = (
  api: HttpApi.HttpApi<ApiId, Groups>,
  group: Id,
  resource: ResourceService.Definition,
  service: ErasedService<E>,
  options: Omit<UpstreamOptions<Groups, Id, Targets, NE, Return>, "handlers"> & {
    readonly handlers: Handler;
  }
) => LayerResult<ApiId, Groups, Id, Targets, Return>;

const isLayerFactory = <
  Value,
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  Id extends HttpApiGroup.Identifier<Groups>,
  E,
  Targets extends Handlers.IncludeTargets,
  NE,
  Return,
  Handler,
>(
  value: Value | LayerFactory<ApiId, Groups, Id, E, Targets, NE, Return, Handler>
): value is Value & LayerFactory<ApiId, Groups, Id, E, Targets, NE, Return, Handler> =>
  Predicate.isFunction(value);

type HandlerEffect<Return> = Effect.Effect<
  Effect.Success<Return>,
  Effect.Error<Return>,
  Effect.Services<Return>
>;

const isHandlerEffect = <Return>(value: Return): value is Return & HandlerEffect<Return> =>
  Effect.isEffect(value);

// ─── The shared read path ────────────────────────────────────────────────────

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

const makeRuntime = (options: Options) => {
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

  const service = <E = never>(
    resource: Resource.Any,
    notFound?: (id: string) => E,
    pageSize?: JsonApiQuery.PageSize | "unbounded"
  ): ErasedService<E> => {
    const node = nodeOf(resource);
    const plan = Linkage.planOf(nodes, resource, node);

    const list = Effect.fnUntraced(function* (
      _query: ResourceService.ListQuery
    ): Effect.fn.Return<ErasedPage, ServiceError<E>, HttpServerRequest> {
      const request = yield* CurrentRequest;
      const context = yield* contextOf(request);
      const parsed = yield* JsonApiQuery.parseParams(nodes, node.type, searchParamsOf(request));
      const text = parsed.residual?.[0];
      if (text !== undefined) {
        // The backend evaluates the grammar alone; text conjuncts are the façade's (over held rows).
        return yield* JsonApiQuery.invalidParameter(
          node.type,
          `filter[${text.field}][${text.op}]`,
          "text operators are answered from the replica only, not by a derived handler"
        );
      }
      const read = yield* JsonApiQuery.pageRead(
        parsed.read,
        pageSize ?? options.pageSize ?? JsonApiQuery.defaultPageSize
      );
      const { resolved, total } = yield* runCounted(context, node, plan, read);

      const served: DocumentWriter.Input = {
        ...input(read, resolved, parsed.fields),
        self: parsed.read,
        meta: { total },
      };
      return { items: DocumentWriter.values(served), total, served };
    });

    const findDocument = Effect.fnUntraced(function* (
      id: string,
      _query: ResourceService.ReadQuery
    ): Effect.fn.Return<ErasedFound, ServiceError<E>, HttpServerRequest> {
      const request = yield* CurrentRequest;
      const context = yield* contextOf(request);
      const single = yield* JsonApiQuery.singleRowParams(node.type, id, searchParamsOf(request));
      const { read, fields } = yield* JsonApiQuery.parseParams(nodes, node.type, single);
      const resolved = yield* run(context, node, plan, read);
      const first = resolved.rows[0];
      if (first === undefined) {
        if (notFound === undefined) {
          return yield* Effect.die(
            new MissingNotFound({
              message: `RestHandlers: no notFound error for "${node.type}" id "${id}"`,
            })
          );
        }
        return yield* Effect.fail(notFound(id));
      }

      const writerInput: DocumentWriter.Input = {
        ...input(read, resolved, fields),
        id,
      };
      return { value: DocumentWriter.value(writerInput, first), input: writerInput };
    });

    const findMany = Effect.fnUntraced(function* (
      ids: ReadonlyArray<string>
    ): Effect.fn.Return<
      ReadonlyArray<DocumentWriter.ResourceValue>,
      ServiceError<E>,
      HttpServerRequest
    > {
      if (Array.isReadonlyArrayEmpty(ids)) return [];
      const request = yield* CurrentRequest;
      const context = yield* contextOf(request);
      const read: Query.Read = {
        collection: node.type,
        where: RowPredicate.isIn("id", ids),
      };
      const resolved = yield* run(context, node, plan, read);

      const values = DocumentWriter.values(input(read, resolved, Option.none()));
      const byId = HashMap.fromIterable(values.map((value) => [value.id, value] as const));
      return Array.getSomes(Array.map(ids, (id) => HashMap.get(byId, id)));
    });

    return {
      find: (id, query) => Effect.map(findDocument(id, query), ({ value }) => value),
      findMany,
      list,
      findDocument,
    };
  };

  const list = <R extends Resource.Any>(resource: R, listOptions: ListOptions = {}) => {
    const pageSize = listOptions.pageSize ?? options.pageSize ?? JsonApiQuery.defaultPageSize;
    const bound = service(resource, undefined, pageSize);
    return ({ request }: ListInput) =>
      respondToFailures<CollectionDocumentOf<R>, never>(
        bound.list({}).pipe(
          Effect.provideService(CurrentRequest, request),
          Effect.map((page) => DocumentWriter.collection(page.served))
        )
      );
  };

  const get = <R extends Resource.Any, E>(resource: R, { notFound }: GetOptions<E>) => {
    const bound = service(resource, notFound);
    return ({ params, request }: GetInput) =>
      respondToFailures<DataDocumentOf<R>, E>(
        bound.findDocument(params.id, {}).pipe(
          Effect.provideService(CurrentRequest, request),
          Effect.flatMap(({ input: writerInput }) => {
            const document = DocumentWriter.data(writerInput);
            return Effect.filterOrElse(Effect.succeed(document), isDocument<R>, () =>
              Effect.die(
                new MissingNotFound({
                  message: `RestHandlers: no primary resource for "${resource.type}" id "${params.id}"`,
                })
              )
            );
          })
        )
      );
  };

  return { service, list, get };
};

/** Build a node-backed `ResourceService` over the sync read path. */
export const service = <R extends ResourceService.Definition, E>(
  resource: R,
  options: ServiceOptions<E>
): Service<R, E> => {
  const runtime = makeRuntime(options);
  const erased = runtime.service(resource, options.notFound);
  const decode = (value: DocumentWriter.ResourceValue) =>
    Schema.decodeEffect(resource)(value).pipe(Effect.orDie);
  const decodeAll = (values: ReadonlyArray<DocumentWriter.ResourceValue>) =>
    Effect.forEach(values, decode, { concurrency: "unbounded" });
  return {
    find: (id, query) => Effect.flatMap(erased.find(id, query), decode),
    findMany: (ids) => Effect.flatMap(erased.findMany(ids), decodeAll),
    list: (query) =>
      Effect.flatMap(erased.list(query), (page) =>
        Effect.map(decodeAll(page.items), (items) => ({ ...page, items }))
      ),
    findDocument: (id, query) =>
      Effect.flatMap(erased.findDocument(id, query), (found) =>
        Effect.map(decode(found.value), (value) => ({ value, input: found.input }))
      ),
  };
};

/**
 * Bind the derived handlers to a graph and a read path.
 *
 * @deprecated Use {@link layer}, or {@link service} for composition.
 */
export const make = (options: Options): RestHandlers => {
  const runtime = makeRuntime(options);
  return { list: runtime.list, get: runtime.get };
};

/**
 * Serve a group's reflected `list` / `get` endpoints through
 * `ResourceService.layer`, preserving legation's documents and leaving its
 * other endpoints to `options.handlers` or the generic service handlers. The
 * current `HttpServerRequest` is supplied by the router per call, not as a
 * layer dependency.
 */
export const layer = <
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  const Id extends HttpApiGroup.Identifier<Groups>,
  E,
  const Targets extends Handlers.IncludeTargets = Record<string, never>,
  NE extends ResourceService.GroupError<Groups, Id> = never,
  Return = never,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  group: Id,
  resource: ResourceService.Definition,
  options: LayerOptions<Groups, Id, E, Targets, NE, Return>
): LayerResult<ApiId, Groups, Id, Targets, Return> => {
  const runtime = makeRuntime(options);
  const bound = runtime.service(resource, options.notFound);
  const readHandlers: ReadHandlers<HttpApiGroup.WithIdentifier<Groups, Id>> = {};
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ group: current, endpoint }) => {
      if (current.identifier !== group) return;
      const classified = Convention.classify(endpoint.method, endpoint.path);
      if (Option.isNone(classified) || classified.value.type !== resource.type) return;
      if (classified.value.operation === "list") {
        Reflect.set(readHandlers, endpoint.identifier, runtime.list(resource, options.list));
      }
      if (classified.value.operation === "getOne") {
        Reflect.set(
          readHandlers,
          endpoint.identifier,
          runtime.get(resource, {
            notFound: options.notFound,
          })
        );
      }
    },
  });

  const handlers = (
    builder: HttpApiBuilder.Handlers.FromGroup<HttpApiGroup.WithIdentifier<Groups, Id>>
  ) => {
    const addReads = () => {
      // SAFETY: reflection fixes the keys; endpoint encoders check the documents.
      return builder.handleAll(readHandlers as never);
    };
    const customized = options.handlers?.(builder);
    return customized !== undefined && isHandlerEffect(customized)
      ? customized.pipe(Effect.map(addReads))
      : addReads();
  };
  const layerFactory: object = ResourceService.layer;
  if (
    !isLayerFactory<object, ApiId, Groups, Id, E, Targets, NE, Return, typeof handlers>(
      layerFactory
    )
  ) {
    throw new MissingNotFound({ message: "RestHandlers: ResourceService.layer is unavailable" });
  }
  return layerFactory(api, group, resource, bound, {
    ...Defined.fields({
      include: options.include,
      resolve: options.resolve,
      missingTarget: options.missingTarget,
      jsonapi: options.jsonapi,
    }),
    handlers,
  });
};
