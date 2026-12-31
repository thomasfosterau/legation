/**
 * JsonApiQuery tests: the filter AST ⇄ `Predicate` bridge, the exact
 * encoder (every operator reaches the wire; nothing is dropped), URL →
 * `Query.Read` parsing over a node graph with `QueryError`s naming the
 * parameter, and the canonical string round trip over generated reads.
 */
import { assert, describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Filter, Query as UrlQuery, Resource } from "@thomasfosterau/effect-jsonapi";
import {
  Client,
  Edge,
  FilterPolicy,
  Mutation,
  Node,
  Predicate,
  Query,
  QueryError,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  FilterCorpus,
  Subset,
  Defined,
  Protocol,
} from "@thomasfosterau/legation/internal";
import * as JsonApiQuery from "../JsonApiQuery.js";
import * as JsonApiSync from "../JsonApiSync.js";
import { defined } from "./defined.js";

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonText);
const encodedAfter = (after: Subset.After): string => encodeURIComponent(Subset.encodeAfter(after));

// ─── A commerce-shaped node graph, plus the harness's corpus table ──────────

const categories = Node.make("categories", {
  attributes: { name: Schema.String },
  sortable: ["name"],
});

const products = Node.make("products", {
  attributes: { name: Schema.String, description: Schema.String, priceCents: Schema.Finite },
  edges: {
    category: Edge.one("categories", { via: "categoryId" }),
    variants: Edge.many("variants", { inverse: "product" }),
    reviews: Edge.paginated("reviews", { inverse: "product", order: ["-createdAt"] }),
  },
  filterable: { name: ["eq", "in"], priceCents: ["eq", "gt", "gte", "lt", "lte"] },
  sortable: ["name", "priceCents"],
});

const variants = Node.make("variants", {
  attributes: { sku: Schema.String, stock: Schema.Finite },
  edges: { product: Edge.one("products", { via: "productId" }) },
  filterable: { stock: { operators: ["eq", "gt"], kind: "integer" } },
});

const reviews = Node.make("reviews", {
  attributes: { rating: Schema.Finite, createdAt: Schema.String },
  edges: { product: Edge.one("products", { via: "productId" }) },
  filterable: { createdAt: { operators: ["gt", "lt", "isnull"], kind: "instant" } },
});

/** The differential corpus's fixture table, every column filterable by the whole core and sortable. */
const corpus = Node.make("corpus", {
  attributes: {
    s: Schema.String,
    i: Schema.Finite,
    d: Schema.Finite,
    b: Schema.Boolean,
    t: Schema.String,
  },
  filterable: Record.fromEntries(
    FilterCorpus.corpusColumns.map((column) => [
      column.name,
      { operators: FilterPolicy.operators, kind: column.kind },
    ])
  ),
  sortable: ["s", "i", "d", "b", "t"],
});

const nodes = Node.registry([categories, products, variants, reviews, corpus]);

const parse = (url: string) => JsonApiQuery.parseRead(nodes, url);
/** The `QueryError` a rejected URL fails with; a URL that parses fails the test. */
const parseFailure = (url: string) => parse(url).pipe(Effect.flip);

// ─── Filter AST ⇄ Predicate ──────────────────────────────────────────────────

