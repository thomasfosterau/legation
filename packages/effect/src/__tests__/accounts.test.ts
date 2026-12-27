/**
 * Several accounts on one Client (ADR-0050), over a real sync server whose rows belong to whoever
 * made them: what each account keeps, what a lock leaves, and that nothing of one is reachable from
 * another, across restarts of the app and moves that fail.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { KeyValueStore } from "effect/persistence";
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
  Predicate,
  Transport,
} from "../index.js";
import { Cvr, InvalidationBus, Paced, Subset, SyncServer } from "../internal.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const Note = Node.make("notes", { attributes: { owner: Schema.String } });
const nodes = Node.registry([Note]);
const NoteArgs = Schema.Struct({ id: Schema.String, owner: Schema.String });
const noteSet = Mutation.make("note/set", NoteArgs);
const mutations = Mutation.registry([
  { mutator: noteSet, local: (args, writer) => writer.put("notes", RowId.make(args.id), args) },
]);
const notes = { collection: "notes" };

const noteId = (args: unknown) => Schema.decodeUnknownSync(NoteArgs)(args).id;
const sortedIds = (rows: ReadonlyArray<{ readonly id: string }>): ReadonlyArray<string> =>
  Arr.sort(
    Arr.map(rows, ({ id }) => id),
    Order.String
  );

const ALICE = "alice";
const BOB = "bob";

interface Seen {
  readonly kind: "open" | "pull" | "push";
  readonly by: Identity.Fingerprint;
  readonly group: string;
  /** The ids of the notes a push writes. */
  readonly notes?: ReadonlyArray<unknown>;
}

/** A server that shows each account its own notes, and the connections and requests it saw. */
const makeServer = Effect.fnUntraced(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(noteSet, (args, writer) =>
        writer.put("notes", RowId.make(args.id), args)
      ),
    ])
  );
  const cvrs = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  const seen = yield* Ref.make<ReadonlyArray<Seen>>([]);
  const see = (entry: Seen) => Ref.update(seen, Arr.append(entry));
  const transport = Effect.fnUntraced(function* ({ identity, clientGroupId }: Accounts.Connecting) {
    const handler = yield* SyncServer.make.pipe(
      Effect.provideService(Backend.Backend, backend),
      Effect.provideService(
        Authorization.AuthPolicy,
        Authorization.policy(
          { notes: () => Effect.succeed(Predicate.eq("owner", identity)) },
          { collections: Authorization.filtersUnchecked }
        )
      ),
      Effect.provideService(Authorization.IdentityResolver, {
        resolve: () => Effect.succeed(identity === Identity.anonymous ? undefined : identity),
      }),
      Effect.provideService(Cvr.CvrStore, cvrs),
      Effect.provideService(InvalidationBus.InvalidationBus, bus)
    );
    const inner = yield* Transport.makeInMemory(handler, clientGroupId);
    yield* see({ kind: "open", by: identity, group: clientGroupId });
    const carrier: Transport.ClientTransport = {
      ...inner,
      pull: (request) =>
        Effect.andThen(
          see({ kind: "pull", by: identity, group: request.clientGroupId }),
          inner.pull(request)
        ),
      push: (request) =>
        Effect.andThen(
          see({
            kind: "push",
            by: identity,
            group: request.clientGroupId,
            notes: request.mutations.map((mutation) => noteId(mutation.args)),
          }),
          inner.push(request)
        ),
    };
    return carrier;
  });
  return { transport, seen: Ref.getAndSet(seen, []) };
});

