/**
 * IndexedDB ClientStore tests: the browser composition (core KeyValueStore
 * store over platform-browser's IndexedDB KVS) persists and rehydrates,
 * backed by fake-indexeddb.
 */
import { IndexedDb } from "@effect/platform-browser";
import {
  Accounts,
  Authorization,
  Backend,
  Client,
  ClientStore,
  Identity,
  MemoryBackend,
  Mutation,
  Node,
  Transport,
} from "@thomasfosterau/legation";
import {
  AtomicKeyValue,
  ClientEngine,
  Cvr,
  InvalidationBus,
  Subset,
  SyncServer,
  Protocol,
} from "@thomasfosterau/legation/internal";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import * as IndexedDbClientStore from "../IndexedDbClientStore.js";
import { awaitPromise } from "./await-promise.js";
import { withLayer } from "./with-layer.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeTitled = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }));
const decodeCounter = Schema.decodeUnknownSync(
  Schema.UndefinedOr(Schema.Struct({ n: Schema.Finite }))
);

const fakeIndexedDb = Layer.succeed(IndexedDb.IndexedDb)(
  IndexedDb.make({ indexedDB, IDBKeyRange })
);

const storeLayer = (database: string) =>
  IndexedDbClientStore.layer({ database }).pipe(Layer.provide(fakeIndexedDb));

const scopedLayer = (database: string, identity: Identity.Fingerprint) =>
  IndexedDbClientStore.layer({ database, identity }).pipe(Layer.provide(fakeIndexedDb));

/** `layerNamespaced`'s composition, over the fake IndexedDB. */
const namespacedLayer = (database: string, identity: Identity.Fingerprint) =>
  IndexedDbClientStore.layer({
    database,
    identity,
    prefix: IndexedDbClientStore.namespacedPrefix(identity),
  }).pipe(Layer.provide(fakeIndexedDb));

const ALICE: Identity.Fingerprint = "sha256:alice";
const BOB: Identity.Fingerprint = "sha256:bob";

/** The fake `indexedDB` with its `open` replaced: every other member passes through. */
const withOpen = (open: (name: string) => IDBOpenDBRequest): IDBFactory =>
  new Proxy(indexedDB, {
    get: (target, prop) => {
      if (prop === "open") return open;
      const value = Predicate.hasProperty(target, prop) ? target[prop] : undefined;
      return Predicate.isFunction(value) ? value.bind(target) : value;
    },
  });

/** An `open` the browser refuses outright, as it does when storage is unavailable. */
const refusedOpen = (refusal: DOMException) => (): IDBOpenDBRequest => {
  throw refusal;
};

/** An open-failing `IndexedDb` service: the store's layer is built over it. */
const indexedDbOpening = (open: (name: string) => IDBOpenDBRequest) =>
  Layer.succeed(IndexedDb.IndexedDb)(IndexedDb.make({ indexedDB: withOpen(open), IDBKeyRange }));

