/**
 * The unified Query read (ADR-0022, program step 3): declarative reads
 * compile to plans (Subset/Predicate as internal representation), includes
 * resolve through the node graph, per-edge `first` windows apply on the
 * resolved join, and the overloaded `Query.make` keeps the named-contract
 * form working.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  Authorization,
  Backend,
  ClientStore,
  Edge,
  MemoryBackend,
  Mutation,
  Node,
  Query,
  Transport,
} from "../index.js";
import { ClientEngine, ClientView, Cvr, InvalidationBus, Subset, SyncServer } from "../internal.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";
import { idOf, idsOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const Category = Node.make("categories", { attributes: { name: Schema.String } });
const Product = Node.make("products", {
  attributes: { name: Schema.String },
  edges: {
    category: Edge.one("categories", { via: "categoryId" }),
    reviews: Edge.paginated("reviews", { inverse: "product", order: ["-createdAt"] }),
  },
});
const Review = Node.make("reviews", {
  attributes: { body: Schema.String, createdAt: Schema.String },
  edges: { product: Edge.one("products", { via: "productId" }) },
});
const nodes = Node.registry([Category, Product, Review]);

describe("Query.plan", () => {
  it("compiles the where map, order tokens, and root window", () => {
    const compiled = Query.plan(
      nodes,
      Query.make({
        collection: "products",
        where: { categoryId: "c-1" },
        order: ["-name"],
        first: 4,
        after: "cursor-1",
      })
    );
    expect(compiled.root.collection).toBe("products");
    expect(compiled.root.where).toEqual({
      _tag: "Compare",
      op: "eq",
      field: "categoryId",
      value: "c-1",
    });
    expect(compiled.root.orderBy).toEqual([{ field: "name", direction: "desc" }]);
    expect(compiled.root.limit).toBe(4);
    expect(compiled.root.cursor).toBe("cursor-1");
  });

  it("compiles keyed cursors from values or opaque tokens and rejects malformed keys", () => {
    const read = { collection: "products", order: ["name", "-categoryId"] } as const;
    const after = { id: "p-1", values: ["Desk", "c-1"] };
    expect(
      Query.afterOf(read, {
        id: RowId.make("p-1"),
        value: { name: "Desk", categoryId: "c-1" },
      })
    ).toEqual(Option.some(after));
    Array.forEach([after, Subset.encodeAfter(after)], (cursor) => {
      const compiled = Query.plan(nodes, { ...read, after: cursor });
      expect(compiled.root.cursor).toBe("p-1");
      expect(compiled.root.after).toEqual(after);
    });
    expect(() => Query.plan(nodes, { ...read, after: { id: "p-1", values: ["Desk"] } })).toThrow(
      /one value per order term/
    );
    expect(() => Query.plan(nodes, { ...read, after: "~legation:after:v1:not-json" })).toThrow(
      /Invalid after cursor/
    );
    expect(() =>
      Query.plan(nodes, {
        ...read,
        after: { id: "p-1", values: ["Desk", Number.NaN] },
      })
    ).toThrow(/Invalid after cursor/);
  });

  it("resolves includes through the node graph, edge order included", () => {
    const compiled = Query.plan(
      nodes,
      Query.make({
        collection: "products",
        include: { category: true, reviews: { first: 2 } },
      })
    );
    expect(compiled.edges).toContainEqual({
      edge: "category",
      kind: "one",
      targets: ["categories"],
      order: [],
    });
    expect(compiled.edges).toContainEqual({
      edge: "reviews",
      kind: "paginated",
      targets: ["reviews"],
      first: 2,
      order: [{ field: "createdAt", direction: "desc" }],
    });
  });

  it("rejects unknown edges", () => {
    expect(() =>
      Query.plan(nodes, Query.make({ collection: "products", include: { nope: true } }))
    ).toThrow(/Unknown edge/);
  });

  it("rejects a window size that is not a non-negative integer", () => {
    Array.forEach([2.5, -1, Number.NaN], (first) =>
      expect(() => Query.plan(nodes, { collection: "products", first })).toThrow(
        /first must be a non-negative integer/
      )
    );
    expect(() => Query.plan(nodes, { collection: "products", first: 1, offset: -2 })).toThrow(
      /offset must be/
    );
    expect(() =>
      Query.plan(nodes, { collection: "products", include: { reviews: { first: 0.5 } } })
    ).toThrow(/include.reviews.first must be/);
    expect(Query.plan(nodes, { collection: "products", first: 0 }).root.limit).toBe(0);
  });

  it("decodes a wire Subset's limit only as a non-negative integer", () => {
    const decode = Schema.decodeUnknownExit(Subset.Subset);
    const wire = { collection: "products", where: { _tag: "True" }, orderBy: [] };
    expect(Exit.isSuccess(decode({ ...wire, limit: 3 }))).toBe(true);
    Array.forEach([2.5, -1, Number.NaN], (limit) =>
      expect(Exit.isFailure(decode({ ...wire, limit }))).toBe(true)
    );
  });

  it("keeps the named-contract overload working", () => {
    const contract = Query.make(
      "products/by-category",
      Schema.Struct({ categoryId: Schema.String })
    );
    expect(contract.name).toBe("products/by-category");
  });
});

// ─── Execution over a real engine ────────────────────────────────────────────

const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

const eventually = <A>(
  read: Effect.Effect<A>,
  until: (value: A) => boolean,
  attemptsLeft = 500
): Effect.Effect<A> =>
  Effect.gen(function* () {
    if (attemptsLeft === 0) {
      return yield* Effect.die(new TestFailure({ message: "eventually: condition never held" }));
    }
    const value = yield* read;
    if (until(value)) return value;
    yield* sleepReal(10);
    return yield* eventually(read, until, attemptsLeft - 1);
  });

const productSet = Mutation.make("product/set", Schema.Unknown);
const reviewSet = Mutation.make("review/set", Schema.Unknown);
const mutators = Mutation.registry([
  {
    mutator: productSet,
    local: (args: { id: string }, writer) => writer.put("products", RowId.make(args.id), args),
  },
  {
    mutator: reviewSet,
    local: (args: { id: string }, writer) => writer.put("reviews", RowId.make(args.id), args),
  },
]);

const makeEngine = Effect.fn("makeEngine")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(productSet, (args, writer) =>
        writer.put("products", RowId.make(idOf(args)), args)
      ),
      MemoryBackend.handler(reviewSet, (args, writer) =>
        writer.put("reviews", RowId.make(idOf(args)), args)
      ),
    ])
  );
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        {
          products: Authorization.allowAll,
          reviews: Authorization.allowAll,
          categories: Authorization.allowAll,
        },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
  const store = yield* ClientStore.makeMemory;
  const transport = yield* Transport.makeInMemory(handler, ClientGroupId.make("group-read"));
  return yield* ClientEngine.make({
    clientId: "client-read",
    clientGroupId: ClientGroupId.make("group-read"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );
});

describe("Query.run / Query.observe", () => {
  it.effect("runs a root-only read and a read with windowed includes", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine();
      const view = ClientView.fromEngine(engine);

      yield* engine.mutate("product/set", { id: "p-1", name: "Desk", categoryId: "c-1" });
      yield* Effect.forEach(
        [
          ["r-1", "2026-01-01"],
          ["r-2", "2026-03-01"],
          ["r-3", "2026-02-01"],
        ] as const,
        ([id, at]) =>
          engine.mutate("review/set", { id, body: id, createdAt: at, productId: "p-1" }),
        { concurrency: 1, discard: true }
      );

      const plain = yield* Query.run(view, nodes, Query.make({ collection: "reviews" }));
      expect(plain).toHaveLength(3);
      expect(defined(plain[0]).related).toEqual({});

      // The paginated edge window: newest 2 reviews, in the edge's order.
      const windowed = yield* Query.run(
        view,
        nodes,
        Query.make({ collection: "products", include: { reviews: { first: 2 }, category: true } })
      );
      expect(windowed).toHaveLength(1);
      expect(idsOf(defined(windowed[0]).related["reviews"])).toEqual(["r-2", "r-3"]);
    })
  );

  it.effect("observe re-emits when an included edge's rows change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        const view = ClientView.fromEngine(engine);

        yield* engine.mutate("product/set", { id: "p-1", name: "Desk", categoryId: "c-1" });
        yield* engine.mutate("review/set", {
          id: "r-1",
          body: "first",
          createdAt: "2026-01-01",
          productId: "p-1",
        });

        const read = Query.make({ collection: "products", include: { reviews: { first: 5 } } });
        const latest = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(Query.observe(view, nodes, read), (rows) =>
            Ref.set(latest, idsOf(rows[0]?.related["reviews"] ?? []))
          ).pipe(Effect.ignore)
        );
        yield* eventually(Ref.get(latest), (reviews) => reviews.length === 1);

        yield* engine.mutate("review/set", {
          id: "r-2",
          body: "second",
          createdAt: "2026-02-01",
          productId: "p-1",
        });
        const reviews = yield* eventually(Ref.get(latest), (ids) => ids.length === 2);
        expect(reviews).toEqual(["r-2", "r-1"]);
      })
    )
  );
});
