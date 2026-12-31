/**
 * ActivityLog sessions: the sync server records to its own log, and a socket
 * sink streams a session to a devtools server as Wire frames.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as ActivityLog from "../ActivityLog.js";
import * as Hash from "../Hash.js";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngine from "../ClientEngine.js";
import * as ClientStore from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import { MutationRejected } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { idOf, stringField } from "./shapes.js";

const SECRET = "secret-title";
const titleOf = stringField("title");

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (todo: { readonly id: string }, writer) =>
      writer.put("todos", RowId.make(todo.id), todo),
  },
]);

const group = ClientGroupId.make("group-a");

/** A server over a memory backend that rejects a todo titled "reject", built under `log`. */
const makeServer = (log: ActivityLog.ActivityLog, options?: SyncServer.SyncServerOptions) =>
  Effect.gen(function* () {
    const backend = yield* MemoryBackend.make({
      "todo/set": (args, writer) =>
        titleOf(args) === "reject"
          ? Effect.fail(new MutationRejected({ reason: "no" }))
          : Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
    });
    return yield* SyncServer.makeWith(options).pipe(
      Effect.provideService(Backend, backend),
      Effect.provideService(
        Authorization.AuthPolicy,
        Authorization.policy(
          { todos: Authorization.allowAll },
          { collections: Authorization.filtersUnchecked }
        )
      ),
      Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
      Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess),
      Effect.provideService(ActivityLog.ActivityLog, log)
    );
  });

const makeClient = (handler: ServerHandler, log: ActivityLog.ActivityLog) =>
  Effect.gen(function* () {
    const store = yield* ClientStore.makeMemory;
    const transport = yield* makeInMemory(handler, group);
    return yield* ClientEngine.make({ clientId: "client-a", clientGroupId: group, mutators }).pipe(
      Effect.provideService(ClientStore.ClientStore, store),
      Effect.provideService(ClientTransport, transport),
      Effect.provideService(ActivityLog.ActivityLog, log)
    );
  });

const ofTag = <T extends ActivityLog.Entry["_tag"]>(
  entries: ReadonlyArray<ActivityLog.Entry>,
  tag: T
): ReadonlyArray<Extract<ActivityLog.Entry, { readonly _tag: T }>> =>
  Array.filter(
    entries,
    (entry): entry is Extract<ActivityLog.Entry, { readonly _tag: T }> => entry._tag === tag
  );

describe("ActivityLog server entries", () => {
  it.effect("the server records to its own log, caused by its own entries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverLog = yield* ActivityLog.memory();
        const clientLog = yield* ActivityLog.memory();
        const handler = yield* makeServer(ActivityLog.make(serverLog));
        const engine = yield* makeClient(handler, ActivityLog.make(clientLog));
        yield* engine.subscribe(Subset.make({ collection: "todos" }));
        yield* engine.mutate("todo/set", { id: "1", title: SECRET });
        yield* engine.mutate("todo/set", { id: "2", title: "reject" });
        yield* engine.push;
        yield* engine.pull;
        yield* TestClock.adjust(0);

        const client = yield* clientLog.entries;
        expect(client[0]).toMatchObject({
          _tag: "EngineStarted",
          clientGroupId: "group-a",
          clientId: "client-a",
        });
        expect(ofTag(client, "PushStarted")[0]?.clientId).toBe("client-a");
        expect(
          Array.filter(client, (entry) => entry._tag.startsWith("Push") && "clientGroupId" in entry)
        ).toEqual([]);

        const server = yield* serverLog.entries;
        const [received] = ofTag(server, "PushReceived");
        expect(received?.cause).toBeUndefined();
        expect(received?.mutations).toEqual([
          { clientId: "client-a", mutationId: 1, mutator: "todo/set" },
          { clientId: "client-a", mutationId: 2, mutator: "todo/set" },
        ]);
        const [handled] = ofTag(server, "PushHandled");
        expect(handled?.cause).toBe(received?.seq);
        expect(handled?.outcomes).toEqual([
          { clientId: "client-a", mutationId: 1, outcome: "applied" },
          { clientId: "client-a", mutationId: 2, outcome: "rejected" },
        ]);
        expect(ofTag(server, "ClientGroupCreated")).toHaveLength(1);
        const served = ofTag(server, "PullServed");
        const last = served[served.length - 1];
        expect(last?.clientGroupId).toBe("group-a");
        expect(last?.cookieFrom).toBe(served[served.length - 2]?.cookie);
        expect(last?.rows).toEqual([{ collection: "todos", id: "1" }]);
        expect(last?.cvrRows).toBe(1);
        // Entries name rows and mutations, never their values.
        expect(Hash.canonicalJson([...server, ...client])).not.toContain(SECRET);
      })
    )
  );

  it.effect("a refused request is recorded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverLog = yield* ActivityLog.memory();
        const handler = yield* makeServer(ActivityLog.make(serverLog), {
          acceptSchemaVersion: () => false,
        });
        yield* Effect.flip(handler.handlePull({ clientGroupId: group, subscriptions: [] }));
        const [failed] = ofTag(yield* serverLog.entries, "RequestFailed");
        expect(failed).toMatchObject({
          clientGroupId: "group-a",
          operation: "pull",
          error: { _tag: "VersionNotSupportedError" },
        });
      })
    )
  );
});

