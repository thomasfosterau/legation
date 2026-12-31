/**
 * Batched fallthrough reads: reads made in the same tick go to the transport as one
 * `read`, and each caller gets the rows it would have had alone.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  Authorization,
  Client,
  ClientStore,
  Edge,
  MemoryBackend,
  Mutation,
  Node,
  Predicate,
  Query,
  Server,
  Transport,
} from "../index.js";
import { TransportError } from "../Errors.js";
import { ClientEngine, ClientView, Subset } from "../internal.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import { defined } from "./defined.js";
import { idOf } from "./shapes.js";

const Product = Node.make("products", {
  attributes: { name: Schema.String },
  edges: { reviews: Edge.paginated("reviews", { inverse: "product", order: ["-createdAt"] }) },
});
const Review = Node.make("reviews", {
  attributes: { body: Schema.String, createdAt: Schema.String },
  edges: { product: Edge.one("products", { via: "productId" }) },
});
const nodes = Node.registry([Product, Review]);

const productSet = Mutation.make("product/set", Schema.Unknown);
const reviewSet = Mutation.make("review/set", Schema.Unknown);
const mutations = Mutation.registry([
  {
    mutator: productSet,
    local: (args: { id: string }, writer) => writer.put("products", RowId.make(args.id), args),
  },
  {
    mutator: reviewSet,
    local: (args: { id: string }, writer) => writer.put("reviews", RowId.make(args.id), args),
  },
]);

const makeServer = Effect.fnUntraced(function* () {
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
  return yield* Server.make({
    backend,
    auth: {
      policy: Authorization.policy(
        {
          products: Authorization.allowAll,
          reviews: Authorization.allowAll,
        },
        { collections: Authorization.filtersUnchecked }
      ),
    },
  });
});

/** An engine whose transport counts its reads, and fails them while `down` is set. */
const makeEngine = (handler: Transport.ServerHandler, group: string) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const down = yield* Ref.make(false);
    const store = yield* ClientStore.makeMemory;
    const inner = yield* Transport.makeInMemory(handler, ClientGroupId.make(group));
    const innerRead = defined(inner.read);
    const transport: Transport.ClientTransport = {
      ...inner,
      read: (request) =>
        Ref.update(reads, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(down)),
          Effect.flatMap((isDown) =>
            isDown ? Effect.fail(new TransportError({ message: "read down" })) : innerRead(request)
          )
        ),
    };
    const engine = yield* ClientEngine.make({
      clientId: `client-${group}`,
      clientGroupId: ClientGroupId.make(group),
      mutators: mutations,
    }).pipe(
      Effect.provideService(ClientStore.ClientStore, store),
      Effect.provideService(Transport.ClientTransport, transport)
    );

    return { engine, reads, down };
  });

const seed = (handler: Transport.ServerHandler) =>
  Effect.gen(function* () {
    const { engine } = yield* makeEngine(handler, "group-seed");
    const writer = Client.fromView(nodes, ClientView.fromEngine(engine));
    yield* Effect.forEach(
      [
        ["p-1", "Desk"],
        ["p-2", "Lamp"],
        ["p-3", "Chair"],
        ["p-4", "Shelf"],
      ] as const,
      ([id, name]) => writer.mutate("product/set", { id, name }),
      { concurrency: 1, discard: true }
    );
    yield* Effect.forEach(
      [
        ["r-1", "2026-01-01", "p-1"],
        ["r-2", "2026-02-01", "p-1"],
        ["r-3", "2026-03-01", "p-1"],
        ["r-4", "2026-01-15", "p-2"],
        ["r-5", "2026-04-01", "p-2"],
      ] as const,
      ([id, at, productId]) =>
        writer.mutate("review/set", { id, body: id, createdAt: at, productId }),
      { concurrency: 1, discard: true }
    );
    yield* engine.push.pipe(Effect.orDie);
  });

// Reads over the same collections with different windows, so a batch's rows hold more
// than any one caller asked for.
const reads: ReadonlyArray<Query.Read> = [
  { collection: "products", order: ["name"], first: 2 },
  { collection: "products", order: ["-name"], first: 1 },
  { collection: "products", where: Predicate.eq("name", "Lamp") },
  { collection: "reviews", order: ["-createdAt"], first: 2 },
  { collection: "reviews", where: Predicate.gte("createdAt", "2026-02-01"), order: ["createdAt"] },
];

const withIncludes: ReadonlyArray<Query.Read> = [
  { collection: "products", order: ["name"], first: 3, include: { reviews: { first: 1 } } },
  { collection: "products", order: ["-name"], include: { reviews: { first: 2 } } },
  { collection: "reviews", order: ["createdAt"], first: 3, include: { product: true } },
];

