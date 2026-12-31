/**
 * BackgroundSync: a journal written offline flushes after its tab has
 * closed, through the ordinary push path.
 *
 * Every test drives the worker side with a fake `self` — an object with
 * `addEventListener` and a `registration` — and no network: the transport is
 * the in-memory one over a real `SyncServer` and `MemoryBackend`, so the
 * ledger's exactly-once and permanent-rejection semantics are the real ones.
 * The transport starts `disconnected`, so the sync loop's own reconnect push
 * never fires and only a `sync` event can move the journal.
 *
 * Behavioural spec: a hand-rolled HTTP-replay outbox (its `sync` handler
 * answers one tag; its page-side registration is best-effort). Two of its
 * behaviours are deliberately *not* matched: a refused write is surfaced as
 * `rejected` rather than discarded, and a transport failure rejects the
 * event so the browser reschedules it rather than resolving it silently.
 *
 * Registration is gated: only a mutation journaled offline, or a
 * terminally failed push, registers the tag. The coalescing test uses a
 * `SyncManager` that fires `sync` the moment a tag is registered — what
 * Chromium does online — to show online writes still coalesce.
 */
import {
  Attachment,
  Authorization,
  Backend,
  ClientStore,
  Identity,
  MemoryBackend,
  MutationRejected,
  Mutation,
  StoreError,
  Transport,
  TransportError,
  VersionNotSupportedError,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  InvalidationBus,
  Paced,
  Subset,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import { Protocol } from "@thomasfosterau/legation/internal";
import { describe, describeWrapped, expect, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { awaitPromise } from "./await-promise.js";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { KeyValueStore } from "effect/persistence";
import * as BackgroundSync from "../BackgroundSync.js";
import * as ServiceWorkerHost from "../ServiceWorkerHost.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeTitled = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }));

const mutators = Mutation.registry([
  {
    mutator: Mutation.make("todo/set", Schema.Unknown),
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
  {
    mutator: Mutation.make("todo/refused", Schema.Unknown),
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
]);

const backendHandlers = {
  "todo/set": (args, writer) =>
    Effect.asVoid(writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args)),
  // A write the backend can never accept: the permanent-rejection path.
  "todo/refused": () => Effect.fail(new MutationRejected({ reason: "not allowed" })),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const allTodos = Subset.make({ collection: "todos" });

const ALICE: Identity.Fingerprint = "sha256:alice-subject-hash";
const BOB: Identity.Fingerprint = "sha256:bob-subject-hash";

// ─── The fake worker scope ───────────────────────────────────────────────────

interface Dispatched {
  /** Every promise the listener handed to `waitUntil`. */
  readonly held: Array<Promise<unknown>>;
}

/**
 * A stand-in for `self`: `sync` listener slots and a registration whose
 * `SyncManager` records every tag registered. With `firesOnRegister` it also
 * dispatches that tag's `sync` event straight away, as Chromium does online,
 * and keeps what the listeners held in `fired`.
 */
const fakeScope = (options: { readonly firesOnRegister?: boolean } = {}) => {
  const listeners: Array<(event: BackgroundSync.SyncEvent) => void> = [];
  const tags: Array<string> = [];
  const fired: Array<Promise<unknown>> = [];
  /** Fire a `sync` event for `tag`, as the browser would on a wake. */
  const dispatch = (tag: string, lastChance = false): Dispatched => {
    const held: Array<Promise<unknown>> = [];
    const event: BackgroundSync.SyncEvent = {
      tag,
      lastChance,
      waitUntil: (promise) => {
        // The browser consumes a held promise; so does this fake, so a
        // rejection nobody has awaited yet is not an unhandled one.
        promise.catch(() => undefined);
        held.push(promise);
      },
    };
    Array.forEach(listeners, (listener) => {
      listener(event);
    });
    return { held };
  };
  const sync: BackgroundSync.SyncManager = {
    register: (tag) => {
      tags.push(tag);
      if (options.firesOnRegister === true) fired.push(...dispatch(tag).held);
      return Promise.resolve();
    },
  };
  const scope: BackgroundSync.SyncScope = {
    addEventListener: (_type, listener) => {
      listeners.push(listener);
    },
    registration: { sync },
  };
  return { scope, dispatch, tags, fired };
};

/** `listen` over a fake scope, with the identity check off unless given. */
const listenOn = (
  self: ReturnType<typeof fakeScope>,
  options: Omit<BackgroundSync.ListenOptions, "scope" | "identity"> & {
    readonly identity?: BackgroundSync.IdentitySource;
  } = {}
) =>
  BackgroundSync.listen({
    identity: BackgroundSync.identityUnchecked,
    ...options,
    scope: self.scope,
  });

/** Await a held `waitUntil` promise, as its outcome or its rejection. */
const settle = (promise?: Promise<unknown>) =>
  awaitPromise(() =>
    (promise ?? Promise.reject(new TestFailure({ message: "nothing was held" }))).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    )
  );

// ─── The engine under test ───────────────────────────────────────────────────

const makeServer = Effect.fn("makeServer")(function* () {
  const backend = yield* MemoryBackend.make(backendHandlers);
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

type Failure = "none" | "transport" | "version";

/**
 * An engine over `store` and an in-memory transport that records every push
 * and can be made to fail one (`failure`). The transport reports
 * `disconnected`, so no push happens unless something asks for one.
 */
const makeEngine = (
  store: ClientStore.ClientStore,
  options: Partial<
    Pick<ClientEngine.ClientEngineOptions, "syncLoop" | "retry" | "unpulledLimit" | "pushGate">
  > = {}
) =>
  Effect.gen(function* () {
    const handler = yield* makeServer();
    const inner = yield* Transport.makeInMemory(handler, Protocol.ClientGroupId.make("group-bg"));
    yield* inner.setStatus("disconnected");
    const pushes = yield* Ref.make<ReadonlyArray<Protocol.PushRequest>>([]);
    const failure = yield* Ref.make<Failure>("none");
    const pullsDown = yield* Ref.make(false);
    const transport: Transport.ClientTransport = {
      ...inner,
      pull: (request) =>
        Ref.get(pullsDown).pipe(
          Effect.flatMap((down) =>
            down ? Effect.fail(new TransportError({ message: "pull down" })) : inner.pull(request)
          )
        ),
      push: (request) =>
        Ref.get(failure).pipe(
          Effect.flatMap((mode) =>
            mode === "transport"
              ? Effect.fail(new TransportError({ message: "offline" }))
              : mode === "version"
                ? Effect.fail(new VersionNotSupportedError({ message: "update needed" }))
                : Ref.update(pushes, (seen) => [...seen, request]).pipe(
                    Effect.andThen(inner.push(request))
                  )
          )
        ),
    };
    const engine = yield* ClientEngine.make({
      clientId: "client-bg",
      clientGroupId: Protocol.ClientGroupId.make("group-bg"),
      mutators,
      ...options,
    }).pipe(
      Effect.provideService(ClientStore.ClientStore, store),
      Effect.provideService(Transport.ClientTransport, transport)
    );
    yield* engine.subscribe(allTodos);

    return { engine, store, pushes, failure, pullsDown };
  });

/** Every log line at `Warn` or above one test logged, with the minimum level lowered to `All`. */
class Logs extends Context.Service<Logs, { readonly loud: Array<string> }>()(
  "test/BackgroundSync/Logs"
) {
  static readonly layer = Layer.unwrap(
    Effect.sync(() => {
      const loud: Array<string> = [];
      const logger = Logger.make((options) => {
        if (LogLevel.isGreaterThanOrEqualTo(options.logLevel, "Warn")) {
          loud.push(`${options.logLevel}: ${String(options.message)}`);
        }
      });
      return Layer.mergeAll(
        Layer.succeed(Logs)({ loud }),
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel)("All")
      );
    })
  );
}

const phases = (engine: ClientEngine.ClientEngine) =>
  Stream.runHead(engine.mutationStates).pipe(
    Effect.map((head) =>
      Option.match(head, {
        onNone: () => [],
        onSome: (map) =>
          [...HashMap.values(map)]
            .map(({ mutator, phase, reason }) =>
              reason === undefined ? { mutator, phase } : { mutator, phase, reason }
            )
            .toSorted((left, right) => left.mutator.localeCompare(right.mutator)),
      })
    )
  );

const titles = (rows: ReadonlyArray<{ readonly value: unknown }>) =>
  rows.map((row) => decodeTitled(row.value).title).toSorted();

/** Poll `check` until it holds (real time), or fail the test after ~2s. */
const eventually = <A, E>(read: Effect.Effect<A, E>, check: (value: A) => boolean) => {
  const attempt = (count: number): Effect.Effect<A, E> =>
    count === 100
      ? Effect.die(new TestFailure({ message: "condition never held" }))
      : Effect.filterOrElse(read, check, () =>
          Effect.andThen(Effect.sleep("20 millis"), attempt(count + 1))
        );
  return attempt(0);
};

const uniqueChannel = () => `legation-bg-${crypto.randomUUID()}`;

// ─── Tests ───────────────────────────────────────────────────────────────────

describeWrapped("BackgroundSync", (it) => {
  it.live(
    "journal → sync event → push → acknowledgement → overlay drop, composed into ServiceWorkerHost",
    () =>
      Effect.gen(function* () {
        const self = fakeScope();
        // Top-level installation, before any engine exists: the order a
        // worker woken by the browser for a `sync` event actually runs in.
        const listener = listenOn(self);

        const { engine, store, pushes } = yield* makeEngine(yield* ClientStore.makeMemory);
        yield* engine.mutate("todo/set", { id: "1", title: "written offline" });
        yield* engine.mutate("todo/refused", { id: "2", title: "the backend refuses" });
        // Both writes are visible optimistically, and nothing has been pushed.
        expect(titles(yield* engine.query(allTodos))).toEqual([
          "the backend refuses",
          "written offline",
        ]);
        expect(yield* store.pendingMutations).toHaveLength(2);

        // The tab is gone; the browser wakes the worker with the library's
        // tag before the host has booted. The event is held open.
        const woken = self.dispatch(BackgroundSync.defaultTag);
        expect(woken.held).toHaveLength(1);
        expect(yield* Ref.get(pushes)).toEqual([]);

        // The host boots and attaches its engine; the held event flushes.
        yield* ServiceWorkerHost.start({
          identity: BackgroundSync.identityUnchecked,
          channelName: uniqueChannel(),
          backgroundSync: listener,
        }).pipe(Effect.provideService(ClientEngine.ClientEngine, engine));
        const settled = yield* settle(woken.held[0]);
        expect(settled).toEqual({ ok: true, value: "Flushed" });

        // One push, carrying the whole journal in order — `push`, not a
        // bespoke replay loop.
        const sent = yield* Ref.get(pushes);
        expect(sent).toHaveLength(1);
        expect(defined(sent[0]).mutations.map((mutation) => mutation.mutator)).toEqual([
          "todo/set",
          "todo/refused",
        ]);
        // Acknowledged: the journal is trimmed...
        expect(yield* store.pendingMutations).toEqual([]);
        // ...the refused write's optimistic effect is dropped...
        expect(titles(yield* engine.query(allTodos))).not.toContain("the backend refuses");
        // ...and the refusal is surfaced with its reason, not discarded.
        expect(yield* phases(engine)).toEqual([
          { mutator: "todo/refused", phase: "rejected", reason: "not allowed" },
          { mutator: "todo/set", phase: "acknowledged" },
        ]);
      }).pipe(Effect.scoped),
    20_000
  );

  it.live("a host sends nothing while its replica is another user's", () =>
    Effect.gen(function* () {
      const store = yield* ClientStore.makeMemory;
      yield* store.setIdentity("sha256:alice");
      const { engine, pushes } = yield* makeEngine(store);
      const signedIn = yield* Ref.make<Identity.Fingerprint | undefined>("sha256:bob");
      yield* ServiceWorkerHost.start({
        identity: Ref.get(signedIn),
        channelName: uniqueChannel(),
      }).pipe(Effect.provideService(ClientEngine.ClientEngine, engine));
      yield* engine.mutate("todo/set", { id: "1", title: "hers" });
      expect((yield* Effect.flip(engine.push))._tag).toBe("TransportError");
      expect((yield* Effect.flip(engine.pull))._tag).toBe("TransportError");
      expect(yield* Ref.get(pushes)).toEqual([]);

      yield* Ref.set(signedIn, "sha256:alice");
      yield* engine.push;
      expect(yield* Ref.get(pushes)).toHaveLength(1);
    })
  );

  it.live("answers only its own tag: a foreign tag is left alone and pushes nothing", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      const listener = listenOn(self);
      const { engine, store, pushes } = yield* makeEngine(yield* ClientStore.makeMemory);
      yield* listener.serve(engine);
      yield* engine.mutate("todo/set", { id: "1", title: "pending" });

      const foreign = self.dispatch("someone-elses-outbox");
      // Not even a `waitUntil`: the tag's owner decides that event's outcome.
      expect(foreign.held).toEqual([]);
      yield* Effect.sleep("50 millis");
      expect(yield* Ref.get(pushes)).toEqual([]);
      expect(yield* store.pendingMutations).toHaveLength(1);
    }).pipe(Effect.scoped)
  );

  it.live("a custom tag is answered instead of the default, never as well as", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      const custom = listenOn(self, { tag: "my-app-flush" });
      const { engine } = yield* makeEngine(yield* ClientStore.makeMemory);
      yield* custom.serve(engine);
      expect(self.dispatch(BackgroundSync.defaultTag).held).toEqual([]);
      const answered = self.dispatch("my-app-flush");
      expect(answered.held).toHaveLength(1);
      expect(yield* settle(answered.held[0])).toEqual({ ok: true, value: "Flushed" });
    }).pipe(Effect.scoped)
  );

  it.live("a transport failure rejects the event so the browser reschedules, journal intact", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      const listener = listenOn(self);
      const { engine, store, failure } = yield* makeEngine(yield* ClientStore.makeMemory);
      yield* listener.serve(engine);
      yield* engine.mutate("todo/set", { id: "1", title: "pending" });

      yield* Ref.set(failure, "transport");
      const failed = yield* settle(self.dispatch(BackgroundSync.defaultTag, true).held[0]);
      expect(failed.ok).toBe(false);
      expect(yield* store.pendingMutations).toHaveLength(1);

      // The browser's retry (or any later connectivity signal) succeeds.
      yield* Ref.set(failure, "none");
      const retried = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
      expect(retried).toEqual({ ok: true, value: "Flushed" });
      expect(yield* store.pendingMutations).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.live(
    "a flush whose pull between chunks fails rejects, never reports Flushed, and the journal waits",
    () =>
      Effect.gen(function* () {
        const self = fakeScope();
        const listener = listenOn(self);
        // A bound of 8 splits nine mutations into chunks of four, with a pull before the second.
        const { engine, store, pushes, pullsDown } = yield* makeEngine(
          yield* ClientStore.makeMemory,
          { unpulledLimit: 8, retry: { pull: Schedule.recurs(0) } }
        );
        yield* listener.serve(engine);
        yield* Effect.forEach(
          Array.range(1, 9),
          (index) => engine.mutate("todo/set", { id: String(index), title: `title ${index}` }),
          { concurrency: 1, discard: true }
        );

        yield* Ref.set(pullsDown, true);
        const failed = yield* settle(self.dispatch(BackgroundSync.defaultTag, true).held[0]);
        expect(failed.ok).toBe(false);
        // The first chunk went; the pull before the second failed, so the flush stopped there.
        expect((yield* Ref.get(pushes)).map((request) => request.mutations.length)).toEqual([4]);
        expect(yield* store.pendingMutations).toHaveLength(5);

        // The browser's next wake, with pulls back, sends the rest and settles as Flushed.
        yield* Ref.set(pullsDown, false);
        const retried = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
        expect(retried).toEqual({ ok: true, value: "Flushed" });
        expect(yield* store.pendingMutations).toEqual([]);
      }).pipe(Effect.scoped),
    20_000
  );

  it.live("a schema-version rejection settles as UpdateNeeded and keeps the journal", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      const listener = listenOn(self);
      const { engine, store, failure } = yield* makeEngine(yield* ClientStore.makeMemory);
      yield* listener.serve(engine);
      yield* engine.mutate("todo/set", { id: "1", title: "pending" });

      yield* Ref.set(failure, "version");
      const settled = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
      // Resolved, not rejected: retrying cannot help until the app updates.
      expect(settled).toEqual({ ok: true, value: "UpdateNeeded" });
      expect(yield* store.pendingMutations).toHaveLength(1);
    }).pipe(Effect.scoped)
  );

  it.live("with no host attached in time, the event rejects rather than hanging the worker", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      listenOn(self, { readyTimeout: "50 millis" });
      const result = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toHaveProperty("_tag", "HostNotReady");
    })
  );

  it.live("a closed host detaches: a later event waits for the next host", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      const listener = listenOn(self, { readyTimeout: "100 millis" });
      const { engine } = yield* makeEngine(yield* ClientStore.makeMemory);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* listener.serve(engine);
          // Attached: the event flushes.
          const attached = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
          expect(attached).toEqual({ ok: true, value: "Flushed" });
        })
      );
      // Detached with the scope: the next event finds no host.
      const result = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
      expect(result.ok).toBe(false);
    }).pipe(Effect.scoped)
  );

  describe("registration is gated on the journal being unable to drain", () => {
    it.live(
      "online writes coalesce into one debounced push; an immediately-firing SyncManager is never asked",
      () =>
        Effect.gen(function* () {
          // Chromium online: a registered tag's `sync` fires at once, so if
          // every journaled mutation registered, each of these five writes
          // would get its own push.
          const self = fakeScope({ firesOnRegister: true });
          const listener = listenOn(self, { offline: Effect.succeed(false) });
          const { engine, store, pushes } = yield* makeEngine(yield* ClientStore.makeMemory, {
            syncLoop: { pushDebounce: "150 millis" },
          });
          yield* listener.serve(engine);
          yield* engine.runSync;
          // Warm up: one write, drained by the loop, proves its debounced
          // trigger is subscribed before the burst (under load a fixed sleep
          // is not enough).
          yield* eventually(
            engine
              .mutate("todo/set", { id: "0", title: "warm-up" })
              // Longer than the debounce window, so a retry never resets it.
              .pipe(Effect.andThen(Effect.sleep("400 millis")), Effect.andThen(Ref.get(pushes))),
            (sent) => Array.isReadonlyArrayNonEmpty(sent)
          );
          yield* eventually(store.pendingMutations, (pending) =>
            Array.isReadonlyArrayEmpty(pending)
          );
          yield* Ref.set(pushes, []);

          yield* Effect.forEach(
            Array.range(1, 5),
            (count) => engine.mutate("todo/set", { id: "1", title: `edit ${count}` }),
            { concurrency: 1, discard: true }
          );
          yield* eventually(store.pendingMutations, (pending) =>
            Array.isReadonlyArrayEmpty(pending)
          );

          expect(self.tags).toEqual([]);
          expect(self.fired).toEqual([]);
          const sent = yield* Ref.get(pushes);
          expect(sent).toHaveLength(1);
          expect(defined(sent[0]).mutations).toHaveLength(5);
        }).pipe(Effect.scoped),
      30_000
    );

    it.live("online paced compaction is not raced by a sync-triggered push", () =>
      Effect.gen(function* () {
        // `dropIfPending` refuses while a push is in flight, so a push fired
        // by every registration would leave every superseded entry in place.
        const self = fakeScope({ firesOnRegister: true });
        const listener = listenOn(self, { offline: Effect.succeed(false) });
        const { engine, store, pushes } = yield* makeEngine(yield* ClientStore.makeMemory);
        yield* listener.serve(engine);
        const paced = yield* Paced.coalesce(engine, "todo/set");

        yield* Effect.forEach(
          Array.range(1, 5),
          (count) => paced.call("1", { id: "1", title: `edit ${count}` }),
          { concurrency: 1, discard: true }
        );
        yield* Effect.sleep("50 millis");

        expect(self.tags).toEqual([]);
        expect(self.fired).toEqual([]);
        expect(yield* Ref.get(pushes)).toEqual([]);
        // Compacted to the last edit.
        const pending = yield* store.pendingMutations;
        expect(pending.map((match) => decodeTitled(match.args).title)).toEqual(["edit 5"]);
      }).pipe(Effect.scoped)
    );

    it.live("a mutation journaled offline registers the tag", () =>
      Effect.gen(function* () {
        const network = yield* Ref.make<"online" | "offline">("online");
        const self = fakeScope();
        const listener = listenOn(self, {
          offline: Ref.get(network).pipe(Effect.map((state) => state === "offline")),
        });
        const { engine } = yield* makeEngine(yield* ClientStore.makeMemory);
        yield* listener.serve(engine);

        yield* engine.mutate("todo/set", { id: "1", title: "online" });
        yield* Effect.sleep("50 millis");
        expect(self.tags).toEqual([]);

        yield* Ref.set(network, "offline");
        yield* engine.mutate("todo/set", { id: "2", title: "offline" });
        yield* eventually(
          Effect.sync(() => self.tags),
          (tags) => tags.includes(BackgroundSync.defaultTag)
        );
      }).pipe(Effect.scoped)
    );

    it.live("a push that fails terminally registers the tag", () =>
      Effect.gen(function* () {
        const self = fakeScope();
        const listener = listenOn(self, { offline: Effect.succeed(false) });
        const { engine, failure } = yield* makeEngine(yield* ClientStore.makeMemory, {
          // The sync loop's own debounced push, with no retries: the first
          // failure is terminal and surfaces on `syncFailures`.
          syncLoop: { pushDebounce: "10 millis" },
          retry: { push: Schedule.recurs(0) },
        });
        yield* listener.serve(engine);
        yield* engine.runSync;
        // Let the loop's forked triggers subscribe before the first write.
        yield* Effect.sleep("30 millis");

        // The network looks up, but the backend is unreachable.
        yield* Ref.set(failure, "transport");
        // Keep writing until the debounced push has run and failed (the
        // loop's trigger subscribes on a fiber of its own). Every write is
        // online, so only the failure can register.
        yield* eventually(
          engine
            .mutate("todo/set", { id: "1", title: "stuck" })
            .pipe(Effect.andThen(Effect.sync(() => self.tags))),
          (tags) => tags.includes(BackgroundSync.defaultTag)
        );
      }).pipe(Effect.scoped)
    );

    it.live(
      "a terminal push failure with an immediately-firing SyncManager registers once and fires once: no loop",
      () =>
        Effect.gen(function* () {
          // Online, the registration fires `sync` at once; its flush pushes
          // directly (not through the sync loop), so its own failure rejects
          // the event for the browser to reschedule and never re-registers.
          const self = fakeScope({ firesOnRegister: true });
          const listener = listenOn(self, { offline: Effect.succeed(false) });
          const { engine, store, pushes, failure } = yield* makeEngine(
            yield* ClientStore.makeMemory,
            { syncLoop: { pushDebounce: "50 millis" }, retry: { push: Schedule.recurs(0) } }
          );
          yield* listener.serve(engine);
          yield* engine.runSync;
          // Warm up: a write the loop drains proves its trigger is subscribed.
          yield* eventually(
            engine
              .mutate("todo/set", { id: "0", title: "warm-up" })
              .pipe(Effect.andThen(Effect.sleep("200 millis")), Effect.andThen(Ref.get(pushes))),
            (sent) => Array.isReadonlyArrayNonEmpty(sent)
          );
          yield* eventually(store.pendingMutations, (pending) =>
            Array.isReadonlyArrayEmpty(pending)
          );
          expect(self.tags).toEqual([]);

          // One write; the backend is unreachable.
          yield* Ref.set(failure, "transport");
          yield* engine.mutate("todo/set", { id: "1", title: "stuck" });
          yield* eventually(
            Effect.sync(() => self.fired.length),
            (fired) => fired > 0
          );
          const flushed = yield* settle(self.fired[0]);
          expect(flushed.ok).toBe(false);
          // Give any loop time to show itself.
          yield* Effect.sleep("300 millis");
          expect(self.tags).toEqual([BackgroundSync.defaultTag]);
          expect(self.fired).toHaveLength(1);
          expect(yield* store.pendingMutations).toHaveLength(1);
        }).pipe(Effect.scoped),
      30_000
    );

    it.live("by default, a mutation journaled while navigator.onLine is false registers", () =>
      Effect.gen(function* () {
        // No `offline` option: the default reads `navigator.onLine`, which
        // the worker's `WorkerNavigator` carries. Stubbed for the test.
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            Object.defineProperty(globalThis.navigator, "onLine", {
              configurable: true,
              get: () => false,
            })
          ),
          () =>
            Effect.sync(() => {
              Reflect.deleteProperty(globalThis.navigator, "onLine");
            })
        );
        const self = fakeScope();
        const listener = listenOn(self);
        const { engine } = yield* makeEngine(yield* ClientStore.makeMemory);
        yield* listener.serve(engine);
        yield* engine.mutate("todo/set", { id: "1", title: "offline" });
        yield* eventually(
          Effect.sync(() => self.tags),
          (tags) => tags.includes(BackgroundSync.defaultTag)
        );
      }).pipe(Effect.scoped)
    );

    it.live("registerOnJournal: false never registers, even offline", () =>
      Effect.gen(function* () {
        const self = fakeScope();
        const listener = listenOn(self, {
          offline: Effect.succeed(true),
          registerOnJournal: false,
        });
        const { engine } = yield* makeEngine(yield* ClientStore.makeMemory);
        yield* listener.serve(engine);
        yield* engine.mutate("todo/set", { id: "1", title: "offline" });
        yield* Effect.sleep("50 millis");
        expect(self.tags).toEqual([]);
      }).pipe(Effect.scoped)
    );
  });
});

