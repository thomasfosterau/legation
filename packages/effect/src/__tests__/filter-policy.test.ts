/**
 * The filterable set (ADR-0028 rule d): declared on the Node with
 * `id` / one-edge key defaults and schema-derived literal kinds, carried on
 * the Collection, and enforced by `authorize` on pull and read before
 * `Backend.evaluate` — while the auth filter's own predicate and a named
 * query's server-resolved subset stay exempt.
 */
import * as Predicate from "effect/Predicate";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  Authorization,
  type Backend,
  Collection,
  Edge,
  FilterDeclarationError,
  FilterPolicy,
  MemoryBackend,
  Mutation,
  Node,
  Predicate as RowPredicate,
  Query,
  Server,
} from "../index.js";
import { Subset } from "../internal.js";
import { defined } from "./defined.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";

const Category = Node.make("categories", { attributes: { name: Schema.String } });

const Product = Node.make("products", {
  attributes: {
    name: Schema.String,
    priceCents: Schema.Int,
    rating: Schema.Finite,
    archived: Schema.Boolean,
    status: Schema.Literals(["draft", "live"]),
    createdAt: Schema.String,
  },
  edges: { category: Edge.one("categories", { via: "categoryId" }) },
  filterable: {
    name: ["eq"],
    priceCents: ["gte", "lte"],
    archived: ["eq"],
    status: ["in"],
    createdAt: { operators: ["gt"], kind: "instant" },
  },
  sortable: ["name"],
});

const nodes = Node.registry([Category, Product]);