describe("IndexedDbClientStore", () => {
  it.effect("a database the browser refuses to open fails the layer with a StoreError", () =>
    Effect.gen(function* () {
      const refusal = new DOMException("storage is unavailable", "QuotaExceededError");
      const error = yield* Layer.build(
        IndexedDbClientStore.layer({ database: "refused" }).pipe(
          Layer.provide(indexedDbOpening(refusedOpen(refusal)))
        )
      ).pipe(Effect.scoped, Effect.flip);
      expect(error._tag).toBe("StoreError");
      expect(error.cause).toBe(refusal);
    })
  );

  it.effect("an open request that errors fails the layer with a StoreError", () =>
    Effect.gen(function* () {
      // fake-indexeddb fails an open below the database's version with an `error` event, so stand
      // in an open that asks for a lower version than the database has.
      const database = `errored-${crypto.randomUUID()}`;
      yield* awaitPromise(
        () =>
          new Promise<void>((resolve) => {
            const request = indexedDB.open(database, 2);
            request.addEventListener("success", () => {
              request.result.close();
              resolve();
            });
          })
      );
      const error = yield* Layer.build(
        IndexedDbClientStore.layer({ database }).pipe(
          Layer.provide(indexedDbOpening((name) => indexedDB.open(name, 1)))
        )
      ).pipe(Effect.scoped, Effect.flip);
      expect(error).toMatchObject({
        _tag: "StoreError",
        message: "Failed to open the IndexedDB store",
      });
    })
  );

  it.effect("persists rows, journal, and cookie across store rebuilds", () =>
    Effect.gen(function* () {
      // First "service worker lifetime": write state.
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        yield* store.putRow("todos", {
          id: Protocol.RowId.make("1"),
          version: 3,
          value: { title: "indexed" },
        });
        yield* store.appendMutation({
          clientId: "c1",
          mutationId: yield* store.nextMutationId("c1"),
          mutator: "todo/set",
          args: { id: "1" },
          createdAt: 0,
        });
        yield* store.setCookie("cvr-1");
      }).pipe(withLayer(storeLayer("sw-lifetime")));

      // Second lifetime over the same database: everything rehydrates.
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        const row = yield* store.getRow("todos", Protocol.RowId.make("1"));
        expect(row?.version).toBe(3);
        expect(row?.value).toEqual({ title: "indexed" });
        expect(yield* store.pendingMutations).toHaveLength(1);
        expect(yield* store.getCookie).toBe("cvr-1");
        expect(yield* store.nextMutationId("c1")).toBe(2);
      }).pipe(withLayer(storeLayer("sw-lifetime")));
    })
  );

  it.effect("databases are isolated", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        yield* store.putRow("todos", { id: Protocol.RowId.make("1"), version: 1, value: {} });
      }).pipe(withLayer(storeLayer("db-a")));

      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        expect(yield* store.listRows("todos")).toEqual([]);
      }).pipe(withLayer(storeLayer("db-b")));
    })
  );

  // A browser replica is a replica on a *device*, so this is the
  // shared-device case end to end — A's private rows written by one service
  // worker lifetime, B's lifetime opening the same IndexedDB database next.
  it.effect("an identity change across lifetimes does not serve the previous user's rows", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        yield* store.putRow("todos", {
          id: Protocol.RowId.make("1"),
          version: 1,
          value: { title: "alice's" },
        });
        yield* store.setCookie("cvr-alice");
        yield* store.appendMutation({
          clientId: "c1",
          mutationId: yield* store.nextMutationId("c1"),
          mutator: "todo/set",
          args: { id: "2" },
          createdAt: 0,
        });
      }).pipe(withLayer(scopedLayer("shared-device", ALICE)));

      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        expect(yield* store.listRows("todos")).toEqual([]);
        expect(yield* store.getCookie).toBeUndefined();
        expect(yield* store.pendingMutations).toEqual([]);
        // Held, not destroyed.
        expect(yield* store.quarantinedMutations(ALICE)).toHaveLength(1);
      }).pipe(withLayer(scopedLayer("shared-device", BOB)));
    })
  );

  it.effect("namespacing keeps a replica per identity instead of resetting either", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        yield* store.putRow("todos", {
          id: Protocol.RowId.make("1"),
          version: 1,
          value: { title: "alice's" },
        });
      }).pipe(withLayer(namespacedLayer("two-users", ALICE)));

      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        expect(yield* store.listRows("todos")).toEqual([]);
        yield* store.putRow("todos", {
          id: Protocol.RowId.make("2"),
          version: 1,
          value: { title: "bob's" },
        });
      }).pipe(withLayer(namespacedLayer("two-users", BOB)));

      // A switches back to a replica still warm — nothing was reset, because
      // the two never shared a keyspace.
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        const rows = yield* store.listRows("todos");
        expect(rows.map((row) => decodeTitled(row.value).title)).toEqual(["alice's"]);
      }).pipe(withLayer(namespacedLayer("two-users", ALICE)));
    })
  );
});

// A counter increment, as a mutator body and as the backend handler.
const incrementCounter = <E>(
  writer: {
    readonly get: (collection: string, id: Protocol.RowId) => Effect.Effect<unknown, E>;
    readonly put: (
      collection: string,
      id: Protocol.RowId,
      value: unknown
    ) => Effect.Effect<void, E>;
  },
  id: string
): Effect.Effect<void, E> =>
  Effect.gen(function* () {
    const current = decodeCounter(yield* writer.get("counters", Protocol.RowId.make(id)));
    yield* writer.put("counters", Protocol.RowId.make(id), { id, n: (current?.n ?? 0) + 1 });
  });

