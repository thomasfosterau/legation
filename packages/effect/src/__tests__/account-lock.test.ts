/**
 * What a lock leaves of an account (ADR-0050): its unsent work, sealed, and nothing on the device
 * that opens it. Over a whole Client with a journal, local rows and attachments, and a device that
 * outlives the app, whose every stored byte the tests can read.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as WebCrypto from "effect/crypto/WebCrypto";
import { KeyValueStore } from "effect/persistence";
import {
  Accounts,
  Attachment,
  Client,
  Identity,
  Mutation,
  Node,
  Problems,
  SealError,
  Transport,
  Unlock,
} from "../index.js";
import { AtomicKeyValue } from "../internal.js";
import { RowId } from "../Protocol.js";

const Note = Node.make("notes", { attributes: { text: Schema.String } });
const Draft = Node.make("drafts", { attributes: { text: Schema.String }, local: true });
const nodes = Node.registry([Note, Draft]);
const Args = Schema.Struct({ id: Schema.String, text: Schema.String });
const mutations = Mutation.registry([
  {
    mutator: Mutation.make("note/set", Args),
    local: (args, writer) => writer.put("notes", RowId.make(args.id), args),
  },
  Mutation.local("draft/set", Args, (args, writer) =>
    writer.put("drafts", RowId.make(args.id), args)
  ),
]);

const ALICE = "alice";
const BOB = "bob";
/** In everything the tests write, so that nothing plain can be missed. */
const SECRET = "seekrit";
const File = Attachment.make("files", {});
const FILE: Attachment.Blob = {
  bytes: new TextEncoder().encode(`${SECRET} file`),
  mediaType: "text/plain",
};

/** A method that costs nothing, for the tests that lock many times. */
const quick: Unlock.Method<string> = {
  name: "quick",
  enrol: (secret) =>
    Effect.succeed({ params: "p", key: Redacted.make(new Uint8Array(32).fill(secret.length)) }),
  open: (secret) => Effect.succeed(Redacted.make(new Uint8Array(32).fill(secret.length))),
};

const unlockWith = [quick, Unlock.recoveryCode, Unlock.passphrase] as const;

/** The text of each row. */
const texts = (rows: ReadonlyArray<{ readonly value: unknown }>) =>
  Arr.sort(
    Arr.map(rows, ({ value }) => Schema.decodeUnknownSync(Args)(value).text),
    Order.String
  );

type StartOptions = Omit<Accounts.Options, "unlockWith"> &
  Partial<Pick<Accounts.Options, "unlockWith">>;

/** The app as it starts on the device. */
const start = Effect.fnUntraced(function* (options: StartOptions) {
  const remote = yield* Attachment.memoryRemote;
  // The files' server is out of reach until a test says otherwise.
  const isReachable = yield* Ref.make(false);
  const queue = yield* Attachment.makeQueue({
    types: [File],
    remote: {
      ...remote,
      upload: (id, blob) =>
        Effect.flatMap(Ref.get(isReachable), (reachable) =>
          reachable
            ? remote.upload(id, blob)
            : Effect.fail(
                new Attachment.RemoteBlobError({
                  transient: true,
                  unreachable: true,
                  message: "offline",
                })
              )
        ),
    },
  });
  const accounts = yield* Accounts.open({ unlockWith, ...options });
  const { client, store } = yield* Client.make({
    nodes,
    mutations,
    accounts,
    sync: false,
    attachments: { queue, interval: "1 hour" },
  });
  return {
    accounts,
    client,
    store,
    queue,
    remote,
    isReachable,
    write: (id: string) => client.mutate("note/set", { id, text: `${SECRET} ${id}` }),
    draft: (id: string, text = id) => client.mutate("draft/set", { id, text: `${SECRET} ${text}` }),
    attach: queue.put(File, FILE),
    pending: Effect.map(store.pendingMutations, (pending) =>
      Arr.map(pending, ({ args }) => Schema.decodeUnknownSync(Args)(args).id)
    ),
    drafts: Effect.map(store.listLocalRows("drafts"), texts),
  };
});

