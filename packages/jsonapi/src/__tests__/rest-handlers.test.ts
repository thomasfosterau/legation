/**
 * RestHandlers tests: derived `list` / `get` handlers over the
 * engine's read path — `MemoryBackend` under an auth policy with a private
 * collection — served in-process through effect-jsonapi's `Endpoint.list` /
 * `Endpoint.get` behind `HttpApiBuilder`, every document passing the
 * endpoint's success encoder. The tier is checked for what it derives: the
 * policy's scoping (no `WHERE userId` anywhere), the codec's 400 before any
 * backend call, `fields[]` as a projection over full rows, `Subset.apply`'s
 * order and cursor window, the two-phase include, and linkage that follows
 * the resource's declaration — on the primary and the included resources,
 * for a paginated node edge under either declaration, and never for a
 * collection the resource does not declare.
 */
import { Defined, Protocol, Subset } from "@thomasfosterau/legation/internal";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { awaitPromise } from "./await-promise.js";
import { defined } from "./defined.js";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  ApiError,
  Endpoint,
  Group,
  Middleware,
  Relationship,
  Resource,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";
import {
  Authorization,
  AuthorizationError,
  type Backend,
  Edge,
  MemoryBackend,
  Node,
  Predicate as RowPredicate,
} from "@thomasfosterau/legation";
import * as JsonApiQuery from "../JsonApiQuery.js";
import {
  decodeDocument,
  type JsonApiDocument,
  ResourceIdentifier,
  ResourceObject,
} from "../schema.js";
import * as RestHandlers from "../RestHandlers.js";

// ─── The node graph ──────────────────────────────────────────────────────────

const categories = Node.make("categories", { attributes: { name: Schema.String } });
const products = Node.make("products", {
  attributes: { name: Schema.String, priceCents: Schema.Finite },
  edges: {
    category: Edge.one("categories", { via: "categoryId" }),
    variants: Edge.many("variants", { inverse: "product" }),
    reviews: Edge.paginated("reviews", { inverse: "product", order: ["-createdAt"] }),
  },
  filterable: { priceCents: ["gt", "lt"] },
  sortable: ["name", "priceCents"],
});
const variants = Node.make("variants", {
  attributes: { sku: Schema.String },
  edges: {
    product: Edge.one("products", { via: "productId" }),
    offers: Edge.many("offers", { inverse: "variant" }),
  },
});
const offers = Node.make("offers", {
  attributes: { priceCents: Schema.Finite },
  edges: { variant: Edge.one("variants", { via: "variantId" }) },
});
const reviews = Node.make("reviews", {
  attributes: { body: Schema.String, createdAt: Schema.String },
  edges: { product: Edge.one("products", { via: "productId" }) },
});
const cartItems = Node.make("cartItems", {
  attributes: { userId: Schema.String, qty: Schema.Finite },
  edges: { variant: Edge.one("variants", { via: "variantId" }) },
  filterable: { userId: ["eq"] },
});
// A node with a `many` edge into a collection no resource declares.
const sellers = Node.make("sellers", {
  attributes: { name: Schema.String },
  edges: { contracts: Edge.many("contracts", { inverse: "seller" }) },
});
const contracts = Node.make("contracts", {
  attributes: { terms: Schema.String },
  edges: { seller: Edge.one("sellers", { via: "sellerId" }) },
});
const nodes = Node.registry([
  categories,
  products,
  variants,
  offers,
  reviews,
  cartItems,
  sellers,
  contracts,
]);

/** Identity-scoped filter (ADR-0015): signed-in users see their rows, anonymous an empty allow-set. */
const scopedBy =
  (field: string): Authorization.AuthFilter =>
  (context) =>
    Effect.succeed(
      Predicate.isString(context.identity)
        ? RowPredicate.eq(field, context.identity)
        : RowPredicate.isIn(field, [])
    );

const catalog = {
  products: Authorization.allowAll,
  variants: Authorization.allowAll,
  offers: Authorization.allowAll,
  reviews: Authorization.allowAll,
  sellers: Authorization.allowAll,
  cartItems: scopedBy("userId"),
};

/** Every collection declared; `contracts` deliberately absent (no resource names it). */
const fullPolicy = Authorization.policy(
  { ...catalog, categories: Authorization.allowAll },
  { collections: nodes.collections }
);

/** `categories` absent too: what a request that names it, and one that does not, get. */
const narrowPolicy = Authorization.policy(catalog, { collections: nodes.collections });

