/**
 * Presence over the in-process hub and the loopback transport (ADR-0043): states reach the other
 * peers, a late joiner starts complete, a hidden row is refused, silent peers expire on the clock,
 * a reconnect re-announces, a revoked read ends the membership, and a carrier without presence
 * says so.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Client from "../Client.js";
import * as Cvr from "../Cvr.js";
import { PresenceRejected } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Node from "../Node.js";
import * as Predicate from "../Predicate.js";
import * as Presence from "../Presence.js";
import { ClientGroupId, MutationId, type PresenceOp, RowId } from "../Protocol.js";
import * as SyncServer from "../SyncServer.js";
import * as Transport from "../Transport.js";
import { defined } from "./defined.js";
import { idOf } from "./shapes.js";

const Doc = Node.make("docs", { attributes: { title: Schema.String, open: Schema.Boolean } });

const Cursor = Presence.make("cursors", {
  on: Doc,
  state: Schema.Struct({ name: Schema.String, at: Schema.Int }),
  ttl: "10 seconds",
});

const handlers = {
  "doc/set": (args, writer) => Effect.asVoid(writer.put("docs", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

/** The identity a request's `Authorization` header names. */
const byHeader: Authorization.IdentityResolver = {
  resolve: ({ credentials }) =>
    Effect.succeed(Option.getOrUndefined(credentials.header("Authorization"))),
};
const signedInAs = (identity: string): Transport.HandleOptions => ({
  credentials: Option.some(Authorization.credentialsFromHeaders({ authorization: identity })),
});

/** A server over two docs, `open` and `closed`; `hideAll` makes every doc unreadable, as they are to `banned`. */
const makeServer = Effect.fn("makeServer")(function* () {
  const hideAll = yield* Ref.make(false);
  const backend = yield* MemoryBackend.make(handlers);
  const policy = Authorization.policy(
    {
      docs: ({ identity }) =>
        Effect.map(Ref.get(hideAll), (hidden) =>
          hidden || identity === "banned"
            ? Predicate.eq("id", "nothing")
            : Predicate.eq("open", true)
        ),
    },
    { collections: Authorization.filtersUnchecked }
  );
  const handler = yield* SyncServer.makeWith({ presence: [Cursor] }).pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(Authorization.AuthPolicy, policy),
    Effect.provideService(Authorization.IdentityResolver, byHeader),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
  yield* handler.handlePush({
    clientGroupId: ClientGroupId.make("seed"),
    mutations: [
      {
        clientId: "s",
        mutationId: MutationId.make(1),
        mutator: "doc/set",
        args: { id: "open", title: "a", open: true },
        createdAt: 0,
      },
      {
        clientId: "s",
        mutationId: MutationId.make(2),
        mutator: "doc/set",
        args: { id: "closed", title: "b", open: false },
        createdAt: 0,
      },
    ],
  });

  return { handler, hideAll };
});

const connect = (handler: Transport.ServerHandler, group: string) =>
  Effect.map(Transport.makeInMemory(handler, ClientGroupId.make(group)), (transport) => ({
    transport,
    clientGroupId: ClientGroupId.make(group),
  }));

/** The latest map a handle's `observe` emitted, and how it ended. */
const watch = <A>(handle: Presence.Handle<A>) =>
  Effect.gen(function* () {
    const latest = yield* Ref.make(HashMap.empty<string, A>());
    const fiber = yield* Stream.runForEach(handle.observe, (peers) => Ref.set(latest, peers)).pipe(
      Effect.exit,
      Effect.forkScoped
    );

    return {
      states: Effect.map(Ref.get(latest), (peers) => Array.fromIterable(HashMap.values(peers))),
      fiber,
    };
  });

const settle = TestClock.adjust("1 millis");

