/**
 * Mirror-protocol extensions (ADR-0021 follow-up): named queries and
 * auto-subscribing relational reads over EngineHost ↔ Mirror. The host
 * owns the server round-trip (named-query registration) and the whole
 * relational read (reconcile loop + join) — tabs receive resolved rows.
 */
import {
  Authorization,
  Backend,
  ClientStore,
  Collection,
  MemoryBackend,
  Mutation,
  Predicate,
  Query,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  EngineHost,
  InvalidationBus,
  MirrorChannel,
  Subset,
  SyncServer,
  Mirror,
  Related,
  Protocol,
} from "@thomasfosterau/legation/internal";
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as BackgroundSync from "../BackgroundSync.js";
import * as BroadcastMirrorChannel from "../BroadcastMirrorChannel.js";
import * as ServiceWorkerHost from "../ServiceWorkerHost.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const isNamed = Schema.is(Schema.Struct({ name: Schema.String }));

const todoSet = Mutation.make("todo/set", Schema.Unknown);
const userSet = Mutation.make("user/set", Schema.Unknown);
const mutators = Mutation.registry([
  {
    mutator: todoSet,
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
  {
    mutator: userSet,
    local: (args, writer) =>
      writer.put("users", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
]);

const collections = Collection.registry([
  Collection.make({
    name: "users",
    schema: Schema.Unknown,
    id: (value) => Protocol.RowId.make(decodeIdentified(value).id),
  }),
  Collection.make({
    name: "todos",
    schema: Schema.Unknown,
    id: (value) => Protocol.RowId.make(decodeIdentified(value).id),
    relationships: [
      {
        name: "author",
        kind: "one",
        collection: "users",
        localField: "authorId",
        foreignField: "id",
      },
    ],
  }),
]);

const openTodos = Query.make("todos/open", Schema.Struct({}));
const queries = Query.registry([
  {
    query: openTodos,
    local: () => Subset.make({ collection: "todos", where: Predicate.eq("done", false) }),
  },
]);
const resolver = Query.resolver([
  {
    query: openTodos,
    server: () =>
      Effect.succeed(Subset.make({ collection: "todos", where: Predicate.eq("done", false) })),
  },
]);

const allTodos = Subset.make({ collection: "todos" });

const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

// Generous under parallel-suite worker contention; passing runs exit early.
const eventually = <A>(read: Effect.Effect<A>, until: (value: A) => boolean) => {
  const attempt = (count: number): Effect.Effect<A> =>
    count === 1500
      ? Effect.die(new TestFailure({ message: "eventually: condition never held" }))
      : Effect.filterOrElse(read, until, () => Effect.andThen(sleepReal(10), attempt(count + 1)));
  return attempt(0);
};

const makeEngine = Effect.fn("makeEngine")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(todoSet, (args, writer) =>
        writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args)
      ),
      MemoryBackend.handler(userSet, (args, writer) =>
        writer.put("users", Protocol.RowId.make(decodeIdentified(args).id), args)
      ),
    ])
  );
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll, users: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess),
    Effect.provideService(Query.QueryResolver, resolver)
  );
  const store = yield* ClientStore.makeMemory;
  const transport = yield* Transport.makeInMemory(handler, Protocol.ClientGroupId.make("group-a"));
  const engine = yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: Protocol.ClientGroupId.make("group-a"),
    mutators,
    queries,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );

  return engine;
});