// ─── The resources the endpoints are declared with ──────────────────────────
//
// A sparse fieldset leaves attributes out of the resource object, so a
// resource that serves `fields[]` declares them `resource: "optional"`; a
// required attribute would fail the endpoint's success encoder (a 400 from
// the response side, not the request side).

const Category = Resource.make("categories", { attributes: { name: Schema.String } });
const Offer = Resource.make("offers", { attributes: { priceCents: Schema.Finite } });
const Variant = Resource.make("variants", {
  attributes: { sku: Resource.attribute(Schema.String, { resource: "optional" }) },
  relationships: { offers: Relationship.many(() => Offer) },
});
const Review = Resource.make("reviews", {
  attributes: { body: Schema.String, createdAt: Schema.String },
});
/** The paginated `reviews` edge declared `many`: linkage and `include=` both served. */
const Product = Resource.make("products", {
  attributes: {
    name: Resource.attribute(Schema.String, { resource: "optional" }),
    priceCents: Resource.attribute(Schema.Finite, { resource: "optional" }),
  },
  relationships: {
    category: Relationship.one(() => Category),
    variants: Relationship.many(() => Variant),
    reviews: Relationship.many(() => Review),
  },
});
/** The same node with `reviews` declared `paginated`: links only, no `include=`. */
const PagedProduct = Resource.make("products", {
  attributes: { name: Schema.String, priceCents: Schema.Finite },
  relationships: {
    category: Relationship.one(() => Category),
    variants: Relationship.many(() => Variant),
    reviews: Relationship.paginated(() => Review),
  },
});
const CartItem = Resource.make("cartItems", {
  attributes: { userId: Schema.String, qty: Schema.Finite },
  relationships: { variant: Relationship.one(() => Variant) },
});
/** Declares no relationships: the node's `contracts` edge is nobody's business. */
const Seller = Resource.make("sellers", { attributes: { name: Schema.String } });

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  code: "not_found",
  title: "Resource not found",
}) {}

const api = HttpApi.make("shop")
  .add(
    Group.make(
      Product,
      // The grammar the derived handler parses, declared on the endpoint
      // (`JsonApiQuery.querySchema`), so `filter[…]` reaches the handler.
      Endpoint.list(Product, { query: JsonApiQuery.querySchema(nodes, "products") }),
      Endpoint.get(Product, { include: true, fields: true, errors: [NotFound] })
    )
  )
  .add(
    Group.make(
      "paged",
      Endpoint.list(PagedProduct, { path: "/paged/products", include: true }),
      Endpoint.get(PagedProduct, {
        path: "/paged/products/:id",
        include: true,
        errors: [NotFound],
      })
    )
  )
  .add(
    Group.make(
      CartItem,
      Endpoint.list(CartItem, { query: JsonApiQuery.querySchema(nodes, "cartItems") })
    )
  )
  .add(Group.make(Seller, Endpoint.list(Seller)))
  .prefix("/api");

// ─── The world: a seeded backend, the derived handlers, an in-process server ──

const Seed = Schema.Struct({ collection: Schema.String, id: Schema.String, value: Schema.Unknown });
type Seed = typeof Seed.Type;
const decodeSeed = Schema.decodeUnknownSync(Seed);
const decodeSeedDelete = Schema.decodeUnknownSync(
  Schema.Struct({ collection: Schema.String, id: Schema.String })
);

const seeds: ReadonlyArray<Seed> = [
  { collection: "categories", id: "c-audio", value: { id: "c-audio", name: "Audio" } },
  {
    collection: "products",
    id: "p-1",
    value: { id: "p-1", categoryId: "c-audio", name: "Desk", priceCents: 300 },
  },
  {
    collection: "products",
    id: "p-2",
    value: { id: "p-2", categoryId: "c-audio", name: "Lamp", priceCents: 100 },
  },
  {
    collection: "products",
    id: "p-3",
    value: { id: "p-3", categoryId: "c-audio", name: "Chair", priceCents: 200 },
  },
  { collection: "variants", id: "v-1", value: { id: "v-1", productId: "p-1", sku: "DSK-1" } },
  { collection: "variants", id: "v-2", value: { id: "v-2", productId: "p-1", sku: "DSK-2" } },
  { collection: "variants", id: "v-3", value: { id: "v-3", productId: "p-2", sku: "LMP-1" } },
  { collection: "offers", id: "of-1", value: { id: "of-1", variantId: "v-1", priceCents: 290 } },
  { collection: "offers", id: "of-2", value: { id: "of-2", variantId: "v-1", priceCents: 280 } },
  {
    collection: "reviews",
    id: "r-1",
    value: { id: "r-1", productId: "p-1", body: "Solid", createdAt: "2026-01-01T00:00:00.000Z" },
  },
  {
    collection: "reviews",
    id: "r-2",
    value: { id: "r-2", productId: "p-1", body: "Sturdy", createdAt: "2026-02-01T00:00:00.000Z" },
  },
  {
    collection: "cartItems",
    id: "ci-1",
    value: { id: "ci-1", userId: "u1", variantId: "v-1", qty: 2 },
  },
  {
    collection: "cartItems",
    id: "ci-2",
    value: { id: "ci-2", userId: "u2", variantId: "v-3", qty: 1 },
  },
  { collection: "sellers", id: "s-1", value: { id: "s-1", name: "Acme" } },
  { collection: "contracts", id: "k-1", value: { id: "k-1", sellerId: "s-1", terms: "net 30" } },
];

