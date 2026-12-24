/**
 * A named query whose local subset has an `exists` filter: the client pulls
 * the foreign rows the filter tests and resolves it against them, so its
 * answer matches the server's instead of treating `exists` as true.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Predicate from "../Predicate.js";
import * as Query from "../Query.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory } from "../Transport.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const Put = Schema.Struct({ collection: Schema.String, value: Schema.Unknown });
const put = Mutator.make("row/put", Put);
const mutators = Mutator.registry([
  {
    mutator: put,
    local: (args: typeof Put.Type, writer) =>
      writer.put(args.collection, RowId.make(idOf(args.value)), args.value),
  },
]);
const decodePut = Schema.decodeUnknownSync(Put);
const handlers = {
  "row/put": (args, writer) => {
    const { collection, value } = decodePut(args);
    return Effect.asVoid(writer.put(collection, RowId.make(idOf(value)), value));
  },
} satisfies Record<string, MemoryBackend.BackendHandler>;

const authorsWithPosts = Query.make("authorsWithPosts", Schema.Struct({}));
const withPosts = Subset.make({
  collection: "authors",
  where: Predicate.exists({ collection: "posts", localField: "id", foreignField: "authorId" }),
});
const queries = Query.registry([{ query: authorsWithPosts, local: () => withPosts }]);
const resolver = Query.resolver([
  { query: authorsWithPosts, server: () => Effect.succeed(withPosts) },
]);

const makeEngine = Effect.fn("makeEngine")(function* () {
  const backend = yield* MemoryBackend.make(handlers);
  const server = yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { authors: Authorization.allowAll, posts: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess),
    Effect.provideService(Query.QueryResolver, resolver)
  );
  const store = yield* ClientStoreModule.makeMemory;
  const transport = yield* makeInMemory(server, ClientGroupId.make("group-1"));
  return yield* ClientEngineModule.make({
    clientId: "client-1",
    clientGroupId: ClientGroupId.make("group-1"),
    mutators,
    queries,
  }).pipe(
    Effect.provideService(ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );
});

const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id).toSorted();

describe("a named query with an exists filter", () => {
  it.effect("answers from the foreign rows it pulls, not as if exists were true", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine();
      yield* engine.mutate("row/put", { collection: "authors", value: { id: "a1" } });
      yield* engine.mutate("row/put", { collection: "authors", value: { id: "a2" } });
      yield* engine.mutate("row/put", {
        collection: "posts",
        value: { id: "p1", authorId: "a1" },
      });
      yield* engine.push;
      // Every author is in the replica through another subscription.
      yield* engine.subscribe(Subset.make({ collection: "authors" }));
      yield* engine.subscribeQuery("authorsWithPosts", {});
      yield* engine.pull;
      expect(ids(yield* engine.queryNamed("authorsWithPosts", {}))).toEqual(["a1"]);

      const seen = yield* engine
        .observeNamed("authorsWithPosts", {})
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* engine.mutate("row/put", {
        collection: "posts",
        value: { id: "p2", authorId: "a2" },
      });
      const emitted = yield* Fiber.join(seen);
      expect(emitted.map(ids)).toEqual([["a1"], ["a1", "a2"]]);
    }).pipe(Effect.scoped)
  );
});