describe("JsonApiQuery.fromFilterAst / toFilterAst", () => {
  it("maps every grammar node onto its Predicate node, and back", () => {
    const ast = Filter.and(
      Filter.eq("name", "Desk"),
      Filter.gt("priceCents", 10),
      Filter.isIn("name", ["a", "b"]),
      Filter.notIn("priceCents", [1, 2]),
      Filter.isNull("createdAt"),
      Filter.isNull("createdAt", true),
      Filter.or(Filter.lte("priceCents", 5), Filter.not(Filter.ne("name", "x")))
    );
    const decoded = JsonApiQuery.fromFilterAst(ast);
    assert(Result.isSuccess(decoded));
    const predicate = decoded.success;
    expect(predicate).toEqual(
      Predicate.and(
        Predicate.eq("name", "Desk"),
        Predicate.gt("priceCents", 10),
        Predicate.isIn("name", ["a", "b"]),
        Predicate.notIn("priceCents", [1, 2]),
        Predicate.isNull("createdAt"),
        Predicate.isNotNull("createdAt"),
        Predicate.or(Predicate.lte("priceCents", 5), Predicate.not(Predicate.ne("name", "x")))
      )
    );
    expect(JsonApiQuery.toFilterAst(predicate)).toEqual(Option.some(ast));
  });

  it("the empty conjunction is True; a Date literal is its instant text (an encode, ADR-0028 rule e)", () => {
    expect(JsonApiQuery.fromFilterAst(Filter.and())).toEqual(Result.succeed(Predicate.always));
    expect(JsonApiQuery.toFilterAst(Predicate.always)).toEqual(Option.some(Filter.and()));
    expect(
      JsonApiQuery.fromFilterAst(Filter.gt("createdAt", DateTime.toDateUtc(DateTime.makeUnsafe(0))))
    ).toEqual(Result.succeed(Predicate.gt("createdAt", "1970-01-01T00:00:00.000Z")));
    // A literal outside string/number/boolean/Date is a typed failure, not a
    // thrown defect: any caller bridging an AST over a resource with a
    // richer decoded attribute type can hit this (the module doc).
    const rejected = JsonApiQuery.fromFilterAst(Filter.eq("x", { nested: true }));
    expect(Result.isFailure(rejected)).toBe(true);
    expect(Result.merge(rejected)).toBeInstanceOf(QueryError);
  });

  it("returns None where the grammar has no form: Exists, empty lists, null literals", () => {
    const exists = Predicate.exists({
      collection: "reviews",
      localField: "id",
      foreignField: "productId",
    });
    expect(JsonApiQuery.toFilterAst(exists)).toEqual(Option.none());
    expect(JsonApiQuery.toFilterAst(Predicate.and(Predicate.eq("a", 1), exists))).toEqual(
      Option.none()
    );
    expect(JsonApiQuery.toFilterAst(Predicate.isIn("a", []))).toEqual(Option.none());
    expect(JsonApiQuery.toFilterAst(Predicate.notIn("a", []))).toEqual(Option.none());
    expect(JsonApiQuery.toFilterAst(Predicate.compare("eq", "a", null))).toEqual(Option.none());
    expect(JsonApiQuery.toFilterAst(Predicate.isIn("a", [1, null]))).toEqual(Option.none());
    // The constructors already desugar a null literal to the null test.
    expect(JsonApiQuery.toFilterAst(Predicate.eq("a", null))).toEqual(
      Option.some(Filter.isNull("a", false))
    );
  });

  it.effect("fromFilterAst ∘ toFilterAst is the identity over the generated corpus", () =>
    Effect.gen(function* () {
      const coverage = FilterCorpus.emptyCoverage();
      const predicates = yield* FilterCorpus.generatePredicate(
        FilterCorpus.corpusColumns,
        undefined,
        coverage,
        3
      ).pipe(Effect.replicateEffect(300), Random.withSeed(161));
      let representable = 0;
      Array.forEach(predicates, (predicate) => {
        const ast = JsonApiQuery.toFilterAst(predicate);
        // Only an empty list has no grammar form; the corpus never emits
        // null literals or Exists.
        expect(Option.isSome(ast) || hasEmptyList(predicate)).toBe(true);
        if (Option.isNone(ast)) return;
        representable++;
        expect(JsonApiQuery.fromFilterAst(ast.value)).toEqual(Result.succeed(predicate));
      });
      expect(representable).toBeGreaterThan(200);
    })
  );

  /**
   * The trap: `FilterCorpus.generatePredicate` (the corpus
   * above) generates from `Predicate.Literal`'s closed wire-scalar union, so
   * it can never produce a `Date` and the round trip above never exercises
   * `literalOf`'s `Date → value.toISOString()` encode. A resource that
   * genuinely declares a `Date`-decoded attribute — `Schema.DateFromString`,
   * legitimate effect-jsonapi usage this package's own `resourcesOf` never
   * needs, since its synthetic resource keeps every filterable attribute at
   * the wire scalar its kind names (`"instant"` decodes as a checked
   * string, never a `Date`; see `literalSchema`) — is the one place that
   * step is live, and it is exactly the resource a real `Product`/`Review`
   * app resource looks like for a timestamp attribute. This test builds one
   * and checks the encode step is exact over many generated dates, then
   * closes the façade-vs-REST loop: whichever of the two resources a
   * `filter[createdAt][gt]=…` URL is decoded against, the `Predicate` it
   * produces — and therefore the rows the façade or a derived REST handler
   * would select — is the same.
   */
  it.effect(
    "the Date encode step is exact over a generated corpus, and agrees with the wire text a Date-declaring resource would send",
    () =>
      Effect.gen(function* () {
        // `reviews` (declared above) filters `createdAt` at kind "instant":
        // `resourcesOf`'s synthetic resource decodes that filter literal as a
        // checked string, never a `Date` (`literalSchema("instant")`). This
        // second resource is what an app would actually write for the same
        // column — the attribute's true, richer decoded type.
        const ReviewsWithDate = Resource.make("reviews", {
          attributes: {
            createdAt: Resource.attribute(Schema.DateFromString, {
              filter: ["gt", "lt", "isnull"],
            }),
          },
        });
        const dateFilterCodec = UrlQuery.Filter(ReviewsWithDate);

        const randomDate = Random.nextIntBetween(0, 4_102_444_800_000).pipe(
          Effect.map((ms) => DateTime.toDateUtc(DateTime.makeUnsafe(ms)))
        );
        const dates = yield* randomDate.pipe(Effect.replicateEffect(200), Random.withSeed(218));

        yield* Effect.forEach(
          dates,
          (date) =>
            Effect.gen(function* () {
              const ast = Filter.gt("createdAt", date);

              // The encode step itself: exact, not merely "does not throw".
              const decoded = JsonApiQuery.fromFilterAst(ast);
              assert(Result.isSuccess(decoded));
              const predicate = decoded.success;
              expect(predicate).toEqual(Predicate.gt("createdAt", date.toISOString()));

              // What a resource that actually declares `createdAt` as a `Date`
              // would put on the wire for this filter …
              const wire = yield* Schema.encodeEffect(dateFilterCodec)(ast);
              // … decoded back through the façade's own query codec (the
              // node-derived, string-typed one `parseRead` always uses). If the
              // encode step ever diverged from ADR-0028 rule (e)'s fixed format,
              // this is where a façade read and a REST read would part ways.
              const url = `/reviews?${new URLSearchParams(wire).toString()}`;
              expect((yield* parse(url)).read.where).toEqual(predicate);
            }),
          { concurrency: 1, discard: true }
        );
      })
  );
});

const hasEmptyList = (predicate: Predicate.Predicate): boolean =>
  Match.value(predicate).pipe(
    Match.tag("In", "NotIn", (node) => Array.isReadonlyArrayEmpty(node.values)),
    Match.tag("And", "Or", (node) => node.predicates.some(hasEmptyList)),
    Match.tag("Not", (node) => hasEmptyList(node.predicate)),
    Match.orElse(() => false)
  );

describe("JsonApiQuery.foldConstants", () => {
  const FALSE = { _tag: "Or", predicates: [] } as const;

  it("folds the definite cases exactly and leaves the rest alone", () => {
    expect(JsonApiQuery.foldConstants(Predicate.isIn("a", []))).toEqual(FALSE);
    expect(JsonApiQuery.foldConstants(Predicate.notIn("a", []))).toEqual(Predicate.always);
    expect(
      JsonApiQuery.foldConstants(Predicate.and(Predicate.eq("a", 1), Predicate.isIn("b", [])))
    ).toEqual(FALSE);
    expect(
      JsonApiQuery.foldConstants(Predicate.and(Predicate.eq("a", 1), Predicate.notIn("b", [])))
    ).toEqual(Predicate.eq("a", 1));
    expect(
      JsonApiQuery.foldConstants(Predicate.or(Predicate.eq("a", 1), Predicate.isIn("b", [])))
    ).toEqual(Predicate.eq("a", 1));
    expect(
      JsonApiQuery.foldConstants(Predicate.or(Predicate.always, Predicate.eq("a", 1)))
    ).toEqual(Predicate.always);
    expect(JsonApiQuery.foldConstants(Predicate.not(Predicate.notIn("a", [])))).toEqual(FALSE);
    expect(JsonApiQuery.foldConstants(Predicate.not(Predicate.isIn("a", [])))).toEqual(
      Predicate.always
    );
    // Unknown is never folded: the null literal stays.
    const unknown = Predicate.and(Predicate.compare("eq", "a", null), Predicate.eq("b", 1));
    expect(JsonApiQuery.foldConstants(unknown)).toEqual(unknown);
  });
});

// ─── The exact encoder ───────────────────────────────────────────────────────

const encode = (where: Predicate.Predicate, orderBy: ReadonlyArray<Subset.OrderBy> = []) =>
  JsonApiQuery.defaultEncoder.encode(Subset.make({ collection: "t", where, orderBy }));

const encodeFailure = (where: Predicate.Predicate) =>
  JsonApiQuery.defaultEncoder.encode(Subset.make({ collection: "t", where })).pipe(Effect.flip);