// A live clock (`excludeTestServices`): the flushes below race the host's real timers.
// ─── Attachments ─────────────────────────────────────────────────────────────

const Photo = Attachment.make("photos");
const photo: Attachment.Blob = { bytes: new Uint8Array([1, 2, 3]), mediaType: "image/png" };

// Real time: a held `sync` event settles through a promise.
layer(KeyValueStore.layerMemory, { excludeTestServices: true })(
  "BackgroundSync attachments",
  (it) => {
    /** A page's queue and a worker's over one store, with a remote that `online` switches. */
    const harness = Effect.fnUntraced(function* () {
      // The suite shares one memory store, so each test takes a prefix of its own.
      const prefix = `test-${crypto.randomUUID()}/`;
      const memory = yield* Attachment.memoryRemote;
      const online = yield* Ref.make(true);
      const remote: Attachment.RemoteBlobStore = {
        ...memory,
        upload: (id, blob) =>
          Ref.get(online).pipe(
            Effect.flatMap((up) =>
              up
                ? memory.upload(id, blob)
                : Effect.fail(
                    new Attachment.RemoteBlobError({
                      transient: true,
                      unreachable: true,
                      message: "offline",
                    })
                  )
            )
          ),
      };
      const makeQueue = Attachment.makeQueue({ types: [Photo], remote, prefix });
      const self = fakeScope();
      const listener = listenOn(self);
      const page = BackgroundSync.registerOnPut(yield* makeQueue, {
        registration: Effect.succeed(self.scope.registration),
      });

      // Boot the worker: its queue is built now, over whatever the store holds.
      const boot = Effect.fnUntraced(function* () {
        const queue = yield* makeQueue;
        const made = yield* makeEngine(yield* ClientStore.makeMemory, { pushGate: queue.gate });
        yield* ServiceWorkerHost.start({
          identity: BackgroundSync.identityUnchecked,
          channelName: uniqueChannel(),
          backgroundSync: listener,
          attachments: { queue, store: made.store },
        }).pipe(Effect.provideService(ClientEngine.ClientEngine, made.engine));

        const sent = Ref.get(made.pushes).pipe(
          Effect.map(Array.flatMap((push) => push.mutations.map((mutation) => mutation.mutationId)))
        );
        return { ...made, queue, sent };
      });
      return { self, page, online, boot, objects: memory.objects };
    });

    it.effect(
      "an upload queued by a page, online, finishes in the worker and frees its mutation",
      () =>
        Effect.gen(function* () {
          const { self, page, boot, objects } = yield* harness();
          const worker = yield* boot();
          // The worker is already running, so its queue has not loaded this file.
          const id = yield* page.put(Photo, photo);
          expect(self.tags).toEqual([BackgroundSync.defaultTag]);
          yield* worker.engine.mutate("todo/set", { id: "1", title: "free" });
          yield* worker.engine.mutate("todo/set", { id: "2", title: "held", photo: id });
          yield* worker.engine.push;
          expect(yield* worker.sent).toEqual([1]);

          const [held] = self.dispatch(BackgroundSync.defaultTag).held;
          expect(yield* settle(held)).toEqual({ ok: true, value: "Flushed" });
          expect(HashMap.has(yield* Ref.get(objects), id)).toBe(true);
          expect(yield* worker.sent).toEqual([1, 2]);
        }).pipe(Effect.scoped)
    );

    it.effect("while the upload cannot finish the event rejects, and nothing is dropped", () =>
      Effect.gen(function* () {
        const { self, page, online, boot } = yield* harness();
        const id = yield* page.put(Photo, photo);
        const worker = yield* boot();
        yield* Ref.set(online, false);
        yield* worker.engine.mutate("todo/set", { id: "1", title: "held", photo: id });

        // More wakes than the queue's attempt limit.
        const settled = yield* Effect.forEach(
          Array.range(1, 6),
          () => settle(self.dispatch(BackgroundSync.defaultTag).held[0]),
          { concurrency: 1 }
        );
        expect(Array.map(settled, (one) => one.ok)).toEqual(Array.makeBy(6, () => false));
        expect(settled[0]).toMatchObject({ error: { _tag: "UploadsUnfinished", remaining: 1 } });
        expect(yield* worker.sent).toEqual([]);
        expect(yield* worker.store.pendingMutations).toHaveLength(1);

        yield* Ref.set(online, true);
        const [held] = self.dispatch(BackgroundSync.defaultTag).held;
        expect(yield* settle(held)).toEqual({ ok: true, value: "Flushed" });
        expect(yield* worker.sent).toEqual([1]);
      }).pipe(Effect.scoped)
    );
  }
);