describe("FilterPolicy: declaration", () => {
  it("defaults: id and every one-edge key are eq/in text; id is sortable", () => {
    expect(Category.filterable).toEqual({ id: { kind: "text", operators: ["eq", "in"] } });
    expect(Category.sortable).toEqual(["id"]);
    expect(Product.filterable["categoryId"]).toEqual(FilterPolicy.keyDefaults);
    expect(Product.filterable["id"]).toEqual(FilterPolicy.keyDefaults);
    expect(Product.sortable).toEqual(["id", "name"]);
  });

  it("derives the literal kind from the attribute schema, with an explicit override", () => {
    expect(Product.filterable["name"]).toEqual({ kind: "text", operators: ["eq"] });
    expect(Product.filterable["priceCents"]).toEqual({
      kind: "integer",
      operators: ["gte", "lte"],
    });
    expect(Product.filterable["archived"]).toEqual({ kind: "boolean", operators: ["eq"] });
    expect(Product.filterable["status"]).toEqual({ kind: "text", operators: ["in"] });
    expect(Product.filterable["createdAt"]).toEqual({ kind: "instant", operators: ["gt"] });
    expect(FilterPolicy.kindOf(Schema.Finite)).toBe("double");
    expect(FilterPolicy.kindOf(Schema.NullOr(Schema.Int))).toBe("integer");
    expect(FilterPolicy.kindOf(Schema.optional(Schema.String))).toBe("text");
    expect(FilterPolicy.kindOf(Schema.Date)).toBeUndefined();
  });

  it("a key field listed in filterable widens its eq/in defaults, never replaces them", () => {
    const Widened = Node.make("widened", {
      attributes: {},
      edges: { category: Edge.one("categories", { via: "categoryId" }) },
      filterable: { categoryId: ["ne"], id: { operators: ["ne"], kind: "text" } },
    });
    expect(Widened.filterable["categoryId"]).toEqual({
      kind: "text",
      operators: ["eq", "in", "ne"],
    });
    expect(Widened.filterable["id"]).toEqual({ kind: "text", operators: ["eq", "in", "ne"] });
  });

  it("a paginated edge's order fields join its target's sortable when the graph closes", () => {
    const Post = Node.make("posts", {
      attributes: { title: Schema.String },
      edges: { replies: Edge.paginated("replies", { inverse: "post", order: ["-createdAt"] }) },
    });
    const Reply = Node.make("replies", {
      attributes: { body: Schema.String, createdAt: Schema.String },
      edges: { post: Edge.one("posts", { via: "postId" }) },
    });
    expect(Reply.sortable).toEqual(["id"]);
    const graph = Node.registry([Post, Reply]);
    expect(defined(graph.nodes.get("replies")).sortable).toEqual(["id", "createdAt"]);
    expect(defined(graph.collections.get("replies")).sortable).toEqual(["id", "createdAt"]);
    // Untouched where no paginated edge orders the node.
    expect(graph.nodes.get("posts")).toBe(Post);

    const Dangling = Node.make("posts", {
      attributes: {},
      edges: { replies: Edge.paginated("replies", { inverse: "post", order: ["-score"] }) },
    });
    expect(() => Node.registry([Dangling, Reply])).toThrow(FilterDeclarationError);
  });

  it("an undeclared field or an underivable kind is a definition-time defect", () => {
    expect(() =>
      Node.make("bad", {
        attributes: { name: Schema.String },
        // SAFETY: deliberately ill-typed: `nope` is no field of the node, the input under test.
        filterable: { nope: ["eq"] } as never,
      })
    ).toThrow(FilterDeclarationError);
    expect(() =>
      Node.make("bad", {
        attributes: { name: Schema.String },
        // SAFETY: deliberately ill-typed: `nope` is no field of the node, the input under test.
        sortable: ["nope"] as never,
      })
    ).toThrow(FilterDeclarationError);
    expect(() =>
      Node.make("bad", { attributes: { at: Schema.Date }, filterable: { at: ["eq"] } })
    ).toThrow(/declare its kind explicitly/);
    expect(
      Node.make("ok", {
        attributes: { at: Schema.Date },
        filterable: { at: { operators: ["eq"], kind: "instant" } },
      }).filterable["at"]
    ).toEqual({ kind: "instant", operators: ["eq"] });
  });

  it("travels onto the derived Collection, like indexes", () => {
    const products = defined(nodes.collections.get("products"));
    expect(products.filterable).toEqual(Product.filterable);
    expect(products.sortable).toEqual(Product.sortable);
    expect(Collection.filterDeclarationOf(products)).toEqual({
      filterable: Product.filterable,
      sortable: Product.sortable,
    });
  });

  it("a hand-built collection's declaration is overlaid on the key defaults", () => {
    const comments = Collection.make({
      name: "comments",
      schema: Schema.Unknown,
      id: (value) => RowId.make(idOf(value)),
      relationships: [
        {
          name: "issue",
          kind: "one",
          collection: "issues",
          localField: "issueId",
          foreignField: "id",
        },
      ],
      filterable: {
        body: { kind: "text", operators: ["eq"] },
        issueId: { kind: "text", operators: ["ne"] },
      },
      sortable: ["createdAt"],
    });
    expect(Collection.filterDeclarationOf(comments)).toEqual({
      filterable: {
        id: FilterPolicy.keyDefaults,
        issueId: { kind: "text", operators: ["eq", "in", "ne"] },
        body: { kind: "text", operators: ["eq"] },
      },
      sortable: ["id", "createdAt"],
    });
  });

  it("a hand-built collection without a declaration is closed to its key fields", () => {
    const comments = Collection.make({
      name: "comments",
      schema: Schema.Unknown,
      id: (value) => RowId.make(idOf(value)),
      relationships: [
        {
          name: "issue",
          kind: "one",
          collection: "issues",
          localField: "issueId",
          foreignField: "id",
        },
      ],
    });
    expect(Collection.filterDeclarationOf(comments)).toEqual({
      filterable: { id: FilterPolicy.keyDefaults, issueId: FilterPolicy.keyDefaults },
      sortable: ["id"],
    });
  });
});

// ─── Enforcement ─────────────────────────────────────────────────────────────

const context = { clientGroupId: ClientGroupId.make("g") };

const policy = (
  filters: Readonly<Record<string, Authorization.AuthFilter>> = {
    products: Authorization.allowAll,
    categories: Authorization.allowAll,
  }
) => Authorization.policy(filters, { collections: nodes.collections });