describe("JsonApiQuery.defaultEncoder", () => {
  it.effect("encodes eq / in conjuncts and sort in the grammar's canonical form", () =>
    Effect.gen(function* () {
      expect(
        yield* encode(
          Predicate.and(Predicate.eq("status", "open"), Predicate.isIn("priority", [2, 1])),
          [{ field: "created", direction: "desc" }]
        )
      ).toEqual(Option.some("?filter[priority]=1%2C2&filter[status]=open&sort=-created"));
    })
  );

  it.effect("encodes every operator exactly instead of dropping it", () =>
    Effect.gen(function* () {
      expect(yield* encode(Predicate.gt("age", 18))).toEqual(Option.some("?filter[age][gt]=18"));
      expect(yield* encode(Predicate.ne("age", 18))).toEqual(Option.some("?filter[age][ne]=18"));
      expect(yield* encode(Predicate.notIn("age", [3, 1]))).toEqual(
        Option.some("?filter[age][nin]=1%2C3")
      );
      expect(yield* encode(Predicate.isNull("age"))).toEqual(
        Option.some("?filter[age][isnull]=true")
      );
      expect(yield* encode(Predicate.isNotNull("age"))).toEqual(
        Option.some("?filter[age][isnull]=false")
      );
      expect(yield* encode(Predicate.eq("age", null))).toEqual(
        Option.some("?filter[age][isnull]=true")
      );
      // A one-id list keeps the operator so it decodes back as `in`.
      expect(yield* encode(Predicate.isIn("id", ["p1"]))).toEqual(
        Option.some("?filter[id][in]=p1")
      );
      expect(yield* encode(Predicate.eq("name", "a,b"))).toEqual(
        Option.some("?filter[name]=a%5C%2Cb")
      );
      expect(yield* encode(Predicate.or(Predicate.eq("a", 1), Predicate.eq("b", 2)))).toEqual(
        Option.some(
          "?filter[g0][group][conjunction]=OR" +
            "&filter[c0][condition][path]=a&filter[c0][condition][operator]=eq&filter[c0][condition][value]=1&filter[c0][condition][memberOf]=g0" +
            "&filter[c1][condition][path]=b&filter[c1][condition][operator]=eq&filter[c1][condition][value]=2&filter[c1][condition][memberOf]=g0"
        )
      );
      expect(yield* encode(Predicate.not(Predicate.eq("a", 1)))).toEqual(
        Option.some(
          "?filter[g0][group][conjunction]=NOT" +
            "&filter[c0][condition][path]=a&filter[c0][condition][operator]=eq&filter[c0][condition][value]=1&filter[c0][condition][memberOf]=g0"
        )
      );
      // A conjunct it understands rides beside the operator forms.
      expect(
        yield* encode(Predicate.and(Predicate.eq("status", "open"), Predicate.gt("age", 18)))
      ).toEqual(Option.some("?filter[age][gt]=18&filter[status]=open"));
    })
  );

  it.effect(
    "folds constants: the whole collection is no filter, an empty allow-set is no request",
    () =>
      Effect.gen(function* () {
        expect(yield* encode(Predicate.always)).toEqual(Option.some(""));
        expect(
          yield* encode(Predicate.and(Predicate.eq("a", 1), Predicate.notIn("b", [])))
        ).toEqual(Option.some("?filter[a]=1"));
        expect(yield* encode(Predicate.isIn("id", []))).toEqual(Option.none());
        expect(yield* encode(Predicate.and(Predicate.eq("a", 1), Predicate.isIn("b", [])))).toEqual(
          Option.none()
        );
      })
  );

  it.effect("fails closed on a predicate with no URL form", () =>
    Effect.gen(function* () {
      expect(
        yield* encodeFailure(
          Predicate.exists({ collection: "r", localField: "id", foreignField: "tId" })
        )
      ).toBeInstanceOf(QueryError);
      expect(yield* encodeFailure(Predicate.compare("gt", "a", null))).toBeInstanceOf(QueryError);
      expect(
        yield* encodeFailure(Predicate.and(Predicate.eq("a", 1), Predicate.eq("a", "x")))
      ).toMatchObject({
        parameter: "filter[a]",
      });
    })
  );

  it("builds the whole query string in canonical family order", () => {
    expect(
      JsonApiQuery.buildQueryString({
        page: { cursor: "c", size: 10 },
        sort: [{ field: "createdAt", direction: "desc" }],
        filter: Filter.eq("status", "published"),
        fields: { articles: ["title", "body"] },
        include: ["author"],
      })
    ).toBe(
      "?include=author&fields[articles]=title%2Cbody&filter[status]=published&sort=-createdAt&page[cursor]=c&page[size]=10"
    );
    expect(JsonApiQuery.buildQueryString()).toBe("");
    expect(JsonApiQuery.buildQueryString({})).toBe("");
  });

  it("encodes a shape again after more shapes than the codec memo holds have evicted it", () => {
    const first = JsonApiQuery.flatFilter(Filter.eq("field0", "x"));
    Array.forEach(Array.range(1, 300), (count) => {
      expect(JsonApiQuery.flatFilter(Filter.eq(`field${count}`, count))).toEqual({
        [`filter[field${count}]`]: String(count),
      });
    });
    expect(JsonApiQuery.flatFilter(Filter.eq("field0", "x"))).toEqual(first);
    expect(first).toEqual({ "filter[field0]": "x" });
  });
});

// ─── The encoder reaches a server ────────────────────────────────────────────

/** The `QueryError` a Result twin fails with; a success fails the test. */
const failureOf = <A>(result: Result.Result<A, QueryError>): QueryError =>
  Result.match(result, {
    onSuccess: (value) => assert.fail(`expected a QueryError, got ${String(value)}`),
    onFailure: (error) => error,
  });

const subsetWhere = (where: Predicate.Predicate) => Subset.make({ collection: "t", where });