// The acknowledged-but-unpulled tail is durable in IndexedDB, so a
// restart between a push acknowledgement and the next pull keeps the effect.
describe("IndexedDbClientStore: the unpulled tail", () => {
  const counterMutators = Mutation.registry([
    {
      mutator: Mutation.make("counter/inc", Schema.Unknown),
      local: (args, writer) => incrementCounter(writer, decodeIdentified(args).id),
    },
  ]);
  const backendHandlers = {
    "counter/inc": (args, writer) => incrementCounter(writer, decodeIdentified(args).id),
  } satisfies Record<string, MemoryBackend.BackendHandler>;
  const countersSubset = Subset.make({ collection: "counters" });
  const authPolicy = Authorization.policy(
    { counters: Authorization.allowAll },
    { collections: Authorization.filtersUnchecked }
  );

  const makeServer = Effect.fn("makeServer")(function* () {
    const backend = yield* MemoryBackend.make(backendHandlers);
    return yield* SyncServer.make.pipe(
      Effect.provideService(Backend.Backend, backend),
      Effect.provideService(Authorization.AuthPolicy, authPolicy),
      Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
      Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
    );
  });

  // A counter engine over `handler`, reading and writing the ClientStore in context.
  const makeEngine = (handler: Transport.ServerHandler) =>
    Effect.gen(function* () {
      const transport = yield* Transport.makeInMemory(
        handler,
        Protocol.ClientGroupId.make("group-a")
      );
      return yield* ClientEngine.make({
        clientId: "client-a",
        clientGroupId: Protocol.ClientGroupId.make("group-a"),
        mutators: counterMutators,
      }).pipe(Effect.provideService(Transport.ClientTransport, transport));
    });

  const counterValue = (engine: ClientEngine.ClientEngine) =>
    engine
      .query(countersSubset)
      .pipe(Effect.map((rows) => decodeCounter(rows.find((row) => row.id === "c")?.value)?.n));

  it.effect("a restart before the pull keeps the acknowledged effect; the pull releases it", () =>
    Effect.gen(function* () {
      const handler = yield* makeServer();
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        const engine = yield* makeEngine(handler);
        yield* engine.subscribe(countersSubset);
        yield* engine.mutate("counter/inc", { id: "c" });
        yield* engine.push;
        expect(yield* store.pendingMutations).toEqual([]);
        expect((yield* store.unpulled).map((match) => match.mutationId)).toEqual([1]);
      }).pipe(withLayer(storeLayer("unpulled-tail")), Effect.scoped);

      // The restart: a new engine over the reopened database, before any pull.
      yield* Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        const engine = yield* makeEngine(handler);
        yield* engine.subscribe(countersSubset);
        expect(yield* counterValue(engine)).toBe(1);
        yield* engine.pull;
        expect(yield* store.unpulled).toEqual([]);
        expect(yield* counterValue(engine)).toBe(1);
      }).pipe(withLayer(storeLayer("unpulled-tail")), Effect.scoped);
    })
  );
});

/** The storage `Accounts.open` keeps its replicas in, over the fake IndexedDB. */
const device = (database: string) =>
  IndexedDbClientStore.layerKeyValue({ database }).pipe(Layer.provide(fakeIndexedDb));

describe("Accounts over IndexedDB", () => {
  const Note = Node.make("notes", { attributes: { title: Schema.String } });
  const nodes = Node.registry([Note]);
  const mutations = Mutation.registry([
    {
      mutator: Mutation.make("note/set", Schema.Struct({ id: Schema.String })),
      local: (args, writer) => writer.put("notes", Protocol.RowId.make(args.id), args),
    },
  ]);
  const start = Effect.fnUntraced(function* (options: Omit<Accounts.Options, "unlockWith">) {
    const accounts = yield* Accounts.open({ ...options, unlockWith: "none" });
    const { store, client } = yield* Client.make({ nodes, mutations, accounts });

    const pending = Effect.map(store.pendingMutations, (all) =>
      all.map(({ args }) => decodeIdentified(args).id)
    );
    return { accounts, client, pending };
  });
  it.live("finds each identity's replica from before there was a list", () =>
    Effect.gen(function* () {
      const write = Effect.fnUntraced(function* (identity: Identity.Fingerprint) {
        const store = yield* ClientStore.ClientStore;
        yield* store.appendNext({
          clientId: "c1",
          mutator: "note/set",
          args: { id: `of ${identity}` },
          createdAt: 0,
        });
      });
      yield* write(ALICE).pipe(withLayer(namespacedLayer("accounts-namespaced", ALICE)));
      yield* write(BOB).pipe(withLayer(namespacedLayer("accounts-namespaced", BOB)));
      yield* Effect.gen(function* () {
        const app = yield* start({ identity: ALICE });
        expect(yield* app.pending).toEqual([`of ${ALICE}`]);
        yield* app.accounts.switchTo(BOB, { last: "keep" });
        expect(yield* app.pending).toEqual([`of ${BOB}`]);
      }).pipe(Effect.scoped, withLayer(device("accounts-namespaced")));
    })
  );

  it.live("a removed account leaves no key behind", () =>
    Effect.gen(function* () {
      const { readPrefix } = yield* AtomicKeyValue.AtomicKeyValue;
      const app = yield* start({ identity: ALICE });
      yield* app.accounts.switchTo(BOB, { last: "keep" });
      yield* app.client.mutate("note/set", { id: "his" });
      yield* app.accounts.switchTo(ALICE, { last: "keep" });
      const keys = Effect.map(
        readPrefix?.(IndexedDbClientStore.namespacedPrefix(BOB)) ?? Effect.succeed([]),
        (entries) => entries.length
      );
      expect(yield* keys).toBeGreaterThan(0);
      yield* app.accounts.remove(BOB);
      expect(yield* keys).toBe(0);
    }).pipe(Effect.scoped, withLayer(device("accounts-removed")))
  );
});
