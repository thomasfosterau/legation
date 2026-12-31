/**
 * ElectedHost tests: navigator.locks-based leader election over the
 * main-thread host path. Node has no Web Locks API, so these tests inject a
 * minimal FIFO exclusive-lock fake (`makeFakeLockManager`) via the `locks`
 * option — same queuing/abort semantics as the real API, just synchronous
 * enough to drive deterministically. Real timers throughout (mirror updates
 * and lock grants arrive on background fibers), so assertions poll like the
 * rest of the mirror test suite.
 */
import {
  Attachment,
  Authorization,
  Backend,
  ClientStore as ClientStoreModule,
  MemoryBackend,
  Problems,
  StoreError,
  Mutation,
  Node,
  Query,
  Transport,
  TransportError,
} from "@thomasfosterau/legation";
import {
  Cvr,
  InvalidationBus,
  Subset,
  SyncServer,
  Protocol,
} from "@thomasfosterau/legation/internal";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { KeyValueStore } from "effect/persistence";
import * as ElectedHost from "../ElectedHost.js";
import type { Role } from "../ElectedHost.js";
import { makeFakeLockManager } from "./fake-locks.js";
import { TestFailure } from "./test-failure.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeTitled = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }));

interface Todo {
  readonly id: string;
  readonly title: string;
  readonly isDone: boolean;
}

const TodoArgs = Schema.Struct({ id: Schema.String, title: Schema.String, isDone: Schema.Boolean });
const todoSet = Mutation.make("todo/set", TodoArgs);
const mutations = Mutation.registry([
  {
    mutator: todoSet,
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
]);

const Todo = Node.make("todos", { attributes: { title: Schema.String, isDone: Schema.Boolean } });
const nodes = Node.registry([Todo]);

/** Real timers, independent of the test clock. */
const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

/** Poll until `read` passes `until`, with a bounded number of attempts. */
const eventually = <A>(read: Effect.Effect<A>, until: (value: A) => boolean) => {
  const attempt = (count: number): Effect.Effect<A> =>
    count === 300
      ? Effect.die(new TestFailure({ message: "eventually: condition never held" }))
      : Effect.filterOrElse(read, until, () => Effect.andThen(sleepReal(10), attempt(count + 1)));
  return attempt(0);
};

/** Every `role` stream's current value (re-reads live — see `SubscriptionRef.changes`). */
const currentRole = (role: Stream.Stream<Role>) =>
  Stream.runHead(role).pipe(
    Effect.flatMap((head) => Effect.fromOption(head)),
    Effect.orDie
  );

const makeServer = Effect.fn("makeServer")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(todoSet, (args, writer) =>
        writer.put("todos", Protocol.RowId.make(args.id), args)
      ),
    ])
  );
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
});

const dependenciesOf = (
  handler: Transport.ServerHandler,
  store: ClientStoreModule.ClientStore,
  clientGroupId: Protocol.ClientGroupId
): Layer.Layer<ClientStoreModule.ClientStore | Transport.ClientTransport> =>
  Layer.mergeAll(
    Layer.succeed(ClientStoreModule.ClientStore)(store),
    Layer.effect(Transport.ClientTransport)(Transport.makeInMemory(handler, clientGroupId))
  );

// A runtime without the Web Locks API (Node before 24 has none; Node 24 and
// browsers do). Restored when the enclosing scope closes.
const withoutAmbientLocks = Effect.acquireRelease(
  Effect.sync(() => vi.stubGlobal("navigator", undefined)),
  () => Effect.sync(() => vi.unstubAllGlobals())
);

/** Whoever is signed in, for the tests in which that never changes. */
const signedIn = Effect.succeed("sha256:alice");