describe("JsonApiQuery's Result twins", () => {
  const mixed = Filter.and(Filter.eq("a", 1), Filter.eq("a", "x"));

  it("flatFilterResult fails with the QueryError flatFilter throws", () => {
    expect(JsonApiQuery.flatFilterResult(Filter.eq("a", 1))).toEqual(
      Result.succeed({ "filter[a]": "1" })
    );
    expect(failureOf(JsonApiQuery.flatFilterResult(mixed))).toMatchObject({
      _tag: "QueryError",
      parameter: "filter[a]",
    });
    expect(() => JsonApiQuery.flatFilter(mixed)).toThrow(QueryError);
  });

  it("buildQueryStringResult fails on a filter it cannot encode, and keeps the empty string", () => {
    expect(JsonApiQuery.buildQueryStringResult()).toEqual(Result.succeed(""));
    expect(JsonApiQuery.buildQueryStringResult({ filter: Filter.eq("a", 1) })).toEqual(
      Result.succeed("?filter[a]=1")
    );
    expect(failureOf(JsonApiQuery.buildQueryStringResult({ filter: mixed }))).toMatchObject({
      _tag: "QueryError",
      parameter: "filter[a]",
    });
    expect(() => JsonApiQuery.buildQueryString({ filter: mixed })).toThrow(QueryError);
  });

  it("toRequestOptionsResult fails on a predicate with no URL form, and is None when it folds to false", () => {
    expect(JsonApiQuery.toRequestOptionsResult(subsetWhere(Predicate.isIn("id", [])))).toEqual(
      Result.succeed(Option.none())
    );
    const exists = subsetWhere(
      Predicate.exists({ collection: "r", localField: "id", foreignField: "tId" })
    );
    expect(failureOf(JsonApiQuery.toRequestOptionsResult(exists)).message).toMatch(/no URL form/);
    expect(() => JsonApiQuery.toRequestOptions(exists)).toThrow(/no URL form/);
  });

  it("canonicalResult fails with what canonical throws", () => {
    expect(JsonApiQuery.canonicalResult(nodes, { collection: "categories" })).toEqual(
      Result.succeed("/categories")
    );
    expect(failureOf(JsonApiQuery.canonicalResult(nodes, { collection: "nope" }))).toBeInstanceOf(
      QueryError
    );
    expect(
      failureOf(
        JsonApiQuery.canonicalResult(nodes, {
          collection: "products",
          include: { reviews: { first: 5 } },
        })
      ).message
    ).toMatch(/no URL form/);
    expect(
      failureOf(
        JsonApiQuery.canonicalResult(
          nodes,
          { collection: "products", include: { variants: true } },
          { orders: ["id"] }
        )
      ).message
    ).toMatch(/fields\[orders\]/);
  });
});

const idParam = { params: Schema.Struct({ id: Schema.String }) };
const body = { payload: Schema.Unknown, success: Schema.Unknown };
const api = HttpApi.make("app").add(
  HttpApiGroup.make("todos")
    .add(HttpApiEndpoint.get("list", "/todos", { success: Schema.Unknown }))
    .add(HttpApiEndpoint.post("create", "/todos", body))
    .add(HttpApiEndpoint.patch("update", "/todos/:id", { ...idParam, ...body }))
    .add(HttpApiEndpoint.make("DELETE")("remove", "/todos/:id", idParam))
);

interface Stored {
  readonly type: string;
  readonly id: string;
  readonly attributes: Record<string, Predicate.Literal>;
}

/** Server honouring the grammar's shorthand (`filter[f]=v`, `filter[f]=a,b`, `filter[f][eq|in]`), recording URLs. */
const makeServer = (seed: ReadonlyArray<Stored>) => {
  const store = MutableHashMap.fromIterable(seed.map((stored) => [stored.id, stored] as const));
  const requests: Array<string> = [];
  const headers = { "Content-Type": "application/vnd.api+json" };
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests.push(url.pathname + url.search);
      let rows = [...MutableHashMap.values(store)];
      Array.forEach(url.searchParams, ([key, value]) => {
        const match = key.match(/^filter\[([^\]]+)\](?:\[(eq|in)\])?$/);
        if (match === null) return;
        const field = defined(match[1]);
        const allowed = value.split(",");
        rows = rows.filter((row) => allowed.includes(String(row.attributes[field])));
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(encodeJson({ data: rows }), { status: 200, headers })
      );
    })
  );
  return { store, requests, layer: Layer.succeed(HttpClient.HttpClient)(client) };
};

describe("server-side narrowing", () => {
  {
    const server = makeServer([
      { type: "todos", id: "1", attributes: { status: "open" } },
      { type: "todos", id: "2", attributes: { status: "done" } },
    ]);
    const open = Subset.make({ collection: "todos", where: Predicate.eq("status", "open") });
    const none = Subset.make({ collection: "todos", where: Predicate.isIn("status", []) });

    layer(
      JsonApiSync.layer(api, {
        baseUrl: "http://api.test",
        clientId: "c1",
        clientGroupId: Protocol.ClientGroupId.make("g1"),
      }).pipe(Layer.provide(server.layer))
    )((scoped) => {
      scoped.effect("pushes the exact filter to the API and narrows the listing", () =>
        Effect.gen(function* () {
          const engine = yield* ClientEngine.ClientEngine;
          yield* engine.subscribe(open);
          yield* engine.subscribe(none);
          yield* engine.pull;

          expect((yield* engine.query(open)).map((localRow) => localRow.id)).toEqual(["1"]);
          expect(yield* engine.query(none)).toEqual([]);
          // The narrowing reached the server, not just the local Subset.apply;
          // the empty allow-set never became a request.
          expect(server.requests).toEqual(["/todos?filter[status]=open"]);
        })
      );
    });
  }

  {
    const server = makeServer([
      { type: "todos", id: "1", attributes: { status: "first" } },
      { type: "todos", id: "2", attributes: { status: "cursor" } },
      { type: "todos", id: "3", attributes: { status: "last" } },
    ]);
    const before = Subset.make({
      collection: "todos",
      where: Predicate.eq("status", "first"),
    });
    const keyed = Subset.make({
      collection: "todos",
      after: { id: "2", values: [] },
      limit: 1,
    });

    layer(
      JsonApiSync.layer(api, {
        baseUrl: "http://api.test",
        clientId: "c2",
        clientGroupId: Protocol.ClientGroupId.make("g2"),
      }).pipe(Layer.provide(server.layer))
    )((scoped) => {
      scoped.effect("continues a keyset window when the replica does not hold its cursor row", () =>
        Effect.gen(function* () {
          const engine = yield* ClientEngine.ClientEngine;
          yield* engine.subscribe(before);
          yield* engine.subscribe(keyed);
          yield* engine.pull;

          expect((yield* engine.query(before)).map((row) => row.id)).toEqual(["1"]);
          expect((yield* engine.query(keyed)).map((row) => row.id)).toEqual(["3"]);
          expect(server.requests).toEqual(["/todos?filter[status]=first", "/todos"]);
        })
      );
    });
  }
});

// ─── URL → Query.Read ────────────────────────────────────────────────────────

const parseUrl = (url: string) => JsonApiQuery.parseRead(nodes, url);

