/**
 * Sign-out resets the durable replica (over the identity
 * boundary). The pending-journal ordering decided here: **quarantine** — on a
 * sign-out or an account switch the superseded user's unpushed writes are
 * neither flushed (they would go out under whatever credentials the transport
 * now carries) nor discarded (they are the user's data); they are parked under
 * that user's fingerprint and become pushable again only if they sign back in.
 */
import { assert, describe, expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import { KeyValueStore } from "effect/persistence";
import * as TestClock from "effect/testing/TestClock";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
  StoreError,
  SyncRejectedError,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  ClientView,
  Cvr,
  InvalidationBus,
  Subset,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import { createAuthClient } from "@thomasfosterau/effect-auth/client";
import { makeSessionAtoms } from "@thomasfosterau/effect-auth/client/atoms";
import { makeCookieJarFetch, makeServerFixture } from "@thomasfosterau/effect-auth/client/testing";
import { SignOut } from "@thomasfosterau/legation-auth/client";
import { Protocol } from "@thomasfosterau/legation/internal";

const Note = Node.make("notes", { attributes: { body: Schema.String } });
const nodes = Node.registry([Note]);
const NoteArgs = Schema.Struct({ id: Schema.String, body: Schema.String });
const noteSet = Mutation.make("note/set", NoteArgs);
const mutations = Mutation.registry([
  { mutator: noteSet, local: (args, writer) => writer.put("notes", args.id, args) },
]);

const alice = { user: { id: "user-alice" } };
const bob = { user: { id: "user-bob" } };

/** A sync server and an in-memory transport that records every push it carries. */
const recordingTransport = Effect.fn("recordingTransport")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(noteSet, (args, writer) =>
        writer.put("notes", Protocol.RowId.make(args.id), args)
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
  const inner = yield* Transport.makeInMemory(handler, Protocol.ClientGroupId.make("group-shared"));
  const pushes = yield* Ref.make<ReadonlyArray<Protocol.PushRequest>>([]);
  const pulls = yield* Ref.make<ReadonlyArray<Protocol.PullRequest>>([]);

  const transport: Transport.ClientTransport = {
    ...inner,
    pull: (request) =>
      Ref.update(pulls, (seen) => [...seen, request]).pipe(Effect.andThen(inner.pull(request))),
    push: (request) =>
      Ref.update(pushes, (seen) => [...seen, request]).pipe(Effect.andThen(inner.push(request))),
  };
  return { transport, pushes, pulls };
});

/** A Client over a durable store stamped with `identity`, and the engine under it. */
const clientOver = (transport: Transport.ClientTransport, identity: Identity.Fingerprint) =>
  Effect.gen(function* () {
    const store = yield* ClientStore.makeKeyValue({ identity });
    const engine = yield* ClientEngine.make({
      clientId: "client-shared",
      clientGroupId: Protocol.ClientGroupId.make("group-shared"),
      mutators: mutations,
    }).pipe(
      Effect.provideService(ClientStore.ClientStore, store),
      Effect.provideService(Transport.ClientTransport, transport)
    );

    const client = Client.fromView(nodes, ClientView.fromEngine(engine));
    return { client, engine, store };
  });

/** {@link clientOver} a transport that records what it sends. */
const clientFor = (identity: Identity.Fingerprint) =>
  Effect.gen(function* () {
    const { transport, pushes, pulls } = yield* recordingTransport();

    return { ...(yield* clientOver(transport, identity)), pushes, pulls };
  });

const testLayer = Layer.mergeAll(KeyValueStore.layerMemory, Digest.layerWebCrypto);

describe("SignOut.fingerprintOf", () => {
  layer(testLayer)((scoped) => {
    scoped.effect("is a stable hash of the user, never the id itself", () =>
      Effect.gen(function* () {
        const fingerprintOfText = yield* SignOut.fingerprintOf("user-alice");
        expect(fingerprintOfText).toBe(yield* SignOut.fingerprintOf("user-alice"));
        expect(fingerprintOfText).not.toBe(yield* SignOut.fingerprintOf("user-bob"));
        expect(fingerprintOfText).toMatch(/^legation-auth:sha256:[0-9a-f]{64}$/);
        expect(fingerprintOfText).not.toContain("alice");
        expect(fingerprintOfText.startsWith("@legation/")).toBe(false);
      })
    );
  });
});

