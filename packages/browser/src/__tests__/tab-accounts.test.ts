/**
 * Several accounts on one device across its tabs (ADR-0050), under both hosts: a tab the others
 * elect, and a service worker. The server gives each account its own rows, so a row or a write that
 * crosses from one account to another shows.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  Accounts,
  Attachment,
  Authorization,
  Backend,
  type Client,
  Identity,
  MemoryBackend,
  Mutation,
  Node,
  Predicate,
  type Problems as ProblemsModule,
  Problems,
  Transport,
  TransportError,
  Unlock,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  InvalidationBus,
  Protocol,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { KeyValueStore } from "effect/persistence";
import * as ElectedHost from "../ElectedHost.js";
import * as ServiceWorkerHost from "../ServiceWorkerHost.js";
import type { TabAccounts } from "../TabAccounts.js";
import { makeFakeLockManager } from "./fake-locks.js";
import { TestFailure } from "./test-failure.js";

const NoteArgs = Schema.Struct({ id: Schema.String, owner: Schema.String });
const noteSet = Mutation.make("note/set", NoteArgs);
const mutations = Mutation.registry([
  {
    mutator: noteSet,
    local: (args, writer) => writer.put("notes", Protocol.RowId.make(args.id), args),
  },
]);
const nodes = Node.registry([Node.make("notes", { attributes: { owner: Schema.String } })]);
const notes = { collection: "notes" };

const ALICE = "alice";
const BOB = "bob";

const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

/** Poll until `read` passes `until`, with a bounded number of attempts. */
const eventually = <A, E>(read: Effect.Effect<A, E>, until: (value: A) => boolean) => {
  const attempt = (count: number): Effect.Effect<A, E> =>
    count === 300
      ? Effect.die(new TestFailure({ message: "eventually: condition never held" }))
      : Effect.filterOrElse(read, until, () => Effect.andThen(sleepReal(10), attempt(count + 1)));
  return attempt(0);
};

interface Pushed {
  readonly by: Identity.Fingerprint;
  readonly id: string;
}

/** A server that shows each account its own notes, and keeps what each pushed. */
const makeServer = Effect.fnUntraced(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(noteSet, (args, writer) =>
        writer.put("notes", Protocol.RowId.make(args.id), args)
      ),
    ])
  );
  const cvrs = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  const pushed = yield* Ref.make<ReadonlyArray<Pushed>>([]);
  const isOffline = yield* Ref.make(false);

  const online = Effect.filterOrFail(
    Ref.get(isOffline),
    (off) => !off,
    () => new TransportError({ message: "offline" })
  );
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

    const carrier: Transport.ClientTransport = {
      ...inner,
      pull: (request) => Effect.andThen(online, inner.pull(request)),
      push: (request) =>
        online.pipe(
          Effect.andThen(
            Ref.update(
              pushed,
              Array.appendAll(
                Array.map(request.mutations, ({ args }) => ({
                  by: identity,
                  id: Schema.decodeUnknownSync(NoteArgs)(args).id,
                }))
              )
            )
          ),
          Effect.andThen(inner.push(request))
        ),
    };
    return carrier;
  });
  return {
    transport,
    pushed: Ref.get(pushed),
    setOffline: (off: boolean) => Ref.set(isOffline, off),
  };
});

/** One tab, and the scope whose close closes it. */
interface Tab {
  readonly client: Client.Client<typeof nodes>;
  readonly accounts: TabAccounts;
  readonly close: Effect.Effect<void>;
}

const syncLoop = { pushDebounce: "5 millis", pullInterval: "20 millis" } as const;

