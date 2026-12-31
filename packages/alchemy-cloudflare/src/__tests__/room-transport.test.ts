/**
 * RoomTransport's HTTP tier runs on Effect's Fetch `HttpClient`. Each request is a JSON POST
 * with the app's headers and no trace-propagation headers (a cross-origin room would otherwise
 * need `b3` / `traceparent` in its CORS allowance), and each answer is decoded through the
 * protocol's response schema. The fetch is swapped through `FetchHttpClient.Fetch`, and the poke
 * socket's constructor through `Socket.WebSocketConstructor`, so no global is touched; reconnect
 * backoff runs on the `TestClock`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import { ClientStore, Mutation, Transport, TransportError } from "@thomasfosterau/legation";
import * as RoomProtocol from "../RoomProtocol.js";
import * as RoomTransport from "../RoomTransport.js";
import { defined } from "./defined.js";
import { ClientEngine, Protocol } from "@thomasfosterau/legation/internal";

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
}

/** A fetch that records each request into `sent` and answers `respond`'s response. */
const recordingFetch =
  (sent: Array<Sent>, respond: () => Response): typeof globalThis.fetch =>
  async (input, init) => {
    const request = new Request(input, init);
    const body: unknown = await request.json();
    sent.push({ url: request.url, method: request.method, headers: request.headers, body });
    return respond();
  };

/** A fetch that hangs until the transport aborts the request. */
const hung: typeof globalThis.fetch = (_input, init) =>
  new Promise((_, reject) =>
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
  );

const transport = RoomTransport.make({
  url: "https://rooms.example.com/sync",
  headers: { authorization: "Bearer session" },
});

describe("RoomTransport HTTP", () => {
  it.effect("posts JSON with the app's headers and no trace headers, and decodes the answer", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const fetch = recordingFetch(sent, () => Response.json({ lastMutationIds: { c1: 3 } }));
      const request = { clientGroupId: Protocol.ClientGroupId.make("g1"), mutations: [] };
      const response = yield* transport
        .push(request)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.withSpan("caller"));
      expect(response).toEqual({ lastMutationIds: { c1: 3 } });
      const [only] = sent;
      const one = defined(only);
      expect(one.url).toBe("https://rooms.example.com/sync/push");
      expect(one.method).toBe("POST");
      expect(one.headers.get("content-type")).toBe("application/json");
      expect(one.headers.get("authorization")).toBe("Bearer session");
      expect(one.headers.has("traceparent")).toBe(false);
      expect(one.headers.has("b3")).toBe(false);
      expect(one.body).toEqual(request);
    })
  );

  it.effect("a non-2xx answer fails with the room's stated error", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const fetch = recordingFetch(sent, () =>
        Response.json({ error: "bad cookie" }, { status: 400 })
      );
      const exit = yield* transport
        .pull({ clientGroupId: Protocol.ClientGroupId.make("g1"), subscriptions: [] })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.exit);
      expect(exit).toEqual(Exit.fail(new TransportError({ message: "bad cookie" })));
    })
  );

  it.effect("a non-2xx answer without a JSON error names the route and status", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const fetch = recordingFetch(sent, () => new Response("down", { status: 503 }));
      const exit = yield* defined(transport.read)({
        clientGroupId: Protocol.ClientGroupId.make("g1"),
        subsets: [],
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.exit);
      expect(exit).toEqual(Exit.fail(new TransportError({ message: "room /read answered 503" })));
    })
  );

  it.effect("an answer that is not the protocol's response fails as a TransportError", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const fetch = recordingFetch(sent, () => Response.json({ rows: "nope" }));
      const error = yield* defined(transport.read)({
        clientGroupId: Protocol.ClientGroupId.make("g1"),
        subsets: [],
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.flip);
      expect(error).toBeInstanceOf(TransportError);
      expect(error.message).toBe("room /read answer is invalid");
    })
  );

  it.effect("a request the room never answers fails as a TransportError after the bound", () =>
    Effect.gen(function* () {
      const bounded = RoomTransport.make({
        url: "https://rooms.example.com/sync",
        requestTimeout: "5 seconds",
      });
      const fiber = yield* bounded
        .push({ clientGroupId: Protocol.ClientGroupId.make("g1"), mutations: [] })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, hung), Effect.flip, Effect.forkChild);
      yield* settle;
      yield* TestClock.adjust("4 seconds");
      yield* settle;
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(fiber);
      expect(error).toBeInstanceOf(TransportError);
      expect(error.message).toBe("room /push timed out after 5s");
    })
  );
});

