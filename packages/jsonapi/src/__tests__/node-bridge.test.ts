/**
 * NodeBridge tests: JSON:API resource definitions bridge into the node
 * graph — one/optional → one-edges with derived key fields, promoted key
 * attributes (`options.edges`) close the acyclic-graph gap, many/paginated
 * inverses discover across bridged one-edges, paginated order is required
 * — and the bridged registry drives a real Client read end to end.
 */
import { assert, describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as R from "effect/Record";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Filter, Relationship, Resource, Sort } from "@thomasfosterau/effect-jsonapi";
import {
  Authorization,
  Client,
  ClientStore,
  FilterPolicy,
  MemoryBackend,
  Mutation,
  Node,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import * as NodeBridge from "../NodeBridge.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";
import { Protocol } from "@thomasfosterau/legation/internal";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeIdentifiedRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: Schema.String }))
);

// The commerce trio, declared once as JSON:API resources. The graph is
// acyclic (the library's resource types expand eagerly): products point at
// reviews, and a review carries its `productId` as a plain attribute that
// the bridge promotes to a one-edge.
const Category = Resource.make("categories", {
  attributes: { name: Schema.NonEmptyString },
});

const Review = Resource.make("reviews", {
  attributes: {
    body: Schema.String,
    createdAt: Schema.String,
    productId: Schema.String,
  },
});

const Product = Resource.make("products", {
  attributes: { name: Schema.NonEmptyString },
  relationships: {
    category: Relationship.one(() => Category),
    reviews: Relationship.paginated(() => Review),
  },
});

const bridgeOptions = {
  products: { order: { reviews: ["-createdAt"] } },
  reviews: { edges: { product: { target: "products", via: "productId" } } },
} satisfies Record<string, NodeBridge.FromResourceOptions>;

describe("NodeBridge.fromResource", () => {
  it("bridges one relationships to one-edges with the derived key field", () => {
    const node = NodeBridge.fromResource(Category);
    expect(node.type).toBe("categories");
    expect(R.keys(node.attributes)).toEqual(["name"]);

    const withEdge = NodeBridge.fromResource(
      Resource.make("profiles", {
        attributes: { bio: Schema.String },
        relationships: { category: Relationship.one(() => Category) },
      })
    );
    expect(withEdge.edges["category"]).toEqual({
      _tag: "one",
      target: "categories",
      via: "categoryId",
    });
    // The one-edge key joins the derivable set (ADR-0023).
    expect([...Node.derivableSet(withEdge)]).toEqual(["categoryId"]);
  });

  it("bridges optional relationships as one-edges, honouring via overrides", () => {
    const Profile = Resource.make("profiles", {
      attributes: { bio: Schema.String },
      relationships: { avatar: Relationship.optional(() => Category) },
    });
    expect(NodeBridge.fromResource(Profile).edges["avatar"]).toEqual({
      _tag: "one",
      target: "categories",
      via: "avatarId",
    });
    expect(
      NodeBridge.fromResource(Profile, { via: { avatar: "avatar_ref" } }).edges["avatar"]
    ).toEqual({ _tag: "one", target: "categories", via: "avatar_ref" });
  });

  it("promotes a key attribute to a one-edge and moves it out of attributes", () => {
    const node = NodeBridge.fromResource(Review, bridgeOptions.reviews);
    expect(node.edges["product"]).toEqual({
      _tag: "one",
      target: "products",
      via: "productId",
    });
    // The promoted attribute now lives on the edge, not in attributes.
    expect(Arr.sort(R.keys(node.attributes), Order.String)).toEqual(["body", "createdAt"]);
    expect([...Node.derivableSet(node)]).toEqual(["productId"]);
  });

  it("passes hint keys through to the node", () => {
    const node = NodeBridge.fromResource(Review, {
      ...bridgeOptions.reviews,
      hintKeys: ["tenantId"],
    });
    expect(Arr.sort(Node.derivableSet(node), Order.String)).toEqual(["productId", "tenantId"]);
  });

  it("rejects a paginated relationship without an order", () => {
    expect(() => NodeBridge.fromResource(Product, { inverses: { reviews: "product" } })).toThrow(
      /stable order/
    );
  });

  it("standalone discovery sees only the target's own relationships", () => {
    // Review's one-edge back is option-declared, invisible to fromResource.
    expect(() => NodeBridge.fromResource(Product, bridgeOptions.products)).toThrow(
      /no inverse found/
    );
    // Naming the inverse explicitly always works.
    const node = NodeBridge.fromResource(Product, {
      ...bridgeOptions.products,
      inverses: { reviews: "product" },
    });
    expect(node.edges["reviews"]).toEqual({
      _tag: "paginated",
      target: "reviews",
      inverse: "product",
      order: ["-createdAt"],
    });
  });
});