describe("ElectedHost", () => {
  // Real clock: the periodic pull runs on `Schedule.spaced`, which the
  // TestClock would freeze.
  it.live(
    "the hosting tab's own pin survives a mirror's subscribe and unsubscribe of the same window",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const locks = makeFakeLockManager();
          const clientGroupId = Protocol.ClientGroupId.make(`group-voice-${crypto.randomUUID()}`);
          const channelName = `legation-elected-voice-${crypto.randomUUID()}`;
          const handler = yield* makeServer();
          const store = yield* ClientStoreModule.makeMemory;
          // The engine's subscription list is observable through what each
          // pull carries: record it from the transport the host is wired with.
          const pulls = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
          const dependencies = Layer.mergeAll(
            Layer.succeed(ClientStoreModule.ClientStore)(store),
            Layer.effect(Transport.ClientTransport)(
              Effect.map(
                Transport.makeInMemory(handler, clientGroupId),
                (transport): Transport.ClientTransport => ({
                  ...transport,
                  pull: (request) =>
                    Ref.update(pulls, (seen) => [
                      ...seen,
                      request.subscriptions.map(Subset.hash),
                    ]).pipe(Effect.andThen(transport.pull(request))),
                })
              )
            )
          );
          const options = {
            clientGroupId,
            identity: signedIn,
            nodes,
            mutations,
            channelName,
            locks,
            dependencies,
            syncLoop: { pushDebounce: "5 millis" as const, pullInterval: "20 millis" as const },
          };
          const read = { collection: "todos" };
          const root = Subset.hash(Query.plan(nodes, read).root);

          const tabA = yield* ElectedHost.run(options);
          yield* eventually(currentRole(tabA.role), (role) => role === "host");
          const tabB = yield* ElectedHost.run(options);
          expect(yield* currentRole(tabB.role)).toBe("mirror");

          // The host's own Client pins the window; a mirror comes and goes.
          yield* tabA.client.subscribe(read).pipe(Effect.orDie);
          yield* tabB.client.subscribe(read).pipe(Effect.orDie);
          yield* eventually(Ref.get(pulls), (seen) => seen.at(-1)?.includes(root) === true);
          yield* tabB.client.unsubscribe(read).pipe(Effect.orDie);

          // Every pull after the mirror let go still carries the window:
          // both fronts count on one voice, so the mirror's release was not
          // the last hold.
          const before = (yield* Ref.get(pulls)).length;
          const seen = yield* eventually(Ref.get(pulls), (all) => all.length >= before + 3);
          expect(seen.slice(before).every((subscriptions) => subscriptions.includes(root))).toBe(
            true
          );
        })
      )
  );

  it.effect(
    "exactly one tab hosts; the second mirrors, and death promotes it from the persisted store",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const locks = makeFakeLockManager();
          const clientGroupId = Protocol.ClientGroupId.make(`group-${crypto.randomUUID()}`);
          const channelName = `legation-elected-${crypto.randomUUID()}`;
          const handler = yield* makeServer();
          const store = yield* ClientStoreModule.makeMemory;
          const options = {
            clientGroupId,
            identity: signedIn,
            nodes,
            mutations,
            channelName,
            locks,
            dependencies: dependenciesOf(handler, store, clientGroupId),
            syncLoop: { pushDebounce: "5 millis" as const },
          };

          // Tab B is built with its own explicit (outer-scoped) lifetime so
          // it survives past the nested block below where tab A lives and
          // dies — but it's still built AFTER tab A textually inside that
          // block, so tab A is the first to request the lock and wins it.
          const survivorScope = yield* Scope.make();

          const survivor = yield* Effect.scoped(
            Effect.gen(function* () {
              const tabA = yield* ElectedHost.run(options);
              yield* eventually(currentRole(tabA.role), (role) => role === "host");

              const tabB = yield* ElectedHost.run(options).pipe(Scope.provide(survivorScope));
              // Still a mirror while tab A holds the lock.
              expect(yield* currentRole(tabB.role)).toBe("mirror");
              // Pin the read so the mirror actually registers interest and
              // hydrates from broadcasts (observing/subscribing IS what
              // makes a mirror carry a key — ADR-0021).
              yield* tabB.client.subscribe({ collection: "todos" }).pipe(Effect.orDie);

              yield* tabA.client.mutate("todo/set", {
                id: "1",
                title: "written by the leader",
                isDone: false,
              });
              // The mirror in tab B sees it over the broadcast channel.
              yield* eventually(
                tabB.client.query({ collection: "todos" }).pipe(
                  Effect.orDie,
                  Effect.map((current) => current.length)
                ),
                (count) => count === 1
              );

              return tabB;
            })
          );
          // Tab A's scope just closed — modelling the leader tab closing.

          // Tab B wins the now-released lock and takes over hosting.
          yield* eventually(currentRole(survivor.role), (role) => role === "host");

          // Resumed from the SAME durable store: the old leader's row reaches
          // the successor without tab B ever having journaled it itself. The
          // successor's registration is not pulled, so its read goes to
          // the server, which has the row once the leader's (or the successor's
          // own journal) push lands: converge rather than read once.
          const rows = yield* eventually(
            survivor.client.query({ collection: "todos" }).pipe(Effect.orDie),
            (current) => current.length === 1
          );
          expect(rows.map((row) => decodeTitled(row.value).title)).toEqual([
            "written by the leader",
          ]);

          // And tab B, now the host, can journal new mutations itself.
          yield* survivor.client
            .mutate("todo/set", { id: "2", title: "written by the successor", isDone: false })
            .pipe(Effect.orDie);
          yield* eventually(
            survivor.client.query({ collection: "todos" }).pipe(
              Effect.orDie,
              Effect.map((current) => current.length)
            ),
            (count) => count === 2
          );
          yield* Scope.close(survivorScope, Exit.void);
        })
      )
  );

  it.effect("a tab still mirroring when its scope closes releases its mirror channel", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const locks = makeFakeLockManager();
        const clientGroupId = Protocol.ClientGroupId.make(`group-close-${crypto.randomUUID()}`);
        const handler = yield* makeServer();
        const store = yield* ClientStoreModule.makeMemory;
        const options = {
          clientGroupId,
          identity: signedIn,
          nodes,
          mutations,
          channelName: `legation-elected-close-${crypto.randomUUID()}`,
          locks,
          dependencies: dependenciesOf(handler, store, clientGroupId),
        };
        const host = yield* ElectedHost.run(options);
        yield* eventually(currentRole(host.role), (role) => role === "host");

        const close = vi.spyOn(BroadcastChannel.prototype, "close");
        yield* Effect.addFinalizer(() => Effect.sync(() => close.mockRestore()));
        const mirrorScope = yield* Scope.make();
        const mirror = yield* ElectedHost.run(options).pipe(Scope.provide(mirrorScope));
        expect(yield* currentRole(mirror.role)).toBe("mirror");
        const before = close.mock.calls.length;
        yield* Scope.close(mirrorScope, Exit.void);
        expect(close.mock.calls.length).toBeGreaterThan(before);
      })
    )
  );

  it.effect("kill-leader-mid-mutation: a mirror-forwarded mutation is never silently lost", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const locks = makeFakeLockManager();
        const clientGroupId = Protocol.ClientGroupId.make(`group-kill-${crypto.randomUUID()}`);
        const channelName = `legation-elected-kill-${crypto.randomUUID()}`;
        const handler = yield* makeServer();
        const store = yield* ClientStoreModule.makeMemory;
        const options = {
          clientGroupId,
          identity: signedIn,
          nodes,
          mutations,
          channelName,
          locks,
          dependencies: dependenciesOf(handler, store, clientGroupId),
          syncLoop: { pushDebounce: "5 millis" as const },
        };

        // Tab A is created first inside the nested (killable) block, so it
        // wins the race; tab B is built after it, tied to its own
        // outer-scoped lifetime so it survives tab A's death below and
        // stays a mirror right up until the kill — the scenario the
        // acceptance criteria describes: a mirror-forwarded mutation,
        // forwarded to a leader that dies before the mirror learns the
        // outcome.
        const survivorScope = yield* Scope.make();

        const [survivor, inFlight] = yield* Effect.scoped(
          Effect.gen(function* () {
            const tabA = yield* ElectedHost.run(options);
            yield* eventually(currentRole(tabA.role), (role) => role === "host");

            const tabB = yield* ElectedHost.run(options).pipe(Scope.provide(survivorScope));

            // Forward a mutation and wait only until the LEADER has
            // durably journaled it (not until it's acked) — then kill the
            // leader before the mirror ever learns the outcome.
            const fiber = yield* Effect.forkChild(
              tabB.client.mutate("todo/set", { id: "orphan", title: "mid-flight", isDone: false })
            );
            yield* eventually(
              store.pendingMutations.pipe(Effect.orDie),
              (pending) => pending.length === 1
            );

            return [tabB, fiber] as const;
          })
        );
        // Tab A is dead — its scope closed above. Tab B wins the
        // now-released lock and takes over.
        yield* eventually(currentRole(survivor.role), (role) => role === "host");

        // The caller is never left hanging forever: the forked mutate call
        // settles — successfully or with a visible failure — well within a
        // bounded window (`Effect.exit` turns either outcome into a value
        // so the timeout wrapper only ever measures "did it hang").
        const settled = yield* Effect.exit(Fiber.join(inFlight)).pipe(
          Effect.timeoutOption("3 seconds")
        );
        expect(Option.isSome(settled)).toBe(true);

        // Whichever outcome the caller saw, the mutation itself was never
        // silently dropped: it was durably journaled before tab A died, and
        // tab B's sync loop — same client id, same store — pushes it to
        // the real backend once it takes over.
        yield* eventually(store.pendingMutations.pipe(Effect.orDie), (pending) =>
          Array.isReadonlyArrayEmpty(pending)
        );
        const rows = yield* survivor.client.query({ collection: "todos" }).pipe(Effect.orDie);
        expect(rows.map((row) => row.id)).toContain("orphan");
        yield* Scope.close(survivorScope, Exit.void);
      })
    )
  );

  it.effect(
    "without navigator.locks, a tab becomes host immediately (documented single-tab fallback)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const clientGroupId = Protocol.ClientGroupId.make(`group-nolocks-${crypto.randomUUID()}`);
          const channelName = `legation-elected-nolocks-${crypto.randomUUID()}`;
          const handler = yield* makeServer();
          const store = yield* ClientStoreModule.makeMemory;
          yield* withoutAmbientLocks;
          const problems: Array<Problems.Any> = [];
          // No `locks` option, and no ambient `navigator.locks` to fall back to.
          const tab = yield* ElectedHost.run({
            clientGroupId: clientGroupId,
            identity: signedIn,
            nodes,
            mutations,
            channelName,
            dependencies: dependenciesOf(handler, store, clientGroupId),
            syncLoop: { pushDebounce: "5 millis" as const },
          }).pipe(
            Effect.provideService(Problems.Problems, (problem) => {
              problems.push(problem);
            })
          );

          yield* eventually(currentRole(tab.role), (role) => role === "host");
          expect(problems).toEqual([new ElectedHost.LocksUnavailable({ clientGroupId })]);
        })
      )
  );

  describe("when someone else signs in", () => {
    const ALICE = "sha256:alice";
    const BOB = "sha256:bob";

    /** Tabs of one browser profile, whose session the test switches. */
    const browser = Effect.fn("browser")(function* () {
      const clientGroupId = Protocol.ClientGroupId.make(`group-switch-${crypto.randomUUID()}`);
      const handler = yield* makeServer();
      const store = yield* ClientStoreModule.makeMemory;
      const session = yield* Ref.make(ALICE);

      const problems: Array<Problems.Any> = [];
      const locks = makeFakeLockManager();
      const open = ElectedHost.run({
        clientGroupId,
        identity: Ref.get(session),
        nodes,
        mutations,
        channelName: `legation-elected-switch-${clientGroupId}`,
        locks,
        dependencies: dependenciesOf(handler, store, clientGroupId),
      }).pipe(
        Effect.provideService(Problems.Problems, (problem) => {
          problems.push(problem);
        })
      );
      return {
        open,
        session,
        problems,
        changed: new ElectedHost.IdentityChanged({ clientGroupId }),
      };
    });

    it.effect("a tab opened for them takes over from the hosting tab", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { open, session, problems, changed } = yield* browser();
          const alice = yield* open;
          yield* eventually(currentRole(alice.role), (role) => role === "host");

          yield* Ref.set(session, BOB);
          const bob = yield* open;
          yield* eventually(currentRole(bob.role), (role) => role === "host");
          expect(yield* currentRole(alice.role)).toBe("mirror");
          expect(problems).toEqual([changed]);

          // A second tab of Bob's changes nothing.
          yield* open;
          yield* sleepReal(20);
          expect(yield* currentRole(bob.role)).toBe("host");
        })
      )
    );

    it.effect("a tab waiting since before is passed over, for one that is theirs", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { open, session, problems, changed } = yield* browser();
          const first = yield* Scope.make();
          const host = yield* open.pipe(Scope.provide(first));
          yield* eventually(currentRole(host.role), (role) => role === "host");
          const waiting = yield* open;

          yield* Ref.set(session, BOB);
          yield* Scope.close(first, Exit.void);
          const bob = yield* open;
          yield* eventually(currentRole(bob.role), (role) => role === "host");
          expect(yield* currentRole(waiting.role)).toBe("mirror");
          expect(problems).toEqual([changed]);
        })
      )
    );
  });

  it.effect(
    "without navigator.locks, a store that fails to open fails run with its StoreError",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const clientGroupId = Protocol.ClientGroupId.make(
            `group-nolocks-failed-${crypto.randomUUID()}`
          );
          const handler = yield* makeServer();
          const failure = new StoreError({ message: "Failed to open the IndexedDB store" });
          yield* withoutAmbientLocks;
          const error = yield* ElectedHost.run({
            clientGroupId,
            identity: signedIn,
            nodes,
            mutations,
            channelName: `legation-elected-nolocks-failed-${crypto.randomUUID()}`,
            dependencies: Layer.mergeAll(
              Layer.effect(ClientStoreModule.ClientStore)(Effect.fail(failure)),
              Layer.effect(Transport.ClientTransport)(
                Transport.makeInMemory(handler, clientGroupId)
              )
            ),
          }).pipe(Effect.flip);
          expect(error).toBe(failure);
        })
      )
  );

  // Real clock: the rounds and the pushes run on background fibers.
  it.live("uploads a file a mirroring tab put, before pushing the write that names it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const Image = Attachment.make("images");
        const png = { bytes: new Uint8Array([1, 2, 3]), mediaType: "image/png" };
        const clientGroupId = Protocol.ClientGroupId.make(`group-files-${crypto.randomUUID()}`);
        const handler = yield* makeServer();
        const store = yield* ClientStoreModule.makeMemory;
        const files = yield* Layer.build(KeyValueStore.layerMemory);
        const remote = yield* Attachment.memoryRemote;
        const session = yield* Latch.make(false);
        // What was stored remotely when each write went out.
        const pushes = yield* Ref.make<ReadonlyArray<{ title: string; isStored: boolean }>>([]);
        const isStored = (id: string) =>
          Attachment.isId(id)
            ? remote.download(id).pipe(Effect.option, Effect.map(Option.isSome))
            : Effect.succeed(false);
        const dependencies = Layer.mergeAll(
          Layer.succeed(ClientStoreModule.ClientStore)(store),
          Layer.effect(Transport.ClientTransport)(
            Effect.map(
              Transport.makeInMemory(handler, clientGroupId),
              (transport): Transport.ClientTransport => ({
                ...transport,
                push: (request) =>
                  Effect.forEach(
                    request.mutations,
                    ({ args }) => {
                      const { title } = decodeTitled(args);
                      return Effect.flatMap(isStored(title), (stored) =>
                        Ref.update(pushes, Array.append({ title, isStored: stored }))
                      );
                    },
                    { concurrency: 1 }
                  ).pipe(Effect.andThen(transport.push(request))),
              })
            )
          )
        );
        const locks = makeFakeLockManager();
        const channelName = `legation-elected-files-${crypto.randomUUID()}`;
        // Each tab has a queue of its own over the storage they share.
        const open = Effect.fnUntraced(function* () {
          const queue = yield* Attachment.makeQueue({ types: [Image], remote }).pipe(
            Effect.provideContext(files)
          );
          const tab = yield* ElectedHost.run({
            clientGroupId,
            identity: signedIn,
            nodes,
            mutations,
            channelName,
            locks,
            dependencies,
            syncLoop: { pushDebounce: "5 millis", pullInterval: "20 millis" },
            guardRequests: (request) =>
              request === "read" && !session.isOpen()
                ? Effect.fail(new TransportError({ message: "no session" }))
                : session.await,
            attachments: { queue, interval: "10 millis" },
          });

          return { ...tab, queue };
        });
        const host = yield* open();
        yield* eventually(currentRole(host.role), (role) => role === "host");
        const mirror = yield* open();
        expect(yield* currentRole(mirror.role)).toBe("mirror");

        const id = yield* mirror.queue.put(Image, png);
        yield* mirror.client.mutate("todo/set", { id: "t1", title: id, isDone: false });
        yield* sleepReal(60);
        // Without a session an upload would be refused for good, and its write dropped.
        expect(yield* isStored(id)).toBe(false);

        yield* session.open;
        expect(yield* eventually(Ref.get(pushes), Array.isReadonlyArrayNonEmpty)).toEqual([
          { title: id, isStored: true },
        ]);
      })
    )
  );
});