describe("Presence", () => {
  it.effect("sends a peer's state to the other peers, never back to itself", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const ada = yield* Presence.join(yield* connect(handler, "ada"), Cursor, "open");
      const bea = yield* Presence.join(yield* connect(handler, "bea"), Cursor, "open");
      const adaSees = yield* watch(ada);
      const beaSees = yield* watch(bea);
      yield* ada.set({ name: "Ada", at: 3 });
      yield* settle;
      expect(yield* beaSees.states).toEqual([{ name: "Ada", at: 3 }]);
      expect(yield* adaSees.states).toEqual([]);

      yield* ada.set({ name: "Ada", at: 4 });
      yield* ada.set({ name: "Ada", at: 9 });
      yield* TestClock.adjust("100 millis");
      expect(yield* beaSees.states).toEqual([{ name: "Ada", at: 9 }]);
    }).pipe(Effect.scoped)
  );

  it.effect("names no client group, and lets no other group move a peer", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const ada = yield* Presence.join(yield* connect(handler, "group-ada"), Cursor, "open", {
        slot: "tab-1",
      });
      yield* ada.set({ name: "Ada", at: 1 });
      yield* settle;
      const mallory = ClientGroupId.make("group-mallory");
      const send = (op: PresenceOp, peer: string, clock: number) =>
        defined(handler.handlePresence)({
          clientGroupId: mallory,
          channel: "cursors",
          id: RowId.make("open"),
          peer,
          clock,
          op,
        });
      const [seen] = (yield* send({ _tag: "Join" }, "mallory", 1)).peers;
      const peer = defined(seen).peer;
      expect(peer).not.toContain("group-ada");
      yield* send({ _tag: "Set", state: { name: "Not Ada", at: 0 } }, peer, 1000);
      const { peers } = yield* send({ _tag: "Leave" }, peer, 1001);
      expect(peers.map((entry) => entry.state)).toEqual([{ name: "Ada", at: 1 }]);
    }).pipe(Effect.scoped)
  );

  it.effect("does not let a group's name stand in for who joined as it", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const group = ClientGroupId.make("shared-browser");
      const send = (op: PresenceOp, clock: number, as: string) =>
        defined(handler.handlePresence)(
          {
            clientGroupId: group,
            channel: "cursors",
            id: RowId.make("open"),
            peer: "tab",
            clock,
            op,
          },
          signedInAs(as)
        );
      const heard = yield* Ref.make(0);
      yield* Stream.runForEach(defined(handler.presenceFrames)(group, signedInAs("banned")), () =>
        Ref.update(heard, (count) => count + 1)
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* send({ _tag: "Set", state: { name: "Ada", at: 1 } }, 1, "ada");

      expect(yield* Effect.flip(send({ _tag: "Join" }, 2, "banned"))).toMatchObject({
        reason: "Forbidden",
      });
      yield* send({ _tag: "Leave" }, 3, "bea");
      const { peers } = yield* send({ _tag: "Join" }, 4, "bea");
      expect(peers.map((entry) => entry.state)).toEqual([{ name: "Ada", at: 1 }]);
      yield* settle;
      expect(yield* Ref.get(heard)).toBe(0);
    }).pipe(Effect.scoped)
  );

  it.effect("keeps a peer's id its own after it leaves", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const send = (group: string, op: PresenceOp, peer: string, clock: number) =>
        defined(handler.handlePresence)({
          clientGroupId: ClientGroupId.make(group),
          channel: "cursors",
          id: RowId.make("open"),
          peer,
          clock,
          op,
        });
      const state = { name: "Ada", at: 1 };
      const ada = defined((yield* send("ada", { _tag: "Set", state }, "tab", 1)).self);
      yield* send("ada", { _tag: "Leave" }, "tab", 2);
      const claimed = yield* send("mallory", { _tag: "Set", state }, ada, 1000);
      expect(claimed.peers.map((entry) => entry.peer)).not.toContain(ada);
    }).pipe(Effect.scoped)
  );

  it.effect("bounds what one member can store, and stores only what the channel declares", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const set = (peer: string, state: unknown) =>
        defined(handler.handlePresence)({
          clientGroupId: ClientGroupId.make("ada"),
          channel: "cursors",
          id: RowId.make("open"),
          peer,
          clock: 1,
          op: { _tag: "Set", state },
        });
      const { peers } = yield* set("0", { name: "Ada", at: 1, extra: "x".repeat(100) });
      expect(peers.map((entry) => entry.state)).toEqual([{ name: "Ada", at: 1 }]);
      const refused = { reason: "Invalid" };
      expect(yield* Effect.flip(set("1", { name: "x".repeat(20_000), at: 1 }))).toMatchObject(
        refused
      );
      const outcomes = yield* Effect.forEach(
        Array.range(1, 100),
        (count) => Effect.exit(set(String(count), { name: "Ada", at: count })),
        { concurrency: 1 }
      );
      expect(outcomes.filter(Exit.isSuccess)).toHaveLength(63);
    }).pipe(Effect.scoped)
  );

  it.effect("gives a late joiner the current state", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const ada = yield* Presence.join(yield* connect(handler, "ada"), Cursor, "open");
      yield* ada.set({ name: "Ada", at: 1 });
      yield* settle;
      const cyd = yield* Presence.join(yield* connect(handler, "cyd"), Cursor, "open");
      const cydSees = yield* watch(cyd);
      yield* settle;
      expect(yield* cydSees.states).toEqual([{ name: "Ada", at: 1 }]);
    }).pipe(Effect.scoped)
  );

  it.effect("refuses a row the session cannot read", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const hidden = yield* Effect.flip(
        Presence.join(yield* connect(handler, "ada"), Cursor, "closed")
      );
      expect(hidden._tag).toBe("PresenceRejected");
      const missing = yield* Effect.flip(
        Presence.join(yield* connect(handler, "ada"), Cursor, "nowhere")
      );
      expect(missing._tag).toBe("PresenceRejected");
    }).pipe(Effect.scoped)
  );

  it.effect("expires a silent peer, and shows it again when it reconnects", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const adaLink = yield* connect(handler, "ada");
      const ada = yield* Presence.join(adaLink, Cursor, "open");
      const bea = yield* Presence.join(yield* connect(handler, "bea"), Cursor, "open");
      const beaSees = yield* watch(bea);
      yield* ada.set({ name: "Ada", at: 1 });
      yield* settle;
      expect(yield* beaSees.states).toHaveLength(1);

      yield* adaLink.transport.setOnline(false);
      yield* TestClock.adjust("11 seconds");
      expect(yield* beaSees.states).toEqual([]);

      yield* adaLink.transport.setOnline(true);
      yield* settle;
      expect(yield* beaSees.states).toEqual([{ name: "Ada", at: 1 }]);
    }).pipe(Effect.scoped)
  );

  it.effect("keeps a heartbeating peer listed past the ttl", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const ada = yield* Presence.join(yield* connect(handler, "ada"), Cursor, "open");
      const bea = yield* Presence.join(yield* connect(handler, "bea"), Cursor, "open");
      const beaSees = yield* watch(bea);
      yield* ada.set({ name: "Ada", at: 1 });
      yield* TestClock.adjust("35 seconds");
      expect(yield* beaSees.states).toEqual([{ name: "Ada", at: 1 }]);
    }).pipe(Effect.scoped)
  );

  it.effect("removes a peer that leaves or closes its scope", () =>
    Effect.gen(function* () {
      const { handler } = yield* makeServer();
      const bea = yield* Presence.join(yield* connect(handler, "bea"), Cursor, "open");
      const beaSees = yield* watch(bea);
      const adaScope = yield* Scope.make();
      const ada = yield* Presence.join(yield* connect(handler, "ada"), Cursor, "open").pipe(
        Scope.provide(adaScope)
      );
      yield* ada.set({ name: "Ada", at: 1 });
      yield* settle;
      yield* ada.leave;
      yield* settle;
      expect(yield* beaSees.states).toEqual([]);

      yield* ada.set({ name: "Ada", at: 2 });
      yield* TestClock.adjust("100 millis");
      expect(yield* beaSees.states).toHaveLength(1);
      yield* Scope.close(adaScope, Exit.void);
      yield* settle;
      expect(yield* beaSees.states).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.effect("ends the membership when a renewal finds the row hidden", () =>
    Effect.gen(function* () {
      const { handler, hideAll } = yield* makeServer();
      const ada = yield* Presence.join(yield* connect(handler, "ada"), Cursor, "open");
      const adaSees = yield* watch(ada);
      yield* Ref.set(hideAll, true);
      yield* TestClock.adjust("6 seconds");
      const ended = yield* Fiber.await(adaSees.fiber);
      const reason =
        Exit.isSuccess(ended) && Exit.isFailure(ended.value)
          ? Cause.squash(ended.value.cause)
          : undefined;
      expect(reason).toBeInstanceOf(PresenceRejected);
    }).pipe(Effect.scoped)
  );

  it.effect("reports a carrier without presence instead of an empty room", () =>
    Effect.gen(function* () {
      const offline = yield* Effect.flip(
        Presence.join(
          { transport: Transport.offline, clientGroupId: ClientGroupId.make("ada") },
          Cursor,
          "open"
        )
      );
      expect(offline._tag).toBe("PresenceUnavailable");
      const { client } = yield* Client.make({ nodes: Node.registry([Doc]), mutations: [] });
      const viaClient = yield* Effect.flip(client.presence(Cursor, "open"));
      expect(viaClient._tag).toBe("PresenceUnavailable");
    }).pipe(Effect.scoped)
  );
});