type Listener = (event: Socket.WebSocketEvent) => void;

/** A WebSocket the test opens, messages and drops by hand. */
class FakeSocket implements Socket.WebSocketLike {
  readyState = 0;
  private listeners: ReadonlyArray<readonly [string, Listener]> = [];
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: Listener) {
    this.listeners = [...this.listeners, [type, listener]];
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners = Array.filter(
      this.listeners,
      ([text, candidate]) => text !== type || candidate !== listener
    );
  }
  readonly sent: Array<string> = [];
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code });
  }
  open() {
    this.readyState = 1;
    this.emit("open", {});
  }
  message(data = "poke") {
    this.emit("message", { data });
  }
  drop() {
    this.close(1006);
  }
  private emit(type: string, event: Socket.WebSocketEvent) {
    Array.forEach(this.listeners, ([text, listener]) => {
      if (text === type) listener(event);
    });
  }
}

/** Let forked fibres run to their next suspension. */
const settle = Effect.repeat(Effect.yieldNow, { times: 20 });

/** Run `options`' poke stream over fake sockets, counting frame pokes and connect pokes apart. */
const runPokes = (options: Partial<RoomTransport.MakeOptions> = {}) =>
  Effect.gen(function* () {
    const sockets: Array<FakeSocket> = [];
    const construct = (url: string) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    };
    const pokes = yield* Ref.make(0);
    const connects = yield* Ref.make(0);
    const room = RoomTransport.make({ url: "https://rooms.example.com/sync", ...options });
    const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* room.socketStatusChanges.pipe(
      Stream.runForEach((status) => Ref.update(statuses, Array.append(status))),
      Effect.forkChild
    );
    yield* settle;
    const fiber = yield* room.pokes.pipe(
      Stream.runForEach((poke) =>
        Ref.update(poke.reason === "connect" ? connects : pokes, (count) => count + 1)
      ),
      Effect.provideService(Socket.WebSocketConstructor, construct),
      Effect.forkChild
    );
    yield* settle;

    const last = () => defined(sockets.at(-1));
    return { sockets, pokes, connects, fiber, last, room, statuses };
  });

/** Advance the clock by `millis` and let the stream react. */
const advance = (millis: number) => Effect.andThen(TestClock.adjust(millis), settle);

