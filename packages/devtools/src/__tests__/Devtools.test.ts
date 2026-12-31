/**
 * Devtools: the headless core reads live off `Introspection` +
 * `ClientEngine`'s public streams, and its actions drive the same engine
 * effects an app would call directly (`push`/`pull`/`unsubscribe`,
 * `ClientStore.clearRows`) — nothing here is a bespoke wire.
 */
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HashMap from "effect/HashMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  Authorization,
  Backend,
  Client,
  Collection,
  ClientStore,
  MemoryBackend,
  Mutation,
  Node,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  ClientView,
  Cvr,
  InvalidationBus,
  Subset,
  SyncServer,
  Protocol,
} from "@thomasfosterau/legation/internal";
import * as Devtools from "../Devtools.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const mutators = Mutation.registry([
  {
    mutator: Mutation.make("todo/set", Schema.Unknown),
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
]);

const backendHandlers = {
  "todo/set": (args, writer) =>
    Effect.asVoid(writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const allTodos = Subset.make({ collection: "todos" });

/** The real in-process stack (server + client engine + store), scoped. */
const setup = Effect.fn("setup")(function* () {
  const backend = yield* MemoryBackend.make(backendHandlers);
  const cvr = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvr),
    Effect.provideService(InvalidationBus.InvalidationBus, bus)
  );
  const transport = yield* Transport.makeInMemory(handler, Protocol.ClientGroupId.make("group-a"));
  const store = yield* ClientStore.makeMemory;
  const engine = yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: Protocol.ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );

  const devtools = Devtools.make(engine, store);
  return { backend, bus, engine, store, devtools };
});

