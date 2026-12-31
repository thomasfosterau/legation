/**
 * JsonApiFacade tests (ADR-0029): the fetch handler over a real
 * replica — a `MemoryBackend` behind a `Server`, synced into an owned engine
 * over an in-memory transport, read through a `Client` whose ledger is the
 * façade's coverage source — with a routes-only `HttpApi` for reflection.
 * Covered requests are answered locally and byte-equal to the replica-side
 * writer's document (the writer's parity with the derived REST handler is
 * `replica-documents.test.ts`'s); uncovered ones fall through, or become
 * the 503 `offline` document when the network is unreachable; a URL the
 * grammar rejects is the codec's 400; and everything that is not a JSON:API
 * `GET` on a reflected route is not the façade's business.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import { awaitPromise } from "./await-promise.js";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import {
  ApiError,
  CursorPagination,
  Endpoint,
  Group,
  Middleware,
  Relationship,
  Resource,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";
import {
  Authorization,
  type Backend,
  Client,
  ClientStore,
  Edge,
  MemoryBackend,
  Mutation,
  Node,
  Query,
  QueryError,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import { ClientEngine, ClientView, Subset, Protocol } from "@thomasfosterau/legation/internal";
import * as JsonApiFacade from "../JsonApiFacade.js";
import * as JsonApiQuery from "../JsonApiQuery.js";
import * as ReplicaDocuments from "../ReplicaDocuments.js";
import * as RestHandlers from "../RestHandlers.js";
import { defined } from "./defined.js";

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonText);

// ─── The graph ───────────────────────────────────────────────────────────────

const categories = Node.make("categories", { attributes: { name: Schema.String } });
const products = Node.make("products", {
  attributes: { name: Schema.String, priceCents: Schema.Finite },
  edges: {
    category: Edge.one("categories", { via: "categoryId" }),
    variants: Edge.many("variants", { inverse: "product" }),
  },
  filterable: { priceCents: ["gt", "lt"] },
  sortable: ["name", "priceCents"],
});
const variants = Node.make("variants", {
  attributes: { sku: Schema.String },
  edges: { product: Edge.one("products", { via: "productId" }) },
});
const nodes = Node.registry([categories, products, variants]);

const SeedRow = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
  Schema.Record(Schema.String, Schema.Json),
]);
type SeedRow = typeof SeedRow.Type;
const decodeSeedRow = Schema.decodeUnknownSync(SeedRow);
const decodeSeedPut = Schema.decodeUnknownSync(
  Schema.Struct({ collection: Schema.String, value: Schema.Unknown })
);

const seed = {
  categories: [
    { id: "c-audio", name: "Audio" },
    { id: "c-desk", name: "Desk" },
  ],
  products: [
    { id: "p-1", categoryId: "c-desk", name: "Desk", priceCents: 300 },
    { id: "p-2", categoryId: "c-audio", name: "Lamp", priceCents: 100 },
    { id: "p-3", categoryId: "c-audio", name: "Chair", priceCents: 200 },
  ],
  variants: [
    { id: "v-1", productId: "p-1", sku: "DSK-1" },
    { id: "v-2", productId: "p-1", sku: "DSK-2" },
    { id: "v-3", productId: "p-2", sku: "LMP-1" },
  ],
} satisfies Readonly<Record<string, ReadonlyArray<SeedRow>>>;

// ─── The api the façade reflects: read routes only, mounted at /jsonapi ─────

const open = { success: Schema.Unknown };
const api = HttpApi.make("shop")
  .add(
    HttpApiGroup.make("catalog")
      .add(HttpApiEndpoint.get("categories", "/categories", open))
      .add(HttpApiEndpoint.get("products", "/products", open))
      .add(
        HttpApiEndpoint.get("product", "/products/:id", {
          params: Schema.Struct({ id: Schema.String }),
          ...open,
        })
      )
      .add(HttpApiEndpoint.get("variants", "/variants", open))
      // A server-only resource: no node reads it, so the façade never answers it.
      .add(HttpApiEndpoint.get("promotions", "/promotions", open))
      .add(
        HttpApiEndpoint.get("promotion", "/promotions/:id", {
          params: Schema.Struct({ id: Schema.String }),
          ...open,
        })
      )
  )
  .prefix("/jsonapi");

// A real effect-jsonapi server whose resource declares vocabulary the node graph lacks.
const ParityCategory = Resource.make("categories", {
  attributes: { name: Resource.attribute(Schema.String, { filter: ["eq"], sort: true }) },
});
const ParityProduct = Resource.make("products", {
  attributes: {
    name: Resource.attribute(Schema.String, { filter: ["eq", "contains"], sort: true }),
  },
  relationships: { category: Relationship.one(() => ParityCategory, { traverse: true }) },
});
const parityApi = HttpApi.make("parity")
  .add(
    Group.make(
      ParityProduct,
      Endpoint.list(ParityProduct, {
        filter: true,
        sort: true,
        page: CursorPagination.page(),
      })
    )
  )
  .prefix("/jsonapi");
const parityService: ResourceService.Service<typeof ParityProduct> = {
  find: () => Effect.die(new ApiError.NotFound()),
  list: () =>
    Effect.succeed({
      items: [
        {
          type: "products",
          id: ParityProduct.Id.make("p-1"),
          attributes: { name: "Desk" },
          relationships: {
            category: {
              data: { type: "categories", id: ParityCategory.Id.make("c-desk") },
            },
          },
        },
      ],
      total: 1,
    }),
};

// ─── The replica ─────────────────────────────────────────────────────────────

const ProductRename = Schema.Struct({ id: Schema.String, name: Schema.String });
const productRename = Mutation.make("product/rename", ProductRename);
const mutators = Mutation.registry([
  {
    mutator: productRename,
    local: (args, writer) =>
      Effect.flatMap(writer.get("products", args.id), (current) =>
        current === undefined
          ? Effect.void
          : writer.put("products", args.id, { ...decodeSeedRow(current), name: args.name })
      ),
  },
]);

const GROUP = "group-a";

/**
 * The seed behind a `Server`, synced into an owned engine read through a `Client`.
 * `arm` runs `race` once, before the second read of the products' root subset
 * returns: a covered answer reads that root once, so the race lands only
 * where a second read would. `racePut` writes a row to the server and pulls it, as
 * another client's write does.
 */