describe("SignOut.onSessionChange", () => {
  layer(testLayer)((scoped) => {
    scoped.effect("sign-out resets the replica and quarantines the pending journal", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
          const { client, engine, store, pushes } = yield* clientFor(aliceFp);
          yield* engine.subscribe(Subset.make({ collection: "notes" }));
          yield* engine.mutate("note/set", { id: "n1", body: "synced" });
          yield* engine.push;
          yield* engine.pull;
          // An unpushed write: the pending journal at sign-out.
          yield* engine.mutate("note/set", { id: "n2", body: "draft" });
          expect(yield* store.listRows("notes")).toHaveLength(1);
          expect(yield* store.pendingMutations).toHaveLength(1);
          const pushedBefore = (yield* Ref.get(pushes)).length;

          const onChange = SignOut.onSessionChange(client);
          const outcome = yield* onChange(Option.some(alice), Option.none());

          expect(outcome.transition).toBe("Reset");
          expect(outcome.quarantinedUnder).toBe(aliceFp);
          expect(outcome.quarantined).toBe(1);
          expect(yield* client.identity).toBe(Identity.anonymous);
          // The durable replica holds nothing of Alice's.
          expect(yield* store.listRows("notes")).toEqual([]);
          expect(yield* store.getCookie).toBeUndefined();
          // Not flushed: the reset pushed nothing.
          expect((yield* Ref.get(pushes)).length).toBe(pushedBefore);
          // Not discarded: quarantined under Alice's fingerprint, out of push's reach.
          expect(yield* store.pendingMutations).toEqual([]);
          expect(yield* client.quarantines).toEqual([aliceFp]);
          expect(yield* client.quarantinedMutations(aliceFp)).toHaveLength(1);
          yield* engine.push;
          expect(
            (yield* Ref.get(pushes)).flatMap((push) => push.mutations).map((match) => match.args)
          ).not.toContainEqual({
            id: "n2",
            body: "draft",
          });
        })
      )
    );
  });

  layer(testLayer)((scoped) => {
    scoped.effect("an account switch resets too, and never hands A's journal to B", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
          const { client, engine, store } = yield* clientFor(aliceFp);
          yield* engine.mutate("note/set", { id: "n3", body: "alice's draft" });
          const outcome = yield* SignOut.onSessionChange(client)(
            Option.some(alice),
            Option.some(bob)
          );
          expect(outcome.transition).toBe("Reset");
          expect(yield* client.identity).toBe(yield* SignOut.fingerprintOf(bob.user.id));
          expect(yield* store.pendingMutations).toEqual([]);
          expect(yield* client.quarantinedMutations(aliceFp)).toHaveLength(1);
        })
      )
    );
  });

  layer(testLayer)((scoped) => {
    scoped.effect("signing back in releases the user's own quarantine", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
          const { client, engine, store } = yield* clientFor(aliceFp);
          yield* engine.mutate("note/set", { id: "n4", body: "alice's draft" });
          const onChange = SignOut.onSessionChange(client);
          yield* onChange(Option.some(alice), Option.none());
          const back = yield* onChange(Option.none(), Option.some(alice));
          expect(back.transition).toBe("Upgrade");
          expect(back.released).toBe(1);
          expect(yield* store.pendingMutations).toHaveLength(1);
          expect(yield* client.quarantines).toEqual([]);
        })
      )
    );
  });

  layer(testLayer)((scoped) => {
    scoped.effect("the same user is unchanged, and the stamp, not `previous`, decides", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
          const { client, store, engine } = yield* clientFor(aliceFp);
          yield* engine.mutate("note/set", { id: "n5", body: "kept" });
          const onChange = SignOut.onSessionChange(client);
          expect((yield* onChange(Option.some(alice), Option.some(alice))).transition).toBe(
            "Unchanged"
          );
          expect(yield* store.pendingMutations).toHaveLength(1);
          // A listener told the wrong `previous` (a missed notification) still resets.
          const missed = yield* onChange(Option.some(bob), Option.some(bob));
          expect(missed.transition).toBe("Reset");
          expect(yield* client.identity).toBe(yield* SignOut.fingerprintOf(bob.user.id));
        })
      )
    );
  });

  layer(testLayer)((scoped) => {
    scoped.effect("takes the app's own fingerprint when it is given one", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { client } = yield* clientFor(Identity.anonymous);
          const onChange = SignOut.onSessionChange(client, {
            fingerprint: (subject) => Effect.succeed(`app:${subject.user.id.length}`),
          });
          expect((yield* onChange(Option.none(), Option.some(alice))).transition).toBe("Upgrade");
          expect(yield* client.identity).toBe("app:10");
        })
      )
    );
  });
});