/** A browser with a session every tab shares, whose tabs are served by `host`. */
const makeBrowser = Effect.fnUntraced(function* (
  host: "tab" | "worker",
  {
    unlockWith = "none",
    syncsOpen = false,
    attachments,
  }: {
    readonly unlockWith?: Accounts.Options["unlockWith"];
    readonly syncsOpen?: boolean;
    /** For the tab that hosts. */
    readonly attachments?: Attachment.Attached;
  } = {}
) {
  const server = yield* makeServer();
  const session = yield* Ref.make(ALICE);
  const storage = Layer.succeedContext(yield* Layer.build(KeyValueStore.layerMemory));
  const channelName = `legation-accounts-${crypto.randomUUID()}`;
  const clientGroupId = Protocol.ClientGroupId.make(`group-${channelName}`);
  const locks = makeFakeLockManager();
  const problems: Array<ProblemsModule.Any> = [];
  const identity = Ref.get(session);
  const opening = {
    transport: server.transport,
    unlockWith,
    ...(syncsOpen ? { syncOpen: server.transport } : undefined),
  };
  const hasSession = yield* Latch.make(true);
  const guardRequests: ClientEngine.RequestCheck = (request) =>
    request === "read" && !hasSession.isOpen()
      ? Effect.fail(new TransportError({ message: "no session" }))
      : hasSession.await;
  const reporting = Effect.provideService(Problems.Problems, (problem) => {
    problems.push(problem);
  });

  /** Runs the worker until its scope closes, as a browser that kills it does. */
  const worker = Effect.gen(function* () {
    const accounts = yield* ServiceWorkerHost.openAccounts({
      identity,
      clientGroupId,
      ...opening,
    });
    const engine = ClientEngine.layer({
      clientId: "worker",
      clientGroupId,
      mutators: mutations,
      syncLoop,
      accounts: accounts.replicas,
    }).pipe(Layer.provideMerge(Accounts.layer(accounts)));
    return yield* ServiceWorkerHost.start({
      identity,
      channelName,
      nodes,
      accounts,
      guardRequests,
    }).pipe(Effect.provideContext(yield* Layer.build(engine)));
  }).pipe(Effect.provideContext(yield* Layer.build(storage)));

  const open = Effect.fnUntraced(function* (last?: Accounts.Last) {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const choice = last === undefined ? {} : { last };
    const shared = { identity, nodes, mutations, channelName };
    const tab =
      host === "worker"
        ? ServiceWorkerHost.connect({ ...shared, ...choice })
        : ElectedHost.runAccounts({
            ...shared,
            clientGroupId,
            locks,
            syncLoop,
            guardRequests,
            ...(attachments === undefined ? undefined : { attachments }),
            accounts: { storage, ...opening, ...choice },
          });
    const { client, accounts } = yield* tab.pipe(reporting, Scope.provide(scope));

    return { client, accounts, close: Scope.close(scope, Exit.void) } satisfies Tab;
  });
  if (host === "worker") yield* worker;

  return {
    open,
    worker,
    server,
    problems,
    hasSession,
    signIn: (user: Identity.Fingerprint) => Ref.set(session, user),
  };
});

/** What a tab shows live, from now on. */
const watch = Effect.fnUntraced(function* (tab: Tab) {
  const shown = yield* Ref.make<ReadonlyArray<string>>([]);
  const everShown = yield* Ref.make<ReadonlyArray<string>>([]);
  yield* tab.client.subscribe(notes);
  yield* Effect.forkScoped(
    Stream.runForEach(tab.client.observe(notes), (rows) => {
      const ids = Array.sort(
        Array.map(rows, (row) => row.id),
        Order.String
      );
      return Effect.andThen(Ref.set(shown, ids), Ref.update(everShown, Array.appendAll(ids)));
    })
  );

  return { shown: Ref.get(shown), everShown: Ref.get(everShown) };
});

const write = (tab: Tab, id: string, owner: string) => tab.client.mutate("note/set", { id, owner });
const has = (id: string) => (ids: ReadonlyArray<string>) => ids.includes(id);
const undecided = (tab: Tab) =>
  Effect.map(Stream.runHead(tab.accounts.undecided), Option.getOrElse(Option.none<string>));

