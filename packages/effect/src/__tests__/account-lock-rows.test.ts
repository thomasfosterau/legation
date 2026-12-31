/**
 * A locked account that keeps its synced rows too (ADR-0050 decision 5): sealed as well as the
 * unsent work, back without a connection, and never at the cost of that work or of a sign-out.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import {
  Accounts,
  Authorization,
  Backend,
  Client,
  Identity,
  MemoryBackend,
  Mutation,
  Node,
  Transport,
  type Unlock,
} from "../index.js";
import { Cvr, InvalidationBus, Subset, SyncServer } from "../internal.js";
import { ClientGroupId, MutationId, type PatchOp, RowId } from "../Protocol.js";
import { everything, failing, onDevice } from "./device.js";

const Note = Node.make("notes", { attributes: { text: Schema.String } });
const nodes = Node.registry([Note]);
const Args = Schema.Struct({ id: Schema.String, text: Schema.String });
const noteSet = Mutation.make("note/set", Args);
const seed = Mutation.make("note/seed", Schema.Struct({ size: Schema.Int }));
const mutations = Mutation.registry([
  { mutator: noteSet, local: (args, writer) => writer.put("notes", RowId.make(args.id), args) },
]);
const notes = { collection: "notes" };

const ALICE = "alice";
/** In the id and the text of every row, so that nothing plain can be missed. */
const SECRET = "seekrit";
/** More than two batches of them. */
const SYNCED = 600;

const quick: Unlock.Method<string> = {
  name: "quick",
  enrol: () => Effect.succeed({ params: "p", key: Redacted.make(new Uint8Array(32).fill(1)) }),
  open: () => Effect.succeed(Redacted.make(new Uint8Array(32).fill(1))),
};

const row = (id: string, text = "one") => ({ id: `${SECRET}-${id}`, text: `${SECRET} ${text}` });

/** A server with `size` notes, and the patches it has sent. */
const makeServer = Effect.fnUntraced(function* (size: number) {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(noteSet, (args, writer) =>
        writer.put("notes", RowId.make(args.id), args)
      ),
      MemoryBackend.handler(seed, ({ size: count }, writer) =>
        Effect.forEach(
          Array.makeBy(count, (index) => row(String(index))),
          (note) => writer.put("notes", RowId.make(note.id), note),
          { concurrency: 1, discard: true }
        )
      ),
    ])
  );
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { notes: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
  const patches = yield* Ref.make<ReadonlyArray<ReadonlyArray<PatchOp>>>([]);
  const transport = Effect.fnUntraced(function* ({ clientGroupId }: Accounts.Connecting) {
    const inner = yield* Transport.makeInMemory(handler, clientGroupId);

    const carrier: Transport.ClientTransport = {
      ...inner,
      pull: (request) =>
        Effect.tap(inner.pull(request), ({ patch }) => Ref.update(patches, Array.append(patch))),
    };
    return carrier;
  });
  // Another client.
  const clientGroupId = ClientGroupId.make("elsewhere");
  const elsewhere = yield* Transport.makeInMemory(handler, clientGroupId);
  const ids = yield* Ref.make(0);
  const push = Effect.fnUntraced(function* (mutator: string, args: unknown) {
    const mutationId = MutationId.make(yield* Ref.updateAndGet(ids, (count) => count + 1));
    yield* elsewhere.push({
      clientGroupId,
      mutations: [{ clientId: "elsewhere", mutationId, mutator, args, createdAt: 0 }],
    });
  });
  yield* push(seed.name, { size });

  return {
    transport,
    patches: Ref.getAndSet(patches, []),
    write: (id: string, text: string) => push(noteSet.name, row(id, text)),
  };
});
type Server = Effect.Success<ReturnType<typeof makeServer>>;

const start = Effect.fnUntraced(function* (
  server: Server,
  options?: Partial<Omit<Accounts.Options, "transport">>
) {
  const accounts = yield* Accounts.open({
    identity: ALICE,
    unlockWith: [quick],
    lockedKeeps: "everything",
    transport: server.transport,
    ...options,
  });
  const { client, engine, store } = yield* Client.make({ nodes, mutations, accounts, sync: false });
  yield* client.subscribe(notes);

  return {
    accounts,
    store,
    pull: engine.pull,
    write: (id: string) => client.mutate("note/set", row(id, "mine")),
    signIn: accounts
      .switchTo(ALICE, { last: "lock" })
      .pipe(Effect.andThen(client.subscribe(notes))),
    /** What the replica shows without asking the server. */
    shown: Effect.map(engine.query(Subset.make(notes)), (rows) => rows.length),
    pending: Effect.map(store.pendingMutations, ({ length }) => length),
  };
});