describe("a Client over several accounts", () => {
  layer(testLayer)((scoped) => {
    scoped.effect("is locked by a sign-out, and needs a choice at an account switch", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
          const bobFp = yield* SignOut.fingerprintOf(bob.user.id);
          const accounts = yield* Accounts.open({ identity: aliceFp, unlockWith: "none" });
          const { client } = yield* Client.make({ nodes, mutations, accounts });
          const stateOf = (identity: Identity.Fingerprint) =>
            Effect.map(
              accounts.list,
              (all) => all.find((account) => account.identity === identity)?.state
            );

          const undecided = SignOut.onSessionChange(client)(Option.some(alice), Option.some(bob));
          expect(yield* Effect.flip(undecided)).toMatchObject({ _tag: "StoreError" });
          expect(yield* stateOf(aliceFp)).toBe("active");

          const onChange = SignOut.onSessionChange(client, { last: "keep" });
          yield* onChange(Option.some(alice), Option.some(bob));
          expect(yield* stateOf(aliceFp)).toBe("open");
          yield* onChange(Option.some(bob), Option.none());
          expect(yield* stateOf(bobFp)).toBe("locked");
        })
      )
    );
  });
});

layer(testLayer)("SignOut.fingerprintOfSession", (it) => {
  it.effect("is anonymous when signed out, and the user's fingerprint when signed in", () =>
    Effect.gen(function* () {
      expect(yield* SignOut.fingerprintOfSession(Option.none())).toBe(Identity.anonymous);
      expect(yield* SignOut.fingerprintOfSession(Option.some(alice))).toBe(
        yield* SignOut.fingerprintOf(alice.user.id)
      );
      expect(
        yield* SignOut.fingerprintOfSession(Option.some(alice), {
          fingerprint: (subject) => Effect.succeed(`app:${subject.user.id}`),
        })
      ).toBe("app:user-alice");
    })
  );
});

/** An effect-auth client over its in-memory server fixture, through a cookie-jar `fetch`. */
const authClient = () =>
  createAuthClient({
    baseUrl: "http://localhost",
    fetch: makeCookieJarFetch(makeServerFixture().handler),
  });

/** A store held in one state, counting its subscribers. */
const heldStore = (state: ReturnType<SignOut.SessionStore["get"]>) => {
  let subscribers = 0;
  const store: SignOut.SessionStore = {
    get: () => state,
    subscribe: () => {
      subscribers += 1;
      return () => {
        subscribers -= 1;
      };
    },
  };
  return { store, subscribers: () => subscribers };
};

/** A promise of the auth client's rejected. */
class CallRejected extends Schema.TaggedError<CallRejected, { readonly brand: unique symbol }>()(
  "CallRejected",
  { cause: Schema.optional(Schema.Defect()) }
) {}

/** Run a promise of the auth client's; a rejection is a defect of the test. */
const run = <A>(call: () => Promise<A>) =>
  Effect.orDie(Effect.tryPromise({ try: call, catch: (cause) => new CallRejected({ cause }) }));

/** The fingerprint `follow` stamps without a Digest in context: WebCrypto's. */
const webCryptoFingerprint = (userId: string) =>
  Effect.scoped(
    Effect.flatMap(Layer.build(Digest.layerWebCrypto), (context) =>
      Effect.provideContext(SignOut.fingerprintOf(userId), context)
    )
  );