describe("JsonApiQuery.parseRead", () => {
  it.effect("maps every query family onto the read, with fields[] beside it", () =>
    Effect.gen(function* () {
      const parsed = yield* parse(
        "/api/products?include=variants,category&fields[products]=name&fields[variants]=sku" +
          "&filter[categoryId]=c-1&filter[priceCents][gt]=10&sort=-name,id&page[limit]=12&page[after]=p-9"
      );
      expect(parsed).toEqual({
        read: {
          collection: "products",
          where: Predicate.and(Predicate.eq("categoryId", "c-1"), Predicate.gt("priceCents", 10)),
          include: { variants: true, category: true },
          order: ["-name", "id"],
          first: 12,
          after: "p-9",
        },
        residual: [],
        fields: Option.some({ products: ["name"], variants: ["sku"] }),
        id: Option.none(),
      });
      // The read compiles: the plan is what the engine runs.
      expect(Query.plan(nodes, parsed.read).root.limit).toBe(12);
    })
  );

  it.effect("round-trips keyed page cursors and rejects malformed keys by parameter", () =>
    Effect.gen(function* () {
      const after = { id: "p-9", values: ["Desk", 100] };
      const url = `/products?sort=name%2C-priceCents&page[after]=${encodedAfter(after)}`;
      const parsed = yield* parse(url);
      expect(parsed.read.after).toEqual(after);
      expect(JsonApiQuery.canonical(nodes, parsed.read)).toBe(url);
      expect((yield* parse("/products?sort=name&page[after]=p-9")).read.after).toBe("p-9");

      yield* Effect.forEach(
        ["~legation:after:v1:not-json", Subset.encodeAfter({ id: "p-9", values: ["Desk"] })],
        (cursor) =>
          Effect.map(
            parseFailure(
              `/products?sort=name,-priceCents&page[after]=${encodeURIComponent(cursor)}`
            ),
            (failure) => expect(failure).toMatchObject({ parameter: "page[after]" })
          ),
        { concurrency: 1, discard: true }
      );
    })
  );

  it.effect("accepts the repeated include key, the group form, and a bare listing", () =>
    Effect.gen(function* () {
      expect((yield* parse("/products?include=variants&include=category")).read.include).toEqual({
        variants: true,
        category: true,
      });
      expect(
        (yield* parse(
          "/products?filter[g0][group][conjunction]=OR" +
            "&filter[c0][condition][path]=name&filter[c0][condition][operator]=eq&filter[c0][condition][value]=a&filter[c0][condition][memberOf]=g0" +
            "&filter[c1][condition][path]=priceCents&filter[c1][condition][operator]=lt&filter[c1][condition][value]=5&filter[c1][condition][memberOf]=g0"
        )).read.where
      ).toEqual(Predicate.or(Predicate.eq("name", "a"), Predicate.lt("priceCents", 5)));
      expect(yield* parse("http://shop.test/jsonapi/categories")).toEqual({
        read: { collection: "categories" },
        residual: [],
        fields: Option.none(),
        id: Option.none(),
      });
      expect(
        (yield* JsonApiQuery.parseParams(
          nodes,
          "reviews",
          new URLSearchParams("filter[createdAt][isnull]=true")
        )).read.where
      ).toEqual(Predicate.isNull("createdAt"));
    })
  );

  it.effect("reads a single resource as filter[id], first 1, and names the id it addressed", () =>
    Effect.gen(function* () {
      expect(yield* parse("/api/products/p-1?include=variants")).toEqual({
        read: {
          collection: "products",
          where: Predicate.eq("id", "p-1"),
          include: { variants: true },
          first: 1,
        },
        residual: [],
        fields: Option.none(),
        id: Option.some("p-1"),
      });
      // A listing addresses no row, even one filtered to a single id.
      expect((yield* parse("/api/products?filter[id]=p-1")).id).toEqual(Option.none());
      expect(yield* parseFailure("/products/p-1?sort=name")).toMatchObject({ parameter: "sort" });
      expect((yield* parseFailure("/nothing/here")).message).toMatch(/No collection/);
    })
  );

  it.effect("decodes filter[id] through the resource id's Filter.able operators", () =>
    Effect.gen(function* () {
      expect((yield* parse("/products?filter[id]=p-1")).read.where).toEqual(
        Predicate.eq("id", "p-1")
      );
      expect((yield* parse("/products?filter[id][in]=p-1,p-2")).read.where).toEqual(
        Predicate.isIn("id", ["p-1", "p-2"])
      );
      // The id stays a string on the wire, never coerced to a number.
      expect((yield* parse("/products?filter[id]=12")).read.where).toEqual(
        Predicate.eq("id", "12")
      );
      expect(yield* parseFailure("/products?filter[id][gt]=p-1")).toMatchObject({
        parameter: "filter[id][gt]",
      });
    })
  );

  it.effect("escapes a row id through the grammar: commas and backslashes stay one literal", () =>
    Effect.gen(function* () {
      expect((yield* parse("/products/a,b")).read.where).toEqual(Predicate.eq("id", "a,b"));
      expect((yield* parse("/products/a%2Cb")).read.where).toEqual(Predicate.eq("id", "a,b"));
      expect((yield* parse("/products/a%5Cb")).read.where).toEqual(Predicate.eq("id", "a\\b"));
      // The canonical string of such a read decodes back to it.
      const read: Query.Read = {
        collection: "products",
        where: Predicate.eq("id", "a,b\\c"),
        first: 1,
      };
      expect((yield* parse(JsonApiQuery.canonical(nodes, read))).read).toEqual(read);
    })
  );

  it.effect("a malformed id segment is a QueryError naming the parameter, not a defect", () =>
    Effect.gen(function* () {
      expect(yield* parseFailure("/products/100%")).toMatchObject({
        parameter: "id",
        query: "products",
      });
      expect((yield* parseFailure("/products/100%")).message).toMatch(/percent-encoded/);
    })
  );

  it.effect("reads /{type}/{id} over /{type} and rejects nested resource paths", () =>
    Effect.gen(function* () {
      // An id that happens to name a node is still an id.
      expect((yield* parse("/products/categories")).read).toEqual({
        collection: "products",
        where: Predicate.eq("id", "categories"),
        first: 1,
      });
      // The spec's related-resource and relationship URLs are not reads here.
      yield* Effect.forEach(
        [
          "/products/p-1/variants",
          "/products/p-1/relationships/variants",
          "/api/products/p-1/variants?include=product",
        ],
        (url) =>
          Effect.gen(function* () {
            const failure = yield* parseFailure(url);
            expect(failure).toBeInstanceOf(QueryError);
            expect(failure.message).toMatch(/Nested resource path/);
          }),
        { concurrency: 1, discard: true }
      );
    })
  );

  it.effect("includes a paginated edge like any other; only its window has no URL form", () =>
    Effect.gen(function* () {
      // ADR-0029's worked example.
      expect((yield* parse("/products?include=variants,reviews")).read.include).toEqual({
        variants: true,
        reviews: true,
      });
      const read: Query.Read = {
        collection: "products",
        include: { reviews: true, variants: true },
      };
      expect(JsonApiQuery.canonical(nodes, read)).toBe("/products?include=reviews%2Cvariants");
      expect((yield* parse(JsonApiQuery.canonical(nodes, read))).read).toEqual(read);
      expect(() =>
        JsonApiQuery.canonical(nodes, {
          collection: "products",
          include: { reviews: { first: 5 } },
        })
      ).toThrow(/no URL form/);
      expect(yield* parseFailure("/products?fields[reviews]=nope")).toMatchObject({
        parameter: "fields[reviews]",
      });
    })
  );

  it.effect(
    "parses page[offset] alongside page[limit]: every listing in the audited apps pages by it",
    () =>
      Effect.gen(function* () {
        expect((yield* parse("/products?page[offset]=20&page[limit]=5")).read).toEqual({
          collection: "products",
          offset: 20,
          first: 5,
        });
        // offset: 0 is a real, distinct value from "no offset" — the first
        // page of the offset idiom, not the cursor idiom's absence of a page.
        expect((yield* parse("/products?page[offset]=0&page[limit]=5")).read).toEqual({
          collection: "products",
          offset: 0,
          first: 5,
        });
        // offset alone (no limit) reads as "every row past offset".
        expect((yield* parse("/products?page[offset]=20")).read).toEqual({
          collection: "products",
          offset: 20,
        });
        expect(
          Query.plan(nodes, (yield* parse("/products?page[offset]=20&page[limit]=5")).read).root
            .limit
        ).toBe(25);
        expect(
          Query.plan(nodes, (yield* parse("/products?page[offset]=20&page[limit]=5")).read).root
            .cursor
        ).toBeUndefined();
      })
  );

  it.effect(
    "rejects page[offset] and page[after] together: different pagination idioms, one per request",
    () =>
      Effect.gen(function* () {
        const failure = yield* parseFailure("/products?page[offset]=10&page[after]=p-9");
        expect(failure).toBeInstanceOf(QueryError);
        expect(failure.parameter).toBe("page[offset]");
        expect(failure.message).toMatch(/different pagination idioms/);
      })
  );

  it.effect("rejects a negative page[offset], naming the parameter", () =>
    Effect.gen(function* () {
      expect(yield* parseFailure("/products?page[offset]=-1")).toMatchObject({
        parameter: "page[offset]",
      });
      expect(yield* parseFailure("/products?page[offset]=abc")).toMatchObject({
        parameter: "page[offset]",
      });
    })
  );

  it.effect("rejects nested include paths (D1) and undeclared edges, naming the parameter", () =>
    Effect.gen(function* () {
      const nested = yield* parseFailure("/products?include=variants.product");
      expect(nested).toBeInstanceOf(QueryError);
      expect(nested.parameter).toBe("include");
      expect(nested.message).toMatch(/nested include path "variants.product"/);
      expect(yield* parseFailure("/products?include=nope")).toMatchObject({ parameter: "include" });
      // A node without edges takes no include at all.
      expect(yield* parseFailure("/categories?include=products")).toMatchObject({
        parameter: "include",
      });
    })
  );

  it.effect(
    "rejects undeclared fields, operators, literals, sorts and pages, naming the parameter",
    () =>
      Effect.gen(function* () {
        const parameters = (yield* Effect.forEach(
          [
            "/products?filter[description]=x",
            "/products?filter[name][gt]=x",
            "/products?filter[priceCents]=abc",
            "/variants?filter[stock]=1.5",
            "/variants?filter[stock][gt]=99999999999",
            "/reviews?filter[createdAt][gt]=2026-01-01",
            "/products?filter=x",
            "/products?fields[products]=nope",
            "/products?fields[orders]=id",
            "/products?sort=description",
            "/products?page[limit]=0",
            "/products?page[limit]=abc",
          ],
          (url) => parseFailure(url),
          { concurrency: 1 }
        )).map((failure) => failure.parameter);
        expect(parameters).toEqual([
          "filter[description]",
          "filter[name][gt]",
          "filter[priceCents]",
          "filter[stock]",
          "filter[stock][gt]",
          "filter[createdAt][gt]",
          "filter",
          "fields[products]",
          "fields[orders]",
          "sort",
          "page[limit]",
          "page[limit]",
        ]);
        expect((yield* parseFailure("/products?filter[name][gt]=x")).message).toMatch(
          /products.*filter\[name\]\[gt\]/
        );
      })
  );

  it.effect(
    "reads a repeated shorthand filter key as the comma list it spells (effect-jsonapi >= 0.15)",
    () =>
      Effect.gen(function* () {
        // effect-jsonapi accepts the repeated-key spelling in every
        // list-valued position, so `filter[name]=a&filter[name]=b` is no longer
        // a 400: it decodes exactly as `filter[name]=a,b` does.
        const repeated = yield* parseUrl("/products?filter[name]=a&filter[name]=b");
        expect(repeated).toEqual(yield* parseUrl("/products?filter[name]=a,b"));
        expect(repeated.read.where).toMatchObject({
          _tag: "In",
          field: "name",
          values: ["a", "b"],
        });
      })
  );

  it.effect("reads a repeated sort key as the comma list it spells (effect-jsonapi >= 0.15)", () =>
    Effect.gen(function* () {
      const repeated = yield* parseUrl("/products?sort=-name&sort=id");
      expect(repeated).toEqual(yield* parseUrl("/products?sort=-name,id"));
      expect(repeated.read.order).toEqual(["-name", "id"]);
      // The mixed spelling decodes to the same plan too.
      expect(yield* parseUrl("/products?sort=-name&sort=id,priceCents")).toEqual(
        yield* parseUrl("/products?sort=-name,id,priceCents")
      );
    })
  );

  it.effect(
    "reads a repeated fields[products] key as the comma list it spells (effect-jsonapi >= 0.15)",
    () =>
      Effect.gen(function* () {
        const repeated = yield* parseUrl(
          "/products?fields[products]=name&fields[products]=description"
        );
        expect(repeated).toEqual(yield* parseUrl("/products?fields[products]=name,description"));
        expect(repeated.fields).toEqual(Option.some({ products: ["name", "description"] }));
      })
  );

  it.effect("still rejects a repeated key at a single-valued position, naming the parameter", () =>
    Effect.gen(function* () {
      expect(yield* parseFailure("/products?page[limit]=1&page[limit]=2")).toMatchObject({
        parameter: "page[limit]",
      });
      expect(
        yield* parseFailure("/products?filter[priceCents][gt]=1&filter[priceCents][gt]=2")
      ).toMatchObject({ parameter: "filter[priceCents][gt]" });
    })
  );
});