describe("NodeBridge.registry", () => {
  it("discovers inverses across bridged one-edges, declared ones included", () => {
    const nodes = NodeBridge.registry([Category, Product, Review], bridgeOptions);
    expect(Arr.sort(nodes.nodes.keys(), Order.String)).toEqual([
      "categories",
      "products",
      "reviews",
    ]);
    expect(defined(nodes.nodes.get("products")).edges["reviews"]).toEqual({
      _tag: "paginated",
      target: "reviews",
      inverse: "product",
      order: ["-createdAt"],
    });
    // The engine registry carries the joins edge-for-edge.
    const product = nodes.collections.get("products");
    assert(product?.relationships !== undefined);
    expect(
      Arr.sort(
        product.relationships.map((rel) => rel.name),
        Order.String
      )
    ).toEqual(["category", "reviews"]);
  });

  it("rejects an ambiguous inverse, naming the candidates", () => {
    const Message = Resource.make("messages", {
      attributes: { senderId: Schema.String, recipientId: Schema.String },
    });
    const Account = Resource.make("accounts", {
      attributes: { name: Schema.String },
      relationships: { messages: Relationship.many(() => Message) },
    });
    const edges = {
      sender: { target: "accounts", via: "senderId" },
      recipient: { target: "accounts", via: "recipientId" },
    };
    expect(() => NodeBridge.registry([Message, Account], { messages: { edges } })).toThrow(
      /"sender", "recipient"/
    );
    const nodes = NodeBridge.registry([Message, Account], {
      messages: { edges },
      accounts: { inverses: { messages: "recipient" } },
    });
    expect(defined(nodes.nodes.get("accounts")).edges["messages"]).toEqual({
      _tag: "many",
      target: "messages",
      inverse: "recipient",
    });
  });

  it("surfaces graph mismatches at close time", () => {
    // Product's category edge targets a resource missing from the graph.
    expect(() => NodeBridge.registry([Product, Review], bridgeOptions)).toThrow();
  });
});

// ─── End to end: the bridged graph drives a Client read ─────────────────────

const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

const eventually = <A>(read: Effect.Effect<A>, until: (value: A) => boolean) => {
  const attempt = (n: number): Effect.Effect<A> =>
    n === 500
      ? Effect.die(new TestFailure({ message: "eventually: condition never held" }))
      : Effect.filterOrElse(read, until, () => Effect.andThen(sleepReal(10), attempt(n + 1)));
  return attempt(0);
};

