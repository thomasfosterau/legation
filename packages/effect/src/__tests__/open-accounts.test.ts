/**
 * Open accounts that sync beside the active one (ADR-0050 decision 1), over a real sync server whose
 * notes belong to whoever made them: what reaches each replica, under whose credentials, and what
 * stops one of them alone.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Accounts, Attachment, Client, type Identity, Problems, TransportError } from "../index.js";
import { Subset } from "../internal.js";
import { everything, onDevice } from "./device.js";
import {
  ALICE,
  BOB,
  makeServer,
  mutations,
  nodes,
  notes,
  type Seen,
  sortedIds,
} from "./notes-server.js";

type Server = Effect.Success<ReturnType<typeof makeServer>>;

/** The app as it starts on a device whose open accounts sync. */
const start = Effect.fnUntraced(function* (
  server: Server,
  options: Partial<Accounts.Options> & Pick<Accounts.Options, "identity">
) {
  const queue = yield* Attachment.makeQueue({ types: [], remote: yield* Attachment.memoryRemote });
  const accounts = yield* Accounts.open({
    unlockWith: "none",
    transport: server.transport,
    syncOpen: server.transport,
    ...options,
  });
  const { client, engine, store } = yield* Client.make({
    nodes,
    mutations,
    accounts,
    attachments: { queue },
  });
  yield* client.subscribe(notes);
  yield* engine.pull;

  return {
    accounts,
    client,
    engine,
    write: (id: string, owner: string) => client.mutate("note/set", { id, owner }),
    switchTo: (identity: Identity.Fingerprint, last: Accounts.Last) =>
      accounts
        .switchTo(identity, { last })
        .pipe(Effect.tap(client.subscribe(notes)), Effect.tap(engine.pull)),
    pending: store.pendingCount,
    /** What the active replica holds, without asking the server. */
    held: Effect.map(engine.query(Subset.make(notes)), sortedIds),
  };
});

/** Let what is under way finish, the pauses pokes are gathered in included. */
const settled = Effect.repeat(Effect.andThen(TestClock.adjust("50 millis"), Effect.yieldNow), {
  times: 50,
});

/** What the device holds once `text` is in it: a pull ends in real time, not after a count of turns. */
const arrived = (text: string) =>
  Effect.repeat(Effect.andThen(settled, everything), {
    until: (held) => held.includes(text),
    times: 100,
  });

/** Write one note of `identity`'s on another device, where Carol is signed in. */
const writeElsewhere = (server: Server, identity: Identity.Fingerprint, id: string) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts.open({
      unlockWith: "none",
      identity: "carol",
      transport: server.transport,
    });
    const { client, engine } = yield* Client.make({ nodes, mutations, accounts, sync: false });
    yield* client.mutate("note/set", { id, owner: identity });
    yield* engine.push;
    // Its server tells the others before it closes.
    yield* settled;
  }).pipe(Effect.scoped, onDevice);

/** Alice, then Bob, each with a note of their own, and Alice's account left open. */
const bothOpen = Effect.fnUntraced(function* (server: Server, options?: Partial<Accounts.Options>) {
  const app = yield* start(server, { identity: ALICE, ...options });
  yield* app.write("a1", ALICE);
  yield* settled;
  yield* app.switchTo(BOB, "keep");
  yield* app.write("b1", BOB);
  yield* settled;

  return app;
});

const syncOf = (accounts: Accounts.Accounts, identity: Identity.Fingerprint) =>
  Effect.map(accounts.list, (all) =>
    Array.flatMap(all, (account) => (account.identity === identity ? [account.sync] : []))
  );

const groupsOf = (seen: ReadonlyArray<Seen>, by: string) =>
  Array.dedupe(Array.flatMap(seen, (entry) => (entry.by === by ? [entry.group] : [])));

const offline = () => Effect.fail(new TransportError({ message: "offline" }));