/** Every node's collection readable by anyone: the server's and the REST handler's policy alike. */
const allowEverything = Authorization.policy(
  Record.fromEntries([...nodes.nodes.keys()].map((name) => [name, Authorization.allowAll])),
  { collections: nodes.collections }
);

const makeReplica = Effect.fn("makeReplica")(function* () {
  const backend = yield* MemoryBackend.make({
    "seed/put": (args, writer) => {
      const { collection, value } = decodeSeedPut(args);
      return writer.put(collection, Protocol.RowId.make(decodeSeedRow(value).id), value);
    },
  });
  const puts = Record.toEntries(seed).flatMap(([collection, rows]) =>
    rows.map((value) => ({ collection, value }))
  );
  yield* backend.applyMutations(
    { clientGroupId: Protocol.ClientGroupId.make("seed") },
    puts.map((args, index) => ({
      clientId: "seed",
      mutationId: Protocol.MutationId.make(index + 1),
      mutator: "seed/put",
      args,
      createdAt: 0,
    }))
  );
  const server = yield* Server.make({
    backend,
    auth: {
      policy: allowEverything,
    },
  });
  const transport = yield* Transport.makeInMemory(
    server.handler,
    Protocol.ClientGroupId.make(GROUP)
  );
  const store = yield* ClientStore.makeMemory;
  const engine = yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: Protocol.ClientGroupId.make(GROUP),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );
  const base = ClientView.fromEngine(engine);
  const rootHash = Subset.hash(Query.plan(nodes, { collection: "products" }).root);
  const armed = yield* Ref.make(
    Option.none<{ readonly race: Effect.Effect<void>; readonly seen: number }>()
  );
  const rootReads = yield* Ref.make(0);

  const view: ClientView.ClientView = {
    ...base,
    query: (subset) =>
      Effect.gen(function* () {
        if (Subset.hash(subset) === rootHash) {
          yield* Ref.update(rootReads, (count) => count + 1);
          const state = yield* Ref.get(armed);
          if (Option.isSome(state)) {
            const seen = state.value.seen + 1;
            yield* Ref.set(armed, Option.some({ ...state.value, seen }));
            if (seen === 2) yield* state.value.race;
          }
        }
        return yield* base.query(subset);
      }),
  };
  const arm = (race: Effect.Effect<void>): Effect.Effect<void> =>
    Effect.andThen(Ref.set(rootReads, 0), Ref.set(armed, Option.some({ race, seen: 0 })));
  const racePut = (collection: string, value: SeedRow): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* backend.applyMutations({ clientGroupId: Protocol.ClientGroupId.make("seed") }, [
        {
          clientId: "seed",
          // The next id in the seed's contiguous run (the backend refuses a gap).
          mutationId: Protocol.MutationId.make(
            Record.values(seed).reduce((count, rows) => count + rows.length, 0) + 1
          ),
          mutator: "seed/put",
          args: { collection, value },
          createdAt: 0,
        },
      ]);
      yield* engine.pull;
    }).pipe(Effect.orDie);
  const client = Client.fromView(nodes, view, { urls: JsonApiQuery.urlReads(nodes) });
  return { client, engine, store, arm, rootReads, racePut, backend };
});