describe("RoomTransport poke socket", () => {
  it.effect("dials the socket route, and turns each frame into one poke", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      expect(run.sockets.map((socket) => socket.url)).toEqual([
        "wss://rooms.example.com/sync/socket",
      ]);
      run.last().open();
      yield* settle;
      run.last().message();
      run.last().message();
      yield* settle;
      expect(yield* Ref.get(run.pokes)).toBe(2);
      yield* Fiber.interrupt(run.fiber);
      expect(run.last().readyState).toBe(3);
    })
  );

  it.effect("names its client group on the socket, and passes a streamed patch on", () =>
    Effect.gen(function* () {
      const sockets: Array<FakeSocket> = [];
      const construct = (url: string) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      };
      const room = RoomTransport.make({
        url: "https://rooms.example.com/sync",
        clientGroupId: Protocol.ClientGroupId.make("group a"),
      });
      const seen = yield* Ref.make<ReadonlyArray<Protocol.Poke>>([]);
      const fiber = yield* room.pokes.pipe(
        Stream.runForEach((poke) => Ref.update(seen, Array.append(poke))),
        Effect.provideService(Socket.WebSocketConstructor, construct),
        Effect.forkChild
      );
      yield* settle;
      const socket = defined(sockets.at(-1));
      expect(socket.url).toBe("wss://rooms.example.com/sync/socket?clientGroupId=group+a");
      socket.open();
      yield* settle;
      const streamed = {
        baseCookie: "c1",
        response: { cookie: "c2", patch: [], lastMutationIds: {} },
      };
      socket.message(RoomProtocol.encodePokeFrame({ type: "poke", streamed }));
      socket.message(RoomProtocol.encodePokeFrame({ type: "poke" }));
      socket.message("not json");
      yield* settle;
      // The subscription's and the open's connect pokes, then one per frame.
      expect((yield* Ref.get(seen)).slice(2)).toEqual([{ streamed }, {}, {}]);
      yield* Fiber.interrupt(fiber);
    })
  );

  it.effect("re-dials with linear backoff that restarts once a socket opens", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      run.last().open();
      yield* settle;
      run.last().drop();
      yield* advance(999);
      expect(run.sockets).toHaveLength(1);
      yield* advance(1);
      expect(run.sockets).toHaveLength(2);
      // The second socket never opens: the next wait is two seconds.
      run.last().drop();
      yield* advance(1999);
      expect(run.sockets).toHaveLength(2);
      yield* advance(1);
      expect(run.sockets).toHaveLength(3);
      // The third socket opens: the backoff restarts at one second.
      run.last().open();
      yield* settle;
      run.last().message();
      yield* settle;
      run.last().drop();
      yield* advance(1000);
      expect(run.sockets).toHaveLength(4);
      expect(yield* Ref.get(run.pokes)).toBe(1);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("a socket that opens and closes before any poke re-dials at the initial delay", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      run.last().drop();
      yield* advance(1000);
      run.last().drop();
      yield* advance(2000);
      expect(run.sockets).toHaveLength(3);
      // A quiet room: the socket opens, then closes with no frame.
      run.last().open();
      yield* settle;
      run.last().drop();
      yield* advance(999);
      expect(run.sockets).toHaveLength(3);
      yield* advance(1);
      expect(run.sockets).toHaveLength(4);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("drops and re-dials a socket that answers no ping within the timeout", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      run.last().open();
      yield* settle;
      yield* advance(5000);
      expect(run.last().sent).toEqual(["ping"]);
      expect(yield* run.room.socketStatus).toBe("connected");
      // No pong: the next ping tick finds the socket silent and drops it.
      yield* advance(5000);
      expect(run.sockets[0]?.readyState).toBe(3);
      expect(yield* run.room.socketStatus).toBe("connecting");
      yield* advance(1000);
      expect(run.sockets).toHaveLength(2);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("a socket answering pongs stays connected, and a pong is not a poke", () =>
    Effect.gen(function* () {
      const run = yield* runPokes({ pingInterval: 2000, pingTimeout: 3000 });
      run.last().open();
      yield* settle;
      yield* Effect.forEach(
        Array.range(1, 30),
        () =>
          Effect.andThen(
            advance(2000),
            Effect.sync(() => run.last().message("pong"))
          ),
        { concurrency: 1, discard: true }
      );
      expect(run.sockets).toHaveLength(1);
      expect(run.last().sent.length).toBeGreaterThanOrEqual(30);
      expect(yield* run.room.socketStatus).toBe("connected");
      expect(yield* Ref.get(run.pokes)).toBe(0);
      // Pokes still count as liveness.
      yield* Effect.forEach(
        Array.range(1, 5),
        () =>
          Effect.andThen(
            advance(2000),
            Effect.sync(() => run.last().message())
          ),
        { concurrency: 1, discard: true }
      );
      expect(run.sockets).toHaveLength(1);
      expect(yield* Ref.get(run.pokes)).toBe(5);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("a renewal closes the socket and dials the next without waiting", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      const first = run.last();
      first.open();
      yield* settle;
      yield* run.room.renew ?? Effect.void;
      yield* settle;
      expect(first.readyState).toBe(3);
      expect(run.sockets).toHaveLength(2);
      // A session that changes again during the dial replaces that socket too.
      yield* run.room.renew ?? Effect.void;
      run.last().open();
      yield* settle;
      expect(run.sockets).toHaveLength(3);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("caps the backoff at maxReconnectDelay", () =>
    Effect.gen(function* () {
      const run = yield* runPokes({ maxReconnectDelay: Duration.millis(1500) });
      run.last().drop();
      yield* advance(1000);
      run.last().drop();
      yield* advance(1499);
      expect(run.sockets).toHaveLength(2);
      yield* advance(1);
      run.last().drop();
      yield* advance(1500);
      expect(run.sockets).toHaveLength(4);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("fails with a TransportError once a given reconnect schedule ends", () =>
    Effect.gen(function* () {
      const run = yield* runPokes({ reconnect: Schedule.recurs(1) });
      run.last().drop();
      yield* advance(0);
      run.last().drop();
      yield* advance(0);
      expect(run.sockets).toHaveLength(2);
      const exit = yield* Fiber.await(run.fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      const error = yield* Effect.flip(exit);
      expect(error).toBeInstanceOf(TransportError);
    })
  );

  it.effect(
    "socketStatus follows the socket: connecting until open, connecting while re-dialling",
    () =>
      Effect.gen(function* () {
        const run = yield* runPokes();
        expect(yield* run.room.socketStatus).toBe("connecting");
        run.last().open();
        yield* settle;
        expect(yield* run.room.socketStatus).toBe("connected");
        run.last().drop();
        yield* settle;
        expect(yield* run.room.socketStatus).toBe("connecting");
        yield* advance(1000);
        expect(yield* run.room.socketStatus).toBe("connecting");
        run.last().open();
        yield* settle;
        expect(yield* run.room.socketStatus).toBe("connected");
        expect(yield* Ref.get(run.statuses)).toEqual([
          "connecting",
          "connected",
          "connecting",
          "connected",
        ]);
        yield* Fiber.interrupt(run.fiber);
        expect(yield* run.room.socketStatus).toBe("connecting");
      })
  );

  it.effect("socketStatus reads disconnected once the reconnect schedule ends", () =>
    Effect.gen(function* () {
      const run = yield* runPokes({ reconnect: Schedule.recurs(1) });
      run.last().drop();
      yield* advance(0);
      run.last().drop();
      yield* advance(0);
      yield* Fiber.await(run.fiber);
      expect(yield* run.room.socketStatus).toBe("disconnected");
      expect(yield* Ref.get(run.statuses)).toEqual(["connecting", "disconnected"]);
    })
  );

  it.effect("HTTP calls still answer while the socket is down", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      run.last().open();
      yield* settle;
      run.last().drop();
      yield* settle;
      expect(yield* run.room.socketStatus).toBe("connecting");
      const sent: Array<Sent> = [];
      const fetch = recordingFetch(sent, () => Response.json({ lastMutationIds: { c1: 1 } }));
      const response = yield* run.room
        .push({ clientGroupId: Protocol.ClientGroupId.make("g1"), mutations: [] })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      expect(response).toEqual({ lastMutationIds: { c1: 1 } });
      expect(sent).toHaveLength(1);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("emits a connect poke on subscription and on each open", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      expect(yield* Ref.get(run.connects)).toBe(1);
      run.last().open();
      yield* settle;
      expect(yield* Ref.get(run.connects)).toBe(2);
      run.last().drop();
      yield* advance(1000);
      run.last().open();
      yield* settle;
      expect(yield* Ref.get(run.connects)).toBe(3);
      expect(yield* Ref.get(run.pokes)).toBe(0);
      yield* Fiber.interrupt(run.fiber);
    })
  );
});

const pullAnswer = () => Response.json({ cookie: "c1", patch: [], lastMutationIds: {} });

/** A fetch that fails as the platform's does when the network is down. */
const down: typeof globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));

describe("RoomTransport status", () => {
  const pullRequest = { clientGroupId: Protocol.ClientGroupId.make("g1"), subscriptions: [] };

  it.effect("follows the HTTP tier while the socket never opens", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      const httpStatuses = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* run.room.statusChanges.pipe(
        Stream.runForEach((status) => Ref.update(httpStatuses, Array.append(status))),
        Effect.forkChild
      );
      yield* settle;
      expect(yield* run.room.status).toBe("connecting");
      const up = recordingFetch([], pullAnswer);
      yield* run.room.pull(pullRequest).pipe(Effect.provideService(FetchHttpClient.Fetch, up));
      expect(yield* run.room.status).toBe("connected");
      yield* run.room
        .pull(pullRequest)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, down), Effect.exit);
      expect(yield* run.room.status).toBe("disconnected");
      yield* run.room.pull(pullRequest).pipe(Effect.provideService(FetchHttpClient.Fetch, up));
      yield* settle;
      expect(yield* run.room.status).toBe("connected");
      expect(yield* Ref.get(httpStatuses)).toEqual([
        "connecting",
        "connected",
        "disconnected",
        "connected",
      ]);
      // The socket never opened, and its own status says so.
      expect(yield* run.room.socketStatus).toBe("connecting");
      expect(yield* Ref.get(run.statuses)).toEqual(["connecting"]);
      yield* Fiber.interrupt(run.fiber);
    })
  );

  it.effect("a refused answer reads as unreachable, and leaves the socket's status alone", () =>
    Effect.gen(function* () {
      const run = yield* runPokes();
      run.last().open();
      yield* settle;
      const refused = recordingFetch([], () => Response.json({ error: "no" }, { status: 401 }));
      yield* run.room
        .pull(pullRequest)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, refused), Effect.exit);
      expect(yield* run.room.status).toBe("disconnected");
      expect(yield* run.room.socketStatus).toBe("connected");
      yield* Fiber.interrupt(run.fiber);
    })
  );
});