describe("open accounts that sync", () => {
  it.effect("receive a change without a switch to them", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* bothOpen(server);
      expect(yield* syncOf(app.accounts, ALICE)).toEqual(["syncing"]);

      yield* writeElsewhere(server, ALICE, "from-afar");
      yield* writeElsewhere(server, BOB, "b2");
      yield* settled;

      expect(yield* arrived("from-afar")).toContain("from-afar");
      expect(yield* app.held).toEqual(["b1", "b2"]);
      const seen = yield* server.seen;
      expect(Array.intersection(groupsOf(seen, ALICE), groupsOf(seen, BOB))).toEqual([]);
      expect((yield* app.accounts.switchTo(ALICE, { last: "keep" })).transition).toBe("Reset");
      expect(yield* app.held).toEqual(["a1", "from-afar"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("send what was unsent, with their own credentials", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* bothOpen(server, {
        transport: (account) =>
          Effect.map(server.transport(account), (inner) => ({
            ...inner,
            push: () => Effect.fail(new TransportError({ message: "offline" })),
          })),
      });
      const pushed = Array.filter(yield* server.seen, ({ kind }) => kind === "push");
      expect(Array.map(pushed, ({ by, notes: sent }) => [by, sent])).toEqual([[ALICE, ["a1"]]]);
      expect((yield* app.accounts.switchTo(ALICE, { last: "keep" })).transition).toBe("Reset");
      expect(yield* app.pending).toBe(0);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("wait with a write that names a file, which only the active account can send", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* start(server, {
        identity: ALICE,
        transport: (account) =>
          Effect.map(server.transport(account), (inner) => ({ ...inner, push: offline })),
      });
      yield* app.write("a1", ALICE);
      yield* app.write(`att:photo:${crypto.randomUUID()}`, ALICE);
      yield* app.write("a3", ALICE);
      yield* app.switchTo(BOB, "keep");
      yield* settled;
      const pushed = Array.filter(yield* server.seen, ({ kind }) => kind === "push");
      expect(Array.flatMap(pushed, ({ notes: sent = [] }) => sent)).toEqual(["a1"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("go on where the app starts again", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* Effect.scoped(bothOpen(server));
      yield* writeElsewhere(server, ALICE, "from-afar");
      expect(yield* everything).not.toContain("from-afar");
      const app = yield* start(server, { identity: BOB });
      yield* settled;
      expect(yield* arrived("from-afar")).toContain("from-afar");
      expect(yield* app.held).toEqual(["b1"]);
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("stop alone when their credentials are refused, until they are resumed", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const problems: Array<string> = [];
      yield* Effect.gen(function* () {
        const app = yield* bothOpen(server);
        yield* server.revoke(ALICE);
        yield* writeElsewhere(server, ALICE, "missed");
        yield* writeElsewhere(server, BOB, "b2");
        yield* settled;
        expect(yield* syncOf(app.accounts, ALICE)).toEqual(["refused"]);
        expect(problems).toContain("AccountRefused");
        expect(yield* app.held).toEqual(["b1", "b2"]);
        expect(yield* everything).toContain("a1");

        yield* server.restore(ALICE);
        yield* writeElsewhere(server, ALICE, "from-afar");
        yield* settled;
        expect(yield* everything).not.toContain("from-afar");
        yield* app.accounts.resume(ALICE);
        yield* settled;
        expect(yield* syncOf(app.accounts, ALICE)).toEqual(["syncing"]);
        expect(yield* arrived("from-afar")).toContain("from-afar");
      }).pipe(
        Effect.provideService(Problems.Problems, (problem) => {
          problems.push(problem._tag);
        })
      );
    }).pipe(Effect.scoped, onDevice)
  );

  it.effect("stop when their account is removed, or taken up again and locked", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      const app = yield* bothOpen(server);
      yield* app.accounts.remove(ALICE);
      yield* server.seen;
      yield* writeElsewhere(server, BOB, "b2");
      yield* app.switchTo(ALICE, "lock");
      yield* settled;
      expect(yield* syncOf(app.accounts, BOB)).toEqual([undefined]);
      // Nothing is left of what Bob's account was pulled for.
      expect((yield* everything).match(/reads =/g)).toHaveLength(1);
    }).pipe(Effect.scoped, onDevice)
  );
});