interface Facade {
  readonly handler: JsonApiFacade.FetchHandler;
  readonly client: Client.Client;
  readonly engine: ClientEngine.ClientEngine;
  readonly docs: ReplicaDocuments.ReplicaDocuments;
  readonly online: { current: boolean };
  /** Arm a race on the second read of the products' root (see `makeReplica`). */
  readonly arm: (race: Effect.Effect<void>) => Effect.Effect<void>;
  /** The reads of the products' root since it was armed. */
  readonly rootReads: Ref.Ref<number>;
  /** Write a row to the server and pull it into the replica: the pull a race lands. */
  readonly racePut: (collection: string, value: SeedRow) => Effect.Effect<void>;
  /** The server's backend, for a derived REST handler over the same rows. */
  readonly backend: Backend.Backend;
}

/** The relational pin of the fixture: products with their variants. */
const variantsOfProducts: Query.Read = { collection: "products", include: { variants: true } };
const RELATIONAL_PIN = "/jsonapi/products?include=variants";

/** A façade over the replica, with the shell's pins applied and pulled. */
const makeFacade = (
  pins: ReadonlyArray<string>,
  options: Partial<
    Pick<JsonApiFacade.Options<string, never>, "baseUrl" | "totalOf" | "pageSize">
  > = {}
): Effect.Effect<Facade, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { client, engine, store, arm, rootReads, racePut, backend } = yield* makeReplica();
    yield* Effect.forEach(pins, (url) => client.subscribe(url), { concurrency: 1, discard: true });
    // A relational pin registers its edge windows once its rows are observed, and a pull marks
    // them: pull until the relational pin of the fixture is covered, so the replica holds
    // the rows a covered read links to. Each pull is in memory, so no time passes between them.
    const pullUntilCovered = (
      attempt: number
    ): Effect.Effect<
      void,
      Effect.Error<typeof engine.pull> | Effect.Error<ReturnType<typeof client.coverageOf>>
    > =>
      attempt === 20
        ? Effect.void
        : engine.pull.pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.andThen(client.coverageOf(variantsOfProducts)),
            Effect.flatMap((coverage) =>
              Predicate.isTagged(coverage, "Covered") ? Effect.void : pullUntilCovered(attempt + 1)
            )
          );
    yield* pullUntilCovered(0);
    // A pinned relational read must be covered once the loop has pulled: a silent fall-through
    // here would make the covered-answer tests below pass or fail for the wrong reason.
    const relationalCoverage = pins.includes(RELATIONAL_PIN)
      ? (yield* client.coverageOf(variantsOfProducts))._tag
      : "Covered";

    expect(relationalCoverage).toBe("Covered");
    const online = { current: true };
    const handler = JsonApiFacade.fetchHandler({
      nodes,
      api,
      view: client.view,
      coverageOf: client.coverageOf,
      totalOf: (subset: Subset.Subset) =>
        Effect.map(client.totalOf(subset), Option.fromUndefinedOr),
      cookie: Effect.map(store.getCookie, Option.fromUndefinedOr),
      online: () => online.current,
      // The writer the answers are compared with writes the read as given.
      pageSize: "unbounded",
      ...options,
    });
    const docs = ReplicaDocuments.make({ nodes, prefix: "/jsonapi" });
    return { handler, client, engine, docs, online, arm, rootReads, racePut, backend };
  }).pipe(Effect.orDie);

const jsonApi = (url: string, init: RequestInit = {}): Request =>
  new Request(new URL(url, "http://shop.test"), {
    headers: { accept: "application/vnd.api+json" },
    ...init,
  });

const bytes = (document: unknown) => encodeJson(document);

/** The parts of the documents these tests read, decoded so a wrong shape fails the test. */
const decodeCollection = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Array(Schema.Struct({ id: Schema.String })),
    meta: Schema.optionalKey(Schema.Unknown),
  })
);
const decodeNamedResource = Schema.decodeUnknownSync(
  Schema.Struct({ data: Schema.Struct({ attributes: Schema.Struct({ name: Schema.String }) }) })
);
const decodeErrors = Schema.decodeUnknownSync(
  Schema.Struct({
    errors: Schema.Array(Schema.Struct({ source: Schema.optionalKey(Schema.Unknown) })),
  })
);
const decodeSelfLinked = Schema.decodeUnknownSync(
  Schema.Struct({ links: Schema.Struct({ self: Schema.String }) })
);
const decodeVariantLinkage = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        relationships: Schema.Struct({
          variants: Schema.Struct({ data: Schema.Array(Schema.Unknown) }),
        }),
      })
    ),
  })
);