// ─── Query.Read → canonical string ───────────────────────────────────────────

describe("JsonApiQuery.canonical", () => {
  it("gives one string per plan, whatever the read's spelling", () => {
    expect(
      JsonApiQuery.canonical(nodes, { collection: "products", order: ["id"], first: 100 })
    ).toBe("/products?sort=id&page[limit]=100");
    const byMap = JsonApiQuery.canonical(nodes, {
      collection: "products",
      where: { categoryId: "c-audio" },
      order: ["id"],
      first: 12,
    });
    expect(byMap).toBe("/products?filter[categoryId]=c-audio&sort=id&page[limit]=12");
    expect(
      JsonApiQuery.canonical(nodes, {
        collection: "products",
        where: Predicate.and(Predicate.always, Predicate.eq("categoryId", "c-audio")),
        order: ["id"],
        first: 12,
      })
    ).toBe(byMap);
    expect(JsonApiQuery.canonical(nodes, { collection: "categories" })).toBe("/categories");
    expect(
      JsonApiQuery.canonical(nodes, { collection: "categories", where: Predicate.always })
    ).toBe("/categories");
    // The include set and a projection are unordered.
    expect(
      JsonApiQuery.canonical(
        nodes,
        { collection: "products", include: { variants: true, category: true } },
        { products: ["name", "description"] }
      )
    ).toBe("/products?include=category%2Cvariants&fields[products]=description%2Cname");
    // A predicate that is false by construction still has one form.
    expect(
      JsonApiQuery.canonical(nodes, { collection: "products", where: Predicate.isIn("id", []) })
    ).toBe("/products?filter[g0][group][conjunction]=OR");
  });

  it.effect("emits page[offset] from the read, not the inflated fetch window", () =>
    Effect.gen(function* () {
      const read: Query.Read = { collection: "products", order: ["id"], offset: 20, first: 5 };
      const url = JsonApiQuery.canonical(nodes, read);
      // The compiled window over-fetches (limit 25) to slice locally; the
      // canonical URL must still say what the caller asked for, offset 20
      // limit 5 — never the inflated limit.
      expect(url).toBe("/products?sort=id&page[limit]=5&page[offset]=20");
      expect((yield* parse(url)).read).toEqual(read);
      // offset alone (no first) round-trips with no page[limit].
      const offsetOnly: Query.Read = { collection: "products", offset: 20 };
      expect(JsonApiQuery.canonical(nodes, offsetOnly)).toBe("/products?page[offset]=20");
      expect((yield* parse(JsonApiQuery.canonical(nodes, offsetOnly))).read).toEqual(offsetOnly);
    })
  );

  it.effect(
    "applies the projection rule parseRead applies, so fields[] round-trips or fails on both sides",
    () =>
      Effect.gen(function* () {
        const read: Query.Read = { collection: "products", include: { variants: true } };
        const fields = { variants: ["sku"], products: ["name"] };
        const url = JsonApiQuery.canonical(nodes, read, fields);
        expect(url).toBe("/products?include=variants&fields[products]=name&fields[variants]=sku");
        expect(yield* parse(url)).toEqual({
          read,
          residual: [],
          fields: Option.some(fields),
          id: Option.none(),
        });
        // A type the read cannot carry is refused, not dropped: the same error
        // parseRead gives for `fields[orders]=id`.
        expect(() => JsonApiQuery.canonical(nodes, read, { orders: ["id"] })).toThrow(QueryError);
        expect(() => JsonApiQuery.canonical(nodes, read, { orders: ["id"] })).toThrow(
          /fields\[orders\]/
        );
        expect(yield* parseFailure("/products?include=variants&fields[orders]=id")).toMatchObject({
          parameter: "fields[orders]",
        });
      })
  );

  it("refuses what the plan or the grammar refuses", () => {
    expect(() => JsonApiQuery.canonical(nodes, { collection: "nope" })).toThrow(QueryError);
    expect(() =>
      JsonApiQuery.canonical(nodes, { collection: "products", include: { nope: true } })
    ).toThrow(QueryError);
    expect(() =>
      JsonApiQuery.canonical(nodes, { collection: "products", include: { reviews: { first: 5 } } })
    ).toThrow(/no URL form/);
    expect(() =>
      JsonApiQuery.canonical(nodes, { collection: "products", where: { description: "x" } })
    ).toThrow(/Unknown filter field "description"/);
    expect(() =>
      JsonApiQuery.canonical(nodes, {
        collection: "products",
        where: Predicate.exists({
          collection: "reviews",
          localField: "id",
          foreignField: "productId",
        }),
      })
    ).toThrow(/no URL form/);
  });

  it.effect("round-trips: parseRead(canonical(read)) is the read, over generated reads", () =>
    Effect.gen(function* () {
      const coverage = FilterCorpus.emptyCoverage();
      const generated = yield* Effect.all(
        {
          predicates: FilterCorpus.generatePredicate(
            FilterCorpus.corpusColumns,
            undefined,
            coverage,
            3
          ).pipe(Effect.replicateEffect(150)),
          orderBys: FilterCorpus.generateOrderBy().pipe(Effect.replicateEffect(150)),
          firsts: Random.nextIntBetween(0, 50).pipe(Effect.replicateEffect(150)),
        },
        { concurrency: 1 }
      ).pipe(Random.withSeed(161));
      const reads: Array<Query.Read> = [];
      Array.forEach(generated.predicates.entries(), ([index, where]) => {
        const read: Query.Read = { collection: "corpus", where };
        const first = generated.firsts[index];
        const orderBy = defined(generated.orderBys[index]);
        const keyed = index % 8 === 0 && index % 3 !== 0;
        const after = keyed
          ? { id: `row-${index}`, values: orderBy.map(() => null) }
          : index % 4 === 0
            ? `row-${index}`
            : undefined;
        reads.push({
          ...read,
          ...Defined.fields({ order: index % 3 === 0 ? undefined : orderTokens(orderBy) }),
          ...Defined.fields({ first: first === 0 ? undefined : first }),
          ...Defined.fields({ after }),
        });
      });
      reads.push(
        {
          collection: "products",
          where: Predicate.and(Predicate.eq("categoryId", "c-1"), Predicate.gt("priceCents", 10)),
          include: { category: true, variants: true },
          order: ["-name"],
          first: 12,
          after: "p-9",
        },
        { collection: "products", where: Predicate.eq("id", "p-1"), first: 1 },
        { collection: "categories", order: ["name"] }
      );
      yield* Effect.forEach(
        reads,
        (read) =>
          Effect.gen(function* () {
            // The first pass puts the read in the grammar's normal form (member
            // order, folded constants); from there the round trip is exact.
            const url = JsonApiQuery.canonical(nodes, read);
            const normal = (yield* parse(url)).read;
            expect(JsonApiQuery.canonical(nodes, normal)).toBe(url);
            expect((yield* parse(JsonApiQuery.canonical(nodes, normal))).read).toEqual(normal);
            // The two reads compile to one plan.
            expect(Query.plan(nodes, normal).root.collection).toBe(read.collection);
          }),
        { concurrency: 1, discard: true }
      );
      // The hand-written reads are already in normal form.
      yield* Effect.forEach(
        reads.slice(-3),
        (read) =>
          Effect.gen(function* () {
            expect((yield* parse(JsonApiQuery.canonical(nodes, read))).read).toEqual(read);
          }),
        { concurrency: 1, discard: true }
      );
    })
  );
});