describe("a bridged registry over a real engine", () => {
  it.effect("windowed includes resolve through bridged edges", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nodes = NodeBridge.registry([Category, Product, Review], bridgeOptions);

        const productSet = Mutation.make("product/set", Schema.Unknown);
        const reviewSet = Mutation.make("review/set", Schema.Unknown);
        const mutations = Mutation.registry([
          {
            mutator: productSet,
            local: (args, writer) =>
              writer.put("products", Protocol.RowId.make(decodeIdentified(args).id), args),
          },
          {
            mutator: reviewSet,
            local: (args, writer) =>
              writer.put("reviews", Protocol.RowId.make(decodeIdentified(args).id), args),
          },
        ]);

        const backend = yield* MemoryBackend.make(
          MemoryBackend.validatedHandlers([
            MemoryBackend.handler(productSet, (args, writer) =>
              writer.put("products", Protocol.RowId.make(decodeIdentified(args).id), args)
            ),
            MemoryBackend.handler(reviewSet, (args, writer) =>
              writer.put("reviews", Protocol.RowId.make(decodeIdentified(args).id), args)
            ),
          ])
        );
        const server = yield* Server.make({
          backend,
          auth: {
            policy: Authorization.policy({
              products: Authorization.allowAll,
              reviews: Authorization.allowAll,
              categories: Authorization.allowAll,
            }),
          },
        });
        const store = yield* ClientStore.makeMemory;
        const transport = yield* Transport.makeInMemory(
          server.handler,
          Protocol.ClientGroupId.make("group-bridge")
        );
        const { client } = yield* Client.make({
          nodes,
          mutations,
          clientId: "client-bridge",
          clientGroupId: Protocol.ClientGroupId.make("group-bridge"),
          syncLoop: { pushDebounce: "10 millis" },
        }).pipe(
          Effect.provideService(ClientStore.ClientStore, store),
          Effect.provideService(Transport.ClientTransport, transport)
        );

        yield* client.mutate("product/set", { id: "p-1", name: "Desk", categoryId: "c-1" });
        yield* Effect.forEach(
          [
            ["r-1", "2026-01-01"],
            ["r-2", "2026-03-01"],
            ["r-3", "2026-02-01"],
          ] as const,
          ([id, at]) =>
            client.mutate("review/set", { id, body: id, createdAt: at, productId: "p-1" }),
          { concurrency: 1, discard: true }
        );

        const latest = yield* Ref.make<ReadonlyArray<{ id: string }>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(
            client.observe({ collection: "products", include: { reviews: { first: 2 } } }),
            (rows) => Ref.set(latest, decodeIdentifiedRows(rows[0]?.related["reviews"] ?? []))
          ).pipe(Effect.ignore)
        );
        // The bridged paginated edge windows the join: newest two, edge order.
        const reviews = yield* eventually(Ref.get(latest), (rows) => rows.length === 2);
        expect(reviews.map((row) => row.id)).toEqual(["r-2", "r-3"]);
      })
    )
  );
});

describe("NodeBridge filterable set", () => {
  it("reads the resource's own declaration; relationship filters land on the key field", () => {
    const Author = Resource.make("authors", { attributes: { name: Schema.String } });
    const Article = Resource.make("articles", {
      attributes: {
        title: Schema.String.pipe(Filter.able(["eq", "in"]), Sort.able()),
        words: Resource.attribute(Schema.Int, { filter: true, sort: true }),
        rating: Schema.NullOr(Schema.Finite.pipe(Filter.able(["gte", "isnull"]))),
        body: Schema.String,
        publishedAt: Schema.String.pipe(Filter.able(["gt", "lt"])),
      },
      relationships: { author: Relationship.one(() => Author, { filter: ["eq", "in", "isnull"] }) },
    });
    const node = NodeBridge.fromResource(Article, {
      // The option overrides a field's declaration: the kind no schema can tell.
      filterable: { publishedAt: { operators: ["gt", "lt"], kind: "instant" } },
      sortable: ["publishedAt"],
    });
    expect(node.filterable).toEqual({
      id: { kind: "text", operators: ["eq", "in"] },
      authorId: { kind: "text", operators: ["eq", "in", "isnull"] },
      title: { kind: "text", operators: ["eq", "in"] },
      words: { kind: "integer", operators: FilterPolicy.operators },
      rating: { kind: "double", operators: ["gte", "isnull"] },
      publishedAt: { kind: "instant", operators: ["gt", "lt"] },
    });
    expect(node.sortable).toEqual(["id", "title", "words", "publishedAt"]);
  });

  it("rejects a key field declared filterable twice, by relationship and by attribute", () => {
    const Author = Resource.make("authors", { attributes: { name: Schema.String } });
    const Article = Resource.make("articles", {
      attributes: {
        title: Schema.String,
        // The key the `author` relationship is stored in, declared in its own right.
        authorId: Schema.String.pipe(Filter.able(["eq"])),
      },
      relationships: { author: Relationship.one(() => Author, { filter: ["eq", "in"] }) },
    });
    expect(() => NodeBridge.fromResource(Article)).toThrow(NodeBridge.ResourceBridgeError);
    expect(() => NodeBridge.fromResource(Article)).toThrow(
      /"authorId" is declared filterable twice/
    );
    // Either declaration alone bridges.
    const byAttribute = Resource.make("articles", {
      attributes: { title: Schema.String, authorId: Schema.String.pipe(Filter.able(["eq"])) },
      relationships: { author: Relationship.one(() => Author) },
    });
    expect(NodeBridge.fromResource(byAttribute).filterable["authorId"]).toEqual({
      kind: "text",
      operators: ["eq", "in"],
    });
  });

  it("passes filterable / sortable through to the node, keeping the key defaults", () => {
    const node = NodeBridge.fromResource(Review, {
      edges: { product: { target: "products", via: "productId" } },
      filterable: { body: ["eq"], createdAt: { operators: ["gt", "lt"], kind: "instant" } },
      sortable: ["createdAt"],
    });
    expect(node.filterable).toEqual({
      id: { kind: "text", operators: ["eq", "in"] },
      productId: { kind: "text", operators: ["eq", "in"] },
      body: { kind: "text", operators: ["eq"] },
      createdAt: { kind: "instant", operators: ["gt", "lt"] },
    });
    expect(node.sortable).toEqual(["id", "createdAt"]);
    // Nothing declared: only the key fields are reachable.
    expect(R.keys(NodeBridge.fromResource(Category).filterable)).toEqual(["id"]);
  });
});