// ─── The socket sink ──────────────────────────────────────────────────

/** A WebSocket that opens at once and keeps what it is sent. */
class FakeWebSocket implements Socket.WebSocketLike {
  readyState = 1;
  readonly sent: Array<string> = [];
  private readonly listeners = new Map<string, Set<(event: never) => void>>();
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: never) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event: never) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  send(data: string | Uint8Array) {
    if (Predicate.isString(data)) this.sent.push(data);
  }
  close() {
    this.drop();
  }
  /** Lose the connection, as a server going away does. */
  drop() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    // SAFETY: the socket reads only `code` and `reason` from a close event.
    const event = { code: 1006, reason: "gone" } as never;
    this.listeners.get("close")?.forEach((listener) => listener(event));
  }
}

/** Let the sink's writer fiber drain its queue. */
const settle = Effect.replicateEffect(TestClock.adjust(0), 10, { discard: true });

const tagsOf = (socket: FakeWebSocket | undefined) =>
  Array.map(socket?.sent ?? [], (text) =>
    Option.match(ActivityLog.decodeWire(text), {
      onNone: () => "invalid",
      onSome: (wire) => (Predicate.isTagged(wire, "Hello") ? "Hello" : wire.entry._tag),
    })
  );

describe("ActivityLog.socket", () => {
  it.effect("sends a Hello, then frames, and replays the session on a new connection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sockets: Array<FakeWebSocket> = [];
        const constructor = Layer.succeed(Socket.WebSocketConstructor)((url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        });
        const context = yield* Layer.build(
          ActivityLog.layerSocket({
            server: "http://127.0.0.1:9999",
            session: "s1",
            host: "test",
            size: 2,
          }).pipe(Layer.provide(constructor))
        );
        const record = (entry: ActivityLog.Input) =>
          ActivityLog.record(() => entry).pipe(Effect.provideContext(context));
        yield* record({ _tag: "EngineStarted", clientGroupId: "g", clientId: "c" });
        yield* TestClock.adjust(0);
        yield* record({ _tag: "PokeReceived" });
        yield* record({ _tag: "PullStarted", trigger: "manual" });
        yield* record({ _tag: "PokeReceived", reason: "late" });
        yield* settle;

        expect(sockets[0]?.url).toBe("ws://127.0.0.1:9999/log");
        expect(tagsOf(sockets[0])).toEqual([
          "Hello",
          "EngineStarted",
          "PokeReceived",
          "PullStarted",
          "PokeReceived",
        ]);
        expect(ActivityLog.decodeWire(sockets[0]?.sent[0] ?? "")).toEqual(
          Option.some({
            _tag: "Hello",
            version: ActivityLog.WIRE_VERSION,
            session: "s1",
            host: "test",
          })
        );

        sockets[0]?.drop();
        yield* TestClock.adjust("1 second");
        // The start outlives the two-frame buffer.
        expect(tagsOf(sockets[1])).toEqual([
          "Hello",
          "EngineStarted",
          "PullStarted",
          "PokeReceived",
        ]);
      })
    )
  );
});