/** The change `settled` reports, or a failed assertion when none was adopted. */
const adopted = (settled: Option.Option<SignOut.SessionChange>): SignOut.SessionChange =>
  Option.getOrElse(settled, () => assert.fail("no session change was adopted"));

layer(KeyValueStore.layerMemory)("SignOut.follow (no Digest in context)", (it) => {
  it.effect("a store change resets the client: sign-in, sign-out, the next user", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine, store } = yield* clientFor(Identity.anonymous);
        const auth = authClient();
        const registry = AtomRegistry.make();
        const atoms = makeSessionAtoms(auth);
        // No Digest in context: follow hashes with WebCrypto's.
        const following = yield* SignOut.follow(
          client,
          SignOut.sessionStoreOf(registry, atoms.state)
        );

        const signedUp = yield* run(() =>
          auth.signUp({ email: "alice@example.com", password: "correct horse battery" })
        );
        const aliceId = signedUp.user?.id ?? "";
        expect(aliceId).not.toBe("");
        expect(adopted(yield* following.settled).transition).toBe("Upgrade");
        const aliceFp = yield* webCryptoFingerprint(aliceId);
        expect(yield* client.identity).toBe(aliceFp);

        yield* engine.subscribe(Subset.make({ collection: "notes" }));
        yield* engine.mutate("note/set", { id: "n6", body: "alice's draft" });

        yield* run(() => auth.signOut());
        const signedOut = yield* following.signOut;
        expect(signedOut.transition).toBe("Reset");
        expect(signedOut.quarantinedUnder).toBe(aliceFp);
        expect(signedOut.quarantined).toBe(1);
        expect(yield* client.identity).toBe(Identity.anonymous);
        expect(yield* store.pendingMutations).toEqual([]);
        expect(yield* store.listRows("notes")).toEqual([]);

        const next = yield* run(() =>
          auth.signUp({ email: "bob@example.com", password: "correct horse battery" })
        );
        expect(adopted(yield* following.settled).transition).toBe("Upgrade");
        expect(yield* client.identity).toBe(yield* webCryptoFingerprint(next.user?.id ?? ""));
        // Bob's replica never sees Alice's journal.
        expect(yield* store.pendingMutations).toEqual([]);
        expect(yield* client.quarantinedMutations(aliceFp)).toHaveLength(1);
      })
    )
  );
});

/** Digests at once, so a test clock's steps never race WebCrypto. */
const immediateDigest = Digest.Digest.of({
  digest: (_algorithm, data) => Effect.succeed(data),
  digestHex: (_algorithm, data) => Effect.succeed(new TextDecoder().decode(data)),
});

/** A session store whose state a test moves. */
const movingStore = (initial: ReturnType<SignOut.SessionStore["get"]>) => {
  let state = initial;
  const listeners: Array<() => void> = [];
  const store: SignOut.SessionStore = {
    get: () => state,
    subscribe: (listener) => {
      listeners.push(listener);
      return () => undefined;
    },
  };
  const move = (next: typeof initial) =>
    Effect.sync(() => {
      state = next;
      listeners.forEach((listener) => listener());
    });
  return { store, move };
};

/** Give a `BroadcastChannel` message, which comes in real time, a chance to arrive. */
const messageTurn = Effect.callback<void>((resume) => {
  const timer = setTimeout(() => resume(Effect.void), 5);
  return Effect.sync(() => clearTimeout(timer));
});

/** Let other fibres run until `isDone`, for a bounded number of turns. */
const turnsUntil = <E>(isDone: Effect.Effect<boolean, E>) =>
  Effect.repeat(Effect.andThen(messageTurn, isDone), { until: (done) => done, times: 200 });

/** A settled store with no session in it. */
const NOBODY = { data: Option.none<SignOut.SessionSubject>(), isPending: false };
const signedIn = (user: SignOut.SessionSubject) => ({ data: Option.some(user), isPending: false });