/** The app as it starts on a device: its accounts, and one Client over them, synced by hand. */
const start = Effect.fnUntraced(function* (options: Omit<Accounts.Options, "unlockWith">) {
  const accounts = yield* Accounts.open({ unlockWith: "none", ...options });
  const { client, engine, store } = yield* Client.make({
    nodes,
    mutations,
    accounts,
    sync: false,
  });
  yield* client.subscribe(notes);
  return {
    accounts,
    // A switch ends the live reads, as a reset does; an app opens them again.
    switchTo: (identity: Identity.Fingerprint, choice: { readonly last: Accounts.Last }) =>
      accounts.switchTo(identity, choice).pipe(Effect.tap(client.subscribe(notes))),
    signOut: accounts.signOut.pipe(Effect.tap(client.subscribe(notes))),
    client,
    engine,
    write: (id: string, owner: string) => client.mutate("note/set", { id, owner }),
    ids: Effect.map(client.query(notes), sortedIds),
    /** What the replica itself holds, where `ids` asks the server for what it does not. */
    held: Effect.map(engine.query(Subset.make(notes)), sortedIds),
    pending: Effect.map(store.pendingMutations, (pending) =>
      pending.map((mutation) => noteId(mutation.args))
    ),
  };
});

const kinds = (seen: ReadonlyArray<Seen>) => seen.map(({ kind, by }) => `${by} ${kind}`);

/** The client groups `by` was connected under. */
const groupOf = (seen: ReadonlyArray<Seen>, by: string) =>
  Arr.dedupe(seen.filter((entry) => entry.by === by).map(({ group }) => group));

/** One device: a store that outlives the app, with every key it holds. */
const onDevice = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(KeyValueStore.layerMemory), (context) =>
    Effect.provideContext(self, context)
  ).pipe(Effect.scoped);