describe("batched fallthrough reads", () => {
  it.effect("concurrent uncovered reads make one read, each answered as alone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer();
        yield* seed(server.handler);
        const { engine, reads: count } = yield* makeEngine(server.handler, "group-batch");
        const client = Client.fromView(nodes, ClientView.fromEngine(engine));

        const alone = yield* Effect.forEach(reads, (read) => client.query(read), {
          concurrency: 1,
        });
        expect(yield* Ref.get(count)).toBe(reads.length);
        // Every window is short of its collection, so the split is doing real work.
        expect(alone.map((rows) => rows.length)).toEqual([2, 1, 1, 2, 3]);

        yield* Ref.set(count, 0);
        const together = yield* Effect.forEach(reads, (read) => client.query(read), {
          concurrency: "unbounded",
        });
        expect(yield* Ref.get(count)).toBe(1);
        expect(together).toEqual(alone);
      })
    )
  );

  it.effect("windowed reads with included edges answer exactly", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer();
        yield* seed(server.handler);
        const { engine, reads: count } = yield* makeEngine(server.handler, "group-include");
        const client = Client.fromView(nodes, ClientView.fromEngine(engine));

        const alone = yield* Effect.forEach(withIncludes, (read) => client.query(read), {
          concurrency: 1,
        });
        // A root read, then one for its edges.
        expect(yield* Ref.get(count)).toBe(2 * withIncludes.length);

        yield* Ref.set(count, 0);
        const together = yield* Effect.forEach(withIncludes, (read) => client.query(read), {
          concurrency: "unbounded",
        });
        expect(together).toEqual(alone);
        // The roots go together, and so do the edges they lead to.
        expect(yield* Ref.get(count)).toBe(2);
      })
    )
  );

  it.effect("a failing read fails every caller in its batch with the transport's error", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer();
        const { engine, reads: count, down } = yield* makeEngine(server.handler, "group-down");
        const readThrough = defined(engine.readThrough);
        yield* Ref.set(down, true);

        const exits = yield* Effect.forEach(
          [
            [Subset.make({ collection: "products" })],
            [Subset.make({ collection: "reviews", limit: 1 })],
            [
              Subset.make({
                collection: "products",
                orderBy: [{ field: "name", direction: "asc" }],
              }),
            ],
          ],
          (subsets) => Effect.exit(readThrough(subsets)),
          { concurrency: "unbounded" }
        );
        expect(yield* Ref.get(count)).toBe(1);
        expect(exits).toEqual(
          exits.map(() => Exit.fail(new TransportError({ message: "read down" })))
        );
      })
    )
  );

  it.effect("a keyed cursor read splits exactly from a shared batch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer();
        yield* seed(server.handler);
        const { engine, reads: count } = yield* makeEngine(server.handler, "group-keyed-cursor");
        const readThrough = defined(engine.readThrough);
        const byName = [{ field: "name", direction: "asc" as const }];
        const requests = [
          [
            Subset.make({
              collection: "products",
              orderBy: byName,
              after: { id: "p-3", values: ["Chair"] },
              limit: 1,
            }),
          ],
          [Subset.make({ collection: "products", orderBy: byName, limit: 3 })],
          [Subset.make({ collection: "reviews", limit: 2 })],
        ];

        const alone = yield* Effect.forEach(requests, readThrough, { concurrency: 1 });
        yield* Ref.set(count, 0);
        const together = yield* Effect.forEach(requests, readThrough, {
          concurrency: "unbounded",
        });
        expect(together).toEqual(alone);
        expect(yield* Ref.get(count)).toBe(1);
      })
    )
  );

  it.effect("a cursor read over a collection another caller reads goes alone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer();
        yield* seed(server.handler);
        const { engine, reads: count } = yield* makeEngine(server.handler, "group-cursor");
        const readThrough = defined(engine.readThrough);
        const byName = [{ field: "name", direction: "asc" as const }];
        const requests = [
          // After "Chair": the batch's rows would hold "Chair" only if another caller read it.
          [Subset.make({ collection: "products", orderBy: byName, cursor: "p-3", limit: 2 })],
          [Subset.make({ collection: "products", orderBy: byName, limit: 1 })],
          [Subset.make({ collection: "reviews", limit: 2 })],
        ];

        const alone = yield* Effect.forEach(requests, readThrough, { concurrency: 1 });
        yield* Ref.set(count, 0);
        const together = yield* Effect.forEach(requests, readThrough, {
          concurrency: "unbounded",
        });
        expect(together).toEqual(alone);
        // The cursor read alone; the other two together.
        expect(yield* Ref.get(count)).toBe(2);
      })
    )
  );
});