/** What {@link SignOut.Following.sessionEnded} says now. */
const isEnded = (following: SignOut.Following) =>
  Effect.map(Stream.runHead(following.sessionEnded), Option.contains(true));

/** A `Client.reset` that fails as many times as `failures` says, then works. */
const failingFirst =
  (failures: Ref.Ref<number>, reset: Client.Client["reset"]): Client.Client["reset"] =>
  (identity, options) =>
    Effect.flatMap(
      Ref.getAndUpdate(failures, (left) => left - 1),
      (left) =>
        left > 0 ? Effect.fail(new StoreError({ message: "disk full" })) : reset(identity, options)
    );

layer(testLayer)("SignOut.follow", (it) => {
  it.effect("a pending store is not a sign-out", () =>
    Effect.gen(function* () {
      const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
      const held = heldStore({ data: Option.none(), isPending: true });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { client } = yield* clientFor(aliceFp);
          const following = yield* SignOut.follow(client, held.store);
          expect(held.subscribers()).toBe(1);
          expect(yield* following.settled).toEqual(Option.none());
          expect(yield* client.identity).toBe(aliceFp);
        })
      );
      // Closing the scope unsubscribes.
      expect(held.subscribers()).toBe(0);
    })
  );

  it.effect("adopts the store's settled state when it starts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* clientFor(yield* SignOut.fingerprintOf(alice.user.id));
        const held = heldStore({ data: Option.some(bob), isPending: false });
        const following = yield* SignOut.follow(client, held.store);
        expect(adopted(yield* following.settled).transition).toBe("Reset");
        expect(yield* client.identity).toBe(yield* SignOut.fingerprintOf(bob.user.id));
      })
    )
  );

  it.effect("a signed-out device with no session just goes on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine, pushes } = yield* clientFor(Identity.anonymous);
        const following = yield* SignOut.follow(client, movingStore(NOBODY).store);
        expect(adopted(yield* following.settled).transition).toBe("Unchanged");
        expect(yield* isEnded(following)).toBe(false);
        yield* engine.mutate("note/set", { id: "n1", body: "signed out" });
        yield* engine.push;
        expect(yield* Ref.get(pushes)).toHaveLength(1);
      })
    )
  );

  it.effect("a session that ends keeps the replica and sends nothing until its user is back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
        const { client, engine, store, pushes, pulls } = yield* clientFor(aliceFp);
        const session = movingStore(signedIn(alice));
        const following = yield* SignOut.follow(client, session.store);
        yield* following.settled;
        yield* engine.subscribe(Subset.make({ collection: "notes" }));
        yield* engine.mutate("note/set", { id: "n1", body: "synced" });
        yield* engine.push;
        yield* engine.pull;
        const cookie = yield* store.getCookie;
        expect(cookie).toBeDefined();

        yield* session.move(NOBODY);
        expect(yield* following.settled).toEqual(Option.none());
        expect(yield* isEnded(following)).toBe(true);
        expect(yield* client.identity).toBe(aliceFp);
        yield* engine.mutate("note/set", { id: "n2", body: "written after" });
        expect(yield* client.query({ collection: "notes" })).toHaveLength(2);
        const requests = yield* Effect.forkChild(Effect.andThen(engine.push, engine.pull));
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        expect(yield* Ref.get(pushes)).toHaveLength(1);
        expect(yield* Ref.get(pulls)).toHaveLength(1);

        yield* session.move(signedIn(alice));
        expect(adopted(yield* following.settled).transition).toBe("Unchanged");
        expect(yield* isEnded(following)).toBe(false);
        yield* Fiber.join(requests);
        expect(yield* Ref.get(pushes)).toHaveLength(2);
        // From where she stopped, not from the start.
        expect((yield* Ref.get(pulls)).map((pull) => pull.cookie)).toEqual([undefined, cookie]);
      })
    ).pipe(Effect.provideService(Digest.Digest, immediateDigest))
  );

  it.effect("what was refused as the session ended goes out once its user is back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { transport, pushes, pulls } = yield* recordingTransport();
        const isOver = yield* Ref.make(false);
        const refused = yield* Ref.make(0);
        const check = Ref.update(refused, (count) => count + 1).pipe(
          Effect.andThen(
            new SyncRejectedError({ reason: "Unauthorized", message: "session over" })
          ),
          Effect.when(Ref.get(isOver))
        );
        const { client, engine, store } = yield* clientOver(
          {
            ...transport,
            push: (request) => Effect.andThen(check, transport.push(request)),
            pull: (request) => Effect.andThen(check, transport.pull(request)),
          },
          yield* SignOut.fingerprintOf(alice.user.id)
        ).pipe(
          // Its own, as the ids in another test's journal would leave a gap on this server.
          Effect.provideContext(yield* Layer.build(Layer.fresh(KeyValueStore.layerMemory)))
        );
        const session = movingStore(signedIn(alice));
        const following = yield* SignOut.follow(client, session.store);
        yield* following.settled;
        yield* engine.subscribe(Subset.make({ collection: "notes" }));
        yield* engine.runSync;
        yield* turnsUntil(Effect.map(Ref.get(pulls), (all) => all.length === 1));

        // The server knows before the store does.
        yield* Ref.set(isOver, true);
        yield* engine.mutate("note/set", { id: "n1", body: "draft" });
        yield* turnsUntil(Effect.map(Ref.get(refused), (count) => count === 1));
        yield* session.move(NOBODY);
        yield* following.settled;
        expect(yield* store.pendingCount).toBe(1);

        yield* Ref.set(isOver, false);
        yield* session.move(signedIn(alice));
        yield* following.settled;
        yield* turnsUntil(Effect.map(store.pendingCount, (count) => count === 0));
        expect(yield* store.pendingCount).toBe(0);
        expect(yield* Ref.get(pushes)).toHaveLength(1);
        expect(yield* Ref.get(refused)).toBe(1);
      })
    ).pipe(Effect.provideService(Digest.Digest, immediateDigest))
  );

  it.effect("another user's sign-in after a session ended resets", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
        const { client, engine } = yield* clientFor(aliceFp);
        const session = movingStore(NOBODY);
        const following = yield* SignOut.follow(client, session.store);
        yield* following.settled;
        yield* engine.mutate("note/set", { id: "n1", body: "alice's draft" });
        yield* session.move(signedIn(bob));
        expect(adopted(yield* following.settled)).toMatchObject({
          transition: "Reset",
          quarantinedUnder: aliceFp,
          quarantined: 1,
        });
        expect(yield* isEnded(following)).toBe(false);
      })
    )
  );

  it.effect("a sign-out sends nothing while the store still shows the session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine, pulls } = yield* clientFor(
          yield* SignOut.fingerprintOf(alice.user.id)
        );
        const session = movingStore(signedIn(alice));
        const following = yield* SignOut.follow(client, session.store);
        yield* following.settled;
        expect((yield* following.signOut).transition).toBe("Reset");
        expect(yield* client.identity).toBe(Identity.anonymous);
        // Her cookie would fill the signed-out replica with her rows.
        const pull = yield* Effect.forkChild(engine.pull);
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        expect(yield* Ref.get(pulls)).toEqual([]);
        yield* session.move(NOBODY);
        yield* Fiber.join(pull);
        expect(yield* Ref.get(pulls)).toHaveLength(1);
      })
    ).pipe(Effect.provideService(Digest.Digest, immediateDigest))
  );

  it.effect("a sign-out that fails is still one once the store shows no session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* clientFor(yield* SignOut.fingerprintOf(alice.user.id));
        const failures = yield* Ref.make(1);
        const session = movingStore(signedIn(alice));
        const following = yield* SignOut.follow(
          { ...client, reset: failingFirst(failures, client.reset) },
          session.store
        );
        yield* Effect.exit(following.settled);
        yield* Ref.set(failures, 1);
        expect((yield* Effect.flip(following.signOut))._tag).toBe("StoreError");
        yield* session.move(NOBODY);
        expect(adopted(yield* following.settled).transition).toBe("Reset");
        expect(yield* isEnded(following)).toBe(false);
        expect(yield* client.identity).toBe(Identity.anonymous);
      })
    ).pipe(Effect.provideService(Digest.Digest, immediateDigest))
  );

  it.effect("a sign-out in one tab locks the account in the tabs that have it active", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const aliceFp = yield* SignOut.fingerprintOf(alice.user.id);
        const tab = Effect.fnUntraced(function* (user: SignOut.SessionSubject) {
          const accounts = yield* Accounts.open({
            identity: yield* SignOut.fingerprintOf(user.user.id),
            unlockWith: "none",
          }).pipe(
            Effect.provideContext(yield* Layer.build(Layer.fresh(KeyValueStore.layerMemory)))
          );
          const { client } = yield* Client.make({ nodes, mutations, accounts });
          const session = movingStore(signedIn(user));
          const following = yield* SignOut.follow(client, session.store, {
            signOutChannel: "sign-out-test",
          });
          yield* following.settled;

          return { accounts, client, following, session };
        });
        const here = yield* tab(alice);
        const there = yield* tab(alice);
        const bobs = yield* tab(bob);

        yield* here.following.signOut;
        // The other tab's store may show no session before it hears, or after.
        yield* there.session.move(NOBODY);
        yield* Effect.repeat(Effect.andThen(messageTurn, there.client.identity), {
          while: (identity) => identity === aliceFp,
          times: 200,
        });
        expect(yield* there.client.identity).toBe(Identity.anonymous);
        expect(yield* there.accounts.list).toContainEqual({ identity: aliceFp, state: "locked" });
        expect(yield* bobs.client.identity).toBe(yield* SignOut.fingerprintOf(bob.user.id));
      })
    )
  );

  it.effect("nothing is sent once the tries to adopt a session run out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine, pushes } = yield* clientFor(
          yield* SignOut.fingerprintOf(alice.user.id)
        );
        yield* engine.mutate("note/set", { id: "n1", body: "alice's draft" });
        const refused: typeof client = {
          ...client,
          reset: () => Effect.fail(new StoreError({ message: "say what becomes of alice" })),
        };
        yield* SignOut.follow(refused, movingStore(signedIn(bob)).store);
        yield* Effect.forkChild(engine.push);
        yield* TestClock.adjust("10 minutes");
        expect(yield* Ref.get(pushes)).toEqual([]);
      })
    ).pipe(Effect.provideService(Digest.Digest, immediateDigest))
  );

  it.effect("nothing is sent until the session is settled and adopted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, engine, pushes } = yield* clientFor(
          yield* SignOut.fingerprintOf(alice.user.id)
        );
        yield* engine.mutate("note/set", { id: "n1", body: "alice's draft" });
        const session = movingStore({ data: Option.none(), isPending: true });
        const following = yield* SignOut.follow(client, session.store);
        const push = yield* Effect.forkChild(engine.push);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        expect(yield* Ref.get(pushes)).toEqual([]);

        yield* session.move({ data: Option.some(bob), isPending: false });
        expect(adopted(yield* following.settled).transition).toBe("Reset");
        yield* Fiber.join(push);
        // Her draft was set aside, so nothing of hers went out with his credentials.
        expect(yield* Ref.get(pushes)).toEqual([]);
        yield* engine.mutate("note/set", { id: "n2", body: "bob's" });
        yield* engine.push;
        expect(yield* Ref.get(pushes)).toHaveLength(1);
      })
    ).pipe(Effect.provideService(Digest.Digest, immediateDigest))
  );

  it.effect("an adoption that fails is tried again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client } = yield* clientFor(yield* SignOut.fingerprintOf(alice.user.id));
        const failures = yield* Ref.make(2);
        const flaky: typeof client = {
          ...client,
          reset: failingFirst(failures, client.reset),
        };
        const session = movingStore({ data: Option.some(bob), isPending: false });
        const following = yield* SignOut.follow(flaky, session.store);
        expect((yield* Effect.flip(following.settled))._tag).toBe("StoreError");
        yield* TestClock.adjust("3 seconds");
        expect(yield* client.identity).toBe(yield* SignOut.fingerprintOf(bob.user.id));
      })
    ).pipe(Effect.provideService(Digest.Digest, immediateDigest))
  );
});