describe("a switch that keeps the last account", () => {
  it.effect("shows it again without a pull, its unsent work pending", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* start({ identity: ALICE, transport: server.transport });
      yield* app.write("a1", ALICE);
      yield* app.engine.push;
      yield* app.engine.pull;
      yield* app.write("a2", ALICE);

      expect((yield* app.switchTo(BOB, { last: "keep" })).transition).toBe("Reset");
      expect(yield* app.held).toEqual([]);
      expect(yield* app.pending).toEqual([]);
      yield* app.write("b1", BOB);
      yield* app.engine.push;
      yield* app.engine.pull;
      expect(yield* app.held).toEqual(["b1"]);

      yield* server.seen;
      yield* app.switchTo(ALICE, { last: "keep" });
      expect(yield* app.ids).toEqual(["a1", "a2"]);
      expect(yield* app.pending).toEqual(["a2"]);
      expect(kinds(yield* server.seen)).toEqual(["alice open"]);

      yield* app.engine.push;
      yield* app.engine.pull;
      expect(yield* app.pending).toEqual([]);
      expect(yield* app.held).toEqual(["a1", "a2"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("keeps each under a client group of its own, across a restart", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* start({ identity: ALICE, transport: server.transport });
          yield* app.write("a1", ALICE);
          yield* app.engine.push;
          yield* app.engine.pull;
          yield* app.switchTo(BOB, { last: "keep" });
          yield* app.write("b1", BOB);
        })
      );
      const before = yield* server.seen;
      expect(groupOf(before, ALICE)).toHaveLength(1);
      expect(groupOf(before, ALICE)).not.toEqual(groupOf(before, BOB));

      const app = yield* start({ identity: BOB, transport: server.transport });
      expect(yield* app.pending).toEqual(["b1"]);
      yield* app.engine.push;
      yield* app.switchTo(ALICE, { last: "keep" });
      expect(yield* app.held).toEqual(["a1"]);
      const after = yield* server.seen;
      expect(groupOf(after, ALICE)).toEqual(groupOf(before, ALICE));
      expect(groupOf(after, BOB)).toEqual(groupOf(before, BOB));
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("sends each account's work only as that account", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* start({ identity: ALICE, transport: server.transport });
      const typed = yield* Paced.debounce(app.engine, "note/set", "1 second");
      yield* typed.call("field", { id: "a, sent at once", owner: ALICE });
      yield* typed.call("field", { id: "a, typed", owner: ALICE });
      yield* app.switchTo(BOB, { last: "keep" });
      yield* TestClock.adjust("1 second");
      yield* app.write("b1", BOB);
      yield* app.engine.push;
      yield* app.switchTo(ALICE, { last: "keep" });
      expect(yield* app.pending).toContain("a, typed");
      yield* app.engine.push;
      const pushed = (yield* server.seen).filter(({ kind }) => kind === "push");
      expect(pushed.filter(({ by }) => by === BOB).flatMap((push) => push.notes ?? [])).toEqual([
        "b1",
      ]);
      expect(pushed.filter(({ by }) => by === ALICE).flatMap((push) => push.notes ?? [])).toContain(
        "a, typed"
      );
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("a switch that locks the last account", () => {
  it.effect("leaves only its unsent work, which returns when it signs in again", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* start({ identity: ALICE, transport: server.transport });
      yield* app.write("a1", ALICE);
      yield* app.engine.push;
      yield* app.engine.pull;
      yield* app.write("a2", ALICE);

      expect(yield* app.switchTo(BOB, { last: "lock" })).toMatchObject({
        quarantined: 1,
        quarantinedUnder: ALICE,
      });
      expect(yield* app.accounts.list).toEqual(
        expect.arrayContaining([
          { identity: ALICE, state: "locked" },
          { identity: BOB, state: "active" },
        ])
      );

      expect(yield* app.switchTo(ALICE, { last: "keep" })).toMatchObject({ released: 1 });
      expect(yield* app.pending).toEqual(["a2"]);
      // The rest is pulled again.
      expect(yield* app.held).toEqual(["a2"]);
      yield* app.engine.push;
      yield* app.engine.pull;
      expect(yield* app.held).toEqual(["a1", "a2"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("signOut goes on signed out", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* start({ identity: ALICE, transport: server.transport });
      yield* app.write("a1", ALICE);
      yield* app.signOut;
      expect(yield* app.held).toEqual([]);
      expect(yield* app.accounts.list).toEqual(
        expect.arrayContaining([
          { identity: ALICE, state: "locked" },
          { identity: Identity.anonymous, state: "active" },
        ])
      );
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("a start as another account", () => {
  it.effect("fails without a choice, having changed nothing", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* start({ identity: ALICE });
          yield* app.write("a1", ALICE);
        })
      );
      const refused = yield* Effect.flip(Accounts.open({ identity: BOB, unlockWith: "none" }));
      expect(refused).toMatchObject({ _tag: "AccountUndecided", last: ALICE });
      const app = yield* start({ identity: ALICE });
      expect(yield* app.pending).toEqual(["a1"]);

      const chosen = yield* start({ identity: BOB, last: "keep" });
      expect(yield* chosen.held).toEqual([]);
      yield* chosen.switchTo(ALICE, { last: "keep" });
      expect(yield* chosen.pending).toEqual(["a1"]);
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("the replica an app had before it held several accounts", () => {
  it.effect("becomes its account's in place, with nothing pulled again", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const ids = { clientId: "c1", clientGroupId: ClientGroupId.make("g1") };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ClientStore.makeKeyValue({ identity: ALICE });
          const transport = yield* server.transport({ identity: ALICE, ...ids });
          const { client, engine } = yield* Client.make({
            nodes,
            mutations,
            store,
            transport,
            sync: false,
            ...ids,
          });
          yield* client.subscribe(notes);
          yield* client.mutate("note/set", { id: "a1", owner: ALICE });
          yield* engine.push;
          yield* engine.pull;
          yield* client.mutate("note/set", { id: "a2", owner: ALICE });
          // Set aside before there were accounts, for one who has not been back since.
          yield* client.reset(BOB);
          yield* client.mutate("note/set", { id: "b1", owner: BOB });
          yield* client.reset(ALICE);
          yield* client.subscribe(notes);
          yield* engine.pull;
        })
      );
      yield* server.seen;

      const app = yield* start({ identity: ALICE, transport: server.transport, ...ids });
      expect(yield* app.ids).toEqual(["a1", "a2"]);
      expect(yield* app.pending).toEqual(["a2"]);
      expect(yield* server.seen).toEqual([{ kind: "open", by: ALICE, group: "g1" }]);
      yield* app.engine.push;

      yield* app.switchTo(BOB, { last: "keep" });
      expect(yield* app.pending).toEqual(["b1"]);
      yield* app.switchTo(ALICE, { last: "keep" });
      expect(yield* app.held).toEqual(["a1", "a2"]);
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("signing in", () => {
  it.effect("a new account takes the signed-out replica over", () =>
    Effect.gen(function* () {
      const app = yield* start({ identity: Identity.anonymous });
      yield* app.write("mine", ALICE);
      const outcome = yield* app.switchTo(ALICE, { last: "lock" });
      expect(outcome.transition).toBe("Upgrade");
      expect(yield* app.held).toEqual(["mine"]);
      expect(yield* app.pending).toEqual(["mine"]);
      expect(yield* app.accounts.list).toEqual([{ identity: ALICE, state: "active" }]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("an account already here gets the signed-out writes, once, and they are sent", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* start({ identity: ALICE, transport: server.transport });
      yield* app.signOut;
      yield* app.write("s1", ALICE);
      yield* app.switchTo(ALICE, { last: "lock" });
      expect(yield* app.pending).toEqual(["s1"]);

      yield* app.signOut;
      expect(yield* app.pending).toEqual([]);
      yield* app.write("s2", ALICE);
      yield* app.switchTo(ALICE, { last: "lock" });
      expect(Arr.sort(yield* app.pending, Order.String)).toEqual(["s1", "s2"]);
      yield* app.engine.push;
      yield* app.engine.pull;
      expect(yield* app.pending).toEqual([]);
      expect(yield* app.held).toEqual(["s1", "s2"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("with keepAnonymous off, nobody gets them", () =>
    Effect.gen(function* () {
      const app = yield* start({ identity: Identity.anonymous, keepAnonymous: false });
      yield* app.write("a stranger's", ALICE);
      yield* app.switchTo(ALICE, { last: "keep" });
      expect(yield* app.pending).toEqual([]);
      expect(yield* app.held).toEqual([]);
      yield* app.signOut;
      expect(yield* app.pending).toEqual(["a stranger's"]);
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("a switch that fails", () => {
  /** A device whose writes can be made to fail after the next `n`. */
  const failing = Effect.fnUntraced(function* () {
    const inner = yield* KeyValueStore.KeyValueStore;
    const left = yield* Ref.make(Number.POSITIVE_INFINITY);
    const spend = (method: string, key: string) =>
      Effect.flatMap(
        Ref.updateAndGet(left, (n) => n - 1),
        (n) =>
          n < 0
            ? Effect.fail(
                new KeyValueStore.KeyValueStoreError({ method, message: "disk full", key })
              )
            : Effect.void
      );
    const store = KeyValueStore.make({
      ...inner,
      set: (key, value) => Effect.andThen(spend("set", key), inner.set(key, value)),
      remove: (key) => Effect.andThen(spend("remove", key), inner.remove(key)),
    });
    return { store, failAfter: (n: number) => Ref.set(left, n) };
  });

  /** Two accounts, each with unsent work, and a move from ALICE to BOB that fails at write `n`. */
  const broken = Effect.fnUntraced(function* (n: number) {
    const { store, failAfter } = yield* failing();
    const app = yield* start({ identity: ALICE }).pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, store)
    );
    yield* app.write("a1", ALICE);
    yield* app.switchTo(BOB, { last: "keep" });
    yield* app.write("b1", BOB);
    yield* app.switchTo(ALICE, { last: "keep" });
    yield* failAfter(n);
    const exit = yield* Effect.exit(app.switchTo(BOB, { last: "lock" }));
    yield* failAfter(Number.POSITIVE_INFINITY);
    return { app, exit };
  });
  // More than the switch writes, so that every one of its writes has failed once.
  const writes = Arr.range(0, 40);
  const eachFailure = <E, R>(
    check: (app: Effect.Success<ReturnType<typeof start>>) => Effect.Effect<void, E, R>
  ) =>
    Effect.gen(function* () {
      const failed = yield* Effect.forEach(
        writes,
        (n) =>
          Effect.flatMap(broken(n), ({ app, exit }) =>
            Exit.isSuccess(exit) ? Effect.succeed(0) : Effect.as(check(app), 1)
          ).pipe(onDevice),
        { concurrency: 1 }
      );
      const count = failed.filter((n) => n === 1).length;
      expect(count).toBeGreaterThan(2);
      expect(count).toBeLessThan(writes.length);
    });

  it.effect("at any write shows no account's rows, and takes no write", () =>
    eachFailure((app) =>
      Effect.gen(function* () {
        expect(yield* app.held).toEqual([]);
        expect(yield* Effect.flip(app.write("lost?", BOB))).toMatchObject({ _tag: "StoreError" });
      })
    )
  );

  it.effect("at any write can be made again, with nothing lost", () =>
    eachFailure((app) =>
      Effect.gen(function* () {
        yield* app.switchTo(BOB, { last: "lock" });
        expect(yield* app.pending).toEqual(["b1"]);
        yield* app.switchTo(ALICE, { last: "keep" });
        expect(yield* app.pending).toEqual(["a1"]);
      })
    )
  );

  it.effect("at any write can be given up for the account it left", () =>
    eachFailure((app) =>
      Effect.gen(function* () {
        yield* app.switchTo(ALICE, { last: "keep" });
        expect(yield* app.pending).toEqual(["a1"]);
        yield* app.switchTo(BOB, { last: "keep" });
        expect(yield* app.pending).toEqual(["b1"]);
      })
    )
  );

  it.effect("as the app starts, at any write, can be made again at the next start", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.forEach(
        writes,
        (n) =>
          Effect.gen(function* () {
            const { store, failAfter } = yield* failing();
            const open = (options: Parameters<typeof start>[0]) =>
              Effect.provideService(start(options), KeyValueStore.KeyValueStore, store);
            // One replica, from before the app held several.
            const before = yield* ClientStore.makeKeyValue({ identity: ALICE }).pipe(
              Effect.provideService(KeyValueStore.KeyValueStore, store)
            );
            yield* before.appendNext({
              clientId: "c1",
              mutator: "note/set",
              args: { id: "a1", owner: ALICE },
              createdAt: 0,
            });
            yield* failAfter(n);
            const exit = yield* Effect.exit(open({ identity: BOB, last: "lock" }));
            yield* failAfter(Number.POSITIVE_INFINITY);
            const app = yield* open({ identity: BOB, last: "lock" });
            expect(yield* app.pending).toEqual([]);
            expect(yield* app.accounts.list).toEqual([
              { identity: BOB, state: "active" },
              { identity: ALICE, state: "locked" },
            ]);
            yield* app.switchTo(ALICE, { last: "keep" });
            expect(yield* app.pending).toEqual(["a1"]);
            return Exit.isSuccess(exit) ? 0 : 1;
          }).pipe(onDevice),
        { concurrency: 1 }
      );
      const count = failed.filter((n) => n === 1).length;
      expect(count).toBeGreaterThan(2);
      expect(count).toBeLessThan(writes.length);
    })
  );
});

describe("remove", () => {
  it.effect("deletes everything of an account, and only of that one", () =>
    Effect.gen(function* () {
      const app = yield* start({ identity: ALICE });
      yield* app.write("a1", ALICE);
      expect(yield* Effect.flip(app.accounts.remove(ALICE))).toMatchObject({
        _tag: "AccountActive",
      });
      yield* app.switchTo(BOB, { last: "keep" });
      yield* app.write("b1", BOB);
      yield* app.accounts.remove(ALICE);
      expect(yield* app.accounts.list).toEqual([{ identity: BOB, state: "active" }]);
      expect(yield* app.pending).toEqual(["b1"]);
      yield* app.switchTo(ALICE, { last: "lock" });
      expect(yield* app.pending).toEqual([]);
      yield* app.switchTo(BOB, { last: "keep" });
      expect(yield* app.pending).toEqual(["b1"]);
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("an engine over one replica", () => {
  it.effect("cannot keep the last account, and says so before it changes anything", () =>
    Effect.gen(function* () {
      const store = yield* ClientStore.makeKeyValue({ identity: ALICE });
      const { client } = yield* Client.make({ nodes, mutations, store });
      yield* client.mutate("note/set", { id: "a1", owner: ALICE });
      expect(yield* Effect.flip(client.reset(BOB, { last: "keep" }))).toMatchObject({
        _tag: "StoreError",
      });
      expect(yield* client.query(notes)).toHaveLength(1);
    }).pipe(Effect.scoped, onDevice)
  );
});