/** Alice with the server's notes and one change of her own, not sent. */
const atWork = Effect.fnUntraced(function* (server: Server) {
  const app = yield* start(server);
  yield* app.pull;
  yield* app.accounts.addMethod(quick, "s");
  yield* app.write("mine");

  return app;
});

const expectLocked = Effect.map(everything, (stored) => {
  expect(stored).not.toContain(SECRET);
  expect(stored).not.toContain(`"key"`);
});

describe("a locked account that keeps everything", () => {
  it.effect("keeps its rows through a pull made before the app reads them again", () =>
    Effect.gen(function* () {
      const server = yield* makeServer(3);
      const app = yield* atWork(server);
      yield* app.accounts.signOut;
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      yield* app.accounts.unlock(quick, "s");
      yield* app.pull;
      expect(yield* app.shown).toBe(4);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("has nothing readable, and is back whole before any pull, which is then a patch", () =>
    Effect.gen(function* () {
      const server = yield* makeServer(SYNCED);
      const app = yield* atWork(server);
      yield* app.accounts.signOut;
      yield* expectLocked;
      yield* server.write("3", "two");

      yield* app.signIn;
      expect(yield* app.shown).toBe(0);
      yield* server.patches;
      expect(yield* app.accounts.unlock(quick, "s")).toEqual({ released: 1, isPartly: false });
      expect(yield* app.shown).toBe(SYNCED + 1);
      expect(yield* everything).not.toContain("sealed/");
      expect(yield* server.patches).toEqual([]);

      yield* app.pull;
      const patches = Array.flatten(yield* server.patches);
      expect(patches).toMatchObject([{ _tag: "Put", id: row("3").id, value: row("3", "two") }]);
      expect(yield* app.shown).toBe(SYNCED + 1);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("keeps what the server had taken and no pull had shown", () =>
    Effect.gen(function* () {
      const server = yield* makeServer(2);
      const app = yield* start(server);
      yield* app.pull;
      yield* app.accounts.addMethod(quick, "s");
      yield* app.write("mine");
      const [mine] = yield* app.store.pendingMutations;
      yield* app.store.parkUnpulled(mine === undefined ? [] : [mine]);
      yield* app.store.acknowledge(mine?.clientId ?? "", mine?.mutationId ?? 0);
      yield* app.accounts.signOut;
      yield* app.signIn;
      yield* app.accounts.unlock(quick, "s");
      expect(yield* app.pending).toBe(0);
      expect(yield* app.shown).toBe(3);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("gives way to rows pulled since", () =>
    Effect.gen(function* () {
      const server = yield* makeServer(2);
      const app = yield* atWork(server);
      yield* app.accounts.signOut;
      yield* server.write("new", "two");
      yield* app.signIn;
      yield* app.pull;
      const cookie = yield* app.store.getCookie;
      yield* app.accounts.unlock(quick, "s");
      expect(yield* app.store.getCookie).toBe(cookie);
      expect(yield* app.shown).toBe(4);
      expect(yield* everything).not.toContain("sealed/");
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("keeps the last rows it had, however often it is locked before it is opened", () =>
    Effect.gen(function* () {
      const server = yield* makeServer(2);
      const app = yield* atWork(server);
      yield* app.accounts.signOut;
      // Back without a pull, so the first lock's rows are the only ones.
      yield* app.signIn;
      yield* app.accounts.addMethod(quick, "s");
      yield* app.accounts.signOut;
      yield* app.signIn;
      yield* app.accounts.unlock(quick, "s");
      expect(yield* app.shown).toBe(3);

      // Back with one, so the second lock's are.
      yield* app.accounts.signOut;
      yield* server.write("new", "two");
      yield* app.signIn;
      yield* app.accounts.addMethod(quick, "s");
      yield* app.pull;
      yield* app.accounts.signOut;
      expect((yield* everything).split("/manifest").length).toBe(2);
      yield* app.signIn;
      yield* app.accounts.unlock(quick, "s");
      expect(yield* app.shown).toBe(4);
      expect(yield* everything).not.toContain("sealed/");
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("drops rows that do not open, or are of another version, and nothing else", () =>
    Effect.gen(function* () {
      const kv = yield* KeyValueStore.KeyValueStore;
      const server = yield* makeServer(SYNCED);
      const app = yield* atWork(server);
      yield* app.accounts.signOut;
      const key = (yield* kv.keys).find((name) => name.endsWith("/replica/1")) ?? "";
      const batch = (yield* kv.getUint8Array(key)) ?? new Uint8Array();
      yield* kv.set(key, batch.slice(1));
      yield* app.signIn;
      yield* app.accounts.unlock(quick, "s");
      expect(yield* app.shown).toBe(1);
      expect(yield* app.pending).toBe(1);
      yield* app.pull;
      expect(yield* app.shown).toBe(SYNCED + 1);

      yield* app.accounts.signOut;
      const updated = yield* start(server, { limits: { storeVersion: "2" } });
      yield* updated.accounts.unlock(quick, "s");
      expect(yield* updated.shown).toBe(1);
      expect(yield* updated.pending).toBe(1);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("goes with the account when it is removed", () =>
    Effect.gen(function* () {
      const app = yield* atWork(yield* makeServer(2));
      yield* app.accounts.signOut;
      yield* app.accounts.remove(ALICE);
      expect(yield* everything).not.toContain("sealed/");
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("signs out with its rows dropped where the disk is too full to keep them", () =>
    Effect.gen(function* () {
      const inner = yield* KeyValueStore.KeyValueStore;
      const full = KeyValueStore.make({
        ...inner,
        set: (key, value) =>
          key.endsWith("/replica/1")
            ? Effect.fail(
                new KeyValueStore.KeyValueStoreError({ method: "set", message: "disk full", key })
              )
            : inner.set(key, value),
      });
      yield* Effect.gen(function* () {
        const app = yield* atWork(yield* makeServer(SYNCED));
        yield* app.accounts.signOut;
        yield* expectLocked;
        expect(yield* everything).not.toContain("/replica/");
        yield* app.signIn;
        yield* app.accounts.unlock(quick, "s");
        expect(yield* app.shown).toBe(1);
      }).pipe(Effect.provideService(KeyValueStore.KeyValueStore, full));
    }).pipe(Effect.scoped, onDevice)
  );

  describe.each([true, false])("cut short, on a store with batches: %s", (hasBatches) => {
    const afterEachWrite = <E1, E2>(options: {
      readonly identity: Identity.Fingerprint;
      /** What is cut short. */
      readonly run: (
        app: Effect.Success<ReturnType<typeof atWork>>,
        failNow: Effect.Effect<void>
      ) => Effect.Effect<unknown, E1>;
      readonly check: (
        app: Effect.Success<ReturnType<typeof start>>
      ) => Effect.Effect<void, E2, KeyValueStore.KeyValueStore>;
    }) =>
      Effect.gen(function* () {
        const checked = yield* Effect.forEach(
          Array.range(0, 60),
          Effect.fnUntraced(function* (count) {
            const device = yield* failing(hasBatches);
            const server = yield* makeServer(3);
            const before = yield* device.on(atWork(server));
            const exit = yield* Effect.exit(options.run(before, device.failAfter(count)));
            yield* device.failAfter(Number.POSITIVE_INFINITY);
            const stored = yield* everything;
            if (Exit.isSuccess(exit) || !/"(?:locking|restoring)"/.test(stored)) return 0;
            yield* options.check(yield* device.on(start(server, { identity: options.identity })));

            return 1;
          }, onDevice),
          { concurrency: 1 }
        );
        expect(Array.reduce(checked, 0, (sum, count) => sum + count)).toBeGreaterThan(3);
      }).pipe(Effect.scoped);

    /** Her change is back, with all of her rows or, where they could not be kept, none. */
    const expectBack = Effect.fnUntraced(function* (app: Effect.Success<ReturnType<typeof start>>) {
      expect(yield* app.pending).toBe(1);
      expect([1, 4]).toContain(yield* app.shown);
      yield* app.pull;
      expect(yield* app.shown).toBe(4);
      expect(yield* everything).not.toContain("sealed/");
    });

    it.effect("a lock is finished at the next start", () =>
      afterEachWrite({
        identity: Identity.anonymous,
        run: (app, failNow) => Effect.andThen(failNow, app.accounts.signOut),
        check: Effect.fnUntraced(function* (app) {
          yield* expectLocked;
          yield* app.signIn;
          yield* app.accounts.unlock(quick, "s");
          yield* expectBack(app);
        }),
      })
    );

    it.effect("an unlock is finished at the next start", () =>
      afterEachWrite({
        identity: ALICE,
        run: (app, failNow) =>
          app.accounts.signOut.pipe(
            Effect.andThen(app.signIn),
            Effect.andThen(failNow),
            Effect.andThen(app.accounts.unlock(quick, "s"))
          ),
        check: expectBack,
      })
    );
  });
});