const orderTokens = (orderBy: ReadonlyArray<Subset.OrderBy>): ReadonlyArray<string> =>
  orderBy.map((term) => (term.direction === "desc" ? `-${term.field}` : term.field));

// ─── The UrlReads seam ───────────────────────────────────────────────────────

describe("JsonApiQuery.urlReads (Client.subscribe(url), ADR-0029 §2)", () => {
  const productsUrl = "/products?include=category%2Cvariants&filter[name]=Desk";
  const read: Query.Read = {
    collection: "products",
    where: { name: "Desk" },
    include: { variants: true, category: true },
  };
  const makeClient = Client.make({
    nodes,
    mutations: Mutation.registry([]),
    urls: JsonApiQuery.urlReads(nodes),
  }).pipe(Effect.map((made) => made.client));

  it.effect("subscribe(url) and subscribe(read) of one query are one subscription", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeClient;
        yield* client.subscribe(productsUrl);
        yield* client.subscribe(read);
        expect(yield* client.subscriptions).toEqual([productsUrl]);
        // Offline no pull lands, so the pin covers nothing yet; the
        // covered verdict and its URL are checked over a pulled engine in
        // packages/effect's client tests.
        expect((yield* client.coverageOf(read))._tag).toBe("Uncovered");
        // Both pins release one at a time; the entry lives until the last.
        yield* client.unsubscribe(read);
        expect(yield* client.subscriptions).toEqual([productsUrl]);
        yield* client.unsubscribe(productsUrl);
        expect(yield* client.subscriptions).toEqual([]);
        expect((yield* client.coverageOf(read))._tag).toBe("Uncovered");
      })
    )
  );

  it.effect("a non-canonical URL subscribes to the canonical entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeClient;
        // Parameter order, the repeated include key, an API prefix, and a
        // projection — none of them changes what is subscribed.
        yield* client.subscribe(
          "/api/products?filter[name]=Desk&include=variants&include=category"
        );
        yield* client.subscribe(
          "http://shop.test/jsonapi/products?include=variants,category&filter[name]=Desk&fields[products]=name"
        );
        expect(yield* client.subscriptions).toEqual([productsUrl]);
        yield* client.unsubscribe("/products?include=category,variants&filter[name]=Desk");
        yield* client.unsubscribe("/products?filter[name]=Desk&include=category&include=variants");
        expect(yield* client.subscriptions).toEqual([]);
      })
    )
  );

  it.effect("an unknown collection or an unparsable filter fails, naming the parameter", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeClient;
        const unknown = yield* Effect.flip(client.subscribe("/widgets"));
        expect(unknown).toBeInstanceOf(QueryError);
        expect(unknown.message).toMatch(/No collection/);
        const literal = yield* Effect.flip(client.subscribe("/products?filter[priceCents]=abc"));
        expect(literal).toMatchObject({ _tag: "QueryError", parameter: "filter[priceCents]" });
        const operator = yield* Effect.flip(client.subscribe("/products?filter[name][gt]=x"));
        expect(operator).toMatchObject({ _tag: "QueryError", parameter: "filter[name][gt]" });
        const edge = yield* Effect.flip(client.subscribe("/products?include=nope"));
        expect(edge).toMatchObject({ _tag: "QueryError", parameter: "include" });
        // Nothing was registered by any of them.
        expect(yield* client.subscriptions).toEqual([]);
        expect((yield* client.coverageOf({ collection: "products" }))._tag).toBe("Uncovered");
      })
    )
  );

  it.effect("canonical is the seam's identity; a read with no URL form fails it", () =>
    Effect.gen(function* () {
      const urls = JsonApiQuery.urlReads(nodes);
      expect(yield* urls.canonical(read)).toBe(productsUrl);
      expect(yield* urls.parse("/api/products/p-1?include=variants")).toEqual({
        collection: "products",
        where: Predicate.eq("id", "p-1"),
        include: { variants: true },
        first: 1,
      });
      const windowed = yield* Effect.flip(
        urls.canonical({ collection: "products", include: { reviews: { first: 5 } } })
      );
      expect(windowed).toBeInstanceOf(QueryError);
      expect(windowed.message).toMatch(/no URL form/);
    })
  );
});