describe("Devtools.make", () => {
  it.effect("rows shows each row confirmed and as reads see it, decoded by its Schema", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* setup();
      const collections = Collection.registry([
        Collection.make({
          name: "todos",
          schema: Schema.Struct({
            id: Schema.String,
            title: Schema.RedactedFromValue(Schema.String),
          }),
          id: (todo) => Protocol.RowId.make(todo.id),
        }),
      ]);
      const devtools = Devtools.make(engine, store, { collections });
      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "secret" });
      expect(yield* devtools.rows("todos")).toEqual([
        {
          id: "1",
          confirmed: Option.none(),
          current: Option.some('{"id":"1","title":"<redacted>"}'),
        },
      ]);
      yield* engine.push;
      yield* engine.pull;
      yield* engine.mutate("todo/set", { id: "1", title: "changed" });
      const [row] = yield* devtools.rows("todos");
      expect(row?.confirmed).toEqual(Option.some('{"id":"1","title":"<redacted>"}'));
      expect(row?.current).toEqual(Option.some('{"id":"1","title":"<redacted>"}'));
      const raw = yield* Devtools.make(engine, store).rows("todos");
      expect(raw[0]?.current).toEqual(Option.some('{"id":"1","title":"changed"}'));
    }).pipe(Effect.scoped)
  );

  it.effect("rowsAt reads the named rows, confirmed and as reads see them", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "a" });
      yield* engine.push;
      yield* engine.pull;
      yield* engine.mutate("todo/set", { id: "1", title: "b" });
      expect(
        yield* devtools.rowsAt([
          { collection: "todos", id: "1" },
          { collection: "todos", id: "2" },
        ])
      ).toEqual([
        {
          collection: "todos",
          id: "1",
          confirmed: Option.some('{"id":"1","title":"a"}'),
          current: Option.some('{"id":"1","title":"b"}'),
        },
        { collection: "todos", id: "2", confirmed: Option.none(), current: Option.none() },
      ]);
    }).pipe(Effect.scoped)
  );

  it.effect("reads follows the Client's ledger, and is empty without a Client", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* setup();
      const nodes = Node.registry([Node.make("todos", { attributes: { title: Schema.String } })]);
      const client = Client.fromView(nodes, ClientView.fromEngine(engine));
      yield* client.subscribe({ collection: "todos" });
      const reads = yield* Stream.runHead(Devtools.make(engine, store, { client }).reads);
      expect(
        Option.map(reads, (entries) => entries.map((entry) => [entry.root.collection, entry.pins]))
      ).toEqual(Option.some([["todos", 1]]));
      expect(yield* Stream.runHead(Devtools.make(engine, store).reads)).toEqual(Option.none());
    })
  );

  it.effect("subscriptions/cookie/collections read the same substrate Introspection does", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });
      yield* engine.push;
      yield* engine.pull;

      const subscriptions = yield* devtools.subscriptions;
      expect(subscriptions).toHaveLength(1);
      expect(subscriptions[0]).toMatchObject({ collection: "todos" });

      expect(yield* devtools.cookie).toBeDefined();

      const collections = yield* devtools.collections;
      expect(collections).toEqual([{ name: "todos", rowCount: 1 }]);
    }).pipe(Effect.scoped)
  );

  it.effect("collections lists local-only collections after the synced ones, flagged", () =>
    Effect.gen(function* () {
      const { store, devtools } = yield* setup();
      yield* store.applyLocalOps([
        { _tag: "Put", collection: "drafts", id: Protocol.RowId.make("d1"), version: 0, value: {} },
      ]);
      expect(yield* devtools.collections).toEqual([{ name: "drafts", rowCount: 1, local: true }]);
      expect(yield* devtools.storedRows("drafts")).toHaveLength(1);
    }).pipe(Effect.scoped)
  );

  it.effect("mutationStates streams the journal/mutation timeline, including a settled entry", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });
      yield* engine.push;

      const states = yield* Stream.runHead(devtools.mutationStates);
      expect(states._tag).toBe("Some");
      if (Option.isNone(states)) return;
      const entry = [...HashMap.values(states.value)].find(
        (mutationState) => mutationState.mutationId === 1
      );
      expect(entry?.phase).toBe("acknowledged");
    }).pipe(Effect.scoped)
  );

  it.effect("forcePush/forcePull drive the same engine effects an app would call directly", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });

      yield* devtools.forcePush;
      yield* devtools.forcePull;

      const collections = yield* devtools.collections;
      expect(collections).toEqual([{ name: "todos", rowCount: 1 }]);
    }).pipe(Effect.scoped)
  );

  it.effect("dropSubscription unsubscribes; a later subscriptions read no longer lists it", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);
      expect(yield* devtools.subscriptions).toHaveLength(1);

      yield* devtools.dropSubscription(allTodos);
      expect(yield* devtools.subscriptions).toHaveLength(0);
    }).pipe(Effect.scoped)
  );

  it.effect("clearStore empties every confirmed row (the destructive action)", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });
      yield* engine.push;
      yield* engine.pull;
      expect(yield* devtools.collections).toEqual([{ name: "todos", rowCount: 1 }]);

      yield* devtools.clearStore;
      expect(yield* devtools.collections).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.effect("clearStore also empties the running engine's view, not only the store", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });
      yield* engine.push;
      yield* engine.pull;
      expect(yield* engine.query(allTodos)).toHaveLength(1);

      yield* devtools.clearStore;
      expect(yield* engine.query(allTodos)).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.effect("an offline control passed to `make` is exposed on the core unchanged", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* setup();
      const offline = {
        setOffline: (_next: boolean) => Effect.void,
        isOffline: Effect.succeed(false),
      };
      const withOffline = Devtools.make(engine, store, { offline });
      expect(withOffline.offline).toBe(offline);

      const withoutOffline = Devtools.make(engine, store);
      expect(withoutOffline.offline).toBeUndefined();
    }).pipe(Effect.scoped)
  );

  // Real clock: the collector subscribes to `events` on a background fiber,
  // so give it a turn to establish before the push/pull publish (mirrors
  // mutation-states-engine.test.ts's own live-collector pattern).
  it.live("events surfaces the sync-lifecycle log live, not as a one-shot read", () =>
    Effect.gen(function* () {
      const { engine, devtools } = yield* setup();
      yield* engine.subscribe(allTodos);

      const collected = yield* Effect.forkChild(Stream.runCollect(Stream.take(devtools.events, 1)));
      yield* Effect.sleep(Duration.millis(20));
      yield* engine.mutate("todo/set", { id: "1", title: "t", done: false });

      const events = yield* Fiber.join(collected).pipe(Effect.timeout(Duration.seconds(2)));
      expect([...events]).toEqual([
        {
          _tag: "MutationJournaled",
          clientId: "client-a",
          mutationId: Protocol.MutationId.make(1),
        },
      ]);
    }).pipe(Effect.scoped)
  );
});
