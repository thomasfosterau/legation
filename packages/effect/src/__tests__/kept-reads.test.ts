/**
 * What an engine with nothing subscribed pulls for: a service worker woken by a push or a Background
 * Sync, or one whose last page has closed. A pull for no reads has the server drop every row, so it
 * pulls for the reads the replica was last pulled for (`ClientStore.getReads`).
 */
import { describe, expect, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import { KeyValueStore } from "effect/persistence";
import { Client, Predicate, Query, Transport } from "../index.js";
import * as ClientStore from "../ClientStore.js";
import { ClientEngine, Subset } from "../internal.js";
import { ClientGroupId } from "../Protocol.js";
import { everything } from "./device.js";
import {
  ALICE,
  BOB,
  makeServer,
  mutations,
  nodes,
  notes,
  queries,
  sortedIds,
} from "./notes-server.js";

type Server = Effect.Success<ReturnType<typeof makeServer>>;

const clientGroupId = ClientGroupId.make("group-kept-reads");
const only = (id: string) => ({ collection: "notes", where: Predicate.eq("id", id) });

/** The app on Alice's device, as it starts. */
const start = Effect.fnUntraced(function* (
  server: Server,
  store: ClientStore.ClientStore,
  options: Partial<Client.MakeOptions<typeof nodes>> = {}
) {
  const app = yield* Client.make({
    nodes,
    mutations,
    queries,
    clientId: "client-kept-reads",
    clientGroupId,
    store,
    transport: yield* server.transport({ identity: ALICE, clientGroupId }),
    sync: false,
    ...options,
  });

  return {
    ...app,
    write: (id: string) => app.client.mutate("note/set", { id, owner: ALICE }),
    held: Effect.map(store.listRows("notes"), sortedIds),
  };
});

/** Write notes of Alice's on another device, which stays open: a server tells the others after a push. */
const writeAndStay = Effect.fnUntraced(function* (server: Server, ids: ReadonlyArray<string>) {
  const elsewhere = ClientGroupId.make("group-elsewhere");
  const { client, engine } = yield* Client.make({
    nodes,
    mutations,
    clientGroupId: elsewhere,
    transport: yield* server.transport({ identity: ALICE, clientGroupId: elsewhere }),
    sync: false,
  });
  yield* Effect.forEach(ids, (id) => client.mutate("note/set", { id, owner: ALICE }), {
    concurrency: 1,
    discard: true,
  });
  yield* engine.push;
});

const writeElsewhere = (server: Server, ids: ReadonlyArray<string>) =>
  Effect.scoped(writeAndStay(server, ids));

const readsOf = (store: ClientStore.ClientStore) => store.getReads ?? Effect.succeedNone;

/** A device: how a store is opened over it again. */
const devices = {
  memory: Effect.map(ClientStore.makeMemory, (store) => Effect.succeed(store)),
  keyValue: Effect.succeed(ClientStore.makeKeyValue({ identity: ALICE })),
};

describe("an engine with nothing subscribed", () => {
  Array.forEach(Record.toEntries(devices), ([name, device]) => {
    layer(KeyValueStore.layerMemory)(name, (scoped) => {
      scoped.effect("keeps the last session's rows, and brings them up to date", () =>
        Effect.gen(function* () {
          const server = yield* makeServer();
          const open = yield* device;
          yield* writeElsewhere(server, ["a1", "a2"]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { client, engine } = yield* start(server, yield* open);
              yield* client.subscribe(notes);
              yield* engine.pull;
            })
          );
          yield* writeElsewhere(server, ["a3"]);

          const woken = yield* start(server, yield* open);
          yield* woken.engine.pull;
          expect(yield* woken.held).toEqual(["a1", "a2", "a3"]);
        }).pipe(Effect.scoped)
      );
    });

    layer(KeyValueStore.layerMemory)(name, (scoped) => {
      scoped.effect("keeps them once its last page has closed", () =>
        Effect.gen(function* () {
          const server = yield* makeServer();
          yield* writeElsewhere(server, ["a1"]);
          const { engine, held } = yield* start(server, yield* yield* device);
          const read = Subset.make(notes);
          yield* engine.subscribe(read);
          yield* engine.subscribeQuery("notes/byId", { id: "a1" });
          yield* engine.pull;
          yield* engine.unsubscribe(read);
          yield* engine.unsubscribeQuery("notes/byId", { id: "a1" });
          yield* writeElsewhere(server, ["a2"]);
          yield* engine.pull;
          expect(yield* held).toEqual(["a1", "a2"]);
        }).pipe(Effect.scoped)
      );
    });

    layer(KeyValueStore.layerMemory)(name, (scoped) => {
      scoped.effect("pulls for a named query, and not for one the app no longer has", () =>
        Effect.gen(function* () {
          const server = yield* makeServer();
          const open = yield* device;
          yield* writeElsewhere(server, ["a1", "a2"]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { client, engine } = yield* start(server, yield* open);
              yield* client.subscribe(only("a1"));
              yield* engine.subscribeQuery("notes/byId", { id: "a2" });
              yield* engine.pull;
            })
          );
          const woken = yield* start(server, yield* open);
          yield* woken.engine.pull;
          expect(yield* woken.held).toEqual(["a1", "a2"]);

          const updated = yield* start(server, yield* open, { queries: Query.registry([]) });
          yield* updated.engine.pull;
          expect(yield* updated.held).toEqual(["a1"]);
        }).pipe(Effect.scoped)
      );
    });

    layer(KeyValueStore.layerMemory)(name, (scoped) => {
      scoped.effect("drops what the app has stopped reading once it reads something else", () =>
        Effect.gen(function* () {
          const server = yield* makeServer();
          const open = yield* device;
          yield* writeElsewhere(server, ["a1", "a2"]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { client, engine } = yield* start(server, yield* open);
              yield* client.subscribe(only("a1"));
              yield* engine.pull;
            })
          );
          const { client, engine, held } = yield* start(server, yield* open);
          yield* client.subscribe(only("a2"));
          yield* engine.pull;
          expect(yield* held).toEqual(["a2"]);
          const woken = yield* start(server, yield* open);
          yield* woken.engine.pull;
          expect(yield* woken.held).toEqual(["a2"]);
        }).pipe(Effect.scoped)
      );
    });

    layer(KeyValueStore.layerMemory)(name, (scoped) => {
      scoped.effect("keeps nothing of the last user's reads", () =>
        Effect.gen(function* () {
          const server = yield* makeServer();
          const store = yield* yield* device;
          const { client, engine } = yield* start(server, store, { identity: ALICE });
          yield* client.subscribe(only("a1"));
          yield* engine.pull;
          expect(yield* readsOf(store)).toMatchObject({ _tag: "Some" });
          yield* engine.reset(BOB);
          expect(yield* readsOf(store)).toMatchObject({ _tag: "None" });
        }).pipe(Effect.scoped)
      );
    });
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("keeps them through a journal flushed in several chunks", () =>
      Effect.gen(function* () {
        const server = yield* makeServer();
        const store = yield* ClientStore.makeKeyValue();
        yield* writeElsewhere(server, ["a1"]);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { client, engine, write } = yield* start(server, store);
            yield* client.subscribe(notes);
            yield* engine.pull;
            yield* Effect.forEach(["b1", "b2", "b3", "b4", "b5", "b6"], write, {
              concurrency: 1,
              discard: true,
            });
          })
        );
        yield* server.seen;
        const engine = yield* ClientEngine.make({
          clientId: "client-kept-reads",
          clientGroupId,
          mutators: mutations,
          unpulledLimit: 4,
        }).pipe(
          Effect.provideService(ClientStore.ClientStore, store),
          Effect.provideServiceEffect(
            Transport.ClientTransport,
            server.transport({ identity: ALICE, clientGroupId })
          )
        );
        yield* engine.push;
        yield* engine.pull;
        const kinds = Array.map(yield* server.seen, ({ kind }) => kind);
        expect(Array.filter(kinds, (kind) => kind === "push").length).toBeGreaterThan(1);
        expect(sortedIds(yield* store.listRows("notes"))).toEqual([
          "a1",
          "b1",
          "b2",
          "b3",
          "b4",
          "b5",
          "b6",
        ]);
      }).pipe(Effect.scoped)
    );
  });

  layer(KeyValueStore.layerMemory, { excludeTestServices: true })((scoped) => {
    scoped.effect("keeps them as it connects, and is told of a change", () =>
      Effect.gen(function* () {
        const server = yield* makeServer();
        const store = yield* ClientStore.makeKeyValue();
        yield* writeElsewhere(server, ["a1"]);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { client, engine } = yield* start(server, store);
            yield* client.subscribe(notes);
            yield* engine.pull;
          })
        );
        const { engine, held } = yield* start(server, store, { sync: true });
        yield* Effect.repeat(Effect.andThen(Effect.sleep("5 millis"), engine.pullCounts), {
          until: ({ applied }) => applied > 0,
        });
        expect(yield* held).toEqual(["a1"]);
        yield* writeAndStay(server, ["a2"]);
        const told = yield* Effect.repeat(Effect.andThen(Effect.sleep("5 millis"), held), {
          until: (ids) => ids.length > 1,
        });
        expect(told).toEqual(["a1", "a2"]);
      }).pipe(Effect.scoped)
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("keeps nothing of them on a device opened for someone else", () =>
      Effect.gen(function* () {
        const server = yield* makeServer();
        const { client, engine } = yield* start(
          server,
          yield* ClientStore.makeKeyValue({ identity: ALICE })
        );
        yield* client.subscribe(only("what-alice-looked-at"));
        yield* engine.pull;
        expect(yield* everything).toContain("what-alice-looked-at");
        yield* ClientStore.makeKeyValue({ identity: BOB });
        expect(yield* everything).not.toContain("what-alice-looked-at");
      }).pipe(Effect.scoped)
    );
  });
});