const products = (options: {
  readonly where?: RowPredicate.Predicate;
  readonly orderBy?: ReadonlyArray<Subset.OrderBy>;
}) => Subset.make({ collection: "products", ...options });

/** The `AuthorizationError` an `authorize` call fails with. */
const denied = (subset: Subset.Subset, authPolicy = policy()) =>
  Effect.flip(Authorization.authorize(authPolicy, context, subset));

describe("FilterPolicy: authorize", () => {
  it.effect("refuses an undeclared field, naming collection, field and operator", () =>
    Effect.gen(function* () {
      const error = yield* denied(products({ where: RowPredicate.eq("rating", 5) }));
      expect(error.collection).toBe("products");
      expect(error.message).toMatch(/Collection "products": field "rating" is not filterable/);
      // A name every object inherits is not a declared field either.
      const inherited = yield* denied(products({ where: RowPredicate.eq("constructor", 5) }));
      expect(inherited.message).toMatch(/field "constructor" is not filterable/);
    })
  );

  it.effect("refuses a declared field with an undeclared operator", () =>
    Effect.gen(function* () {
      const error = yield* denied(products({ where: RowPredicate.gt("name", "a") }));
      expect(error.message).toMatch(/field "name" is not filterable with "gt" \(declared: eq\)/);
      const viaIn = yield* denied(products({ where: RowPredicate.isIn("name", ["a"]) }));
      expect(viaIn.message).toMatch(/field "name" is not filterable with "in"/);
    })
  );

  it.effect("refuses a literal that does not match the declared kind", () =>
    Effect.gen(function* () {
      const text = yield* denied(products({ where: RowPredicate.eq("name", 5) }));
      expect(text.message).toMatch(
        /literal 5 for field "name" \("eq"\) does not match its kind "text"/
      );
      const integer = yield* denied(products({ where: RowPredicate.gte("priceCents", 1.5) }));
      expect(integer.message).toMatch(/kind "integer"/);
      const range = yield* denied(products({ where: RowPredicate.lte("priceCents", 2 ** 40) }));
      expect(range.message).toMatch(/kind "integer"/);
      const boolean = yield* denied(products({ where: RowPredicate.eq("archived", "true") }));
      expect(boolean.message).toMatch(/kind "boolean"/);
      const instant = yield* denied(products({ where: RowPredicate.gt("createdAt", "yesterday") }));
      expect(instant.message).toMatch(/kind "instant"/);
      const inList = yield* denied(products({ where: RowPredicate.isIn("status", ["live", 1]) }));
      expect(inList.message).toMatch(/literal 1 for field "status" \("in"\)/);
    })
  );

  it.effect("a null literal is the wire form of isnull and needs that operator", () =>
    Effect.gen(function* () {
      const error = yield* denied(products({ where: RowPredicate.eq("name", null) }));
      expect(error.message).toMatch(/field "name" is not filterable with "isnull"/);
      const Nullable = Node.make("nullable", {
        attributes: { note: Schema.NullOr(Schema.String) },
        filterable: { note: ["isnull"] },
      });
      const admitted = yield* Authorization.authorize(
        Authorization.policy(
          { nullable: Authorization.allowAll },
          { collections: Node.registry([Nullable]).collections }
        ),
        context,
        Subset.make({ collection: "nullable", where: RowPredicate.ne("note", null) })
      );
      expect(admitted.collection).toBe("nullable");
    })
  );

  it.effect("Not(In) is nin and a negated null test is isnull, in both directions", () =>
    Effect.gen(function* () {
      const Tagged = Node.make("tagged", {
        attributes: {
          tag: Schema.String,
          colour: Schema.String,
          note: Schema.NullOr(Schema.String),
          kind: Schema.NullOr(Schema.String),
        },
        filterable: { tag: ["nin"], colour: ["in"], note: ["isnull"], kind: ["eq"] },
      });
      const tagged = Authorization.policy(
        { tagged: Authorization.allowAll },
        { collections: Node.registry([Tagged]).collections }
      );
      const check = (where: RowPredicate.Predicate) =>
        Authorization.authorize(tagged, context, Subset.make({ collection: "tagged", where }));

      // nin-only: Not(In) admitted, In refused.
      yield* check(RowPredicate.not(RowPredicate.isIn("tag", ["a", "b"])));
      const inOnNin = yield* Effect.flip(check(RowPredicate.isIn("tag", ["a"])));
      expect(inOnNin.message).toMatch(/field "tag" is not filterable with "in" \(declared: nin\)/);
      // in-only: In admitted, Not(In) refused.
      yield* check(RowPredicate.isIn("colour", ["red"]));
      const ninOnIn = yield* Effect.flip(
        check(RowPredicate.not(RowPredicate.isIn("colour", ["red"])))
      );
      expect(ninOnIn.message).toMatch(/field "colour" is not filterable with "nin"/);
      // Literals under Not(In) are still kind-checked.
      const badLiteral = yield* Effect.flip(check(RowPredicate.not(RowPredicate.isIn("tag", [1]))));
      expect(badLiteral.message).toMatch(/literal 1 for field "tag" \("nin"\)/);
      // isnull: the null test and its negation both need `isnull`.
      yield* check(RowPredicate.not(RowPredicate.eq("note", null)));
      yield* check(RowPredicate.ne("note", null));
      const nullOnEq = yield* Effect.flip(check(RowPredicate.not(RowPredicate.eq("kind", null))));
      expect(nullOnEq.message).toMatch(/field "kind" is not filterable with "isnull"/);
    })
  );

  it.effect("the NotIn and IsNull nodes are checked as nin and isnull", () =>
    Effect.gen(function* () {
      const Tagged = Node.make("tagged", {
        attributes: {
          tag: Schema.String,
          colour: Schema.String,
          note: Schema.NullOr(Schema.String),
          kind: Schema.NullOr(Schema.String),
        },
        filterable: { tag: ["nin"], colour: ["in"], note: ["isnull"], kind: ["eq"] },
      });
      const tagged = Authorization.policy(
        { tagged: Authorization.allowAll },
        { collections: Node.registry([Tagged]).collections }
      );
      const check = (where: RowPredicate.Predicate) =>
        Authorization.authorize(tagged, context, Subset.make({ collection: "tagged", where }));

      // NotIn needs `nin`, and its literals are kind-checked.
      yield* check(RowPredicate.notIn("tag", ["a", "b"]));
      const ninOnIn = yield* Effect.flip(check(RowPredicate.notIn("colour", ["red"])));
      expect(ninOnIn.message).toMatch(
        /field "colour" is not filterable with "nin" \(declared: in\)/
      );
      const badLiteral = yield* Effect.flip(check(RowPredicate.notIn("tag", [1])));
      expect(badLiteral.message).toMatch(/literal 1 for field "tag" \("nin"\)/);
      // IsNull, negated or not, needs `isnull`; `eq(f, null)` desugars to it.
      yield* check(RowPredicate.isNull("note"));
      yield* check(RowPredicate.isNotNull("note"));
      yield* check(RowPredicate.eq("note", null));
      const nullOnEq = yield* Effect.flip(check(RowPredicate.isNull("kind")));
      expect(nullOnEq.message).toMatch(/field "kind" is not filterable with "isnull"/);
      const negatedOnEq = yield* Effect.flip(check(RowPredicate.isNotNull("kind")));
      expect(negatedOnEq.message).toMatch(/field "kind" is not filterable with "isnull"/);
    })
  );

  it.effect("refuses a client-supplied Exists anywhere in the predicate", () =>
    Effect.gen(function* () {
      const exists = RowPredicate.exists({
        collection: "categories",
        localField: "categoryId",
        foreignField: "id",
      });
      const error = yield* denied(
        products({
          where: RowPredicate.and(RowPredicate.eq("id", "p-1"), RowPredicate.not(exists)),
        })
      );
      expect(error.message).toMatch(/"Exists" is not allowed in a client predicate/);
    })
  );

  it.effect("refuses an orderBy over an unsortable field", () =>
    Effect.gen(function* () {
      const error = yield* denied(
        products({ orderBy: [{ field: "priceCents", direction: "asc" }] })
      );
      expect(error.message).toMatch(/field "priceCents" is not sortable \(sortable: id, name\)/);
    })
  );

  it.effect("admits a declared predicate and orderBy, then ANDs the auth filter", () =>
    Effect.gen(function* () {
      const where = RowPredicate.and(
        RowPredicate.isIn("categoryId", ["c-1", "c-2"]),
        RowPredicate.or(RowPredicate.lte("priceCents", 1000), RowPredicate.eq("archived", false)),
        RowPredicate.isIn("status", ["live"]),
        RowPredicate.gt("createdAt", "2026-09-01T00:00:00.000Z")
      );
      const admitted = yield* Authorization.authorize(
        policy({ products: () => Effect.succeed(RowPredicate.eq("rating", 5)) }),
        context,
        products({ where, orderBy: [{ field: "name", direction: "desc" }] })
      );
      expect(admitted.where).toEqual(RowPredicate.and(RowPredicate.eq("rating", 5), where));
    })
  );

  it.effect("the auth filter's own predicate is exempt: Exists and undeclared fields pass", () =>
    Effect.gen(function* () {
      const mandatory = RowPredicate.and(
        RowPredicate.exists({
          collection: "categories",
          localField: "categoryId",
          foreignField: "id",
        }),
        RowPredicate.eq("rating", 5)
      );
      const admitted = yield* Authorization.authorize(
        policy({ products: () => Effect.succeed(mandatory) }),
        context,
        products({ where: RowPredicate.eq("id", "p-1") })
      );
      expect(admitted.where).toEqual(RowPredicate.and(mandatory, RowPredicate.eq("id", "p-1")));
    })
  );

  it.effect("a server-origin subset (a named query's) is only narrowed, never checked", () =>
    Effect.gen(function* () {
      const admitted = yield* Authorization.authorize(
        policy(),
        context,
        products({ where: RowPredicate.eq("rating", 5) }),
        "server"
      );
      // `allowAll` is the `AllowAll` scope: the subset passes unnarrowed.
      expect(admitted.where).toEqual(RowPredicate.eq("rating", 5));
    })
  );

  it.effect("a collection the registry does not know is closed to id", () =>
    Effect.gen(function* () {
      const misc = policy({ misc: Authorization.allowAll });
      yield* Authorization.authorize(
        misc,
        context,
        Subset.make({ collection: "misc", where: RowPredicate.eq("id", "m-1") })
      );
      const error = yield* denied(
        Subset.make({ collection: "misc", where: RowPredicate.eq("colour", "red") }),
        misc
      );
      expect(error.message).toMatch(/field "colour" is not filterable \(filterable: id\)/);
    })
  );

  it.effect("a declared identity is what the filter policy admits, not the literal id", () =>
    Effect.gen(function* () {
      // `profiles` is identified by `username`, so the natural-key read
      // the graph exists to enable must pass the authorization boundary with
      // no `filterable` / `sortable` declaration of its own.
      const Profile = Node.make("profiles", {
        id: "username",
        attributes: { username: Schema.String, bio: Schema.String },
      });
      const profiles = Authorization.policy(
        { profiles: Authorization.allowAll },
        { collections: Node.registry([Profile]).collections }
      );
      const byUsername = Subset.make({
        collection: "profiles",
        where: RowPredicate.isIn("username", ["ada"]),
        orderBy: [{ field: "username", direction: "asc" }],
      });
      expect((yield* Authorization.authorize(profiles, context, byUsername)).collection).toBe(
        "profiles"
      );
      // …and the attribute the node does NOT have is closed, rather than
      // silently privileged by the key defaults.
      const error = yield* denied(
        Subset.make({ collection: "profiles", where: RowPredicate.eq("id", "ada") }),
        profiles
      );
      expect(error.message).toMatch(/field "id" is not filterable \(filterable: username\)/);
      const unsortable = yield* denied(
        Subset.make({ collection: "profiles", orderBy: [{ field: "id", direction: "asc" }] }),
        profiles
      );
      expect(unsortable.message).toMatch(/field "id" is not sortable \(sortable: username\)/);
    })
  );

  it.effect("a policy built without collections admits the id alone, and says why", () =>
    Effect.gen(function* () {
      const bare = Authorization.policy({ products: Authorization.allowAll });
      yield* Authorization.authorize(
        bare,
        context,
        products({ where: RowPredicate.eq("id", "p-1") })
      );
      const error = yield* denied(products({ where: RowPredicate.eq("rating", 5) }), bare);
      expect(error.message).toMatch(/field "rating" is not filterable \(filterable: id\)/);
      expect(error.message).toContain("`collections`");

      // A host that knows the graph fills the declarations in, but never over the policy's own.
      const Rated = Node.make("products", {
        attributes: { rating: Schema.Finite },
        filterable: { rating: ["eq"] },
      });
      const { collections } = Node.registry([Rated]);
      const filled = Authorization.declaring(bare, collections);
      yield* Authorization.authorize(
        filled,
        context,
        products({ where: RowPredicate.eq("rating", 5) })
      );
      expect(Authorization.declaring(filled, new Map())).toBe(filled);
    })
  );

  it.effect("filtersUnchecked opens every field, but never another collection", () =>
    Effect.gen(function* () {
      const open = Authorization.policy(
        { products: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      );
      const admitted = yield* Authorization.authorize(
        open,
        context,
        products({ where: RowPredicate.eq("rating", 5) })
      );
      expect(admitted.collection).toBe("products");
      const inCategory = RowPredicate.exists({
        collection: "categories",
        localField: "categoryId",
        foreignField: "id",
      });
      const error = yield* denied(products({ where: RowPredicate.not(inCategory) }), open);
      expect(error.message).toContain('"Exists" is not allowed');
    })
  );
});

// ─── On the server: pull and read fail before Backend.evaluate ───────────────

/** A backend that records whether `evaluate` was ever reached. */
const recordingBackend = Effect.fn("recordingBackend")(function* () {
  const evaluations = yield* Ref.make(0);

  const backend: Backend.Backend = {
    applyMutations: () => Effect.succeed({ lastMutationIds: {}, hints: [] }),
    lastMutationIds: () => Effect.succeed({}),
    rejections: () => Effect.succeed([]),
    evaluate: () => Ref.update(evaluations, (count) => count + 1).pipe(Effect.as([])),
    getRows: () => Effect.succeed([]),
  };
  return { backend, evaluations };
});

/** A handler failure: an `Invalid` refusal carrying an `AuthorizationError` as its cause. */
const AuthorizationFailure = Schema.TaggedStruct("SyncRejectedError", {
  reason: Schema.Literal("Invalid"),
  cause: Schema.TaggedStruct("AuthorizationError", { message: Schema.String }),
});

/** The `AuthorizationError` a handler failure carries (as the refusal's cause). */
const causeOf = flow(Schema.decodeUnknownSync(AuthorizationFailure), (error) => error.cause);

describe("FilterPolicy: on SyncServer", () => {
  it.effect("an inadmissible subscription fails the pull before Backend.evaluate", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, evaluations } = yield* recordingBackend();
        const server = yield* Server.make({ backend, auth: { policy: policy() } });
        const pull = (where: RowPredicate.Predicate, orderBy: ReadonlyArray<Subset.OrderBy> = []) =>
          server.handler.handlePull({
            clientGroupId: ClientGroupId.make("g"),
            subscriptions: [
              products({ where: RowPredicate.eq("id", "p-1") }),
              products({ where, orderBy }),
            ],
          });

        const cases: ReadonlyArray<readonly [RowPredicate.Predicate, RegExp]> = [
          [RowPredicate.eq("rating", 5), /field "rating" is not filterable/],
          [RowPredicate.gt("name", "a"), /field "name" is not filterable with "gt"/],
          [RowPredicate.eq("name", 5), /does not match its kind "text"/],
          [
            RowPredicate.exists({
              collection: "categories",
              localField: "categoryId",
              foreignField: "id",
            }),
            /"Exists" is not allowed/,
          ],
        ];
        yield* Effect.forEach(
          cases,
          ([where, pattern]) =>
            Effect.gen(function* () {
              const error = yield* Effect.flip(pull(where));
              expect(causeOf(error).message).toMatch(pattern);
            }),
          { concurrency: 1, discard: true }
        );
        const unsortable = yield* Effect.flip(
          pull(RowPredicate.always, [{ field: "priceCents", direction: "asc" }])
        );
        expect(causeOf(unsortable).message).toMatch(/not sortable/);
        // Nothing reached the backend, not even the admissible sibling subset.
        expect(yield* Ref.get(evaluations)).toBe(0);

        // The admissible subscription alone is evaluated.
        const response = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          subscriptions: [products({ where: RowPredicate.eq("id", "p-1") })],
        });
        expect(response.patch).toEqual([]);
        expect(yield* Ref.get(evaluations)).toBe(1);
      })
    )
  );

  it.effect("a read request is checked the same way", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, evaluations } = yield* recordingBackend();
        const server = yield* Server.make({ backend, auth: { policy: policy() } });
        const error = yield* Effect.flip(
          server.handler.handleRead({
            clientGroupId: ClientGroupId.make("g"),
            subsets: [products({ where: RowPredicate.eq("rating", 5) })],
          })
        );
        expect(causeOf(error).message).toMatch(/field "rating" is not filterable/);
        expect(yield* Ref.get(evaluations)).toBe(0);

        const response = yield* server.handler.handleRead({
          clientGroupId: ClientGroupId.make("g"),
          subsets: [products({ where: RowPredicate.eq("categoryId", "c-1") })],
        });
        expect(response.rows).toEqual([]);
        expect(yield* Ref.get(evaluations)).toBe(1);
      })
    )
  );

  it.effect("the auth filter and a named query's resolved subset are exempt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, evaluations } = yield* recordingBackend();
        const topRated = Query.named("products/topRated", Schema.Struct({ min: Schema.Finite }));
        const server = yield* Server.make({
          backend,
          auth: {
            policy: policy({
              products: () =>
                Effect.succeed(
                  RowPredicate.exists({
                    collection: "categories",
                    localField: "categoryId",
                    foreignField: "id",
                  })
                ),
              categories: Authorization.allowAll,
            }),
          },
          queries: Query.resolver([
            {
              query: topRated,
              // Server-authored: filters a field no client may filter.
              server: (args) =>
                Effect.succeed(products({ where: RowPredicate.gte("rating", args.min) })),
            },
          ]),
        });
        yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          subscriptions: [products({ where: RowPredicate.eq("id", "p-1") })],
          namedSubscriptions: [{ name: "products/topRated", args: { min: 4 } }],
        });
        expect(yield* Ref.get(evaluations)).toBe(2);
      })
    )
  );

  it.effect("what middleware ANDs into a subset is server-authored: checked before rewrite", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, evaluations } = yield* recordingBackend();
        // A tenancy middleware scoping every window by a field no client may
        // filter, with a relational test on read.
        const tenant = RowPredicate.eq("rating", 5);
        const membership = RowPredicate.exists({
          collection: "categories",
          localField: "categoryId",
          foreignField: "id",
        });
        const middleware: Authorization.SyncMiddleware = {
          onPush: (_context, request) => Effect.succeed(request),
          onPull: (_context, request) =>
            Effect.succeed({
              ...request,
              subscriptions: request.subscriptions.map((subset) => ({
                ...subset,
                where: RowPredicate.and(tenant, subset.where),
              })),
            }),
          onRead: (_context, request) =>
            Effect.succeed({
              ...request,
              subsets: request.subsets.map((subset) => ({
                ...subset,
                where: RowPredicate.and(membership, subset.where),
              })),
            }),
        };
        const server = yield* Server.make({ backend, auth: { policy: policy() }, middleware });

        yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("g"),
          subscriptions: [products({ where: RowPredicate.eq("categoryId", "c-1") })],
        });
        yield* server.handler.handleRead({
          clientGroupId: ClientGroupId.make("g"),
          subsets: [products({ where: RowPredicate.eq("categoryId", "c-1") })],
        });
        expect(yield* Ref.get(evaluations)).toBe(2);

        // The client's own text is still checked.
        const error = yield* Effect.flip(
          server.handler.handlePull({
            clientGroupId: ClientGroupId.make("g"),
            subscriptions: [products({ where: RowPredicate.eq("rating", 5) })],
          })
        );
        expect(causeOf(error).message).toMatch(/field "rating" is not filterable/);
        expect(yield* Ref.get(evaluations)).toBe(2);
      })
    )
  );

  it.effect("a rule written in onPull holds for reads when there is no onRead", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { backend, evaluations } = yield* recordingBackend();
        const seen = yield* Ref.make<ReadonlyArray<Subset.Subset>>([]);
        const tenant = RowPredicate.eq("rating", 5);
        const server = yield* Server.make({
          backend: {
            ...backend,
            evaluate: (syncContext, subset) =>
              Ref.update(seen, (all) => [...all, subset]).pipe(
                Effect.andThen(backend.evaluate(syncContext, subset))
              ),
          },
          auth: { policy: policy() },
          middleware: {
            ...Authorization.passthroughMiddleware,
            onPull: (_context, request) =>
              Effect.succeed({
                ...request,
                subscriptions: request.subscriptions.map((subset) => ({
                  ...subset,
                  where: RowPredicate.and(tenant, subset.where),
                })),
              }),
          },
        });
        const where = RowPredicate.eq("categoryId", "c-1");
        yield* server.handler.handleRead({
          clientGroupId: ClientGroupId.make("g"),
          subsets: [products({ where })],
        });
        expect(yield* Ref.get(evaluations)).toBe(1);
        expect((yield* Ref.get(seen)).map((subset) => subset.where)).toEqual([
          RowPredicate.and(tenant, where),
        ]);
      })
    )
  );

  it.effect("a declared subscription still syncs end to end", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const productSet = Mutation.make("product/set", Schema.Unknown);
        const backend = yield* MemoryBackend.make(
          MemoryBackend.validatedHandlers([
            MemoryBackend.handler(productSet, (args, writer) =>
              writer.put("products", RowId.make(idOf(args)), args)
            ),
          ])
        );
        const server = yield* Server.make({ backend, auth: { policy: policy() } });
        yield* server.handler.handlePush({
          clientGroupId: ClientGroupId.make("writer"),
          mutations: [
            {
              clientId: "w",
              mutationId: MutationId.make(1),
              mutator: "product/set",
              args: { id: "p-1", name: "Amp", categoryId: "c-1", priceCents: 100 },
              createdAt: 0,
            },
            {
              clientId: "w",
              mutationId: MutationId.make(2),
              mutator: "product/set",
              args: { id: "p-2", name: "Cable", categoryId: "c-2", priceCents: 5 },
              createdAt: 0,
            },
          ],
        });
        const response = yield* server.handler.handlePull({
          clientGroupId: ClientGroupId.make("reader"),
          subscriptions: [
            products({
              where: RowPredicate.and(
                RowPredicate.eq("categoryId", "c-1"),
                RowPredicate.lte("priceCents", 100)
              ),
              orderBy: [{ field: "name", direction: "asc" }],
            }),
          ],
        });
        expect(
          response.patch.map((op) => (Predicate.isTagged(op, "Put") ? op.id : op._tag))
        ).toEqual(["p-1"]);
      })
    )
  );
});