/** How the world's handlers find a request's identity: a hand-written `context`, or a resolver. */
type IdentitySeam =
  | Pick<RestHandlers.ContextOptions, "context">
  | Pick<RestHandlers.IdentityOptions, "identity" | "clientGroupId">;

/** The identity seam: a header the app trusts (a test stand-in for a verified session). */
const byHeader: IdentitySeam = {
  context: (request) => {
    const user = request.headers["x-user"];
    return Effect.succeed(
      Predicate.isString(user)
        ? { clientGroupId: Protocol.ClientGroupId.make("http"), identity: user }
        : { clientGroupId: Protocol.ClientGroupId.make("http") }
    );
  },
};

const makeWorld = (
  policy: Authorization.AuthPolicy = fullPolicy,
  seam: IdentitySeam = byHeader,
  pageSize: JsonApiQuery.PageSize | "unbounded" = "unbounded"
) =>
  Effect.gen(function* () {
    const memory = yield* MemoryBackend.make({
      "seed/put": (args, writer) => {
        const seed = decodeSeed(args);
        return writer.put(seed.collection, Protocol.RowId.make(seed.id), seed.value);
      },
      "seed/del": (args, writer) => {
        const seed = decodeSeedDelete(args);
        return writer.del(seed.collection, Protocol.RowId.make(seed.id));
      },
    });
    yield* memory.applyMutations(
      { clientGroupId: Protocol.ClientGroupId.make("seed") },
      seeds.map((seed, index) => ({
        clientId: "seed",
        mutationId: Protocol.MutationId.make(index + 1),
        mutator: "seed/put",
        args: seed,
        createdAt: 0,
      }))
    );
    // Count backend calls, so "before any backend call" is a fact, not a hope.
    let calls = 0;
    const backend: Backend.Backend = {
      ...memory,
      evaluate: (context, subset) => {
        calls++;
        return memory.evaluate(context, subset);
      },
      getRows: (context, collection, ids) => {
        calls++;
        return memory.getRows(context, collection, ids);
      },
    };
    const options = {
      nodes,
      backend,
      policy,
      ...seam,
      prefix: "/api",
      pageSize,
      notFound: (_id: string) => new NotFound(),
    } satisfies RestHandlers.ServiceOptions<NotFound>;
    const rest = RestHandlers.make(options);
    const groups = Layer.mergeAll(
      RestHandlers.layer(api, "products", Product, options),
      RestHandlers.layer(api, "paged", PagedProduct, options),
      RestHandlers.layer(api, "cartItems", CartItem, options),
      RestHandlers.layer(api, "sellers", Seller, options)
    );
    const app = HttpApiBuilder.layer(api).pipe(
      Layer.provide(groups.pipe(Layer.provide(Middleware.layer))),
      Layer.provide(Middleware.layer),
      Layer.provide(HttpServer.layerServices)
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(app, { disableLogger: true })),
      ({ dispose }) => awaitPromise(dispose).pipe(Effect.orDie)
    );

    // Every served body is decoded as a JSON:API document, so a malformed one fails the test.
    const getDocument = (path: string, user?: string, headers?: Record<string, string>) =>
      awaitPromise(async () => {
        const response = await handler(
          new Request(`http://shop.test${path}`, {
            headers: {
              accept: "application/vnd.api+json",
              ...Defined.fields({ "x-user": user }),
              ...headers,
            },
          })
        );
        const json: unknown = await response.json();
        return { status: response.status, json };
      }).pipe(
        Effect.flatMap(({ status, json }) =>
          Effect.map(decodeDocument(json), (body) => ({ status, body }))
        )
      );
    return { rest, options, getDocument, memory, calls: () => calls };
  });

const ids = (resources: ReadonlyArray<{ readonly id: string }>) =>
  resources.map((resource) => resource.id);