describeWrapped("BackgroundSync over several accounts", (it) => {
  it.live("a sync event flushes each account that syncs, whoever is signed in", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      const listener = listenOn(self, { identity: Effect.succeed(BOB) });
      const active = yield* makeEngine(yield* ClientStore.makeMemory);
      const down = yield* makeEngine(yield* ClientStore.makeMemory);
      const other = yield* makeEngine(yield* ClientStore.makeMemory);
      yield* active.engine.reset(ALICE);
      yield* Effect.forEach(
        [active, down, other],
        ({ engine }) => engine.mutate("todo/set", { id: "1", title: "pending" }),
        { concurrency: 1 }
      );
      yield* Ref.set(down.failure, "transport");
      yield* listener.serve(active.engine, {
        open: { engines: Effect.succeed([down.engine, other.engine]), failures: Stream.empty },
      });

      // One that is out of reach has the browser try again, and holds back no other.
      const failed = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
      expect(failed.ok).toBe(false);
      expect(yield* other.store.pendingMutations).toEqual([]);

      yield* Ref.set(down.failure, "none");
      const retried = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
      expect(retried).toEqual({ ok: true, value: "IdentityChanged" });
      expect(yield* down.store.pendingMutations).toEqual([]);
      // The active replica is not the signed-in user's, so its writes wait.
      expect(yield* Ref.get(active.pushes)).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.live("a push that fails for an open account registers the tag", () =>
    Effect.gen(function* () {
      const self = fakeScope();
      const listener = listenOn(self, { offline: Effect.succeed(false) });
      const { engine } = yield* makeEngine(yield* ClientStore.makeMemory);
      const error = new TransportError({ message: "offline" });
      yield* listener.serve(engine, {
        open: {
          engines: Effect.succeed([]),
          failures: Stream.make({ operation: "push", error }),
        },
      });
      yield* eventually(
        Effect.sync(() => self.tags),
        (tags) => tags.includes(BackgroundSync.defaultTag)
      );
    }).pipe(Effect.scoped)
  );
});

describe("BackgroundSync identity boundary", () => {
  layer(KeyValueStore.layerMemory, { excludeTestServices: true })((scoped) => {
    scoped.effect("a sync event does not push a quarantined journal", () =>
      Effect.gen(function* () {
        const self = fakeScope();
        // Bob is who the app says is signed in now.
        const listener = listenOn(self, { identity: Effect.succeed(BOB) });
        const store = yield* ClientStore.makeKeyValue({ identity: ALICE });
        const { engine, pushes } = yield* makeEngine(store);
        yield* listener.serve(engine);

        yield* engine.mutate("todo/set", { id: "1", title: "alice's unsynced write" });
        // Alice signs out and Bob signs in: her write is quarantined.
        const reset = yield* engine.reset(BOB);
        expect(reset).toMatchObject({ transition: "Reset", quarantined: 1 });

        const settled = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
        expect(settled).toEqual({ ok: true, value: "Flushed" });
        // Nothing went out under Bob's session, and Alice's write is held,
        // not lost.
        expect(yield* Ref.get(pushes)).toEqual([]);
        expect(yield* engine.quarantinedMutations(ALICE)).toHaveLength(1);
      }).pipe(Effect.scoped)
    );
  });

  layer(KeyValueStore.layerMemory, { excludeTestServices: true })((scoped) => {
    scoped.effect(
      "a replica stamped for someone other than the current identity is not flushed",
      () =>
        Effect.gen(function* () {
          // The tab closed before the app called `reset`: the store is still
          // stamped for Alice, but Bob is who the app now says is signed in.
          const current = yield* Ref.make<Identity.Fingerprint | undefined>(BOB);
          const self = fakeScope();
          const listener = listenOn(self, { identity: Ref.get(current) });
          const store = yield* ClientStore.makeKeyValue({ identity: ALICE });
          const { engine, pushes } = yield* makeEngine(store);
          yield* listener.serve(engine);
          yield* engine.mutate("todo/set", { id: "1", title: "alice's unsynced write" });

          const skipped = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
          expect(skipped).toEqual({ ok: true, value: "IdentityChanged" });
          expect(yield* Ref.get(pushes)).toEqual([]);
          expect(yield* store.pendingMutations).toHaveLength(1);

          // "Cannot tell who is signed in" skips too.
          yield* Ref.set(current, undefined);
          const unknown = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
          expect(unknown).toEqual({ ok: true, value: "IdentityChanged" });
          expect(yield* Ref.get(pushes)).toEqual([]);

          // Alice is signed in again: her journal is hers to push.
          yield* Ref.set(current, ALICE);
          const flushed = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
          expect(flushed).toEqual({ ok: true, value: "Flushed" });
          expect(yield* Ref.get(pushes)).toHaveLength(1);
          expect(yield* store.pendingMutations).toEqual([]);
        }).pipe(Effect.scoped)
    );
  });

  layer(KeyValueStore.layerMemory, { excludeTestServices: true })((scoped) => {
    scoped.effect(
      "an anonymous replica is not flushed under a sign-in, and is under anonymous",
      () =>
        Effect.gen(function* () {
          // Anonymous → signed in is the one benign transition, but a
          // context with no UI does not apply it: the page boot does.
          const current = yield* Ref.make<Identity.Fingerprint | undefined>(ALICE);
          const self = fakeScope();
          const listener = listenOn(self, { identity: Ref.get(current) });
          const store = yield* ClientStore.makeKeyValue({ identity: Identity.anonymous });
          const { engine, pushes } = yield* makeEngine(store);
          yield* listener.serve(engine);
          yield* engine.mutate("todo/set", { id: "1", title: "an anonymous write" });

          const skipped = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
          expect(skipped).toEqual({ ok: true, value: "IdentityChanged" });
          expect(yield* Ref.get(pushes)).toEqual([]);
          expect(yield* store.pendingMutations).toHaveLength(1);

          yield* Ref.set(current, Identity.anonymous);
          const flushed = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
          expect(flushed).toEqual({ ok: true, value: "Flushed" });
          expect(yield* Ref.get(pushes)).toHaveLength(1);
        }).pipe(Effect.scoped)
    );
  });
});

// A live clock (`excludeTestServices`): the flush races the host's real timers.
describe("BackgroundSync store failure logging", () => {
  layer(Logs.layer, { excludeTestServices: true })((scoped) => {
    scoped.effect("a store failure rejects the event and is logged at Warn", () =>
      Effect.gen(function* () {
        const logs = yield* Logs;
        const self = fakeScope();
        const listener = listenOn(self);
        const inner = yield* ClientStore.makeMemory;
        const broken = yield* Ref.make(false);
        const store: ClientStore.ClientStore = {
          ...inner,
          pendingMutations: Ref.get(broken).pipe(
            Effect.flatMap((down) =>
              down ? Effect.fail(new StoreError({ message: "disk gone" })) : inner.pendingMutations
            )
          ),
        };
        const { engine } = yield* makeEngine(store);
        // The flush runs under the services of whoever attached it.
        yield* listener.serve(engine);
        yield* engine.mutate("todo/set", { id: "1", title: "pending" });

        yield* Ref.set(broken, true);
        const failed = yield* settle(self.dispatch(BackgroundSync.defaultTag).held[0]);
        expect(failed.ok).toBe(false);
        expect(!failed.ok && failed.error).toHaveProperty("_tag", "StoreError");
        expect(logs.loud).toHaveLength(1);
        expect(logs.loud[0]).toMatch(/^Warn: .*store/);
      }).pipe(Effect.scoped)
    );
  });
});