describe("EngineHost ↔ Mirror extensions", () => {
  it.effect(
    "a named query registers through the host and mirrors its filtered rows",
    () =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
        yield* EngineHost.run({ channel: host, engine, registry: collections });
        const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });

        yield* mirror.subscribeQuery("todos/open", {});
        yield* mirror.mutate("todo/set", { id: "1", title: "open", done: false, authorId: "u1" });
        yield* mirror.mutate("todo/set", { id: "2", title: "closed", done: true, authorId: "u1" });

        // Only the open todo materializes under the named key.
        const rows = yield* eventually(
          mirror.queryNamed("todos/open", {}),
          (current) => current.length === 1
        );
        expect(defined(rows[0]).value).toHaveProperty("title", "open");

        // The named registration reached the server: after a push/pull round
        // trip the confirmed row still renders through the named subset.
        yield* engine.push;
        yield* engine.pull;
        const confirmed = yield* eventually(
          mirror.queryNamed("todos/open", {}),
          (current) => current.length === 1
        );
        expect(defined(confirmed[0]).value).toHaveProperty("done", false);
      }),
    20_000
  );

  it.effect(
    "related registers through the host; tabs receive resolved joins",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngine();
          const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
          yield* EngineHost.run({ channel: host, engine, registry: collections });
          const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });

          yield* mirror.mutate("user/set", { id: "u1", name: "Ada" });
          yield* mirror.mutate("todo/set", {
            id: "1",
            title: "join me",
            done: false,
            authorId: "u1",
          });

          const latest = yield* Ref.make<ReadonlyArray<Related.RelatedRow>>([]);
          const stream = yield* mirror.related(collections, "todos", allTodos, ["author"]);
          yield* Effect.forkScoped(
            Stream.runForEach(stream, (rows) => Ref.set(latest, rows)).pipe(Effect.ignore)
          );

          // The host computes the join; the tab receives resolved rows.
          const joined = yield* eventually(Ref.get(latest), (rows) => {
            if (rows.length !== 1) return false;
            const author = defined(rows[0]).related["author"];
            return isNamed(author) && author.name === "Ada";
          });
          expect(defined(joined[0]).related["author"]).toHaveProperty("name", "Ada");

          // A foreign write re-resolves the join without touching the base.
          yield* mirror.mutate("user/set", { id: "u1", name: "Ada Lovelace" });
          yield* eventually(Ref.get(latest), (rows) => {
            const author = rows[0]?.related["author"];
            return isNamed(author) && author.name === "Ada Lovelace";
          });

          // The host's reconcile loop subscribed base + narrowed foreign subsets.
          const subscriptions = yield* engine.activeSubscriptions;
          expect(subscriptions.length).toBeGreaterThanOrEqual(2);
        })
      ),
    20_000
  );

  it.effect(
    "releasing the last related tab tears the host registration down",
    () =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
        yield* EngineHost.run({ channel: host, engine, registry: collections });
        const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });

        yield* mirror.mutate("user/set", { id: "u1", name: "Ada" });
        yield* mirror.mutate("todo/set", { id: "1", title: "t", done: false, authorId: "u1" });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const stream = yield* mirror.related(collections, "todos", allTodos, ["author"]);
            yield* Stream.runHead(Stream.take(stream, 1));
            yield* eventually(engine.activeSubscriptions, (subs) => subs.length >= 2);
          })
        );

        // Scope closed → UnsubscribeRelated posted → host released the engine
        // subscriptions the reconcile loop held.
        const remaining = yield* eventually(engine.activeSubscriptions, (subs) =>
          Array.isReadonlyArrayEmpty(subs)
        );
        expect(remaining).toHaveLength(0);
      }),
    20_000
  );
});

describe("Mirror interest ledger", () => {
  it.effect(
    "observing auto-registers the subset and releases it when the stream ends",
    () =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
        yield* EngineHost.run({ channel: host, engine, registry: collections });
        const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });

        yield* mirror.mutate("todo/set", { id: "1", title: "auto", done: false, authorId: "u1" });

        // No explicit subscribe anywhere: the observer's stream is the only
        // interest, and it must be enough to hydrate the subset.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const latest = yield* Ref.make<ReadonlyArray<ClientEngine.LocalRow>>([]);
            yield* Effect.forkScoped(
              Stream.runForEach(mirror.observe(allTodos), (rows) => Ref.set(latest, rows)).pipe(
                Effect.ignore
              )
            );
            const rows = yield* eventually(Ref.get(latest), (current) => current.length === 1);
            expect(defined(rows[0]).value).toHaveProperty("title", "auto");
            yield* eventually(engine.activeSubscriptions, (subs) => subs.length === 1);
          })
        );

        // The stream was the last interest: its end releases the registration.
        const remaining = yield* eventually(engine.activeSubscriptions, (subs) =>
          Array.isReadonlyArrayEmpty(subs)
        );
        expect(remaining).toHaveLength(0);
      }),
    20_000
  );

  it.effect(
    "an explicit subscribe pins the subset beyond any observer's lifetime",
    () =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;
        yield* EngineHost.run({ channel: host, engine, registry: collections });
        const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });

        yield* mirror.subscribe(allTodos);
        yield* eventually(engine.activeSubscriptions, (subs) => subs.length === 1);

        // An observer comes and goes. The host refcounts registrations per
        // TAB, so a stray Unsubscribe here would drop the whole claim — the
        // ledger must keep quiet while the explicit pin stands.
        yield* Stream.runHead(Stream.take(mirror.observe(allTodos), 1));

        // Still registered: a later write still reaches the mirror.
        yield* mirror.mutate("todo/set", { id: "1", title: "pinned", done: false, authorId: "u1" });
        const rows = yield* eventually(mirror.query(allTodos), (current) => current.length === 1);
        expect(defined(rows[0]).value).toHaveProperty("title", "pinned");
        expect(yield* engine.activeSubscriptions).toHaveLength(1);

        // Releasing the pin (no observers left) drops the registration.
        yield* mirror.unsubscribe(allTodos);
        yield* eventually(engine.activeSubscriptions, (subs) => Array.isReadonlyArrayEmpty(subs));
      }),
    20_000
  );
});