// Each narrowing below decodes the variant it expects and throws on any other,
// which fails the test.
const decodeResources = Schema.decodeUnknownSync(Schema.Array(ResourceObject));
const decodeResource = Schema.decodeUnknownSync(ResourceObject);
const decodeIdentifier = Schema.decodeUnknownSync(ResourceIdentifier);
const decodeLink = Schema.decodeUnknownSync(Schema.String);

/** The document's primary data as a list of resources. */
const many = (document: JsonApiDocument): ReadonlyArray<ResourceObject> =>
  decodeResources(document.data);

/** The document's primary data as one resource. */
const one = (document: JsonApiDocument): ResourceObject => decodeResource(document.data);

/** The document's compound `included` resources. */
const included = (document: JsonApiDocument): ReadonlyArray<ResourceObject> =>
  defined(document.included);

/** The document's first error. */
const firstError = (document: JsonApiDocument) => defined(document.errors?.[0]);

/** The document's `links.next`, as a URL. */
const nextLink = (document: JsonApiDocument): string => decodeLink(document.links?.["next"]);
const encodedAfter = (after: Subset.After): string => encodeURIComponent(Subset.encodeAfter(after));

/** A resource's relationship by name. */
const relationship = (resource: ResourceObject, name: string) =>
  defined(resource.relationships?.[name]);

/** The identifier a resource's to-one relationship links to. */
const toOne = (resource: ResourceObject, name: string) =>
  decodeIdentifier(relationship(resource, name).data);

/** A resource's attributes. */
const attributesOf = (resource: ResourceObject) => defined(resource.attributes);

const reviewLinks = (id: string) => ({
  self: `/api/products/${id}/relationships/reviews`,
  related: `/api/products/${id}/reviews`,
});

/** The products list from `offset`, from a world whose lists take `maxOffset`. */
const getOffset = Effect.fnUntraced(function* (offset: number, maxOffset?: number) {
  const { getDocument } = yield* makeWorld(fullPolicy, byHeader, {
    default: 2,
    max: 3,
    ...Defined.fields({ maxOffset }),
  });
  return yield* getDocument(`/api/products?page[offset]=${offset}`);
});