describe("JsonApiQuery.resourcesOf", () => {
  it("synthesises one resource per node, memoised per registry", () => {
    const resources = JsonApiQuery.resourcesOf(nodes);
    expect([...resources.keys()].toSorted()).toEqual([
      "categories",
      "corpus",
      "products",
      "reviews",
      "variants",
    ]);
    expect(JsonApiQuery.resourcesOf(nodes)).toBe(resources);
    expect(Record.keys(defined(resources.get("products")).relationships).toSorted()).toEqual([
      "category",
      "reviews",
      "variants",
    ]);
  });
});

describe("JsonApiQuery.querySchema", () => {
  it("is the codec parseParams decodes with: the key-field spelling, sort by id, the page window", () => {
    const schema = JsonApiQuery.querySchema(nodes, "products");
    const decoded = Schema.decodeSync(schema)({
      "filter[categoryId]": "c-audio",
      sort: "id",
      "page[limit]": "4",
      include: "variants",
    });
    expect(decoded.filter).toEqual(Filter.eq("categoryId", "c-audio"));
    expect(decoded.sort).toEqual([{ field: "id", direction: "asc" }]);
    expect(decoded.page).toEqual({ limit: 4 });
    expect(decoded.include).toEqual(["variants"]);
    // The relationship-name spelling is the resource grammar's, not the graph's.
    expect(() => Schema.decodeSync(schema)({ "filter[category]": "c-audio" })).toThrow();
    expect(() => Schema.decodeSync(schema)({ sort: "description" })).toThrow();
    expect(JsonApiQuery.querySchema(nodes, "products")).toBe(schema);
  });

  it("throws a QueryError for an unknown collection", () => {
    expect(() => JsonApiQuery.querySchema(nodes, "nope")).toThrow(QueryError);
  });
});

describe("JsonApiQuery.singleRowSchema", () => {
  it("takes include and fields[…] as the graph declares them, and nothing else", () => {
    const schema = JsonApiQuery.singleRowSchema(nodes, "products");
    const decoded = Schema.decodeSync(schema)({
      include: "variants,category",
      "fields[products]": "name",
    });
    expect(decoded).toEqual({
      include: ["variants", "category"],
      fields: { products: ["name"] },
    });
    expect(() => Schema.decodeSync(schema)({ include: "nope" })).toThrow();
    expect(() => Schema.decodeSync(schema)({ include: "variants.product" })).toThrow();
    expect(() => Schema.decodeSync(schema)({ "fields[products]": "nope" })).toThrow();
    // Memoised per registry and collection.
    expect(JsonApiQuery.singleRowSchema(nodes, "products")).toBe(schema);
    // A node without edges declares no `include` at all: the key is not part
    // of the contract (the handler's own parse then rejects it).
    expect(
      Schema.decodeSync(JsonApiQuery.singleRowSchema(nodes, "categories"))({
        include: "x",
      })
    ).toEqual({});
  });

  it("throws a QueryError for an unknown collection", () => {
    expect(() => JsonApiQuery.singleRowSchema(nodes, "nope")).toThrow(QueryError);
  });
});