describe("ServiceWorkerHost", () => {
  it.effect(
    "serves mirrors over its broadcast channel with the registry forwarded",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngine();
          const name = `legation-swh-${crypto.randomUUID()}`;
          // The host wires its channel inside the forked fiber; give it a
          // beat before the mirror posts (BroadcastChannel drops unheard
          // messages).
          yield* Effect.forkScoped(
            ServiceWorkerHost.run({
              identity: BackgroundSync.identityUnchecked,
              channelName: name,
              registry: collections,
            }).pipe(Effect.provideService(ClientEngine.ClientEngine, engine))
          );
          yield* sleepReal(200);

          const mirrorChannel2 = yield* BroadcastMirrorChannel.make(name);
          const mirror = yield* Mirror.make({ channel: mirrorChannel2, mutators });
          yield* mirror.mutate("user/set", { id: "u1", name: "Ada" });
          yield* mirror.mutate("todo/set", { id: "1", title: "sw", done: false, authorId: "u1" });

          // Registry pass-through: related resolves through the SW host.
          const latest = yield* Ref.make<ReadonlyArray<Related.RelatedRow>>([]);
          const stream = yield* mirror.related(collections, "todos", allTodos, ["author"]);
          yield* Effect.forkScoped(
            Stream.runForEach(stream, (rows) => Ref.set(latest, rows)).pipe(Effect.ignore)
          );
          const joined = yield* eventually(Ref.get(latest), (rows) => {
            if (rows.length !== 1) return false;
            const author = defined(rows[0]).related["author"];
            return isNamed(author) && author.name === "Ada";
          });
          expect(defined(joined[0]).related["author"]).toHaveProperty("name", "Ada");
        })
      ),
    20_000
  );
});

describe("HostReady replay", () => {
  it.effect(
    "a tab that subscribed before the host started hydrates once the host announces",
    () =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        const { host, mirror: mirrorChannel } = yield* MirrorChannel.makeLoopbackPair;

        // The tab races ahead of the host: these registrations go nowhere.
        const mirror = yield* Mirror.make({ channel: mirrorChannel, mutators });
        yield* mirror.subscribe(allTodos);
        yield* mirror.subscribeQuery("todos/open", {});
        yield* sleepReal(50);

        // The host starts late and announces; the tab replays everything.
        yield* EngineHost.run({ channel: host, engine, registry: collections });
        yield* mirror.mutate("todo/set", { id: "1", title: "late", done: false, authorId: "u1" });

        const rows = yield* eventually(mirror.query(allTodos), (current) => current.length === 1);
        expect(defined(rows[0]).value).toHaveProperty("title", "late");
        const named = yield* eventually(
          mirror.queryNamed("todos/open", {}),
          (current) => current.length === 1
        );
        expect(defined(named[0]).value).toHaveProperty("done", false);
      }),
    20_000
  );
});

describe("ServiceWorkerHost.start", () => {
  it.effect(
    "serves as run does and hands back the engine and the mirrors' registrations",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngine();
          const name = `legation-swh-start-${crypto.randomUUID()}`;
          const host = yield* ServiceWorkerHost.start({
            identity: BackgroundSync.identityUnchecked,
            channelName: name,
            registry: collections,
          }).pipe(Effect.provideService(ClientEngine.ClientEngine, engine));
          expect(host.engine).toBe(engine);
          expect(yield* host.registrations).toEqual([]);
          yield* sleepReal(200);

          // A tab's pin shows up as a registration the façade's coverage
          // check can scan; its release drops it.
          const mirror = yield* Mirror.make({
            channel: yield* BroadcastMirrorChannel.make(name),
            mutators,
          });
          yield* mirror.subscribe(allTodos);
          // Listed once a pull started after the pin has applied.
          yield* eventually(
            Effect.map(engine.activeSubscriptions, (subs) => subs.length),
            (count) => count === 1
          );
          yield* engine.pull.pipe(Effect.orDie);
          const held = yield* eventually(host.registrations, (current) => current.length === 1);
          expect(held).toMatchObject([{ root: allTodos, edges: [] }]);
          yield* mirror.unsubscribe(allTodos);
          yield* eventually(host.registrations, (current) => Array.isReadonlyArrayEmpty(current));
        })
      ),
    20_000
  );
});