const body = (response: Response) => awaitPromise<unknown>(() => response.json());

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("JsonApiFacade", () => {
  it.effect("answers a covered request from the replica, byte-equal to the writer's document", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, client, docs } = yield* makeFacade([
          "/jsonapi/products?include=variants",
          "/jsonapi/variants",
        ]);
        const url = "/jsonapi/products?filter[categoryId]=c-audio&sort=-name&include=variants";
        const request = jsonApi(url);
        expect(handler.matches(request)).toBe(true);
        const response = Option.getOrUndefined(yield* handler.handle(request));
        expect(response).toBeDefined();
        expect(defined(response).status).toBe(200);
        expect(defined(response).headers.get("content-type")).toBe("application/vnd.api+json");
        expect(defined(response).headers.get("cache-control")).toBe("no-store");
        // The replica pulled once: the header carries its CVR cookie.
        const cookie = defined(response).headers.get(JsonApiFacade.servedAtHeader);
        expect(cookie).not.toBeNull();
        expect(cookie ?? "").not.toBe("");
        // The unwindowed pin holds every product, so the total is the filter over the
        // replica: the two audio products.
        const local = yield* docs.fromUrl(client.view, url, { total: 2 });
        expect(bytes(yield* body(defined(response)))).toBe(bytes(local));
        // The rows themselves: audio products by name descending, with linkage.
        const document = decodeCollection(local);
        expect(document.data.map((row) => row.id)).toEqual(["p-2", "p-3"]);
      })
    )
  );

  it.effect(
    "a pull that lands mid-request cannot put an unpulled product into a covered document",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler, arm, rootReads, racePut } = yield* makeFacade([
            "/jsonapi/products?include=variants",
            "/jsonapi/variants",
          ]);
          // A pull of a product whose variants window is not pulled lands before the second read
          // of the root. The request reads the root once, so the race never lands: the document is
          // written from the rows judged, the new product is not in it, and the answer is covered.
          yield* arm(
            racePut("products", { id: "p-4", categoryId: "c-audio", name: "Stool", priceCents: 50 })
          );
          const response = Option.getOrUndefined(
            yield* handler.handle(jsonApi("/jsonapi/products?include=variants"))
          );
          expect(yield* Ref.get(rootReads)).toBe(1);
          expect(response).toBeDefined();
          expect(defined(response).status).toBe(200);
          const document = decodeCollection(yield* body(defined(response)));
          expect(
            Array.sort(
              document.data.map((row) => row.id),
              Order.String
            )
          ).toEqual(["p-1", "p-2", "p-3"]);
        })
      )
  );

  it.effect("serves a single resource by path, and forwards one the replica does not hold", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, client, docs } = yield* makeFacade([
          "/jsonapi/products",
          "/jsonapi/variants",
        ]);
        const found = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/products/p-1"))
        );
        expect(defined(found).status).toBe(200);
        const local = yield* docs.fromUrl(client.view, "/jsonapi/products/p-1");
        expect(bytes(yield* body(defined(found)))).toBe(bytes(local));
        // Covered, but no such row: the 404 is the endpoint's own, so the
        // server writes it.
        expect(yield* handler.handle(jsonApi("/jsonapi/products/p-9"))).toEqual(Option.none());
      })
    )
  );

  it.effect("sees a pending optimistic write in a covered response", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, client } = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"]);
        yield* client.mutate("product/rename", { id: "p-1", name: "Standing desk" });
        const response = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/products/p-1"))
        );
        const document = decodeNamedResource(yield* body(defined(response)));
        // The same view `Client.query` reads: the journal's overlay is visible
        // before any push, as ADR-0029 §4 documents for covered requests.
        expect(document.data.attributes.name).toBe("Standing desk");
      })
    )
  );

  it.effect("pages a covered list as the server's list pages it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"], {
          pageSize: { default: 2, max: 3 },
        });
        const response = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/products?sort=name"))
        );
        expect(defined(response).status).toBe(200);
        const json = yield* body(defined(response));
        const page = decodeCollection(json);
        expect(page.data).toHaveLength(2);
        expect(page.meta).toEqual({ total: 3 });
        // The URL keeps its identity; only `next` names the page size.
        expect(decodeSelfLinked(json).links.self).toBe("/jsonapi/products?sort=name");
        const refused = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/products?page[limit]=4"))
        );
        expect(defined(refused).status).toBe(400);
      })
    )
  );

  it.effect("forwards an uncovered request unchanged while online", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // A windowed pin: a narrower request over it is ADR-0029's strict-window row 2.
        const { handler } = yield* makeFacade([
          "/jsonapi/products?sort=name&page[limit]=2",
          "/jsonapi/variants",
        ]);
        const request = jsonApi(
          "/jsonapi/products?filter[categoryId]=c-audio&sort=name&page[limit]=2"
        );
        expect(handler.matches(request)).toBe(true);
        expect(yield* handler.handle(request)).toEqual(Option.none());
        // A prefix of the identical window is covered.
        const covered = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/products?sort=name&page[limit]=1"))
        );
        expect(defined(covered).status).toBe(200);
        // A category listing with no pin at all: the network's.
        expect(yield* handler.handle(jsonApi("/jsonapi/categories"))).toEqual(Option.none());
      })
    )
  );

  it.effect(
    "covers an offset-paginated read by slicing a subsuming subscription, byte-equal to the writer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler, client, docs } = yield* makeFacade([
            "/jsonapi/products?sort=name&page[limit]=2",
            "/jsonapi/variants",
          ]);
          const url = "/jsonapi/products?sort=name&page[offset]=0&page[limit]=2";
          const response = Option.getOrUndefined(yield* handler.handle(jsonApi(url)));
          expect(defined(response).status).toBe(200);
          // The window holds 2 of the 3 products; `meta.total` is the collection's 3,
          // the pull's total for the pinned subscription, not the window's 2.
          const served = yield* body(defined(response));
          expect(decodeCollection(served).meta).toEqual({ total: 3 });
          const local = yield* docs.fromUrl(client.view, url, { total: 3 });
          expect(bytes(served)).toBe(bytes(local));
          const document = decodeCollection(local);
          expect(document.data.map((row) => row.id)).toEqual(["p-3", "p-1"]);
        })
      )
  );

  it.effect(
    "an offset beyond the synced window falls through — never a deeper fetch to satisfy it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler } = yield* makeFacade([
            "/jsonapi/products?sort=name&page[limit]=2",
            "/jsonapi/variants",
          ]);
          // The pinned window holds 2 rows; offset 2 + limit 2 needs 4, which
          // it does not satisfy — the coverage rule reads an offset read as
          // the ordinary limit-prefix check on offset + first.
          const deep = jsonApi("/jsonapi/products?sort=name&page[offset]=2&page[limit]=2");
          expect(yield* handler.handle(deep)).toEqual(Option.none());
          // Offline, the same uncovered read is the spec 503 document, never
          // a partial page synthesised from what happens to be synced.
          const { handler: offlineHandler, online } = yield* makeFacade([
            "/jsonapi/products?sort=name&page[limit]=2",
            "/jsonapi/variants",
          ]);
          online.current = false;
          const response = Option.getOrUndefined(yield* offlineHandler.handle(deep));
          expect(defined(response).status).toBe(503);
          expect(yield* body(defined(response))).toEqual(JsonApiFacade.offlineDocument);
        })
      )
  );

  it.effect(
    "a windowed listing carries the collection's total: the same document the derived REST handler writes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler, backend } = yield* makeFacade([
            "/jsonapi/products?sort=name&page[limit]=2",
            "/jsonapi/variants",
          ]);
          const url = "/jsonapi/products?sort=name&page[limit]=2";
          const response = Option.getOrUndefined(yield* handler.handle(jsonApi(url)));
          expect(defined(response).status).toBe(200);
          const local = yield* body(defined(response));
          const window = decodeCollection(local);
          // Two rows in the window, three products in the collection.
          expect(window.data).toHaveLength(2);
          expect(window.meta).toEqual({ total: 3 });
          const rest = RestHandlers.make({
            nodes,
            backend,
            policy: allowEverything,
            context: () => Effect.succeed({ clientGroupId: Protocol.ClientGroupId.make("http") }),
            prefix: "/jsonapi",
          });
          const served = yield* rest.list(defined(JsonApiQuery.resourcesOf(nodes).get("products")))(
            {
              request: HttpServerRequest.fromWeb(new Request(`http://shop.test${url}`)),
            }
          );
          expect(bytes(local)).toBe(bytes(served));
        })
      )
  );

  it.effect(
    "never answers 400 where the effect-jsonapi server answers 200 (façade-vs-server parity)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler } = yield* makeFacade([
            "/jsonapi/products",
            "/jsonapi/variants",
            "/jsonapi/categories",
          ]);
          const app = HttpApiBuilder.layer(parityApi).pipe(
            Layer.provide(
              ResourceService.layer(parityApi, "products", ParityProduct, parityService).pipe(
                Layer.provide(Middleware.layer)
              )
            ),
            Layer.provide(Middleware.layer),
            Layer.provide(HttpServer.layerServices)
          );
          const { handler: server } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(app, { disableLogger: true })),
            ({ dispose }) => awaitPromise(dispose).pipe(Effect.orDie)
          );
          const urls = [
            { url: "/jsonapi/products?filter[name][contains]=Des", status: undefined },
            { url: "/jsonapi/products?filter[category.name]=Audio", status: undefined },
            { url: "/jsonapi/products?page[size]=2", status: 200 },
          ] as const;
          yield* Effect.forEach(
            urls,
            ({ url, status }) =>
              Effect.gen(function* () {
                const serverResponse = yield* awaitPromise(() => server(jsonApi(url)));
                expect(serverResponse.status, url).toBe(200);
                const facadeResponse = Option.getOrUndefined(yield* handler.handle(jsonApi(url)));
                expect(facadeResponse?.status, url).toBe(status);
              }),
            { concurrency: 1, discard: true }
          );
        })
      )
  );

  it.effect(
    "without a pulled total, a read only a windowed subscription covers is not served",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const pins = ["/jsonapi/products?sort=name&page[limit]=2", "/jsonapi/variants"];
          const noTotal = { totalOf: () => Effect.succeedNone };
          const url = "/jsonapi/products?sort=name&page[limit]=2";
          // Online: forwarded, so the server's document (with its total) answers.
          const { handler } = yield* makeFacade(pins, noTotal);
          expect(yield* handler.handle(jsonApi(url))).toEqual(Option.none());
          // Offline: the 503 document, never a page without its total.
          const { handler: offline, online } = yield* makeFacade(pins, noTotal);
          online.current = false;
          const response = Option.getOrUndefined(yield* offline.handle(jsonApi(url)));
          expect(defined(response).status).toBe(503);
        })
      )
  );

  it.effect(
    "an unwindowed subscription covers any offset — the limit-prefix rule needs no upper bound",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler, client, docs } = yield* makeFacade([
            "/jsonapi/products?include=variants",
            "/jsonapi/variants",
          ]);
          const url = "/jsonapi/products?sort=name&page[offset]=1&page[limit]=1";
          const response = Option.getOrUndefined(yield* handler.handle(jsonApi(url)));
          expect(defined(response).status).toBe(200);
          // Counted from the replica, which the unwindowed pin holds whole.
          const local = yield* docs.fromUrl(client.view, url, { total: 3 });
          expect(bytes(yield* body(defined(response)))).toBe(bytes(local));
          const document = decodeCollection(local);
          expect(document.data.map((row) => row.id)).toEqual(["p-1"]);
        })
      )
  );

  it.effect(
    "rejects page[offset] and page[after] together with the codec's 400, same as the server",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler } = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"]);
          const response = Option.getOrUndefined(
            yield* handler.handle(jsonApi("/jsonapi/products?page[offset]=1&page[after]=p-1"))
          );
          expect(defined(response).status).toBe(400);
          const document = decodeErrors(yield* body(defined(response)));
          expect(defined(document.errors[0]).source).toEqual({ parameter: "page[offset]" });
        })
      )
  );

  it.effect("requires every read the linkage needs, not only the URL's own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The products node declares `variants` many: a products listing
        // needs the variants collection whole, which this shell never pinned.
        const { handler } = yield* makeFacade(["/jsonapi/products"]);
        expect(yield* handler.handle(jsonApi("/jsonapi/products"))).toEqual(Option.none());
      })
    )
  );

  it.effect("a registered but unpulled covered read is a 503 offline when offline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, client, online } = yield* makeFacade(["/jsonapi/products"]);
        // The variants pin is registered after the last pull: it covers its read, but its rows are not
        // in the replica yet, so the façade must not answer from the replica.
        yield* client.subscribe("/jsonapi/variants");
        const request = jsonApi("/jsonapi/variants");
        online.current = false;
        const response = Option.getOrUndefined(yield* handler.handle(request));
        expect(defined(response).status).toBe(503);
        expect(yield* body(defined(response))).toEqual(JsonApiFacade.offlineDocument);
        // Online, the same read is forwarded to the server rather than answered locally.
        online.current = true;
        expect(yield* handler.handle(request)).toEqual(Option.none());
      })
    )
  );

  it.effect("answers an uncovered request with the 503 offline document when offline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, online } = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"]);
        online.current = false;
        const response = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/categories"))
        );
        expect(defined(response).status).toBe(503);
        expect(defined(response).headers.get("content-type")).toBe("application/vnd.api+json");
        expect(defined(response).headers.get("cache-control")).toBe("no-store");
        expect(yield* body(defined(response))).toEqual({
          errors: [
            {
              status: "503",
              code: "offline",
              title: "Service unavailable",
              detail:
                "The request is not covered by a local subscription and the network is unreachable.",
            },
          ],
        });
        // A covered request is never affected by connectivity.
        const covered = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/products/p-2"))
        );
        expect(defined(covered).status).toBe(200);
        // What a worker answers for a forward that rejected at the transport:
        // the same document, with the replica's current cookie.
        const synthesised = yield* handler.offline(jsonApi("/jsonapi/categories"));
        expect(synthesised.status).toBe(503);
        expect(synthesised.headers.get(JsonApiFacade.servedAtHeader)).toBe(
          defined(response).headers.get(JsonApiFacade.servedAtHeader)
        );
        expect(yield* body(synthesised)).toEqual(JsonApiFacade.offlineDocument);
        expect(
          JsonApiFacade.offlineResponse("cookie-1").headers.get(JsonApiFacade.servedAtHeader)
        ).toBe("cookie-1");
      })
    )
  );

  it.effect("answers a URL the grammar rejects with the codec's 400 document", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"]);
        const url = "/jsonapi/products?filter[priceCents]=gt:abc";
        const response = Option.getOrUndefined(yield* handler.handle(jsonApi(url)));
        expect(defined(response).status).toBe(400);
        expect(defined(response).headers.get("content-type")).toBe("application/vnd.api+json");
        const failure = yield* Effect.flip(JsonApiQuery.parseRead(nodes, url));
        expect(failure).toBeInstanceOf(QueryError);
        expect(yield* body(defined(response))).toEqual(RestHandlers.queryErrorDocument(failure));
        // Whatever the ledger holds: the server would reject it identically.
        expect(
          defined(
            Option.getOrUndefined(yield* handler.handle(jsonApi("/jsonapi/categories?sort=nope")))
          ).status
        ).toBe(400);
      })
    )
  );

  it.effect("leaves an include the graph does not declare to the server", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"]);
        expect(yield* handler.handle(jsonApi("/jsonapi/products?include=reviews"))).toEqual(
          Option.none()
        );
      })
    )
  );

  it.effect(
    "leaves vocabulary the engine cannot express to the server, never answering it 400",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler, online } = yield* makeFacade([
            "/jsonapi/products",
            "/jsonapi/variants",
            "/jsonapi/categories",
          ]);
          // Each is covered by the pins above, and each is one a server whose
          // resources declare text operators, relationship paths or the Cursor
          // Pagination profile answers 200.
          const foreign = [
            "/jsonapi/products?filter[name][contains]=Des",
            "/jsonapi/products?filter[c0][condition][path]=name&filter[c0][condition][operator]=startsWith&filter[c0][condition][value]=D",
            "/jsonapi/products?filter[priceCents][like]=1",
            "/jsonapi/products?filter[category.name]=Audio",
            "/jsonapi/products?sort=-category.name",
            "/jsonapi/products?page[before]=p-3",
            "/jsonapi/products?includeDeleted=true",
          ];
          yield* Effect.forEach(
            foreign,
            (url) =>
              Effect.gen(function* () {
                expect(yield* handler.handle(jsonApi(url))).toEqual(Option.none());
              }),
            { concurrency: 1, discard: true }
          );
          online.current = false;
          yield* Effect.forEach(
            foreign,
            (url) =>
              Effect.gen(function* () {
                const response = Option.getOrUndefined(yield* handler.handle(jsonApi(url)));
                expect(defined(response).status).toBe(503);
              }),
            { concurrency: 1, discard: true }
          );
          online.current = true;
          // The Cursor Pagination profile's page[size] is known vocabulary
          // (the read's first): a covered read is answered from the replica.
          const sized = Option.getOrUndefined(
            yield* handler.handle(jsonApi("/jsonapi/products?page[size]=2"))
          );
          expect(defined(sized).status).toBe(200);
          // page[size] with page[limit] is one idiom, two spellings: a 400.
          const both = Option.getOrUndefined(
            yield* handler.handle(jsonApi("/jsonapi/products?page[size]=2&page[limit]=2"))
          );
          expect(defined(both).status).toBe(400);
          // Vocabulary the engine has stays the codec's 400.
          yield* Effect.forEach(
            [
              "/jsonapi/products?filter[nope]=1",
              "/jsonapi/products?filter[name][gt]=x",
              "/jsonapi/products?page[limit]=0",
            ],
            (url) =>
              Effect.gen(function* () {
                const response = Option.getOrUndefined(yield* handler.handle(jsonApi(url)));
                expect(defined(response).status).toBe(400);
              }),
            { concurrency: 1, discard: true }
          );
        })
      )
  );

  it.effect("is not the business of anything but a JSON:API GET on a reflected route", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"]);
        const passes = [
          // A reflected route whose type is no node: the server's alone, even
          // with a query the grammar could not parse.
          jsonApi("/jsonapi/promotions"),
          jsonApi("/jsonapi/promotions/x?filter[nope]=1"),
          // Not a reflected route: another path, a nested path, a trailing slash, the sync endpoint.
          jsonApi("/api/products"),
          jsonApi("/jsonapi/products/p-1/variants"),
          jsonApi("/jsonapi/products/"),
          jsonApi("/sync"),
          // Not a GET.
          jsonApi("/jsonapi/products", { method: "POST" }),
          // Not asking for JSON:API.
          new Request("http://shop.test/jsonapi/products", { headers: { accept: "text/html" } }),
          new Request("http://shop.test/jsonapi/products", { headers: { accept: "*/*" } }),
          new Request("http://shop.test/jsonapi/products"),
        ];
        yield* Effect.forEach(
          passes,
          (request) =>
            Effect.gen(function* () {
              expect(handler.matches(request), request.url).toBe(false);
              expect(yield* handler.handle(request), request.url).toEqual(Option.none());
            }),
          { concurrency: 1, discard: true }
        );
        // Accept lists and parameters are read as media types.
        expect(
          handler.matches(
            new Request("http://shop.test/jsonapi/products", {
              headers: { accept: "text/html, application/vnd.api+json; ext=x" },
            })
          )
        ).toBe(true);
      })
    )
  );

  it.effect("matches under the base URL it is given", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const origin = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"], {
          baseUrl: "https://api.shop.test",
        });
        expect(origin.handler.matches(jsonApi("https://api.shop.test/jsonapi/products"))).toBe(
          true
        );
        expect(origin.handler.matches(jsonApi("http://shop.test/jsonapi/products"))).toBe(false);
        const served = Option.getOrUndefined(
          yield* origin.handler.handle(jsonApi("https://api.shop.test/jsonapi/products"))
        );
        expect(defined(served).status).toBe(200);
        // Links keep the route's own prefix: the server mounts the api as declared.
        const document = decodeSelfLinked(yield* body(defined(served)));
        expect(document.links.self).toBe("/jsonapi/products");

        const proxied = yield* makeFacade(["/jsonapi/products", "/jsonapi/variants"], {
          baseUrl: "/proxy/",
        });
        expect(proxied.handler.matches(jsonApi("/proxy/jsonapi/products"))).toBe(true);
        expect(proxied.handler.matches(jsonApi("/jsonapi/products"))).toBe(false);
        expect(proxied.handler.matches(jsonApi("/proxyjsonapi/products"))).toBe(false);
      })
    )
  );

  it.effect("forwards a read the replica has registered but not pulled, then serves it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine, store } = yield* makeReplica();
        yield* client.subscribe("/jsonapi/categories");
        const handler = JsonApiFacade.fetchHandler({
          nodes,
          api,
          view: client.view,
          coverageOf: client.coverageOf,
          cookie: Effect.map(store.getCookie, Option.fromUndefinedOr),
          online: () => true,
          pageSize: "unbounded",
        });
        // Registered, not yet pulled: nothing is covered, so the request goes
        // to the network rather than being answered from an empty replica.
        expect(yield* handler.handle(jsonApi("/jsonapi/categories"))).toEqual(Option.none());
        yield* engine.pull.pipe(Effect.orDie);
        const response = Option.getOrUndefined(
          yield* handler.handle(jsonApi("/jsonapi/categories"))
        );
        expect(defined(response).status).toBe(200);
        expect(defined(response).headers.get(JsonApiFacade.servedAtHeader)).not.toBe("");
        expect(yield* body(defined(response))).toEqual({
          data: [
            { type: "categories", id: "c-audio", attributes: { name: "Audio" } },
            { type: "categories", id: "c-desk", attributes: { name: "Desk" } },
          ],
          links: { self: "/jsonapi/categories" },
          meta: { total: 2 },
        });
      })
    )
  );

  // The commerce browser test's first page, as a unit test: the products pin is
  // pulled, then the variants pin is registered without a pull. Answering it
  // from the replica then would give empty linkage.
  it.effect("does not answer a first page before its variants pin has been pulled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine, store } = yield* makeReplica();
        yield* client.subscribe("/jsonapi/products");
        yield* engine.pull.pipe(Effect.orDie);
        yield* client.subscribe("/jsonapi/variants");
        const handler = JsonApiFacade.fetchHandler({
          nodes,
          api,
          view: client.view,
          coverageOf: client.coverageOf,
          cookie: Effect.map(store.getCookie, Option.fromUndefinedOr),
          online: () => true,
          pageSize: "unbounded",
        });
        expect(yield* handler.handle(jsonApi("/jsonapi/products"))).toEqual(Option.none());
        yield* engine.pull.pipe(Effect.orDie);
        const response = Option.getOrUndefined(yield* handler.handle(jsonApi("/jsonapi/products")));
        expect(defined(response).status).toBe(200);
        const document = decodeVariantLinkage(yield* body(defined(response)));
        const linkage = Record.fromEntries(
          document.data.map((product) => [product.id, product.relationships.variants.data.length])
        );
        expect(linkage["p-1"]).toBe(2);
        expect(linkage["p-2"]).toBe(1);
        expect(linkage["p-3"]).toBe(0);
      })
    )
  );
});