// A mutually-recursive pair, authored with one interface per
// resource in the cycle. The child's key is declared on its relationship, so the
// bridge needs no `edges` option to discover the parent's inverse.
const postAttributes = { title: Schema.String };
const commentAttributes = { body: Schema.String };

interface Post extends Resource.Resource<
  "posts",
  typeof postAttributes,
  { readonly comments: Relationship.many<Comment> }
> {}

interface Comment extends Resource.Resource<
  "comments",
  typeof commentAttributes,
  { readonly post: Relationship.one<Post, false, "post_ref"> }
> {}

const Post: Post = Resource.make("posts", {
  attributes: postAttributes,
  relationships: { comments: Relationship.many(() => Comment) },
});

const Comment: Comment = Resource.make("comments", {
  attributes: commentAttributes,
  relationships: { post: Relationship.one(() => Post, { key: "post_ref" }) },
});

const cyclic = NodeBridge.registry([Post, Comment]);

describe("sync metadata read off the resource", () => {
  it("takes a paginated relationship's order from its declaration; an option still wins", () => {
    const Ordered = Resource.make("products", {
      attributes: { name: Schema.NonEmptyString },
      relationships: {
        reviews: Relationship.paginated(() => Review, {
          order: [
            { field: "createdAt", direction: "desc" },
            { field: "id", direction: "asc" },
          ],
        }),
      },
    });
    const declared = NodeBridge.registry([Ordered, Review], { reviews: bridgeOptions.reviews });
    expect(defined(declared.nodes.get("products")).edges["reviews"]).toEqual({
      _tag: "paginated",
      target: "reviews",
      inverse: "product",
      order: ["-createdAt", "id"],
    });
    const overridden = NodeBridge.registry([Ordered, Review], {
      reviews: bridgeOptions.reviews,
      products: { order: { reviews: ["createdAt"] } },
    });
    expect(defined(overridden.nodes.get("products")).edges["reviews"]).toMatchObject({
      order: ["createdAt"],
    });
  });

  it("names an inverse with the @legation/inverses annotation; an option still wins", () => {
    const Message = Resource.make("messages", {
      attributes: { senderId: Schema.String, recipientId: Schema.String },
    });
    const Account = Resource.make("accounts", {
      attributes: { name: Schema.String },
      relationships: { messages: Relationship.many(() => Message) },
      annotations: NodeBridge.syncAnnotations({ inverses: { messages: "recipient" } }),
    });
    const edges = {
      sender: { target: "accounts", via: "senderId" },
      recipient: { target: "accounts", via: "recipientId" },
    };
    const annotated = NodeBridge.registry([Message, Account], { messages: { edges } });
    expect(defined(annotated.nodes.get("accounts")).edges["messages"]).toMatchObject({
      inverse: "recipient",
    });
    const overridden = NodeBridge.registry([Message, Account], {
      messages: { edges },
      accounts: { inverses: { messages: "sender" } },
    });
    expect(defined(overridden.nodes.get("accounts")).edges["messages"]).toMatchObject({
      inverse: "sender",
    });
  });

  it("gives a filterable field its kind with the @legation/kinds annotation", () => {
    const Article = Resource.make("articles", {
      attributes: { publishedAt: Schema.String.pipe(Filter.able(["gt", "lt"])) },
      annotations: NodeBridge.syncAnnotations({ kinds: { publishedAt: "instant" } }),
    });
    expect(NodeBridge.fromResource(Article).filterable["publishedAt"]).toEqual({
      kind: "instant",
      operators: ["gt", "lt"],
    });
    // An option entry still replaces the field's declaration.
    expect(
      NodeBridge.fromResource(Article, { filterable: { publishedAt: ["gt"] } }).filterable[
        "publishedAt"
      ]
    ).toEqual({ kind: "text", operators: ["gt"] });
  });

  it("stores a to-one edge under the relationship's declared key; via still wins", () => {
    const Profile = Resource.make("profiles", {
      attributes: { bio: Schema.String },
      relationships: {
        category: Relationship.one(() => Category, { key: "category_ref" }),
        avatar: Relationship.optional(() => Category, { key: "avatar_ref" }),
      },
    });
    const node = NodeBridge.fromResource(Profile);
    expect(node.edges["category"]).toEqual({
      _tag: "one",
      target: "categories",
      via: "category_ref",
    });
    expect(node.edges["avatar"]).toMatchObject({ via: "avatar_ref" });
    // The declared key joins the derivable set, as the convention's would.
    expect([...Node.derivableSet(node)].toSorted()).toEqual(["avatar_ref", "category_ref"]);
    expect(
      NodeBridge.fromResource(Profile, { via: { category: "categoryKey" } }).edges["category"]
    ).toMatchObject({ via: "categoryKey" });
  });

  it("bridges a graph that declares its metadata on the resources with no options", () => {
    const Article = Resource.make("articles", {
      attributes: { publishedAt: Schema.String.pipe(Filter.able(["gt", "lt"])) },
      relationships: {
        category: Relationship.one(() => Category, { key: "category_ref" }),
      },
      annotations: NodeBridge.syncAnnotations({ kinds: { publishedAt: "instant" } }),
    });
    const article = defined(NodeBridge.registry([Category, Article]).nodes.get("articles"));
    expect(article.edges["category"]).toEqual({
      _tag: "one",
      target: "categories",
      via: "category_ref",
    });
    expect(article.filterable["publishedAt"]).toEqual({
      kind: "instant",
      operators: ["gt", "lt"],
    });
    // The declared key is filterable by eq / in, as every bridged key field is.
    expect(article.filterable["category_ref"]).toMatchObject({ operators: ["eq", "in"] });
  });

  it("bridges a cyclic parent ⇄ child pair with no edges option", () => {
    const definition = defined(cyclic.nodes.get("posts"));
    expect(definition.edges["comments"]).toEqual({
      _tag: "many",
      target: "comments",
      inverse: "post",
    });
    expect(defined(cyclic.nodes.get("comments")).edges["post"]).toEqual({
      _tag: "one",
      target: "posts",
      via: "post_ref",
    });
  });

  it("keeps a mismatched annotation a definition-time defect", () => {
    const undeclared = Resource.make("articles", {
      attributes: { publishedAt: Schema.String },
      annotations: NodeBridge.syncAnnotations({ kinds: { publishedAt: "instant" } }),
    });
    expect(() => NodeBridge.fromResource(undeclared)).toThrow(NodeBridge.ResourceBridgeError);
    expect(() => NodeBridge.fromResource(undeclared)).toThrow(/not declared filterable/);
    const malformed = Resource.make("articles", {
      attributes: { title: Schema.String },
      annotations: { [NodeBridge.KindsAnnotation]: { title: "date" } },
    });
    expect(() => NodeBridge.fromResource(malformed)).toThrow(/does not have the shape/);
  });

  it("keeps the annotations through Resource.annotate and Resource.extend", () => {
    const Base = Resource.annotate(
      Resource.make("articles", {
        attributes: { publishedAt: Schema.String.pipe(Filter.able(["gt"])) },
      }),
      NodeBridge.syncAnnotations({ kinds: { publishedAt: "instant" } })
    );
    const Extended = Resource.extend(Base, "features", { attributes: { title: Schema.String } });
    expect(NodeBridge.fromResource(Extended).filterable["publishedAt"]).toEqual({
      kind: "instant",
      operators: ["gt"],
    });
  });
});