/** One device: a store that outlives the app. */
const onDevice = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(KeyValueStore.layerMemory), (context) =>
    Effect.provideContext(self, context)
  ).pipe(Effect.scoped);

/** Every key and value on the device, as text. */
const everything = Effect.flatMap(KeyValueStore.KeyValueStore, (kv) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder();
    const stored = yield* Effect.forEach(
      yield* kv.keys,
      (key) => Effect.map(kv.getUint8Array(key), (bytes) => `${key} = ${decoder.decode(bytes)}`),
      { concurrency: 1 }
    );
    return stored.join("\n");
  })
);

/** Alice at work: a change, a draft and a file, none of them sent. */
const atWork = Effect.fnUntraced(function* (options?: Partial<StartOptions>) {
  const app = yield* start({ identity: ALICE, ...options });
  yield* app.write("a1");
  yield* app.draft("d1");
  const file = yield* app.attach;
  return { ...app, file };
});

type App = Effect.Success<ReturnType<typeof start>>;

/** Everything Alice had is back, and nothing was sent for it. */
const expectAllBack = Effect.fnUntraced(function* (app: App, file: Attachment.Id) {
  expect(yield* app.pending).toEqual(["a1"]);
  expect(yield* app.drafts).toEqual([`${SECRET} d1`]);
  expect(yield* app.queue.get(file)).toEqual(Option.some(FILE));
  expect(Option.map(yield* app.queue.record(file), ({ state }) => state)).toEqual(
    Option.some("queuedUpload")
  );
});