describe("RestHandlers over the read path", () => {
  it.effect(
    "lists a collection in Subset.apply's order with every declared relationship's linkage",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument } = yield* makeWorld();
          const { status, body } = yield* getDocument("/api/products?sort=name");
          expect(status).toBe(200);
          expect(ids(many(body))).toEqual(["p-3", "p-1", "p-2"]);
          expect(many(body)[1]).toEqual({
            type: "products",
            id: "p-1",
            attributes: { name: "Desk", priceCents: 300 },
            relationships: {
              category: { data: { type: "categories", id: "c-audio" } },
              variants: {
                data: [
                  { type: "variants", id: "v-1" },
                  { type: "variants", id: "v-2" },
                ],
              },
              // The paginated node edge under a `many` declaration: links, and
              // its rows' linkage in the edge's declared order (`-createdAt`).
              reviews: {
                links: reviewLinks("p-1"),
                data: [
                  { type: "reviews", id: "r-2" },
                  { type: "reviews", id: "r-1" },
                ],
              },
            },
          });
          // Linkage was resolved, but nothing was asked to be included.
          expect(body).not.toHaveProperty("included");
          expect(body.links).toEqual({ self: "/api/products?sort=name" });
        })
      )
  );

  it.effect("resolves includes in two phases and compounds them, filters through the grammar", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument } = yield* makeWorld();
        const { status, body } = yield* getDocument(
          "/api/products?include=variants,category&filter[priceCents][gt]=150&sort=-priceCents"
        );
        expect(status).toBe(200);
        expect(ids(many(body))).toEqual(["p-1", "p-3"]);
        expect(included(body).map((result) => `${result.type}/${result.id}`)).toEqual([
          "categories/c-audio",
          "variants/v-1",
          "variants/v-2",
        ]);
        expect(body.links).toEqual({
          self: "/api/products?include=category%2Cvariants&filter[priceCents][gt]=150&sort=-priceCents",
        });
      })
    )
  );

  it.effect("gives included resources the linkage their own resource declares", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument } = yield* makeWorld();
        // An included variant declares `offers: many`, so it must carry it.
        const cart = yield* getDocument("/api/cartItems?include=variant", "u1");
        expect(cart.status).toBe(200);
        expect(cart.body.included).toEqual([
          {
            type: "variants",
            id: "v-1",
            attributes: { sku: "DSK-1" },
            relationships: {
              offers: {
                data: [
                  { type: "offers", id: "of-1" },
                  { type: "offers", id: "of-2" },
                ],
              },
            },
          },
        ]);
        // A parent with no edge rows still carries the relationship, empty.
        const bare = yield* getDocument("/api/products/p-2?include=variants");
        expect(bare.status).toBe(200);
        expect(relationship(defined(included(bare.body)[0]), "offers")).toEqual({ data: [] });
      })
    )
  );

  it.effect("serves rows whose ids are the names of an object's own members", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument, memory } = yield* makeWorld();
        const odd = ["constructor", "toString", "__proto__"];
        const rows: ReadonlyArray<Seed> = [
          {
            collection: "products",
            id: "p-4",
            value: { id: "p-4", categoryId: "c-audio", name: "Odd", priceCents: 1 },
          },
          ...odd.map((id) => ({
            collection: "variants",
            id,
            value: { id, productId: "p-4", sku: id },
          })),
          {
            collection: "offers",
            id: "of-3",
            value: { id: "of-3", variantId: "__proto__", priceCents: 5 },
          },
        ];
        yield* memory.applyMutations(
          { clientGroupId: Protocol.ClientGroupId.make("seed") },
          rows.map((row, index) => ({
            clientId: "odd",
            mutationId: Protocol.MutationId.make(index + 1),
            mutator: "seed/put",
            args: row,
            createdAt: 0,
          }))
        );
        const { status, body } = yield* getDocument("/api/products/p-4?include=variants");
        expect(status).toBe(200);
        expect(
          included(body).map((variant) => [variant.id, relationship(variant, "offers").data])
        ).toEqual([
          ["__proto__", [{ type: "offers", id: "of-3" }]],
          ["constructor", []],
          ["toString", []],
        ]);
      })
    )
  );

  it.effect("serves a paginated node edge under either declaration", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument } = yield* makeWorld();
        // `Relationship.many`: included in the edge's order, linkage beside the links.
        const asMany = yield* getDocument("/api/products/p-1?include=reviews");
        expect(asMany.status).toBe(200);
        expect(relationship(one(asMany.body), "reviews")).toEqual({
          links: reviewLinks("p-1"),
          data: [
            { type: "reviews", id: "r-2" },
            { type: "reviews", id: "r-1" },
          ],
        });
        expect(ids(included(asMany.body))).toEqual(["r-2", "r-1"]);
        // `Relationship.paginated`: links only on a plain list and get...
        const paged = yield* getDocument("/api/paged/products");
        expect(paged.status).toBe(200);
        expect(many(paged.body).map((result) => relationship(result, "reviews"))).toEqual(
          ["p-1", "p-2", "p-3"].map((id) => ({ links: reviewLinks(id) }))
        );
        const single = yield* getDocument("/api/paged/products/p-1");
        expect(single.status).toBe(200);
        expect(relationship(one(single.body), "reviews")).toEqual({ links: reviewLinks("p-1") });
        // ...and `include=` refused by the endpoint's own codec.
        const refused = yield* getDocument("/api/paged/products?include=reviews");
        expect(refused.status).toBe(400);
        expect(firstError(refused.body).source).toEqual({ parameter: "include" });
      })
    )
  );

  it.effect("touches no collection the resource does not declare", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument, calls } = yield* makeWorld(narrowPolicy);
        // `sellers` has a `contracts` edge and the policy knows no `contracts`:
        // the resource declares no relationships, so one phase and a 200,
        // whose rows and `meta.total` come from one counted evaluation.
        const before = calls();
        const listed = yield* getDocument("/api/sellers");
        expect(listed.status).toBe(200);
        expect(listed.body.data).toEqual([
          { type: "sellers", id: "s-1", attributes: { name: "Acme" } },
        ]);
        expect(calls() - before).toBe(1);
        // `products` links to `categories` by key alone; the policy's silence
        // on `categories` costs nothing until a request names it.
        const linked = yield* getDocument("/api/products");
        expect(linked.status).toBe(200);
        expect(toOne(defined(many(linked.body)[0]), "category").id).toBe("c-audio");
        const named = yield* getDocument("/api/products?include=category");
        expect(named.status).toBe(403);
        expect(firstError(named.body).detail).toContain('"categories"');
      })
    )
  );

  it.effect("authorizes a whole batch before evaluating any of it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument, calls } = yield* makeWorld(narrowPolicy);
        // Phase 2 is one batch: the declared `variants` and `reviews` linkage
        // subsets first, then the requested `categories`. The last is denied,
        // so the phase evaluates nothing — only phase 1's one counted call
        // (rows and total together) happens.
        const before = calls();
        const { status } = yield* getDocument("/api/products?include=category");
        expect(status).toBe(403);
        expect(calls() - before).toBe(1);
      })
    )
  );

  it.effect(
    "pages by keyset cursor: links.next carries the last row's key, a short page has none",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument } = yield* makeWorld();
          const first = yield* getDocument("/api/products?sort=name&page[limit]=2");
          expect(ids(many(first.body))).toEqual(["p-3", "p-1"]);
          const next = `/api/products?sort=name&page[limit]=2&page[after]=${encodedAfter({ id: "p-1", values: ["Desk"] })}`;
          expect(nextLink(first.body)).toBe(next);
          const second = yield* getDocument(next);
          expect(ids(many(second.body))).toEqual(["p-2"]);
          expect(second.body.links).toEqual({ self: next });

          const legacy = yield* getDocument(
            "/api/products?sort=name&page[limit]=2&page[after]=p-1"
          );
          expect(ids(many(legacy.body))).toEqual(["p-2"]);
          expect(legacy.body.links).toEqual({
            self: "/api/products?sort=name&page[limit]=2&page[after]=p-1",
          });
        })
      )
  );

  it.effect(
    "a keyset next link survives deletion of its cursor row and malformed tokens are 400s",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument, memory } = yield* makeWorld();
          const first = yield* getDocument("/api/products?sort=name&page[limit]=2");
          const next = nextLink(first.body);
          yield* memory.applyMutations({ clientGroupId: Protocol.ClientGroupId.make("seed") }, [
            {
              clientId: "seed",
              mutationId: Protocol.MutationId.make(seeds.length + 1),
              mutator: "seed/del",
              args: { collection: "products", id: "p-1" },
              createdAt: 0,
            },
          ]);
          const second = yield* getDocument(next);
          expect(second.status).toBe(200);
          expect(ids(many(second.body))).toEqual(["p-2"]);

          const legacy = yield* getDocument(
            "/api/products?sort=name&page[limit]=2&page[after]=p-1"
          );
          expect(ids(many(legacy.body))).toEqual([]);

          yield* Effect.forEach(
            ["~legation:after:v1:not-json", Subset.encodeAfter({ id: "p-1", values: [] })],
            (cursor) =>
              Effect.map(
                getDocument(`/api/products?sort=name&page[after]=${encodeURIComponent(cursor)}`),
                (rejected) => {
                  expect(rejected.status).toBe(400);
                  expect(firstError(rejected.body).source).toEqual({ parameter: "page[after]" });
                }
              ),
            { concurrency: 1, discard: true }
          );
        })
      )
  );

  it.effect(
    "pages by offset: links stay in the offset idiom, a short page has no next but keeps prev",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument } = yield* makeWorld();
          const first = yield* getDocument("/api/products?sort=name&page[offset]=0&page[limit]=2");
          expect(ids(many(first.body))).toEqual(["p-3", "p-1"]);
          expect(first.body.links).toEqual({
            self: "/api/products?sort=name&page[limit]=2&page[offset]=0",
            next: "/api/products?sort=name&page[limit]=2&page[offset]=2",
          });
          const second = yield* getDocument(nextLink(first.body));
          expect(ids(many(second.body))).toEqual(["p-2"]);
          expect(second.body.links).toEqual({
            self: "/api/products?sort=name&page[limit]=2&page[offset]=2",
            prev: "/api/products?sort=name&page[limit]=2&page[offset]=0",
          });
          // An offset past every row is a valid, empty page — never a fallthrough
          // or an error; the server has no coverage concept, only the façade does.
          const empty = yield* getDocument("/api/products?sort=name&page[offset]=50&page[limit]=2");
          expect(empty.status).toBe(200);
          expect(empty.body.data).toEqual([]);
        })
      )
  );

  it.effect("pages a list that names no page[limit] and refuses one past the maximum", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument } = yield* makeWorld(fullPolicy, byHeader, { default: 2, max: 3 });
        const first = yield* getDocument("/api/products?sort=name");
        expect(ids(many(first.body))).toEqual(["p-3", "p-1"]);
        expect(first.body.links).toEqual({
          self: "/api/products?sort=name",
          next: `/api/products?sort=name&page[limit]=2&page[after]=${encodedAfter({ id: "p-1", values: ["Desk"] })}`,
        });
        expect(first.body.meta).toEqual({ total: 3 });
        const most = yield* getDocument("/api/products?sort=name&page[limit]=3");
        expect(ids(many(most.body))).toEqual(["p-3", "p-1", "p-2"]);
        const { status, body } = yield* getDocument("/api/products?page[limit]=4");
        expect(status).toBe(400);
        expect(firstError(body).source).toEqual({ parameter: "page[limit]" });
      })
    )
  );

  it.effect("refuses an offset past the maximum, which defaults to 10,000", () =>
    Effect.scoped(
      Effect.gen(function* () {
        expect((yield* getOffset(10_000)).status).toBe(200);
        const refused = yield* getOffset(10_001);
        expect(refused.status).toBe(400);
        expect(firstError(refused.body).source).toEqual({ parameter: "page[offset]" });
        expect((yield* getOffset(5, 4)).status).toBe(400);
        expect((yield* getOffset(10_001, 20_000)).status).toBe(200);
      })
    )
  );

  it.effect("rejects page[offset] and page[after] together", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument } = yield* makeWorld();
        const { status, body } = yield* getDocument("/api/products?page[offset]=1&page[after]=p-1");
        expect(status).toBe(400);
        expect(firstError(body).source).toEqual({ parameter: "page[offset]" });
      })
    )
  );

  it.effect(
    "projects fields[type] at serialisation while the backend was asked for full rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument } = yield* makeWorld();
          const { status, body } = yield* getDocument(
            "/api/products?fields[products]=name,category&include=variants&fields[variants]="
          );
          expect(status).toBe(200);
          expect(
            many(body).every((result) => Record.keys(attributesOf(result)).join() === "name")
          ).toBe(true);
          // A relationship is a field too: named, its linkage survives the projection.
          expect(toOne(defined(many(body)[0]), "category").id).toBe("c-audio");
          expect(
            included(body).every((result) => Record.isEmptyReadonlyRecord(attributesOf(result)))
          ).toBe(true);
        })
      )
  );

  it.effect(
    "gets one resource as filter[id], first 1, and 404s through the endpoint's own error",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument } = yield* makeWorld();
          const found = yield* getDocument("/api/products/p-2?include=variants");
          expect(found.status).toBe(200);
          expect(one(found.body).id).toBe("p-2");
          expect(ids(included(found.body))).toEqual(["v-3"]);
          expect(found.body.links).toEqual({
            self: "/api/products/p-2?include=variants",
          });
          const missing = yield* getDocument("/api/products/p-9");
          expect(missing.status).toBe(404);
          expect(firstError(missing.body)).toMatchObject({ status: "404", code: "not_found" });
        })
      )
  );

  it.effect(
    "scopes private collections through the auth policy: anonymous is empty, a user sees their rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument } = yield* makeWorld();
          const anonymous = yield* getDocument("/api/cartItems");
          expect(anonymous.status).toBe(200);
          expect(anonymous.body.data).toEqual([]);
          const mine = yield* getDocument("/api/cartItems?include=variant", "u1");
          expect(ids(many(mine.body))).toEqual(["ci-1"]);
          expect(ids(included(mine.body))).toEqual(["v-1"]);
          // A filter for someone else's rows only narrows what the policy allows.
          const theirs = yield* getDocument("/api/cartItems?filter[userId]=u2", "u1");
          expect(theirs.body.data).toEqual([]);
        })
      )
  );

  it.effect(
    "answers a filter over an undeclared field with the codec's 400 before any backend call",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { getDocument, calls } = yield* makeWorld();
          const before = calls();
          const { status, body } = yield* getDocument("/api/products?filter[name]=Desk");
          expect(status).toBe(400);
          expect(firstError(body)).toMatchObject({
            status: "400",
            source: { parameter: "filter[name]" },
          });
          expect(calls()).toBe(before);
          // The graph checks before decoding name their parameter too.
          const include = yield* getDocument("/api/products?include=owner");
          expect(include.status).toBe(400);
          expect(firstError(include.body).source).toEqual({ parameter: "include" });
          const sorted = yield* getDocument("/api/products/p-1?sort=name");
          expect(sorted.status).toBe(400);
          expect(firstError(sorted.body).source).toEqual({ parameter: "sort" });
          expect(calls()).toBe(before);
        })
      )
  );

  it.effect("composes the node service with ResourceService.authorize over every read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { options } = yield* makeWorld();
        const authorized = ResourceService.authorize(
          Product,
          RestHandlers.service(Product, options),
          {
            read: {
              visible: (value) =>
                Effect.succeed(value.id === "p-2" ? Option.none() : Option.some(value)),
              hidden: (_id) => new NotFound(),
            },
          }
        );
        const list = authorized.list;
        const findMany = authorized.findMany;
        assert(list !== undefined && findMany !== undefined);
        const request = HttpServerRequest.fromWeb(new Request("http://shop.test/api/products"));
        const inRequest = Effect.provideService(HttpServerRequest.HttpServerRequest, request);
        const page = yield* list({}).pipe(inRequest);
        expect(page.items.map((value) => value.id)).toEqual(["p-1", "p-3"]);
        expect(page.total).toBe(3);
        const loaded = yield* findMany(["p-1", "p-2"]).pipe(inRequest);
        expect(loaded.map((value) => value.id)).toEqual(["p-1"]);
        const hidden = yield* Effect.flip(
          authorized.find(Product.Id.make("p-2"), {}).pipe(inRequest)
        );
        expect(hidden).toBeInstanceOf(NotFound);
      })
    )
  );

  it.effect("refuses a resource the node graph cannot serve when the handler is built", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { rest } = yield* makeWorld();
        const Secret = Resource.make("secrets", { attributes: { name: Schema.String } });
        expect(() => rest.list(Secret)).toThrow(/no node "secrets"/);
        const Mislinked = Resource.make("sellers", {
          attributes: { name: Schema.String },
          relationships: { owner: Relationship.one(() => Category) },
        });
        expect(() => rest.list(Mislinked)).toThrow(/"owner".*not an edge/);
        const Miskinded = Resource.make("sellers", {
          attributes: { name: Schema.String },
          relationships: { contracts: Relationship.one(() => Category) },
        });
        expect(() => rest.list(Miskinded)).toThrow(
          /"contracts".*"one" but the node edge is "many"/
        );
      })
    )
  );
});