const setTodo = Mutation.registry([
  {
    mutator: Mutation.make("todo/set", Schema.Unknown),
    local: () => Effect.void,
  },
]);

describe("RoomTransport under the sync loop", () => {
  it.live("runs the connect push and pull though the poke socket never opens", () =>
    Effect.gen(function* () {
      const routes: Array<string> = [];
      let acked = 0;
      // A room that answers over HTTP and acknowledges every pushed mutation.
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const route = new URL(request.url).pathname.split("/").at(-1) ?? "";
        routes.push(route);
        const body = Schema.decodeUnknownSync(
          Schema.Struct({
            mutations: Schema.optional(Schema.Array(Schema.Struct({ mutationId: Schema.Finite }))),
          })
        )(await request.json());
        Array.forEach(body.mutations ?? [], ({ mutationId }) => {
          acked = Math.max(acked, mutationId);
        });
        const lastMutationIds = acked === 0 ? {} : { c1: acked };
        return route === "push"
          ? Response.json({ lastMutationIds })
          : Response.json({ cookie: `c${acked}`, patch: [], lastMutationIds });
      };
      const sockets: Array<FakeSocket> = [];
      const room = RoomTransport.make({ url: "https://rooms.example.com/sync" });
      const store = yield* ClientStore.makeMemory;
      const engine = yield* ClientEngine.make({
        clientId: "c1",
        clientGroupId: Protocol.ClientGroupId.make("g1"),
        mutators: setTodo,
      }).pipe(
        Effect.provideService(ClientStore.ClientStore, store),
        Effect.provideService(Transport.ClientTransport, room)
      );
      yield* engine.mutate("todo/set", { id: "1" });
      yield* engine.runSync.pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(Socket.WebSocketConstructor, (url: string) => {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        })
      );
      const drained = Effect.map(store.pendingMutations, Array.isReadonlyArrayEmpty);
      const done = yield* drained.pipe(
        Effect.repeat({
          until: (empty) => empty,
          schedule: Schedule.spaced("5 millis"),
          times: 400,
        })
      );
      expect(done).toBe(true);
      expect(routes).toContain("push");
      expect(routes.filter((route) => route === "pull").length).toBeGreaterThanOrEqual(1);
      expect(yield* room.status).toBe("connected");
      expect(yield* room.socketStatus).toBe("connecting");
      expect(sockets.length).toBeGreaterThanOrEqual(1);
    })
  );
});