describe.each(["tab", "worker"] as const)("accounts across tabs, hosted by a %s", (host) => {
  it.live("a tab moves to another account and back, with its rows and unsent work", () =>
    Effect.gen(function* () {
      const browser = yield* makeBrowser(host);
      const first = yield* browser.open();
      const tab = yield* browser.open();
      const { shown } = yield* watch(tab);
      yield* write(tab, "a1", ALICE);
      yield* eventually(browser.server.pushed, Array.isReadonlyArrayNonEmpty);
      yield* eventually(shown, has("a1"));
      yield* browser.server.setOffline(true);
      yield* write(tab, "a2", ALICE);

      yield* browser.signIn(BOB);
      yield* tab.accounts.switchTo({ last: "keep" });
      expect(yield* tab.accounts.list).toEqual([
        { identity: BOB, state: "active" },
        { identity: ALICE, state: "open" },
      ]);
      yield* eventually(shown, Array.isReadonlyArrayEmpty);
      yield* write(tab, "b1", BOB);
      yield* eventually(shown, has("b1"));

      // Offline still, so these can only be the ones that were kept.
      yield* browser.signIn(ALICE);
      yield* tab.accounts.switchTo({ last: "keep" });
      expect(yield* eventually(shown, has("a2"))).toEqual(["a1", "a2"]);

      yield* browser.server.setOffline(false);
      yield* eventually(browser.server.pushed, (all) => all.some(({ id }) => id === "a2"));
      const pushed = yield* browser.server.pushed;
      expect(pushed.filter(({ by, id }) => !id.startsWith(by.charAt(0)))).toEqual([]);
      yield* first.close;
    }).pipe(Effect.scoped)
  );

  it.live(
    "a session that ends leaves its rows and takes writes, and sends them once it is back",
    () =>
      Effect.gen(function* () {
        const browser = yield* makeBrowser(host);
        const first = yield* browser.open();
        const tab = yield* browser.open();
        const { shown } = yield* watch(tab);
        yield* write(tab, "a1", ALICE);
        yield* eventually(browser.server.pushed, Array.isReadonlyArrayNonEmpty);
        yield* eventually(shown, has("a1"));

        yield* browser.hasSession.close;
        yield* write(tab, "a2", ALICE);
        expect(yield* eventually(shown, has("a2"))).toEqual(["a1", "a2"]);
        // One that opens meanwhile is served the same.
        const { shown: shownLater } = yield* watch(yield* browser.open());
        expect(yield* eventually(shownLater, has("a2"))).toEqual(["a1", "a2"]);
        yield* sleepReal(60);
        expect((yield* browser.server.pushed).map(({ id }) => id)).toEqual(["a1"]);
        expect(browser.problems).toEqual([]);

        yield* browser.hasSession.open;
        yield* eventually(browser.server.pushed, (all) => all.some(({ id }) => id === "a2"));
        yield* first.close;
      }).pipe(Effect.scoped)
  );

  it.live("a tab left on the last account sees and writes nothing of the next one's", () =>
    Effect.gen(function* () {
      const browser = yield* makeBrowser(host);
      const left = yield* browser.open();
      const { everShown } = yield* watch(left);
      yield* write(left, "a1", ALICE);
      yield* eventually(everShown, has("a1"));

      yield* browser.signIn(BOB);
      const tab = yield* browser.open("keep");
      const { shown } = yield* watch(tab);
      yield* write(tab, "b1", BOB);
      yield* eventually(shown, has("b1"));
      yield* eventually(
        Effect.sync(() => browser.problems),
        Array.isReadonlyArrayNonEmpty
      );
      expect(browser.problems.map((problem) => problem._tag)).toEqual(["IdentityChanged"]);

      expect((yield* Effect.flip(write(left, "a-late", ALICE)))._tag).toBe("TransportError");
      yield* sleepReal(60);
      expect(yield* everShown).not.toContain("b1");
      expect(yield* shown).toEqual(["b1"]);
      const pushed = yield* browser.server.pushed;
      expect(pushed.filter(({ by }) => by === BOB).map(({ id }) => id)).toEqual(["b1"]);

      // It moves in place once the app says so, though the account is already the active one.
      yield* left.accounts.switchTo({ last: "keep" });
      yield* eventually(everShown, has("b1"));
    }).pipe(Effect.scoped)
  );

  it.live("a tab for another account waits to be told what becomes of the last one", () =>
    Effect.gen(function* () {
      const browser = yield* makeBrowser(host);
      const alice = yield* browser.open();
      yield* write(alice, "a1", ALICE);
      yield* alice.close;

      yield* browser.signIn(BOB);
      const waiting = yield* browser.open();
      yield* eventually(undecided(waiting), Option.isSome);
      expect(yield* undecided(waiting)).toEqual(Option.some(ALICE));

      const tab = yield* browser.open();
      yield* tab.accounts.switchTo({ last: "lock" });
      expect(yield* tab.accounts.list).toEqual([
        { identity: BOB, state: "active" },
        { identity: ALICE, state: "locked" },
      ]);
      yield* eventually(undecided(waiting), Option.isNone);

      // The one that waited is served too, and still stands to host once the other has gone.
      const { shown } = yield* watch(waiting);
      yield* tab.close;
      yield* eventually(waiting.accounts.list, (all) => all.length === 2);
      yield* write(waiting, "b1", BOB);
      yield* eventually(shown, has("b1"));

      yield* waiting.accounts.remove(ALICE);
      expect(yield* waiting.accounts.list).toEqual([{ identity: BOB, state: "active" }]);
    }).pipe(Effect.scoped)
  );

  it.live("an account left open sends what it held, beside the active one", () =>
    Effect.gen(function* () {
      const browser = yield* makeBrowser(host, { syncsOpen: true });
      const tab = yield* browser.open();
      const { shown } = yield* watch(tab);
      yield* write(tab, "a1", ALICE);
      yield* eventually(browser.server.pushed, Array.isReadonlyArrayNonEmpty);
      yield* eventually(shown, has("a1"));
      yield* browser.server.setOffline(true);
      yield* write(tab, "a2", ALICE);
      yield* browser.signIn(BOB);
      yield* tab.accounts.switchTo({ last: "keep" });
      yield* eventually(shown, Array.isReadonlyArrayEmpty);
      yield* browser.server.setOffline(false);

      yield* eventually(browser.server.pushed, (all) =>
        all.some(({ by, id }) => by === ALICE && id === "a2")
      );
      expect(yield* tab.accounts.list).toEqual([
        { identity: BOB, state: "active" },
        { identity: ALICE, state: "open", sync: "syncing" },
      ]);
      yield* tab.accounts.resume(ALICE);
      expect(yield* shown).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.live("a first sign-in keeps what was made signed out", () =>
    Effect.gen(function* () {
      const browser = yield* makeBrowser(host);
      yield* browser.server.setOffline(true);
      yield* browser.signIn(Identity.anonymous);
      const signedOut = yield* browser.open("lock");
      const { shown, everShown } = yield* watch(signedOut);
      yield* write(signedOut, "a1", ALICE);
      yield* eventually(shown, has("a1"));

      yield* browser.signIn(ALICE);
      const tab = yield* browser.open();
      const now = yield* watch(tab);
      yield* eventually(now.shown, has("a1"));
      yield* write(tab, "a2", ALICE);
      yield* eventually(now.shown, has("a2"));
      expect(yield* everShown).not.toContain("a2");
    }).pipe(Effect.scoped)
  );

  it.live("a sign-out locks the account, and a sign-in opens it with its unsent work", () =>
    Effect.gen(function* () {
      const browser = yield* makeBrowser(host);
      const tab = yield* browser.open();
      const { shown } = yield* watch(tab);
      yield* browser.server.setOffline(true);
      yield* write(tab, "a1", ALICE);
      yield* eventually(shown, has("a1"));

      yield* browser.signIn(Identity.anonymous);
      yield* tab.accounts.switchTo({ last: "lock" });
      yield* eventually(shown, Array.isReadonlyArrayEmpty);
      expect(yield* tab.accounts.list).toContainEqual({ identity: ALICE, state: "locked" });

      yield* browser.signIn(ALICE);
      yield* tab.accounts.switchTo({ last: "lock" });
      yield* eventually(shown, has("a1"));
    }).pipe(Effect.scoped)
  );
});

const METHODS = [Unlock.recoveryCode] as const;

describe.each(["tab", "worker"] as const)(
  "a sealed account across tabs, hosted by a %s",
  (host) => {
    it.live("a tab that is not the host sets a method up, and opens the account with it", () =>
      Effect.gen(function* () {
        const browser = yield* makeBrowser(host, { unlockWith: METHODS });
        const first = yield* browser.open();
        const tab = yield* browser.open();
        const { shown } = yield* watch(tab);
        yield* browser.server.setOffline(true);
        yield* write(tab, "a1", ALICE);
        yield* eventually(shown, has("a1"));
        const code = yield* Unlock.generateRecoveryCode;
        yield* tab.accounts.addMethod(Unlock.recoveryCode, code);
        expect(yield* first.accounts.methods).toEqual(["recovery-code"]);

        yield* browser.signIn(Identity.anonymous);
        yield* tab.accounts.switchTo({ last: "lock" });
        yield* browser.signIn(ALICE);
        yield* first.accounts.switchTo({ last: "lock" });
        yield* tab.accounts.switchTo({ last: "lock" });
        yield* sleepReal(60);
        expect(yield* shown).toEqual([]);

        const wrong = yield* Unlock.generateRecoveryCode;
        expect(yield* Effect.flip(tab.accounts.unlock(Unlock.recoveryCode, wrong))).toMatchObject({
          _tag: "TabAccountsError",
          reason: "Refused",
        });
        expect(yield* tab.accounts.unlock(Unlock.recoveryCode, code)).toEqual({
          released: 1,
          isPartly: false,
        });
        yield* eventually(shown, has("a1"));
        yield* tab.accounts.removeMethod("recovery-code");
        expect(yield* tab.accounts.methods).toEqual([]);
      }).pipe(Effect.scoped)
    );

    it.live("an account that cannot be locked is left as it was, until it is kept", () =>
      Effect.gen(function* () {
        const browser = yield* makeBrowser(host, { unlockWith: METHODS });
        const tab = yield* browser.open();
        const { shown } = yield* watch(tab);
        yield* browser.server.setOffline(true);
        yield* write(tab, "a1", ALICE);
        yield* eventually(shown, has("a1"));

        yield* browser.signIn(BOB);
        expect(yield* Effect.flip(tab.accounts.switchTo({ last: "lock" }))).toMatchObject({
          reason: "NoMethod",
        });
        expect(yield* undecided(tab)).toEqual(Option.some(ALICE));
        yield* tab.accounts.switchTo({ last: "keep" });
        expect(yield* undecided(tab)).toEqual(Option.none());

        yield* browser.signIn(ALICE);
        yield* tab.accounts.switchTo({ last: "keep" });
        yield* eventually(shown, has("a1"));
      }).pipe(Effect.scoped)
    );
  }
);

describe("a worker that starts after someone else signed in", () => {
  it.live("sends nothing of the last account's until a tab says what becomes of it", () =>
    Effect.gen(function* () {
      const browser = yield* makeBrowser("tab");
      yield* browser.server.setOffline(true);
      const alice = yield* browser.open();
      yield* write(alice, "a1", ALICE);
      yield* alice.close;
      yield* browser.server.setOffline(false);
      yield* browser.signIn(BOB);

      const { engine } = yield* browser.worker;
      expect(yield* engine.identity).toBe(ALICE);
      yield* sleepReal(60);
      expect(yield* browser.server.pushed).toEqual([]);
    }).pipe(Effect.scoped)
  );
});

describe("attachments in the tab that hosts", () => {
  it.live("a file not sent waits for its owner's account, with the write that names it", () =>
    Effect.gen(function* () {
      const Image = Attachment.make("images");
      const memory = yield* Attachment.memoryRemote;
      const isReachable = yield* Ref.make(false);
      const uploaded = yield* Ref.make<ReadonlyArray<string>>([]);
      const queue = yield* Attachment.makeQueue({
        types: [Image],
        remote: {
          ...memory,
          upload: (id, blob) =>
            Effect.filterOrFail(
              Ref.get(isReachable),
              (reachable) => reachable,
              () =>
                new Attachment.RemoteBlobError({
                  transient: true,
                  unreachable: true,
                  message: "offline",
                })
            ).pipe(
              Effect.andThen(memory.upload(id, blob)),
              Effect.andThen(Ref.update(uploaded, Array.append<string>(id)))
            ),
        },
      }).pipe(Effect.provideContext(yield* Layer.build(KeyValueStore.layerMemory)));
      const browser = yield* makeBrowser("tab", {
        attachments: { queue, interval: "10 millis" },
      });
      const tab = yield* browser.open();
      yield* watch(tab);
      const id = yield* queue.put(Image, {
        bytes: new Uint8Array([1]),
        mediaType: "image/png",
      });
      yield* write(tab, id, ALICE);

      yield* browser.signIn(BOB);
      yield* tab.accounts.switchTo({ last: "keep" });
      yield* Ref.set(isReachable, true);
      yield* write(tab, "b1", BOB);
      yield* eventually(browser.server.pushed, Array.isReadonlyArrayNonEmpty);
      yield* sleepReal(60);
      expect(yield* Ref.get(uploaded)).toEqual([]);

      yield* browser.signIn(ALICE);
      yield* tab.accounts.switchTo({ last: "keep" });
      yield* eventually(browser.server.pushed, (all) => all.length === 2);
      expect(yield* Ref.get(uploaded)).toEqual([id]);
      expect(yield* browser.server.pushed).toEqual([
        { by: BOB, id: "b1" },
        { by: ALICE, id },
      ]);
    }).pipe(Effect.scoped)
  );
});