/** A resolver that verifies a `session=<user>` cookie and records every request it sees. */
const cookieResolver = (
  seen: Ref.Ref<ReadonlyArray<Authorization.IdentityRequest>>
): Authorization.IdentityResolver => ({
  resolve: (request: Authorization.IdentityRequest) =>
    Ref.update(seen, (requests) => [...requests, request]).pipe(
      Effect.as(
        Option.getOrUndefined(
          Option.flatMap(request.credentials.header("cookie"), (cookie) =>
            Option.fromNullishOr(/(?:^|; )session=([^;]+)/.exec(cookie)?.[1])
          )
        )
      )
    ),
});

describe("RestHandlers identity through the IdentityResolver", () => {
  it.effect("presents the request's cookie to the resolver, under the client group http", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<Authorization.IdentityRequest>>([]);
        const { getDocument } = yield* makeWorld(fullPolicy, { identity: cookieResolver(seen) });
        const signedIn = yield* getDocument("/api/cartItems", undefined, {
          cookie: "theme=dark; session=u1",
        });
        expect(signedIn.status).toBe(200);
        expect(ids(many(signedIn.body))).toEqual(["ci-1"]);
        const [request] = yield* Ref.get(seen);
        expect(request?.clientGroupId).toBe("http");
        expect(request?.credentials.header("Cookie")).toEqual(
          Option.some("theme=dark; session=u1")
        );
        // No cookie: the resolver sees no credentials and the policy's empty allow-set answers.
        const anonymous = yield* getDocument("/api/cartItems");
        expect(anonymous.status).toBe(200);
        expect(anonymous.body.data).toEqual([]);
        expect((yield* Ref.get(seen))[1]?.credentials.header("cookie")).toEqual(Option.none());
      })
    )
  );

  it.effect("names the configured client group and fails a refusing resolver with a 403", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<Authorization.IdentityRequest>>([]);
        const named = yield* makeWorld(fullPolicy, {
          identity: cookieResolver(seen),
          clientGroupId: Protocol.ClientGroupId.make("rest"),
        });
        yield* named.getDocument("/api/cartItems", undefined, { cookie: "session=u2" });
        expect((yield* Ref.get(seen)).map((request) => request.clientGroupId)).toEqual(["rest"]);

        const refusing = yield* makeWorld(fullPolicy, {
          identity: {
            resolve: () => Effect.fail(new AuthorizationError({ message: "session revoked" })),
          },
        });
        const refused = yield* refusing.getDocument("/api/cartItems");
        expect(refused.status).toBe(403);
        expect(firstError(refused.body).detail).toBe("session revoked");
      })
    )
  );

  it.effect("leaves every request anonymous without a resolver", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { getDocument } = yield* makeWorld(fullPolicy, {});
        const { status, body } = yield* getDocument("/api/cartItems", "u1", {
          cookie: "session=u1",
        });
        expect(status).toBe(200);
        expect(body.data).toEqual([]);
      })
    )
  );
});