describe("a lock", () => {
  it.live("leaves nothing readable and no key, and either method brings all of it back", () =>
    Effect.gen(function* () {
      const app = yield* atWork();
      const code = yield* Unlock.generateRecoveryCode;
      const phrase = Redacted.make("correct horse battery staple");
      yield* app.accounts.addMethod(Unlock.recoveryCode, code);
      yield* app.accounts.addMethod(Unlock.passphrase, phrase);
      expect(yield* everything).toContain(SECRET);

      expect(yield* app.accounts.signOut).toMatchObject({ quarantined: 1 });
      const left = yield* everything;
      expect(left).not.toContain(SECRET);
      expect(left).not.toContain(`"key"`);
      expect(yield* app.accounts.list).toContainEqual({
        identity: ALICE,
        state: "locked",
        sealed: [
          {
            hasUnsent: true,
            methods: [
              { name: "recovery-code", params: expect.any(String) },
              { name: "passphrase", params: expect.any(String) },
            ],
          },
        ],
      });

      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      expect(yield* app.pending).toEqual([]);
      // However it was typed.
      const typed = Redacted.make(Redacted.value(code).toLowerCase().replaceAll("-", " "));
      expect(yield* app.accounts.unlock(Unlock.recoveryCode, typed)).toEqual({
        released: 1,
        isPartly: false,
      });
      yield* expectAllBack(app, app.file);
      expect(yield* app.accounts.methods).toEqual(["recovery-code", "passphrase"]);

      yield* app.accounts.signOut;
      expect(yield* everything).not.toContain(SECRET);
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      yield* app.accounts.unlock(Unlock.passphrase, phrase);
      yield* expectAllBack(app, app.file);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("keeps what was written before an unlock, under ids of its own", () =>
    Effect.gen(function* () {
      const app = yield* atWork();
      yield* app.accounts.addMethod(quick, "one");
      yield* app.accounts.signOut;
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      yield* app.write("a2");
      yield* app.draft("d1", "newer");
      yield* app.accounts.unlock(quick, "one");
      const pending = yield* app.store.pendingMutations;
      expect(Arr.map(pending, ({ mutationId }) => mutationId)).toEqual([1, 1]);
      expect(Arr.dedupe(Arr.map(pending, ({ clientId }) => clientId))).toHaveLength(2);
      expect(yield* app.drafts).toEqual([`${SECRET} newer`]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("that follows one nobody opened leaves both to open", () =>
    Effect.gen(function* () {
      const app = yield* atWork();
      yield* app.accounts.addMethod(quick, "one");
      yield* app.accounts.signOut;
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      yield* app.write("a2");
      yield* app.accounts.addMethod(quick, "second");
      yield* app.accounts.signOut;
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      expect(yield* app.accounts.unlock(quick, "second")).toMatchObject({ isPartly: true });
      expect(yield* app.pending).toEqual(["a2"]);
      expect(yield* app.accounts.unlock(quick, "one")).toMatchObject({ isPartly: false });
      expect(Arr.sort(yield* app.pending, Order.String)).toEqual(["a1", "a2"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("without unlock methods sets the work aside in plain text, if the app says so", () =>
    Effect.gen(function* () {
      const app = yield* atWork({ unlockWith: "none" });
      expect(yield* Effect.flip(app.accounts.addMethod(quick, "one"))).toMatchObject({
        reason: "NotOffered",
      });
      yield* app.accounts.signOut;
      expect(yield* everything).toContain(SECRET);
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      yield* expectAllBack(app, app.file);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("is warned of where the only method is one its user can lose", () =>
    Effect.gen(function* () {
      const fragile = Unlock.fromKey({ name: "fragile", needsAnother: true });
      const problems: Array<string> = [];
      const open = (methods: Accounts.Options["unlockWith"]) =>
        Accounts.open({ identity: ALICE, unlockWith: methods }).pipe(
          Effect.provideService(Problems.Problems, ({ _tag }) => void problems.push(_tag))
        );
      yield* open([fragile, Unlock.recoveryCode]);
      yield* open([Unlock.recoveryCode]);
      expect(problems).toEqual([]);
      yield* open([fragile]);
      expect(problems).toEqual(["UnlockMethodAlone"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("of an account with nothing unsent needs no method", () =>
    Effect.gen(function* () {
      const app = yield* start({ identity: ALICE });
      yield* app.accounts.signOut;
      expect(yield* app.accounts.list).toContainEqual({ identity: ALICE, state: "locked" });
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("removes what is sealed with the account, and only then", () =>
    Effect.gen(function* () {
      const app = yield* atWork();
      yield* app.accounts.addMethod(quick, "one");
      yield* app.accounts.signOut;
      expect(yield* everything).toContain("sealed/");
      yield* app.accounts.remove(ALICE);
      expect(yield* everything).not.toContain("sealed/");
    }).pipe(Effect.scoped, onDevice)
  );

  it.live("first sends what it can, in the time the app gives it", () =>
    Effect.gen(function* () {
      const pushed = yield* Ref.make<ReadonlyArray<string>>([]);
      const isStuck = yield* Ref.make(false);
      const transport: Transport.ClientTransport = {
        ...Transport.offline,
        push: Effect.fnUntraced(function* ({ mutations: sent }) {
          if (yield* Ref.get(isStuck)) return yield* Effect.never;
          const ids = Arr.map(sent, ({ args }) => Schema.decodeUnknownSync(Args)(args).id);
          yield* Ref.update(pushed, Arr.appendAll(ids));
          const last = Arr.map(sent, ({ clientId, mutationId }) => [clientId, mutationId] as const);
          return { lastMutationIds: Object.fromEntries(last) };
        }),
      };
      const app = yield* start({
        identity: ALICE,
        transport: () => Effect.succeed(transport),
        sendBeforeSignOut: "10 millis",
      });
      yield* app.write("a1");
      const file = yield* app.attach;
      yield* Ref.set(app.isReachable, true);
      // Nothing is left to seal, so that there is no method does not matter.
      expect(yield* app.accounts.signOut).toMatchObject({ quarantined: 0 });
      expect(yield* Ref.get(pushed)).toEqual(["a1"]);
      expect([...(yield* Ref.get(app.remote.objects))]).toEqual([[file, FILE]]);

      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      yield* app.accounts.addMethod(quick, "one");
      yield* Ref.set(isStuck, true);
      yield* app.write("a2");
      expect(yield* app.accounts.signOut).toMatchObject({ quarantined: 1 });

      // By a switch to someone else, the session may already be theirs.
      yield* Ref.set(isStuck, false);
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      yield* app.accounts.unlock(quick, "one");
      yield* app.accounts.switchTo(BOB, { last: "lock" });
      expect(yield* Ref.get(pushed)).toEqual(["a1"]);
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("a lock that cannot seal", () => {
  /** Nothing happened: the account is still active, takes writes, and has what it had. */
  const expectUnchanged = Effect.fnUntraced(function* (
    app: App & { readonly file: Attachment.Id }
  ) {
    yield* expectAllBack(app, app.file);
    yield* app.write("a2");
    expect(yield* app.pending).toEqual(["a1", "a2"]);
    expect(yield* app.accounts.list).toEqual([{ identity: ALICE, state: "active" }]);
  });

  it.effect("for want of a method fails, and changes nothing", () =>
    Effect.gen(function* () {
      const app = yield* atWork();
      const refused = yield* Effect.flip(app.accounts.signOut);
      expect(refused).toBeInstanceOf(SealError);
      expect(refused).toMatchObject({ reason: "NoMethod", identity: ALICE });
      yield* expectUnchanged(app);
      // Through the Client, as whoever follows a session resets it.
      expect(yield* Effect.flip(app.client.reset(BOB, { last: "lock" }))).toMatchObject({
        _tag: "StoreError",
        cause: { reason: "NoMethod" },
      });
      expect(yield* app.pending).toEqual(["a1", "a2"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("for want of a method, where only a file is unsent", () =>
    Effect.gen(function* () {
      const app = yield* start({ identity: ALICE });
      yield* app.attach;
      expect(yield* Effect.flip(app.accounts.signOut)).toMatchObject({ reason: "NoMethod" });
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("for want of `crypto.subtle` fails, and changes nothing", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const app = yield* atWork();
        yield* app.accounts.addMethod(quick, "one");
      }).pipe(Effect.scoped);
      // As a browser has it on a page that was not served over HTTPS.
      const insecure = Context.make(
        WebCrypto.WebCrypto,
        new Proxy(globalThis.crypto, {
          get: (own, name) =>
            name === "subtle"
              ? undefined
              : name === "getRandomValues"
                ? own.getRandomValues.bind(own)
                : own.randomUUID.bind(own),
        })
      );
      yield* Effect.gen(function* () {
        const refused = yield* Effect.flip(
          Accounts.open({ identity: BOB, last: "lock", unlockWith })
        );
        expect(refused).toMatchObject({ _tag: "SealError", reason: "Unsupported" });
        const app = yield* start({ identity: ALICE });
        expect(yield* Effect.flip(app.accounts.signOut)).toMatchObject({ reason: "Unsupported" });
        expect(yield* app.pending).toEqual(["a1"]);
      }).pipe(Effect.provideContext(insecure));
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("a method", () => {
  it.effect("that does not give the same key again does not count", () =>
    Effect.gen(function* () {
      const app = yield* start({ identity: ALICE });
      const calls = yield* Ref.make(1);
      const broken: Unlock.Method<string> = {
        ...quick,
        open: () =>
          Effect.map(
            Ref.getAndUpdate(calls, (n) => n + 1),
            (n) => Redacted.make(new Uint8Array(32).fill(n))
          ),
      };
      expect(yield* Effect.flip(app.accounts.addMethod(broken, "secret"))).toMatchObject({
        _tag: "SealError",
      });
      expect(yield* app.accounts.methods).toEqual([]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.live("refuses another secret, and leaves everything sealed", () =>
    Effect.gen(function* () {
      const app = yield* atWork();
      yield* app.accounts.addMethod(Unlock.recoveryCode, yield* Unlock.generateRecoveryCode);
      yield* app.accounts.signOut;
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      const before = yield* everything;
      const wrong = [yield* Unlock.generateRecoveryCode, Redacted.make("too short")];
      yield* Effect.forEach(
        wrong,
        (code) =>
          Effect.map(Effect.flip(app.accounts.unlock(Unlock.recoveryCode, code)), (error) =>
            expect(error).toMatchObject({ reason: "Refused" })
          ),
        { concurrency: 1 }
      );
      expect(yield* everything).toBe(before);
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("a sealed record", () => {
  /** Alice's sealed work, and Bob's, both under the same secret. */
  const twoLocked = Effect.fnUntraced(function* () {
    const app = yield* atWork();
    yield* app.accounts.addMethod(quick, "one");
    yield* app.accounts.switchTo(BOB, { last: "lock" });
    yield* app.write("b1");
    yield* app.draft("b2");
    yield* app.accounts.addMethod(quick, "one");
    yield* app.accounts.signOut;
    yield* app.accounts.switchTo(ALICE, { last: "lock" });
    const kv = yield* KeyValueStore.KeyValueStore;
    const keys = yield* kv.keys;
    const at = (identity: string, record: string) =>
      Effect.orDie(
        Effect.fromOption(
          Arr.findFirst(keys, (key) => key.includes(`sealed/${identity}/`) && key.endsWith(record))
        )
      );
    return { app, kv, at };
  });
  const expectAltered = Effect.fnUntraced(function* (app: App) {
    const before = yield* everything;
    expect(yield* Effect.flip(app.accounts.unlock(quick, "one"))).toMatchObject({
      _tag: "SealError",
      reason: "Altered",
    });
    expect(yield* app.pending).toEqual([]);
    expect(yield* everything).toBe(before);
  });

  it.effect("that was altered is refused", () =>
    Effect.gen(function* () {
      const { app, kv, at } = yield* twoLocked();
      const key = yield* at(ALICE, "/mutations");
      const text = (yield* kv.get(key)) ?? "";
      yield* kv.set(key, `${text.startsWith("A") ? "B" : "A"}${text.slice(1)}`);
      yield* expectAltered(app);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("moved from another account, or from another key, is refused", () =>
    Effect.gen(function* () {
      const { app, kv, at } = yield* twoLocked();
      const own = yield* at(ALICE, "/mutations");
      yield* kv.set(own, (yield* kv.get(yield* at(BOB, "/mutations"))) ?? "");
      yield* expectAltered(app);
      yield* kv.set(own, (yield* kv.get(yield* at(ALICE, "/rows"))) ?? "");
      yield* expectAltered(app);
    }).pipe(Effect.scoped, onDevice)
  );
});

describe("a lock cut short", () => {
  /** A device whose writes fail after the next `n`, batches included where there are any. */
  const failing = Effect.fnUntraced(function* (hasBatches: boolean) {
    const inner = yield* KeyValueStore.KeyValueStore;
    const left = yield* Ref.make(Number.POSITIVE_INFINITY);
    const spend = (key: string) =>
      Effect.flatMap(
        Ref.updateAndGet(left, (n) => n - 1),
        (n) =>
          n < 0
            ? Effect.fail(
                new KeyValueStore.KeyValueStoreError({ method: "set", message: "disk full", key })
              )
            : Effect.void
      );
    const store = KeyValueStore.make({
      ...inner,
      set: (key, value) => Effect.andThen(spend(key), inner.set(key, value)),
      remove: (key) => Effect.andThen(spend(key), inner.remove(key)),
    });
    const atomic: AtomicKeyValue.AtomicKeyValue = {
      apply: (ops) =>
        Effect.andThen(
          spend("batch"),
          Effect.forEach(
            ops,
            Match.valueTags({
              Set: ({ key, value }) => inner.set(key, value),
              Remove: ({ key }) => inner.remove(key),
            }),
            { concurrency: 1, discard: true }
          )
        ).pipe(Effect.orDie),
    };
    return {
      failAfter: (n: number) => Ref.set(left, n),
      on: <A, E, R>(self: Effect.Effect<A, E, R>) => {
        const stored = Effect.provideService(self, KeyValueStore.KeyValueStore, store);
        return hasBatches
          ? Effect.provideService(stored, AtomicKeyValue.AtomicKeyValue, atomic)
          : stored;
      },
    };
  });

  /** Runs `check` after a sign-out that failed at each of its writes in turn. */
  const atEachWrite = <E, R>(
    hasBatches: boolean,
    check: (
      app: App & { readonly file: Attachment.Id },
      device: Effect.Success<ReturnType<typeof failing>>
    ) => Effect.Effect<void, E, R>
  ) =>
    Effect.gen(function* () {
      const writes = Arr.range(0, 80);
      const failed = yield* Effect.forEach(
        writes,
        Effect.fnUntraced(function* (n) {
          const device = yield* failing(hasBatches);
          const app = yield* device.on(atWork());
          yield* app.accounts.addMethod(quick, "one");
          yield* device.failAfter(n);
          const exit = yield* Effect.exit(app.accounts.signOut);
          yield* device.failAfter(Number.POSITIVE_INFINITY);
          if (Exit.isSuccess(exit)) return 0;
          yield* check(app, device);
          return 1;
        }, onDevice),
        { concurrency: 1 }
      );
      const count = failed.filter((n) => n === 1).length;
      expect(count).toBeGreaterThan(5);
      expect(count).toBeLessThan(writes.length);
    });

  const unlocked = Effect.fnUntraced(function* (app: App, file: Attachment.Id) {
    yield* app.accounts.switchTo(ALICE, { last: "lock" });
    yield* Effect.ignore(app.accounts.unlock(quick, "one"));
    yield* expectAllBack(app, file);
    expect(yield* app.accounts.methods).toEqual(["quick"]);
  });

  describe.each([true, false])("on a store with batches: %s", (hasBatches) => {
    it.effect("is finished by the next try, with nothing lost", () =>
      atEachWrite(
        hasBatches,
        Effect.fnUntraced(function* (app) {
          yield* app.accounts.signOut;
          expect(yield* everything).not.toContain(SECRET);
          expect(yield* everything).not.toContain(`"key"`);
          yield* unlocked(app, app.file);
        })
      )
    );

    it.effect("can be given up until it is done, with nothing lost and nothing to unlock", () =>
      atEachWrite(
        hasBatches,
        Effect.fnUntraced(function* (app) {
          const isDone = Arr.some(yield* app.accounts.list, ({ state }) => state === "locked");
          yield* app.accounts.switchTo(ALICE, { last: "keep" });
          // What failed was for the signed-out replica.
          if (isDone) yield* app.accounts.unlock(quick, "one");
          yield* expectAllBack(app, app.file);
          expect(yield* app.accounts.methods).toEqual(["quick"]);
          expect(yield* app.accounts.list).toContainEqual({ identity: ALICE, state: "active" });
        })
      )
    );

    it.effect("is finished as the app next starts, whoever is signed in", () =>
      Effect.forEach(
        [BOB, ALICE],
        (next) =>
          atEachWrite(
            hasBatches,
            Effect.fnUntraced(function* (before, device) {
              // One that got no further than its first write never began.
              const hasBegun = (yield* everything).includes(`"locking"`);
              if (!hasBegun) return;
              const app = yield* device.on(start({ identity: next }));
              const left = yield* everything;
              expect(left).not.toContain(SECRET);
              expect(left).not.toContain(`"key"`);
              expect(yield* app.pending).toEqual([]);
              yield* unlocked(app, before.file);
            }, Effect.scoped)
          ),
        { concurrency: 1, discard: true }
      )
    );
  });
});

describe("a list of accounts from before they could be sealed", () => {
  it.effect("opens as it is, and is sealed from then on", () =>
    Effect.gen(function* () {
      const kv = yield* KeyValueStore.KeyValueStore;
      yield* Effect.gen(function* () {
        const app = yield* start({ identity: ALICE, unlockWith: "none" });
        yield* app.write("a1");
        yield* app.accounts.switchTo(BOB, { last: "lock" });
      }).pipe(Effect.scoped);
      // What an earlier version wrote has no key this one added.
      const book = yield* kv.get("legation/accounts");
      expect(book).not.toMatch(/methods|sealed|locking|besideOwed/);

      const app = yield* start({ identity: BOB });
      yield* app.accounts.switchTo(ALICE, { last: "lock" });
      expect(yield* app.pending).toEqual(["a1"]);
      yield* app.accounts.addMethod(quick, "one");
      yield* app.accounts.signOut;
      expect(yield* everything).not.toContain(SECRET);
      expect(yield* app.accounts.list).toContainEqual({
        identity: Identity.anonymous,
        state: "active",
      });
    }).pipe(Effect.scoped, onDevice)
  );
});
