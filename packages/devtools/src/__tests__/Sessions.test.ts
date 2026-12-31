/**
 * Sessions: a devtools server's sessions, fed by Wire frames, link a client's
 * push to the server entries that handled it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  ActivityLog,
  Authorization,
  Backend,
  ClientStore,
  MemoryBackend,
  Mutation,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  InvalidationBus,
  Protocol,
  Subset,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import * as Sessions from "../Sessions.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const rowId = (args: unknown) => Protocol.RowId.make(decodeIdentified(args).id);

const mutators = Mutation.registry([
  {
    mutator: Mutation.make("todo/set", Schema.Unknown),
    local: (args, writer) => writer.put("todos", rowId(args), args),
  },
]);

const group = Protocol.ClientGroupId.make("group-a");

/** A sink that sends each entry through the Wire's text, as a socket does, into `sessions`. */
const wired = (
  sessions: Sessions.Sessions,
  session: string,
  host: ActivityLog.Host
): ActivityLog.Sink => {
  const send = (wire: ActivityLog.Wire) =>
    Option.map(ActivityLog.decodeWire(ActivityLog.encodeWire(wire)), sessions.ingest);
  send({ _tag: "Hello", version: ActivityLog.WIRE_VERSION, session, host });
  return { record: (entry) => send({ _tag: "Frame", session, entry }) };
};

/** A sync server and a client engine over the loopback transport, each logging to its own session. */
const setup = Effect.fn("setup")(function* (sessions: Sessions.Sessions) {
  const backend = yield* MemoryBackend.make({
    "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", rowId(args), args)),
  });
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess),
    Effect.provideService(
      ActivityLog.ActivityLog,
      ActivityLog.make(wired(sessions, "server", "server"))
    )
  );
  const transport = yield* Transport.makeInMemory(handler, group);
  return yield* ClientEngine.make({ clientId: "client-a", clientGroupId: group, mutators }).pipe(
    Effect.provideService(ClientStore.ClientStore, yield* ClientStore.makeMemory),
    Effect.provideService(Transport.ClientTransport, transport),
    Effect.provideService(
      ActivityLog.ActivityLog,
      ActivityLog.make(wired(sessions, "client", "test"))
    )
  );
});

describe("Sessions", () => {
  it.effect("records a client and a server session and links a push to its handling", () =>
    Effect.gen(function* () {
      const sessions = yield* Sessions.make();
      const engine = yield* setup(sessions);
      yield* engine.subscribe(Subset.make({ collection: "todos" }));
      yield* engine.mutate("todo/set", { id: "1", title: "t" });
      yield* engine.push;
      yield* engine.pull;
      yield* TestClock.adjust(0);

      const listed = yield* sessions.list;
      expect(listed.map((info) => info.session)).toEqual(["client", "server"]);
      expect(listed[0]).toMatchObject({
        host: "test",
        connected: true,
        clientGroupId: "group-a",
        clientId: "client-a",
      });
      expect(listed[1]).toMatchObject({ host: "server", connected: true });
      expect(listed[1]?.clientGroupId).toBeUndefined();

      const client = yield* sessions.entries("client");
      const push = Array.findFirst(client, (entry) => Predicate.isTagged(entry, "PushStarted"));
      expect(Option.isSome(push)).toBe(true);
      if (Option.isNone(push)) return;
      const handled = yield* sessions.handledBy("client", push.value.seq);
      expect(handled.map(({ session, entry }) => [session, entry._tag])).toEqual([
        ["server", "PushReceived"],
        ["server", "PushHandled"],
      ]);
      const back = yield* sessions.pushOf("server", handled[1]?.entry.seq ?? 0);
      expect(back).toEqual([{ session: "client", entry: push.value }]);
      // A pull is not a push.
      const pull = Array.findFirst(client, (entry) => Predicate.isTagged(entry, "PullStarted"));
      expect(
        yield* sessions.handledBy(
          "client",
          Option.getOrElse(
            Option.map(pull, (pullStarted) => pullStarted.seq),
            () => 0
          )
        )
      ).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.effect("a replayed frame is ignored, and the start outlives the buffer", () =>
    Effect.gen(function* () {
      const sessions = yield* Sessions.make({ size: 2 });
      const sink = sessions.sink({ session: "s", host: "test" });
      const log = ActivityLog.make(sink);
      const record = (entry: ActivityLog.Input) => ActivityLog.recordTo(log, () => entry);
      yield* record({ _tag: "EngineStarted", clientGroupId: "g", clientId: "c" });
      yield* record({ _tag: "PokeReceived" });
      yield* record({ _tag: "PokeReceived" });
      yield* record({ _tag: "PokeReceived" });
      const before = yield* sessions.revision;
      const [, last] = yield* sessions.entries("s");
      if (last !== undefined) sink.record(last);
      expect(yield* sessions.revision).toBe(before);
      expect((yield* sessions.entries("s")).map((entry) => entry.seq)).toEqual([1, 3, 4]);
      expect((yield* sessions.list)[0]?.clientGroupId).toBe("g");
    }).pipe(Effect.scoped)
  );

  it.effect(
    "a closed session is kept until enough newer ones close, and changes are signalled",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Sessions.make({ keepClosed: 1 });
        const fiber = yield* Effect.forkChild(Stream.runCollect(Stream.take(sessions.changes, 3)));
        yield* TestClock.adjust(0);
        sessions.sink({ session: "a", host: "test" });
        sessions.sink({ session: "b", host: "test" });
        sessions.disconnect("a");
        expect(yield* Fiber.join(fiber)).toEqual([1, 2, 3]);
        sessions.disconnect("b");
        const listed = yield* sessions.list;
        expect(listed.map((info) => [info.session, info.connected])).toEqual([["b", false]]);
        // A reconnect reopens a session.
        sessions.ingest({
          _tag: "Hello",
          version: ActivityLog.WIRE_VERSION,
          session: "b",
          host: "test",
        });
        expect((yield* sessions.list)[0]?.connected).toBe(true);
      }).pipe(Effect.scoped)
  );
});
