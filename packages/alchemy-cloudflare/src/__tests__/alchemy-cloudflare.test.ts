/**
 * The reference topology over Alchemy's services stubbed at the service seam
 * (`harness.ts`): the provider's own state and storage adapters over in-memory
 * workerd fakes, namespaces as in-process RPC dispatch — everything else is
 * the real code. The headline test wires REAL client engines to two room
 * instances (shared MemoryBackend, topic shards between them) and shows a
 * write on room B poking room A's hibernation-style socket AND its
 * fine-registered window converging, while a write to a different parent
 * leaves room A silent.
 *
 * The headline test waits for specific events (a lease written at a shard, a
 * publish answered, a window updated), never for a fixed time. Its room's
 * heartbeat runs on a TestClock, so a beat happens only when the test advances
 * time, and its leases outlive any real run (see the headline test), so a
 * loaded machine cannot age a lease out between its beat and the write it must
 * route.
 */
import { describe, expect, it } from "@effect/vitest";
import type * as cf from "@cloudflare/workers-types";
import { PreparedStatement, type QueryDatabaseClient } from "@alchemy.run/cloudflare/D1";
import * as Workers from "@alchemy.run/cloudflare/Workers";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as MutableHashMap from "effect/MutableHashMap";
import { awaitPromise } from "./await-promise.js";
import * as Exit from "effect/Exit";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import {
  Authorization,
  Backend,
  Client,
  ClientStore,
  Edge,
  MemoryBackend,
  Mutation,
  Node,
  Query,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  ClientView,
  Cvr,
  Defined,
  HintSource,
  Protocol,
  SharedPullHttp,
  Subset,
} from "@thomasfosterau/legation/internal";
import type { SqlBackend } from "@thomasfosterau/legation/sql";
import * as D1Executor from "../D1Executor.js";
import * as DurableFanoutBroker from "../DurableFanoutBroker.js";
import * as DurableCvrStore from "../DurableCvrStore.js";
import * as FanoutShard from "../FanoutShard.js";
import * as Room from "../Room.js";
import * as RoomProtocol from "../RoomProtocol.js";
import { routes } from "../RoomProtocol.js";
import {
  anonymousRoomPrefix,
  type RouterConfig,
  routeSync,
  type SharedPullCache,
  shardByClientGroup,
  sharedRoomName,
} from "../Worker.js";
import { defined } from "./defined.js";
import {
  construct,
  fakeBinding,
  fetchOf,
  type FakeSocket,
  type Instance,
  makeNamespace,
  makeRawStorage,
  makeSocket,
  makeStorage,
  runtimeContext,
} from "./harness.js";
import { TestFailure } from "./test-failure.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonText);
const decodeJson = Schema.decodeSync(JsonText);

/** Run an effect that needs the runtime context, as inside a Durable Object event. */
const inRuntime = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) =>
  effect.pipe(Effect.provideService(RuntimeContext, runtimeContext));

// ─── Units ───────────────────────────────────────────────────────────────────

describe("DurableCvrStore", () => {
  it.effect("round-trips CVRs through DO storage", () =>
    Effect.gen(function* () {
      const store = yield* inRuntime(DurableCvrStore.make(makeStorage()));
      const cvr: Cvr.Cvr = {
        rows: new Map([["products", new Map([[Protocol.RowId.make("p-1"), 3]])]]),
      };
      yield* inRuntime(store.set("cookie-1", cvr));
      const loaded = yield* inRuntime(store.get("cookie-1"));
      expect(loaded?.rows.get("products")?.get(Protocol.RowId.make("p-1"))).toBe(3);
      yield* inRuntime(store.remove("cookie-1"));
      expect(yield* inRuntime(store.get("cookie-1"))).toBeUndefined();
    })
  );

  it.effect("keeps a CVR's previous cookie, and reads a CVR stored as a bare row map", () =>
    Effect.gen(function* () {
      const storage = makeStorage();
      const store = yield* inRuntime(DurableCvrStore.make(storage));
      const rows = new Map([["products", new Map([[Protocol.RowId.make("p-1"), 3]])]]);
      yield* inRuntime(store.set("cookie-2", { rows, previous: "cookie-1" }));
      expect((yield* inRuntime(store.get("cookie-2")))?.previous).toBe("cookie-1");
      // The form stored before CVRs named their predecessor.
      yield* inRuntime(storage.put("legation:cvr:cookie-0", rows));
      const legacy = yield* inRuntime(store.get("cookie-0"));
      expect(legacy?.rows.get("products")?.get(Protocol.RowId.make("p-1"))).toBe(3);
      expect(legacy?.previous).toBeUndefined();
    })
  );

  it.effect("surfaces a failed storage call as a StoreError", () =>
    Effect.gen(function* () {
      const raw = makeRawStorage();
      raw.get = () => Promise.reject(new TestFailure({ message: "storage unavailable" }));
      const store = yield* inRuntime(DurableCvrStore.make(Workers.fromDurableObjectStorage(raw)));
      const exit = yield* Effect.exit(store.get("cookie-1"));
      expect(Exit.findErrorOption(exit).pipe(Option.map((error) => error._tag))).toEqual(
        Option.some("StoreError")
      );
    })
  );
});

const keysOf = (storage: Workers.DurableObjectStorage) =>
  Effect.map(inRuntime(storage.list({ prefix: "legation:cvr" })), (entries) => entries.size);

describe("DurableCvrStore retention", () => {
  const cvr: Cvr.Cvr = { rows: new Map() };

  it.effect("deletes the CVRs unused for the ttl, and keeps one still read", () =>
    Effect.gen(function* () {
      const storage = makeStorage();
      const store = yield* inRuntime(DurableCvrStore.make(storage, { ttl: "4 days" }));
      yield* store.set("gone", cvr);
      yield* store.set("read", cvr);
      yield* TestClock.adjust("3 days");
      yield* store.get("read");
      yield* TestClock.adjust("2 days");
      // A new instance reads when each was last used back from storage.
      const next = yield* inRuntime(DurableCvrStore.make(storage, { ttl: "4 days" }));
      yield* next.set("new", cvr);
      expect(yield* next.get("gone")).toBeUndefined();
      expect(yield* next.get("read")).toBeDefined();
      // The two left, each with its last use.
      expect(yield* keysOf(storage)).toBe(4);
    })
  );

  it.effect("deletes the longest unused past the maximum", () =>
    Effect.gen(function* () {
      const store = yield* inRuntime(DurableCvrStore.make(makeStorage(), { max: 10 }));
      yield* Effect.forEach(
        globalThis.Array.from({ length: 11 }, (_, index) => `cookie-${index}`),
        (cookie) => Effect.andThen(TestClock.adjust("1 second"), store.set(cookie, cvr)),
        { concurrency: 1, discard: true }
      );
      expect(yield* store.get("cookie-1")).toBeUndefined();
      expect(yield* store.get("cookie-2")).toBeDefined();
      expect(yield* store.get("cookie-10")).toBeDefined();
    })
  );
});

describe("FanoutShard", () => {
  it.effect("leases: keeps live rooms and drops expired ones", () =>
    Effect.gen(function* () {
      const storage = makeStorage();
      const leases = FanoutShard.leases(storage);
      yield* inRuntime(leases.register("room-a", 1000, 0));
      yield* inRuntime(leases.register("room-b", 1000, 500));
      expect(yield* inRuntime(leases.live(900))).toEqual(["room-a", "room-b"]);
      // room-a expired at 1000; room-b at 1500.
      expect(yield* inRuntime(leases.live(1200))).toEqual(["room-b"]);
      // The expired entry was deleted from storage too: a new instance reads only room-b.
      expect(yield* inRuntime(FanoutShard.leases(storage).live(900))).toEqual(["room-b"]);
    })
  );

  it.effect("leases: a renewal writes storage only when the stored lease would lapse first", () =>
    Effect.gen(function* () {
      const storage = makeStorage();
      const leases = FanoutShard.leases(storage);
      yield* inRuntime(leases.register("room-a", 3000, 0));
      // A renewal one heartbeat (a third of the TTL) later: the stored expiry,
      // 3000, still outlives the next renewal, so nothing is written.
      yield* inRuntime(leases.register("room-a", 3000, 1000));
      expect(yield* inRuntime(FanoutShard.leases(storage).live(2999))).toEqual(["room-a"]);
      expect(yield* inRuntime(FanoutShard.leases(storage).live(3000))).toEqual([]);
      // Past it, the renewal is written.
      const renewed = makeStorage();
      const fresh = FanoutShard.leases(renewed);
      yield* inRuntime(fresh.register("room-a", 3000, 0));
      yield* inRuntime(fresh.register("room-a", 3000, 1001));
      expect(yield* inRuntime(FanoutShard.leases(renewed).live(3500))).toEqual(["room-a"]);
    })
  );

  it.effect("its alarm deletes lapsed leases, and is set again only while one is held", () =>
    Effect.gen(function* () {
      const raw = makeRawStorage();
      const storage = Workers.fromDurableObjectStorage(raw);
      const build = yield* FanoutShard.make.pipe(
        Effect.provideService(
          Workers.DurableObjectState,
          fakeBinding<Workers.DurableObjectState["Service"]>({ storage })
        )
      );
      const shard = yield* build;
      const rooms = Effect.map(
        inRuntime(storage.list({ prefix: "legation:lease:" })),
        (entries) => entries.size
      );
      // The platform clears an alarm as it runs its handler.
      const fire = Effect.andThen(inRuntime(storage.deleteAlarm()), inRuntime(shard.alarm()));
      yield* inRuntime(shard.register("room-a", 1000));
      expect(yield* inRuntime(storage.getAlarm())).toBe(1000);
      yield* TestClock.adjust("800 millis");
      yield* inRuntime(shard.register("room-b", 1000));
      yield* TestClock.adjust("200 millis");
      yield* fire;
      expect(yield* rooms).toBe(1);
      expect(yield* inRuntime(storage.getAlarm())).toBe(1800);
      yield* TestClock.adjust("800 millis");
      yield* fire;
      expect(yield* rooms).toBe(0);
      expect(yield* inRuntime(storage.getAlarm())).toBeNull();
    })
  );

  it.effect("answers a publish with the rooms registered on its topic", () =>
    Effect.gen(function* () {
      const shard = yield* construct(
        "reviews",
        FanoutShard.make,
        fakeBinding<Workers.DurableObject>({})
      );
      yield* shard.run(shard.object.register("room-a", 60_000));
      yield* shard.run(shard.object.register("room-b", 60_000));
      expect(yield* shard.run(shard.object.publish())).toEqual(["room-a", "room-b"]);
    })
  );
});

/** A raw D1 binding over canned rows, recording each statement it runs. */
const makeRawD1 = (rows: ReadonlyArray<SqlBackend.SqlRow>, fail = false) => {
  const statements: Array<{ readonly sql: string; readonly params: ReadonlyArray<unknown> }> = [];
  const raw = fakeBinding<cf.D1Database>({
    prepare: (sql: string) => {
      const statement = (params: ReadonlyArray<unknown>) => ({
        bind: (...values: ReadonlyArray<unknown>) => statement(values),
        all: async () => {
          statements.push({ sql, params });
          if (fail) throw new TestFailure({ message: "D1_ERROR: no such table" });
          return { results: rows, success: true, meta: {} };
        },
        run: async () => {
          statements.push({ sql, params });
          if (fail) throw new TestFailure({ message: "D1_ERROR: no such table" });
          return { results: [], success: true, meta: {} };
        },
      });
      return statement([]);
    },
  });
  // The client `Cloudflare.D1.QueryDatabase(database)` binds, over the raw binding.
  const rawEffect = Effect.succeed(raw);
  const client = fakeBinding<QueryDatabaseClient>({
    raw: rawEffect,
    prepare: (sql: string) => new PreparedStatement(sql, [], rawEffect),
  });
  return { client, statements };
};

describe("D1Executor", () => {
  it.effect("declares no transactions, so SqlBackend keeps the handler-then-bump order", () =>
    Effect.gen(function* () {
      // A claim committed on its own would be skipped by a retry after a crash.
      const executor = yield* inRuntime(D1Executor.make(makeRawD1([]).client));
      expect(executor.transactional).toBe(false);
    })
  );

  it.effect("runs queries and statements through the client's prepared statements", () =>
    Effect.gen(function* () {
      const d1 = makeRawD1([{ id: "p-1", name: "Mug" }]);
      const executor = yield* inRuntime(D1Executor.make(d1.client));
      const rows = yield* executor.query({
        text: "SELECT * FROM products WHERE id = ?",
        params: ["p-1"],
      });
      expect(rows).toEqual([{ id: "p-1", name: "Mug" }]);
      yield* executor.run({ text: "DELETE FROM products WHERE id = ?", params: ["p-2"] });
      expect(d1.statements).toEqual([
        { sql: "SELECT * FROM products WHERE id = ?", params: ["p-1"] },
        { sql: "DELETE FROM products WHERE id = ?", params: ["p-2"] },
      ]);
    })
  );

  it.effect("surfaces a failed statement as a BackendError", () =>
    Effect.gen(function* () {
      const executor = yield* inRuntime(D1Executor.make(makeRawD1([], true).client));
      const exit = yield* Effect.exit(executor.query({ text: "SELECT 1", params: [] }));
      expect(Exit.findErrorOption(exit).pipe(Option.map((error) => error._tag))).toEqual(
        Option.some("BackendError")
      );
    })
  );
});

const roomIdOf = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.succeed(
    Option.fromNullishOr(new URL(request.url, "https://app").searchParams.get("user"))
  );

describe("routeSync", () => {
  // The stub answers which room was addressed and the path it was given.
  const stubRooms = fakeBinding<Workers.DurableObject<Room.RoomObject>>({
    getByName: (name: string) => ({
      fetch: (request: HttpServerRequest.HttpServerRequest) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ room: name, path: request.url })),
    }),
  });
  const route = (path: string, basePath?: string) =>
    routeSync({ rooms: stubRooms, roomIdOf, basePath }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(`https://app.example.com${path}`))
      ),
      Effect.map(Option.map((response) => HttpServerResponse.toWeb(response))),
      Effect.orDie
    );

  it.effect("ignores paths outside the base so the app handler runs", () =>
    Effect.gen(function* () {
      expect(Option.isNone(yield* route("/api/products"))).toBe(true);
      expect(Option.isNone(yield* route("/"))).toBe(true);
    })
  );

  it.effect("413s a body that declares more than the limit, before it reaches a room", () =>
    Effect.gen(function* () {
      const answer = yield* routeSync({ rooms: stubRooms, roomIdOf, maxBodySize: "1 KiB" }).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`https://app.example.com/sync${routes.pull}?user=u-1`, {
              method: "POST",
              body: "{}",
              headers: { "content-length": "1025" },
            })
          )
        ),
        Effect.orDie
      );
      expect(defined(Option.getOrUndefined(answer)).status).toBe(413);
    })
  );

  /** The status of a request to `path` from a page of `origin`, or from no page. */
  const send = (
    origin: string | undefined,
    allowedOrigins?: RouterConfig["allowedOrigins"],
    path: string = routes.push
  ) =>
    routeSync({ rooms: stubRooms, roomIdOf, ...Defined.fields({ allowedOrigins }) }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`https://app.example.com/sync${path}?user=u-1`, {
            headers: origin === undefined ? {} : { origin },
          })
        )
      ),
      Effect.orDie,
      Effect.map((routed) => defined(Option.getOrUndefined(routed)).status)
    );

  it.effect("403s a page of another origin, before its caller is resolved", () =>
    Effect.gen(function* () {
      const other = "https://evil.example.com";
      const statuses = yield* Effect.all(
        [
          send("https://app.example.com"),
          // A native client, which names no origin.
          send(undefined),
          send(other),
          send(other, undefined, routes.socket),
          send("null"),
          send("https://app.example.com:8443"),
          send(other, [other]),
          send(other, "any"),
        ],
        { concurrency: 1 }
      );
      expect(statuses).toEqual([200, 200, 403, 403, 403, 403, 200, 200]);
    })
  );

  it.effect("404s an unknown route under the base", () =>
    Effect.gen(function* () {
      expect(defined(Option.getOrUndefined(yield* route("/sync/nonsense?user=u-1"))).status).toBe(
        404
      );
      expect(
        defined(Option.getOrUndefined(yield* route(`/sync/deeper${routes.pull}?user=u-1`))).status
      ).toBe(404);
    })
  );

  it.effect("401s an anonymous caller (no resolved room)", () =>
    Effect.gen(function* () {
      expect(defined(Option.getOrUndefined(yield* route(`/sync${routes.pull}`))).status).toBe(401);
    })
  );

  it.effect("forwards a sync route to the caller's room, unchanged", () =>
    Effect.gen(function* () {
      const response = defined(Option.getOrUndefined(yield* route(`/sync${routes.pull}?user=u-1`)));
      expect(yield* awaitPromise(() => response.json())).toEqual({
        room: "u-1",
        path: `/sync${routes.pull}?user=u-1`,
      });
    })
  );

  /** Route `path` with `cookie` (if any) through `anonymousRoomOf`: the room addressed, or the status. */
  const routeAnonymous = (
    path: string,
    cookie: Option.Option<string>,
    anonymousRoomOf?: RouterConfig["anonymousRoomOf"],
    options: Pick<RouterConfig, "anonymousWrites" | "sharedPulls"> = {}
  ) =>
    routeSync({
      rooms: stubRooms,
      roomIdOf,
      ...options,
      ...Defined.fields({ anonymousRoomOf }),
    }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(
            `https://app.example.com${path}`,
            Option.match(cookie, {
              onNone: () => ({}),
              onSome: (value) => ({ headers: { cookie: value } }),
            })
          )
        )
      ),
      Effect.orDie,
      Effect.map((routed) => HttpServerResponse.toWeb(defined(Option.getOrUndefined(routed)))),
      Effect.flatMap((response): Effect.Effect<string | number> =>
        response.ok
          ? awaitPromise(() => response.json()).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ room: Schema.String }))),
              Effect.map(({ room }) => room),
              Effect.orDie
            )
          : Effect.succeed(response.status)
      )
    );
  const anonymousShards = shardByClientGroup({ shards: 4 });

  it.effect("spreads anonymous callers over the anonymous rooms by their client-group cookie", () =>
    Effect.gen(function* () {
      const groups = Array.makeBy(64, (index) => `group-${index}`);
      const rooms = yield* Effect.forEach(
        groups,
        (group) =>
          routeAnonymous(
            `/sync${routes.pull}`,
            Option.some(`legation-client-group=${group}`),
            anonymousShards
          ),
        { concurrency: 1 }
      );
      // Every room is one of the four anonymous shards, and all four are used.
      expect(Array.sort(Array.dedupe(rooms), Order.mapInput(Order.String, String))).toEqual(
        Array.makeBy(4, (index) => `${anonymousRoomPrefix}${index}`)
      );
      // Deterministic: a group lands in the same room on every request, its socket included.
      const again = yield* Effect.forEach(
        groups,
        (group) =>
          routeAnonymous(
            `/sync${routes.socket}`,
            Option.some(`legation-client-group=${group}`),
            anonymousShards
          ),
        { concurrency: 1 }
      );
      expect(again).toEqual(rooms);
    })
  );

  it.effect(
    "leaves identified callers in their own room and refuses an unroutable anonymous one",
    () =>
      Effect.gen(function* () {
        const cookie = Option.some("legation-client-group=group-1");
        expect(yield* routeAnonymous(`/sync${routes.pull}?user=u-1`, cookie, anonymousShards)).toBe(
          "u-1"
        );
        // No client-group cookie: nothing to shard by, so a 401.
        expect(yield* routeAnonymous(`/sync${routes.pull}`, Option.none(), anonymousShards)).toBe(
          401
        );
        // No anonymous routing: every anonymous caller gets a 401, cookie or not.
        expect(yield* routeAnonymous(`/sync${routes.pull}`, cookie)).toBe(401);
        // A custom cookie name.
        expect(
          yield* routeAnonymous(
            `/sync${routes.pull}`,
            Option.some("visitor=v-1"),
            shardByClientGroup({ shards: 1, cookie: "visitor" })
          )
        ).toBe(`${anonymousRoomPrefix}0`);
      })
  );

  it.effect("refuses an anonymous push unless the router allows anonymous writes", () =>
    Effect.gen(function* () {
      const cookie = Option.some("legation-client-group=group-1");
      const push = `/sync${routes.push}`;
      const room = expect.stringContaining(anonymousRoomPrefix);
      expect(yield* routeAnonymous(push, cookie, anonymousShards)).toBe(401);
      expect(
        yield* routeAnonymous(push, cookie, anonymousShards, { anonymousWrites: true })
      ).toEqual(room);
      // Reads need no permission, and a signed-in caller's push goes to their room.
      expect(yield* routeAnonymous(`/sync${routes.read}`, cookie, anonymousShards)).toEqual(room);
      expect(yield* routeAnonymous(`${push}?user=u-1`, cookie, anonymousShards)).toBe("u-1");
    })
  );

  it.effect("answers a shared pull only when the router opts in", () =>
    Effect.gen(function* () {
      const path = `/sync${routes.sharedPull}?s=e30`;
      expect(yield* routeAnonymous(path, Option.none())).toBe(404);
      expect(yield* routeAnonymous(path, Option.none(), undefined, { sharedPulls: true })).toBe(
        sharedRoomName
      );
    })
  );

  it.effect("refuses an identified room id inside the anonymous namespace", () =>
    Effect.gen(function* () {
      expect(
        yield* routeAnonymous(
          `/sync${routes.pull}?user=${encodeURIComponent(`${anonymousRoomPrefix}0`)}`,
          Option.some("legation-client-group=group-1"),
          anonymousShards
        )
      ).toBe(500);
    })
  );

  it.effect("honours a custom base path", () =>
    Effect.gen(function* () {
      const routed = yield* route(`/legation${routes.push}?user=u-2`, "/legation");
      const response = defined(Option.getOrUndefined(routed));
      expect(yield* awaitPromise(() => response.json())).toEqual({
        room: "u-2",
        path: `/legation${routes.push}?user=u-2`,
      });
    })
  );

  it.effect("sends every shared pull to the shared room and keeps a 200 in the cache", () =>
    Effect.gen(function* () {
      const reached = { count: 0 };
      const rooms = fakeBinding<Workers.DurableObject<Room.RoomObject>>({
        getByName: (name: string) => ({
          fetch: () =>
            Effect.sync(() => {
              reached.count += 1;
              return HttpServerResponse.jsonUnsafe({ room: name });
            }),
        }),
      });
      const stored = MutableHashMap.empty<string, Response>();
      const sharedCache: SharedPullCache = {
        match: async (request) => Option.getOrUndefined(MutableHashMap.get(stored, request.url)),
        put: async (request, response) => void MutableHashMap.set(stored, request.url, response),
      };
      const shared = (user: string) =>
        routeSync({ rooms, roomIdOf, sharedCache }).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(`https://app.example.com/sync${routes.sharedPull}?s=e30${user}`)
            )
          ),
          Effect.map((routed) => HttpServerResponse.toWeb(defined(Option.getOrUndefined(routed)))),
          Effect.flatMap((response) => awaitPromise(() => response.json())),
          Effect.orDie
        );
      // Identified or not, the caller reaches the shared room, never its own.
      expect(yield* shared("&user=u-1")).toEqual({ room: sharedRoomName });
      expect(yield* shared("&user=u-1")).toEqual({ room: sharedRoomName });
      expect(reached.count).toBe(1);
      expect(yield* shared("")).toEqual({ room: sharedRoomName });
      expect(reached.count).toBe(2);
    })
  );

  it.effect("keeps one deployment's shared pulls from another that uses the same cache", () =>
    Effect.gen(function* () {
      const stored = MutableHashMap.empty<string, Response>();
      const sharedCache: SharedPullCache = {
        match: async (request) => Option.getOrUndefined(MutableHashMap.get(stored, request.url)),
        put: async (request, response) => void MutableHashMap.set(stored, request.url, response),
      };
      /** What the deployment named `app` answers to a shared pull sent to `url`. */
      const ask = (app: string, url: string, sharedCacheNamespace = "") =>
        routeSync({
          rooms: fakeBinding<Workers.DurableObject<Room.RoomObject>>({
            getByName: () => ({
              fetch: () => Effect.sync(() => HttpServerResponse.jsonUnsafe({ app })),
            }),
          }),
          roomIdOf,
          sharedCache,
          sharedCacheNamespace,
        }).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(url))
          ),
          Effect.map((routed) => HttpServerResponse.toWeb(defined(Option.getOrUndefined(routed)))),
          // The cache holds one response per key, and a hit is read once.
          Effect.flatMap((response) => awaitPromise(() => response.clone().json())),
          Effect.orDie
        );
      const path = `/sync${routes.sharedPull}?s=e30`;
      expect(yield* ask("staging", `https://staging.example.com${path}`)).toEqual({
        app: "staging",
      });
      // Another host, and a path that would name the first one if resolved as a reference.
      expect(yield* ask("shop", `https://shop.example.com${path}`)).toEqual({ app: "shop" });
      expect(yield* ask("shop", `https://shop.example.com//staging.example.com${path}`)).toEqual({
        app: "shop",
      });
      // The same origin, told apart by the namespace, which the caller's query cannot choose.
      expect(yield* ask("other", `https://shop.example.com${path}&legation-cache=b`, "a")).toEqual({
        app: "other",
      });
      expect(yield* ask("third", `https://shop.example.com${path}`, "b")).toEqual({
        app: "third",
      });
    })
  );
});

describe("Room shared pulls", () => {
  it.live("answers the shared pull GET with a cacheable patch", () =>
    Effect.gen(function* () {
      const room = yield* hungRoom(
        "room-shared",
        yield* TestClock.make(),
        (yield* makeHungShards()).namespace,
        { shared: { maxAge: "5 seconds" } }
      );
      const send = fetchOf(room);
      const url = SharedPullHttp.url(`https://room/sync${routes.sharedPull}`, {
        subscription: Subset.make({ collection: "products" }),
      });
      const answer = yield* send(new Request(url));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("public, max-age=5");
      expect(yield* awaitPromise(() => answer.json())).toMatchObject({
        cookie: expect.any(String),
      });
      expect((yield* send(new Request(url, { method: "POST" }))).status).toBe(405);
    }).pipe(Effect.scoped)
  );

  it.live("answers nothing without the room's own opt-in", () =>
    Effect.gen(function* () {
      const room = yield* hungRoom(
        "room-unshared",
        yield* TestClock.make(),
        (yield* makeHungShards()).namespace,
        {}
      );
      const url = SharedPullHttp.url(`https://room/sync${routes.sharedPull}`, {
        subscription: Subset.make({ collection: "products" }),
      });
      expect((yield* fetchOf(room)(new Request(url))).status).toBe(404);
    }).pipe(Effect.scoped)
  );
});

// ─── The topology, end to end ────────────────────────────────────────────────

const Product = Node.make("products", {
  attributes: { name: Schema.String },
  edges: { reviews: Edge.paginated("reviews", { inverse: "product", order: ["-createdAt"] }) },
});
const Review = Node.make("reviews", {
  attributes: { body: Schema.String, createdAt: Schema.String },
  edges: { product: Edge.one("products", { via: "productId" }) },
});
const nodes = Node.registry([Product, Review]);

const reviewSet = Mutation.make("review/set", Schema.Unknown);
const mutations = Mutation.registry([
  {
    mutator: reviewSet,
    local: (args, writer) =>
      writer.put("reviews", Protocol.RowId.make(decodeIdentified(args).id), args),
  },
]);

/** A call a shard has answered: which shard (topic), which method, which room. */
interface ShardCall {
  readonly shard: string;
  readonly method: "register" | "publish";
  readonly roomId?: string | undefined;
}

/**
 * Every call, recorded once it has been answered, and a way to wait for one.
 * A publish's pokes follow its answer, so the tests wait for the poke itself
 * where they need it (`pokes` below).
 */
const makeCalls = <Call>() =>
  Effect.gen(function* () {
    const calls = yield* SubscriptionRef.make<ReadonlyArray<Call>>([]);

    return {
      record: (call: Call) => SubscriptionRef.update(calls, (all) => [...all, call]),
      /** How many calls have completed so far: a mark to pass to `next`. */
      count: SubscriptionRef.get(calls).pipe(Effect.map((all) => all.length)),
      /**
       * Wait for a matching call to have completed, counting only calls after
       * the `since` mark (at once if one already has).
       */
      next: (match: (call: Call) => boolean, since = 0) =>
        SubscriptionRef.changes(calls).pipe(
          Stream.filter((all) => all.slice(since).some(match)),
          Stream.take(1),
          Stream.runDrain
        ),
    };
  });

/** Build one value per name, once, however many fibers ask for it first. */
const memoByName = <A>(build: (name: string) => Effect.Effect<A>) => {
  const pending = MutableHashMap.empty<string, Deferred.Deferred<A>>();
  return (name: string): Effect.Effect<A> =>
    Effect.suspend(() => {
      const existing = MutableHashMap.get(pending, name);
      if (Option.isSome(existing)) return Deferred.await(existing.value);
      const deferred = Deferred.makeUnsafe<A>();
      MutableHashMap.set(pending, name, deferred);
      return build(name).pipe(Effect.tap((value) => Deferred.succeed(deferred, value)));
    });
};

/** A ClientTransport calling a room instance's fetch directly. */
const roomTransport = (
  send: (request: Request) => Effect.Effect<Response>
): Transport.ClientTransport => {
  const post =
    <A, I>(route: string, schema: Schema.Codec<A, I>) =>
    (body: unknown) =>
      send(
        new Request(`https://room${route}`, {
          method: "POST",
          body: encodeJson(body),
          headers: { "content-type": "application/json" },
        })
      ).pipe(
        Effect.flatMap((response) => awaitPromise(() => response.json())),
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.orDie
      );
  return {
    push: post(routes.push, Protocol.PushResponse),
    pull: post(routes.pull, Protocol.PullResponse),
    read: post(routes.read, Protocol.ReadResponse),
    pokes: Stream.empty,
    status: Effect.succeed("connected" as const),
    statusChanges: Stream.succeed("connected" as const),
  };
};

const publishPolicy = Effect.succeed(
  Authorization.policy(
    {
      products: Authorization.allowAll,
      reviews: Authorization.allowAll,
    },
    { collections: Authorization.filtersUnchecked }
  )
);

const backendOf = () =>
  MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(reviewSet, (args, writer) =>
        writer.put("reviews", Protocol.RowId.make(decodeIdentified(args).id), args)
      ),
    ])
  );

/**
 * A room namespace whose instances are built on first address from `config`.
 * The rooms poke each other through it, as through their own namespace.
 */
const makeRooms = (config: Room.RoomConfig) =>
  Effect.gen(function* () {
    const pokes = yield* makeCalls<{
      readonly room: string;
      readonly topics: ReadonlyArray<string>;
    }>();

    const room = memoByName((name) =>
      construct(name, Room.make(config), namespace).pipe(
        Effect.map((built): Instance<Room.RoomObject> => ({
          ...built,
          object: {
            ...built.object,
            // Record each poke once the room has delivered it.
            poke: (topics) =>
              Effect.tap(built.object.poke(topics), () => pokes.record({ room: name, topics })),
          },
        }))
      )
    );
    const namespace: Workers.DurableObject<Room.RoomObject> = makeNamespace<Room.RoomObject>(room);
    return { room, pokes, namespace };
  });

/** A shard namespace of real `FanoutShard` instances, built on first address, recording each answered call. */
const makeShards = () =>
  Effect.gen(function* () {
    const calls = yield* makeCalls<ShardCall>();

    const noSelf = fakeBinding<Workers.DurableObject>({});
    const shardNamed = memoByName((name) =>
      construct(name, FanoutShard.make, noSelf).pipe(
        Effect.map((built): Instance<FanoutShard.ShardObject> => ({
          ...built,
          object: {
            ...built.object,
            register: (roomId, ttlMillis) =>
              Effect.tap(built.object.register(roomId, ttlMillis), () =>
                calls.record({ shard: name, method: "register", roomId })
              ),
            publish: () =>
              Effect.tap(built.object.publish(), () =>
                calls.record({ shard: name, method: "publish" })
              ),
          },
        }))
      )
    );
    const shards = makeNamespace<FanoutShard.ShardObject>(shardNamed);
    return { shards, calls };
  });

/** A client engine on the live clock, talking to `room` over the room transport. */
const makeClient = (
  room: Instance<Room.RoomObject>,
  clientId: string,
  clientGroupId: string,
  syncLoop?: ClientEngine.SyncLoopOptions
) =>
  Effect.gen(function* () {
    const store = yield* ClientStore.makeMemory;
    const options = {
      clientId,
      clientGroupId: Protocol.ClientGroupId.make(clientGroupId),
      mutators: mutations,
    };
    return yield* ClientEngine.make(
      syncLoop === undefined ? options : { ...options, syncLoop }
    ).pipe(
      Effect.provideService(ClientStore.ClientStore, store),
      Effect.provideService(Transport.ClientTransport, roomTransport(fetchOf(room)))
    );
  });

/**
 * One lease beat: move the room's clock on by `interval` and fire the room's alarm, as the
 * runtime does when the alarm it armed comes due. The alarm runs in the background, so a beat
 * whose renewal hangs doesn't hold the test.
 */
const beat = (
  room: Instance<Room.RoomObject>,
  clock: TestClock.TestClock,
  interval: Duration.Input
) =>
  clock
    .adjust(interval)
    .pipe(
      Effect.andThen(Effect.forkScoped(room.run(room.object.alarm()), { startImmediately: true })),
      Effect.asVoid
    );

const isContentless = (frame: string) => RoomProtocol.pokeOfFrame(frame).streamed === undefined;

/** The first streamed patch `socket` was sent, waiting up to five seconds for one. */
const firstStreamed = (socket: { readonly sent: ReadonlyArray<string> }) =>
  Effect.suspend(() =>
    Effect.fromOption(
      Array.findFirst(socket.sent, (frame) =>
        Option.fromUndefinedOr(RoomProtocol.pokeOfFrame(frame).streamed)
      )
    )
  ).pipe(Effect.retry(Schedule.spaced("5 millis")), Effect.timeout("5 seconds"), Effect.orDie);

describe("rooms + shards, end to end", () => {
  it.live(
    "a cross-room write pokes the fine-registered room's sockets and window",
    () =>
      Effect.gen(function* () {
        // The room's heartbeat sleeps on this clock, so it beats only when the test
        // advances time. Shards stamp leases with the real wall clock; a 10 minute
        // beat gives a 30 minute TTL, which no run of this test can outlive. (A
        // 150 ms TTL on real time expired under event-loop starvation; expiry has
        // its own unit test above.)
        const clock = yield* TestClock.make();
        const backend = yield* backendOf();

        const { shards, calls: shardCalls } = yield* makeShards();
        const { room, pokes } = yield* makeRooms({
          nodes,
          backend: Effect.succeed(backend),
          policy: publishPolicy,
          shards: Effect.succeed(shards),
          heartbeat: "10 minutes",
          clock,
        });

        const roomA = yield* room("room-a");
        const roomB = yield* room("room-b");

        // Room A gets a hibernation-style socket (poke frames land here).
        // The `/socket` upgrade itself needs Workers globals (WebSocketPair,
        // 101 responses) that Node lacks, so the fake is accepted directly.
        const socketA = makeSocket();
        roomA.sockets.push(socketA);

        // A real client engine on room A observes p-1's reviews (fine window).
        const reader = yield* makeClient(roomA, "client-a", "group-a", {
          pullInterval: "10 minutes",
          pushDebounce: "10 millis",
        });
        const readerClient = Client.fromView(nodes, ClientView.fromEngine(reader));
        const latest: Array<ReadonlyArray<unknown>> = [[]];
        // Done on the observer's first emission (its window is subscribed by
        // then), and on the first emission holding one row.
        const isSubscribed = yield* Deferred.make<void>();
        const hasConverged = yield* Deferred.make<void>();
        yield* Effect.forkScoped(
          Stream.runForEach(
            readerClient.observe({ collection: "reviews", where: { productId: "p-1" } }),
            (rows) =>
              Effect.gen(function* () {
                latest[0] = rows;
                yield* Deferred.succeed(isSubscribed, undefined);
                if (rows.length === 1) yield* Deferred.succeed(hasConverged, undefined);
              })
          ).pipe(Effect.ignore)
        );
        yield* Deferred.await(isSubscribed);
        yield* reader.pull.pipe(Effect.orDie);
        // One beat (on the room's clock) leases the fine topic at its shard.
        yield* beat(roomA, clock, "10 minutes");
        yield* shardCalls.next(
          (call) =>
            call.shard === "reviews/productId=p-1" &&
            call.method === "register" &&
            call.roomId === "room-a"
        );

        // Room B's client writes a p-1 review and pushes.
        const writer = yield* makeClient(roomB, "client-b", "group-b");
        yield* writer.mutate("review/set", {
          id: "r-1",
          body: "cross-room",
          createdAt: "2026-01-01",
          productId: "p-1",
        });
        yield* writer.push.pipe(Effect.orDie);

        // Room B poked room A over RPC with the fine topic its lease matched: room A's
        // socket has a contentless frame…
        yield* pokes.next(
          (poke) => poke.room === "room-a" && poke.topics.includes("reviews/productId=p-1")
        );
        expect(socketA.sent.length).toBeGreaterThan(0);
        expect(decodeJson(defined(socketA.sent[0]))).toEqual({ type: "poke" });
        // …and (a client honouring the poke pulls) the window converges.
        yield* reader.pull.pipe(Effect.orDie);
        yield* Deferred.await(hasConverged);
        expect(latest[0]).toHaveLength(1);

        // A write to a DIFFERENT parent leaves room A's socket silent.
        const sends = socketA.sent.length;
        const before = yield* shardCalls.count;
        yield* writer.mutate("review/set", {
          id: "r-2",
          body: "other parent",
          createdAt: "2026-01-02",
          productId: "p-9",
        });
        yield* writer.push.pipe(Effect.orDie);
        // Both of the write's topics are published: the coarse one and the p-9 one.
        // The push returns after its publish, pokes included, so nothing is in flight.
        yield* shardCalls.next(
          (call) => call.shard === "reviews" && call.method === "publish",
          before
        );
        yield* shardCalls.next(
          (call) => call.shard === "reviews/productId=p-9" && call.method === "publish",
          before
        );
        expect(socketA.sent.length).toBe(sends);
      }),
    20_000
  );

  it.live(
    "a socket opened for a client group gets the group's pull as a streamed patch",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const backend = yield* backendOf();
        const { shards, calls: shardCalls } = yield* makeShards();
        const { room, pokes } = yield* makeRooms({
          nodes,
          backend: Effect.succeed(backend),
          policy: publishPolicy,
          shards: Effect.succeed(shards),
          heartbeat: "10 minutes",
          maxSocketAge: "11 minutes",
          clock,
        });
        const roomA = yield* room("room-a");
        const roomB = yield* room("room-b");

        // One socket opened for group-a (tagged as the upgrade tags it), one for group-a by
        // somebody else, one for no group. The room has no resolver, so every request is
        // anonymous: the SHA-256 of `null`.
        const viewer = "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b";
        const tagged = {
          ...makeSocket(),
          tags: [RoomProtocol.openedTag(0), "group:group-a", RoomProtocol.viewerTag(viewer)],
        };
        const stranger = {
          ...makeSocket(),
          tags: [
            RoomProtocol.openedTag(0),
            "group:group-a",
            RoomProtocol.viewerTag("somebody else"),
          ],
        };
        // The same viewer, on a socket the room is due to close: its session is not asked again.
        const old = {
          ...makeSocket(),
          tags: [RoomProtocol.openedTag(-120_000), "group:group-a", RoomProtocol.viewerTag(viewer)],
        };
        const untagged = makeSocket();
        roomA.sockets.push(tagged, stranger, untagged, old);

        const store = yield* ClientStore.makeMemory;
        const reader = yield* ClientEngine.make({
          clientId: "client-a",
          clientGroupId: Protocol.ClientGroupId.make("group-a"),
          mutators: mutations,
        }).pipe(
          Effect.provideService(ClientStore.ClientStore, store),
          Effect.provideService(Transport.ClientTransport, roomTransport(fetchOf(roomA)))
        );
        yield* reader.subscribe(Subset.make({ collection: "reviews" }));
        yield* reader.pull.pipe(Effect.orDie);
        yield* beat(roomA, clock, "10 minutes");
        yield* shardCalls.next(
          (call) =>
            call.shard === "reviews" && call.method === "register" && call.roomId === "room-a"
        );
        const writer = yield* makeClient(roomB, "client-b", "group-b");
        const review = (id: string) =>
          writer
            .mutate("review/set", { id, body: id, createdAt: "2026-01-01", productId: "p-1" })
            .pipe(Effect.andThen(writer.push), Effect.orDie);

        // The first delivery finds the tagged socket without a forwarder (as after an
        // eviction): both sockets get a contentless frame, and the forwarder starts.
        yield* review("r-0");
        yield* pokes.next((poke) => poke.room === "room-a");
        expect(untagged.sent.map((frame) => decodeJson(frame))).toEqual([{ type: "poke" }]);
        expect(tagged.sent.length).toBeGreaterThan(0);
        yield* reader.pull.pipe(Effect.orDie);
        const cookie = yield* store.getCookie.pipe(Effect.orDie);

        // From then on the tagged socket gets the group's pull from its cookie.
        yield* review("r-1");
        const streamed = yield* firstStreamed(tagged);
        expect(streamed.baseCookie).toBe(cookie);
        expect(
          streamed.response.patch.flatMap((op) => (Predicate.isTagged(op, "Put") ? [op.id] : []))
        ).toEqual(["r-1"]);
        // The other sockets only ever get contentless frames.
        expect(stranger.sent.length).toBeGreaterThan(0);
        expect([...stranger.sent, ...untagged.sent, ...old.sent].every(isContentless)).toBe(true);
        expect(old.closes?.[0]?.code).toBe(1000);
        expect([...(tagged.closes ?? []), ...(stranger.closes ?? [])]).toEqual([]);

        // A revocation closes every socket at once.
        yield* roomA.run(roomA.object.disconnect());
        expect(
          roomA.sockets.every((socket) => Array.isArrayNonEmpty([...(socket.closes ?? [])]))
        ).toBe(true);
      }),
    20_000
  );
});

// The room's boot, heartbeat and request handling run on the TestClock (the
// `clock` seam), so the bound is crossed by advancing virtual time. The writer
// and reader engines stay on the real clock. The hung shards record each
// call, and `arrived` completes once the room has made that many.
const makeHungShards = () =>
  Effect.gen(function* () {
    const received = yield* SubscriptionRef.make<
      ReadonlyArray<{ readonly shard: string; readonly method: string }>
    >([]);
    // The calls a bound abandoned, by method.
    const dropped = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);

    const hang = (shard: string, method: string) =>
      SubscriptionRef.update(received, (all) => [...all, { shard, method }]).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => SubscriptionRef.update(dropped, (all) => [...all, method]))
      );
    const namespace = fakeBinding<Workers.DurableObject<FanoutShard.ShardObject>>({
      getByName: (shard: string) => ({
        register: () => hang(shard, "register"),
        publish: () => hang(shard, "publish"),
      }),
    });
    return {
      namespace,
      received: SubscriptionRef.get(received),
      dropped: SubscriptionRef.get(dropped),
      arrived: (count: number) =>
        SubscriptionRef.changes(received).pipe(
          Stream.filter((all) => all.length >= count),
          Stream.take(1),
          Stream.runDrain
        ),
      droppedAtLeast: (count: number) =>
        SubscriptionRef.changes(dropped).pipe(
          Stream.filter((all) => all.length >= count),
          Stream.take(1),
          Stream.runDrain
        ),
    };
  });

/** A room over hung shards, on `clock`, with `options` on top of the defaults. */
const hungRoom = (
  name: string,
  clock: TestClock.TestClock,
  shards: Workers.DurableObject<FanoutShard.ShardObject>,
  options: Partial<Room.RoomConfig>
) =>
  Effect.gen(function* () {
    const backend = yield* backendOf();
    const rooms = yield* makeRooms({
      nodes,
      backend: Effect.succeed(backend),
      policy: publishPolicy,
      shards: Effect.succeed(shards),
      clock,
      ...options,
    });
    return yield* rooms.room(name);
  });

/** Mutate one review through `writer`. */
const writeReview = (writer: ClientEngine.ClientEngine, id: string, productId: string) =>
  writer.mutate("review/set", { id, body: "hung shard", createdAt: "2026-01-01", productId });

/** Fork a push and report whether it has finished. */
const forkPush = (writer: ClientEngine.ClientEngine) =>
  Effect.gen(function* () {
    const state = { pushed: false };
    const fiber = yield* Effect.forkScoped(
      writer.push.pipe(
        Effect.orDie,
        Effect.tap(() =>
          Effect.sync(() => {
            state.pushed = true;
          })
        )
      )
    );

    return { state, fiber };
  });

// The engines run on the live clock, the room on its TestClock seam.
describe("Room publishTimeout", () => {
  it.live(
    "a hung shard call is dropped at publishTimeout, not at the 5 second default",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const hung = yield* makeHungShards();
        const room = yield* hungRoom("room-hung", clock, hung.namespace, {
          publishTimeout: "200 millis",
        });
        const writer = yield* makeClient(room, "client-hung", "group-hung");
        yield* writeReview(writer, "r-1", "p-1");

        // The push answers without waiting for its publish, which hangs on the
        // shards until the bound drops it.
        const { state, fiber } = yield* forkPush(writer);
        yield* Fiber.join(fiber);
        expect(state.pushed).toBe(true);
        yield* hung.arrived(2);
        yield* clock.adjust("199 millis");
        expect(yield* hung.dropped).toEqual([]);
        yield* clock.adjust("1 millis");
        yield* hung.droppedAtLeast(2);
        expect((yield* hung.received).map((call) => call.method)).toEqual(["publish", "publish"]);
      }),
    20_000
  );

  it.live(
    "a publish fanning out past the shard concurrency is bounded as a whole, not per wave",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const hung = yield* makeHungShards();
        const room = yield* hungRoom("room-wide", clock, hung.namespace, {
          publishTimeout: "200 millis",
        });
        const writer = yield* makeClient(room, "client-wide", "group-wide");
        // Nine products in one push: the coarse topic plus nine fine ones, ten shard
        // calls. The broker runs eight at a time, so a second wave waits on the first.
        yield* Effect.forEach(
          Array.range(1, 9),
          (product) => writeReview(writer, `r-${product}`, `p-${product}`),
          { concurrency: 1, discard: true }
        );

        const { fiber } = yield* forkPush(writer);
        yield* Fiber.join(fiber);
        yield* hung.arrived(8);
        yield* clock.adjust("199 millis");
        expect(yield* hung.dropped).toEqual([]);
        // One bound covers the whole publish: the first wave is dropped at it, not
        // a bound later.
        yield* clock.adjust("1 millis");
        yield* hung.droppedAtLeast(8);
      }),
    20_000
  );

  it.live(
    "a hung lease registration at an alarm is dropped at publishTimeout, and the next alarm renews",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const hung = yield* makeHungShards();
        const room = yield* hungRoom("room-lease", clock, hung.namespace, {
          heartbeat: "1 second",
          publishTimeout: "200 millis",
        });
        // The alarm renews leases only while the room has a poke socket.
        room.sockets.push(makeSocket());
        const reader = yield* makeClient(room, "client-lease", "group-lease", {
          pullInterval: "10 minutes",
          pushDebounce: "10 millis",
        });
        // A client observing p-1's reviews gives the room a window to lease.
        const readerClient = Client.fromView(nodes, ClientView.fromEngine(reader));
        const isSubscribed = yield* Deferred.make<void>();
        yield* Effect.forkScoped(
          Stream.runForEach(
            readerClient.observe({ collection: "reviews", where: { productId: "p-1" } }),
            () => Deferred.succeed(isSubscribed, undefined)
          ).pipe(Effect.ignore)
        );
        yield* Deferred.await(isSubscribed);
        yield* reader.pull.pipe(Effect.orDie);

        // t = 1 s: the first alarm registers the window and hangs.
        yield* beat(room, clock, "1 second");
        yield* hung.arrived(1);
        expect((yield* hung.received)[0]).toEqual({
          shard: "reviews/productId=p-1",
          method: "register",
        });
        // The bound drops it at t = 1.2 s, and the next alarm registers again. With the 5 second
        // default the first would still be pending then.
        yield* clock.adjust("199 millis");
        yield* clock.adjust("1 millis");
        yield* hung.droppedAtLeast(1);
        yield* beat(room, clock, "1 second");
        yield* hung.arrived(2);
        expect((yield* hung.received).map((call) => call.method)).toEqual(["register", "register"]);
      }),
    20_000
  );

  it.live(
    "a publishTimeout above the broker's 5 second default bounds a hung shard call at publishTimeout",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const hung = yield* makeHungShards();
        const room = yield* hungRoom("room-long", clock, hung.namespace, {
          publishTimeout: "8 seconds",
        });
        const writer = yield* makeClient(room, "client-long", "group-long");
        yield* writeReview(writer, "r-1", "p-1");

        const { fiber } = yield* forkPush(writer);
        yield* Fiber.join(fiber);
        yield* hung.arrived(2);
        // Past the broker's 5 second default the hung calls are still pending: were the broker
        // bounded at its default, they would have been dropped here.
        yield* clock.adjust("5 seconds");
        expect(yield* hung.dropped).toEqual([]);
        yield* clock.adjust("2999 millis");
        expect(yield* hung.dropped).toEqual([]);
        yield* clock.adjust("1 millis");
        yield* hung.droppedAtLeast(2);
        expect((yield* hung.received).map((call) => call.method)).toEqual(["publish", "publish"]);
      }),
    20_000
  );
});

/** A protocol body as the room's routes read it. */
const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe("Room backend lifetime", () => {
  it.effect(
    "a backend's scoped resource is acquired once per instance and outlives each request",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const backend = yield* backendOf();
        // Stands in for a connection pool built in the instance's scope.
        const pool = { acquired: 0, released: 0 };
        const room = yield* hungRoom("room-pool", clock, (yield* makeHungShards()).namespace, {
          backend: Effect.acquireRelease(
            Effect.sync(() => {
              pool.acquired += 1;
              return backend;
            }),
            () => Effect.sync(() => void (pool.released += 1))
          ),
        });
        const send = fetchOf(room);
        const pull = send(
          new Request(`https://room/sync${routes.pull}`, {
            method: "POST",
            body: encodeBody({
              clientGroupId: Protocol.ClientGroupId.make("group-pool"),
              subscriptions: [],
            }),
            headers: { "content-type": "application/json" },
          })
        );
        expect((yield* pull).status).toBe(200);
        expect((yield* pull).status).toBe(200);
        expect(pool).toEqual({ acquired: 1, released: 0 });
      }).pipe(Effect.scoped)
  );
});

describe("Room per-request backend", () => {
  it.live("acquires the backend once per request and releases it when the request ends", () =>
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const backend = yield* backendOf();
      // Stands in for a Hyperdrive-backed client: built per request from a binding that
      // needs the room's `RuntimeContext`, as `Hyperdrive.ConnectClient`'s accessors do.
      const client = { acquired: 0, released: 0 };
      const runtimes: Array<string> = [];
      const hung = yield* makeHungShards();
      const room = yield* hungRoom("room-per-request", clock, hung.namespace, {
        publishTimeout: "200 millis",
        backend: Backend.perRequest(
          Effect.acquireRelease(
            Effect.map(Effect.service(RuntimeContext), (runtime) => {
              client.acquired += 1;
              runtimes.push(runtime.id);
              return backend;
            }),
            () => Effect.sync(() => void (client.released += 1))
          )
        ),
      });
      const send = fetchOf(room);
      const post = (path: string, body: string) =>
        send(
          new Request(`https://room/sync${path}`, {
            method: "POST",
            body,
            headers: { "content-type": "application/json" },
          })
        );
      // The push answers without waiting for its publish to the hung shards, and
      // releases its acquisition as it answers.
      const push = yield* Effect.forkScoped(
        post(
          routes.push,
          encodeBody({
            clientGroupId: Protocol.ClientGroupId.make("group-request"),
            mutations: [
              {
                clientId: "c1",
                mutationId: Protocol.MutationId.make(1),
                mutator: reviewSet.name,
                args: { id: "r-1", body: "per request", createdAt: "2026-01-01", productId: "p-1" },
                createdAt: 0,
              },
            ],
          })
        )
      );
      expect((yield* Fiber.join(push)).status).toBe(200);
      expect(client).toMatchObject({ acquired: 1, released: 1 });
      yield* hung.arrived(1);
      const pulled = yield* post(
        routes.pull,
        encodeBody({
          clientGroupId: Protocol.ClientGroupId.make("group-request"),
          subscriptions: [Subset.make({ collection: "reviews" })],
        })
      );
      expect(pulled.status).toBe(200);
      expect(client).toMatchObject({ acquired: 2, released: 2 });
      expect(runtimes).toEqual([runtimeContext.id, runtimeContext.id]);
      // The write went through the acquired backend.
      expect(
        yield* backend
          .lastMutationIds({ clientGroupId: Protocol.ClientGroupId.make("group-request") })
          .pipe(Effect.orDie)
      ).toEqual({ c1: 1 });
    })
  );
});

/** A response's status, or that the request failed without one. */
const statusOf = (exit: Exit.Exit<Response, unknown>) =>
  Exit.isSuccess(exit) ? exit.value.status : "refused";

describe("Room HTTP routes", () => {
  it.effect("reads no more of a body than its limit, whatever length it declares", () =>
    Effect.gen(function* () {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const room = yield* hungRoom("room-body", clock, (yield* makeHungShards()).namespace, {
        maxBodySize: "1 KiB",
      });
      const post = (body: string, headers: Record<string, string>) =>
        Effect.exit(
          fetchOf(room)(
            new Request(`https://room${routes.pull}`, { method: "POST", body, headers })
          )
        );
      const small = encodeBody({
        clientGroupId: Protocol.ClientGroupId.make("group-body"),
        subscriptions: [Subset.make({ collection: "reviews" })],
      });
      expect(statusOf(yield* post(small, {}))).toBe(200);
      expect(statusOf(yield* post(small, { "content-length": "1025" }))).toBe(413);
      expect(statusOf(yield* post(small + " ".repeat(1025), {}))).not.toBe(200);
    }).pipe(Effect.scoped)
  );

  it.effect("503s a socket past the room's limit", () =>
    Effect.gen(function* () {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const room = yield* hungRoom("room-full", clock, (yield* makeHungShards()).namespace, {
        maxSockets: 1,
      });
      room.sockets.push(makeSocket());
      const dialled = yield* Effect.exit(
        fetchOf(room)(new Request(`https://room${routes.socket}`))
      );
      expect(statusOf(dialled)).toBe(503);
    }).pipe(Effect.scoped)
  );

  it.effect("answers a route by its last path segment, and 404s anything else", () =>
    Effect.gen(function* () {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      // With the optional services too, so each is provided to the server.
      const room = yield* hungRoom("room-routes", clock, (yield* makeHungShards()).namespace, {
        identity: Effect.succeed({ resolve: () => Effect.succeed("user-1") }),
        queries: Effect.succeed(Query.resolver([])),
      });
      const send = fetchOf(room);
      const post = (path: string) =>
        send(
          new Request(`https://room${path}`, {
            method: "POST",
            body: encodeJson({ not: "a request" }),
            headers: { "content-type": "application/json" },
          })
        );
      // An undecodable body reaches the route and is a 400, base path or not.
      expect((yield* post(routes.pull)).status).toBe(400);
      expect((yield* post(`/sync${routes.pull}`)).status).toBe(400);
      expect((yield* post(routes.push)).status).toBe(400);
      expect((yield* post(`/sync${routes.read}`)).status).toBe(400);
      expect((yield* post("/nonsense")).status).toBe(404);
    }).pipe(Effect.scoped)
  );

  it.effect("presents each request's headers to the IdentityResolver as its credentials", () =>
    Effect.gen(function* () {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const seen: Array<Option.Option<string>> = [];
      const room = yield* hungRoom("room-credentials", clock, (yield* makeHungShards()).namespace, {
        identity: Effect.succeed({
          resolve: ({ credentials }) =>
            Effect.sync(() => {
              seen.push(credentials.header("Cookie"));
            }),
        }),
      });
      const send = fetchOf(room);
      const json = { "content-type": "application/json" };
      const post = (path: string, body: Schema.Json, cookie: Option.Option<string>) =>
        send(
          new Request(`https://room/sync${path}`, {
            method: "POST",
            body: encodeBody(body),
            headers: Option.match(cookie, {
              onNone: () => json,
              onSome: (value) => ({ ...json, cookie: value }),
            }),
          })
        );
      const session = Option.some("sid=room-session");
      expect(
        (yield* post(
          routes.push,
          { clientGroupId: Protocol.ClientGroupId.make("group-c"), mutations: [] },
          session
        )).status
      ).toBe(200);
      expect(
        (yield* post(
          routes.pull,
          { clientGroupId: Protocol.ClientGroupId.make("group-c"), subscriptions: [] },
          session
        )).status
      ).toBe(200);
      expect(
        (yield* post(
          routes.read,
          { clientGroupId: Protocol.ClientGroupId.make("group-c"), subsets: [] },
          Option.none()
        )).status
      ).toBe(200);
      expect(seen).toEqual([session, session, Option.none()]);
    }).pipe(Effect.scoped)
  );
});

/** A raw socket whose `send` or `close` throws, as workerd's can once its outgoing side is closed. */
const throwingSocket = (): FakeSocket => ({
  sent: [],
  send() {
    throw new TestFailure({ message: "socket already closed" });
  },
  close() {
    throw new TestFailure({ message: "socket already closed" });
  },
});

/** Alchemy's socket service over a raw fake. */
const socketOf = (raw: FakeSocket): Workers.WebSocket =>
  Workers.fromWebSocket(fakeBinding<Workers.RawWebSocket>(raw));

describe("Room poke sockets", () => {
  it.effect("a socket whose send throws doesn't stop the poke reaching the others", () =>
    Effect.gen(function* () {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const room = yield* hungRoom("room-sockets", clock, (yield* makeHungShards()).namespace, {});
      const first = makeSocket();
      const last = makeSocket();
      room.sockets.push(first, throwingSocket(), last);
      yield* room.run(room.object.poke(["reviews"]));
      expect(first.sent).toEqual([encodeJson({ type: "poke" })]);
      expect(last.sent).toEqual([encodeJson({ type: "poke" })]);
    }).pipe(Effect.scoped)
  );

  it.effect("reciprocates a client's close, and tolerates a close that throws", () =>
    Effect.gen(function* () {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const room = yield* hungRoom("room-close", clock, (yield* makeHungShards()).namespace, {});
      const socket = makeSocket();
      yield* room.object.webSocketClose(socketOf(socket), 1001, "going away", true);
      // 1006 is reported, never sent: the reply is a normal closure.
      yield* room.object.webSocketClose(socketOf(socket), 1006, "", false);
      expect(socket.closes).toEqual([
        { code: 1001, reason: "going away" },
        { code: 1000, reason: "" },
      ]);
      yield* room.object.webSocketClose(socketOf(throwingSocket()), 1000, "", true);
    }).pipe(Effect.scoped)
  );

  it.effect("registers ping/pong as the WebSocket auto-response where the runtime has one", () =>
    Effect.gen(function* () {
      class Pair {
        constructor(
          readonly request: string,
          readonly response: string
        ) {}
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Reflect.set(globalThis, "WebSocketRequestResponsePair", Pair)),
        () => Effect.sync(() => Reflect.deleteProperty(globalThis, "WebSocketRequestResponsePair"))
      );
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const room = yield* hungRoom("room-auto", clock, (yield* makeHungShards()).namespace, {});
      expect(room.autoResponses).toEqual([new Pair("ping", "pong")]);
    }).pipe(Effect.scoped)
  );
});

/**
 * Observe p-1's reviews through `reader`, returning once the window is subscribed; the deferred
 * it answers completes with the first emission holding `rows` rows.
 */
const observeP1 = (reader: ClientEngine.ClientEngine, rows: number) =>
  Effect.gen(function* () {
    const subscribed = yield* Deferred.make<void>();
    const converged = yield* Deferred.make<ReadonlyArray<unknown>>();
    const client = Client.fromView(nodes, ClientView.fromEngine(reader));
    yield* Effect.forkScoped(
      Stream.runForEach(
        client.observe({ collection: "reviews", where: { productId: "p-1" } }),
        (latest) =>
          Deferred.succeed(subscribed, undefined).pipe(
            Effect.andThen(
              latest.length === rows ? Deferred.succeed(converged, latest) : Effect.void
            )
          )
      ).pipe(Effect.ignore)
    );
    yield* Deferred.await(subscribed);

    return converged;
  });

/** One p-1 review, as a cron job writes it straight to the backend: no room sees the write. */
const review = { id: "r-oob", body: "out of band", createdAt: "2026-01-01", productId: "p-1" };

describe("out-of-band writes", () => {
  it.live(
    "publishOutOfBand pokes the room leased on the write's topic, and its client pulls the new row",
    () =>
      Effect.gen(function* () {
        // The room's heartbeat beats only when the test advances this clock; the shards stamp
        // leases on the real clock with a 30 minute TTL, which no run outlives.
        const clock = yield* TestClock.make();
        const backend = yield* backendOf();
        const { shards, calls } = yield* makeShards();
        const { room, pokes, namespace } = yield* makeRooms({
          nodes,
          backend: Effect.succeed(backend),
          policy: publishPolicy,
          shards: Effect.succeed(shards),
          heartbeat: "10 minutes",
          clock,
        });
        const roomA = yield* room("room-a");
        const socket = makeSocket();
        roomA.sockets.push(socket);
        const reader = yield* makeClient(roomA, "client-a", "group-a", {
          pullInterval: "10 minutes",
          pushDebounce: "10 millis",
        });
        const converged = yield* observeP1(reader, 1);
        yield* Effect.orDie(reader.pull);
        yield* beat(roomA, clock, "10 minutes");
        yield* calls.next(
          (call) =>
            call.shard === "reviews/productId=p-1" &&
            call.method === "register" &&
            call.roomId === "room-a"
        );

        // The cron job writes straight to the backend, then publishes the write's hint.
        yield* Effect.orDie(
          backend.applyMutations({ clientGroupId: Protocol.ClientGroupId.make("cron") }, [
            {
              clientId: "cron",
              mutationId: Protocol.MutationId.make(1),
              mutator: "review/set",
              args: review,
              createdAt: 0,
            },
          ])
        );
        expect(socket.sent).toEqual([]);
        const publish = DurableFanoutBroker.publishOutOfBand({ shards, rooms: namespace, nodes });
        yield* publish([
          {
            collection: "reviews",
            ids: [Protocol.RowId.make(review.id)],
            values: [{ id: Protocol.RowId.make(review.id), value: review }],
          },
        ]).pipe(
          Effect.provideService(RuntimeContext, runtimeContext),
          // The harness runs a stub's call on its caller's fiber, so the shard reads the lease
          // against the writer's clock: the room's, as on Cloudflare both are wall time.
          Effect.provideService(Clock.Clock, clock)
        );

        yield* pokes.next(
          (poke) => poke.room === "room-a" && poke.topics.includes("reviews/productId=p-1")
        );
        expect(socket.sent.length).toBeGreaterThan(0);
        // The client honours the poke and pulls the row the cron job wrote.
        yield* Effect.orDie(reader.pull);
        expect(yield* Deferred.await(converged)).toEqual([
          expect.objectContaining({ id: review.id }),
        ]);
      }).pipe(Effect.scoped),
    20_000
  );

  it.live(
    "publishEntities pokes the room leased on an entity's fine topic, without its row",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const backend = yield* backendOf();
        const { shards, calls } = yield* makeShards();
        const { room, pokes, namespace } = yield* makeRooms({
          nodes,
          backend: Effect.succeed(backend),
          policy: publishPolicy,
          shards: Effect.succeed(shards),
          heartbeat: "10 minutes",
          clock,
        });
        const roomA = yield* room("room-a");
        const socket = makeSocket();
        roomA.sockets.push(socket);
        const reader = yield* makeClient(roomA, "client-a", "group-a", {
          pullInterval: "10 minutes",
          pushDebounce: "10 millis",
        });
        const converged = yield* observeP1(reader, 1);
        yield* Effect.orDie(reader.pull);
        yield* beat(roomA, clock, "10 minutes");
        yield* calls.next(
          (call) =>
            call.shard === "reviews/productId=p-1" &&
            call.method === "register" &&
            call.roomId === "room-a"
        );

        yield* Effect.orDie(
          backend.applyMutations({ clientGroupId: Protocol.ClientGroupId.make("import") }, [
            {
              clientId: "import",
              mutationId: Protocol.MutationId.make(1),
              mutator: "review/set",
              args: review,
              createdAt: 0,
            },
          ])
        );
        const publish = DurableFanoutBroker.publishEntities({ shards, rooms: namespace, nodes });
        yield* publish([{ collection: "reviews", keys: { productId: "p-1" } }]).pipe(
          Effect.provideService(RuntimeContext, runtimeContext),
          Effect.provideService(Clock.Clock, clock)
        );

        yield* pokes.next(
          (poke) => poke.room === "room-a" && poke.topics.includes("reviews/productId=p-1")
        );
        expect(socket.sent.length).toBeGreaterThan(0);
        yield* Effect.orDie(reader.pull);
        expect(yield* Deferred.await(converged)).toEqual([
          expect.objectContaining({ id: review.id }),
        ]);
      }).pipe(Effect.scoped),
    20_000
  );

  it.live(
    "a room's hints source publishes like a push, poking the rooms leased on its topics",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const backend = yield* backendOf();
        const { shards, calls } = yield* makeShards();
        // A HintSource fed by this queue, as a CDC listener would be. Every room runs it, and
        // whichever room takes a batch publishes it.
        const feed = yield* Queue.unbounded<ReadonlyArray<Backend.ChangeHint>>();
        const { room } = yield* makeRooms({
          nodes,
          backend: Effect.succeed(backend),
          policy: publishPolicy,
          shards: Effect.succeed(shards),
          heartbeat: "10 minutes",
          clock,
          hints: Effect.succeed(HintSource.fromStream(Stream.fromQueue(feed))),
        });
        const roomA = yield* room("room-a");
        yield* room("room-cdc");
        // Room A's socket signals its first poke frame: over RPC when room-cdc published, or
        // delivered locally when room A took the batch itself.
        const framed = yield* Deferred.make<void>();
        roomA.sockets.push({
          sent: [],
          send(data) {
            this.sent.push(data);
            Deferred.doneUnsafe(framed, Exit.void);
          },
        });
        const reader = yield* makeClient(roomA, "client-a", "group-a", {
          pullInterval: "10 minutes",
          pushDebounce: "10 millis",
        });
        const converged = yield* observeP1(reader, 1);
        yield* Effect.orDie(reader.pull);
        yield* beat(roomA, clock, "10 minutes");
        yield* calls.next((call) => call.method === "register" && call.roomId === "room-a");

        yield* Effect.orDie(
          backend.applyMutations({ clientGroupId: Protocol.ClientGroupId.make("cdc") }, [
            {
              clientId: "cdc",
              mutationId: Protocol.MutationId.make(1),
              mutator: "review/set",
              args: review,
              createdAt: 0,
            },
          ])
        );
        yield* Queue.offer(feed, [
          {
            collection: "reviews",
            ids: [Protocol.RowId.make(review.id)],
            values: [{ id: Protocol.RowId.make(review.id), value: review }],
          },
        ]);
        yield* Deferred.await(framed);
        yield* Effect.orDie(reader.pull);
        expect(yield* Deferred.await(converged)).toEqual([
          expect.objectContaining({ id: review.id }),
        ]);
      }).pipe(Effect.scoped),
    20_000
  );
});

const alarmOf = (room: Instance<Room.RoomObject>) =>
  Effect.orDie(awaitPromise(() => room.raw.state.storage.getAlarm()));
const storedTopics = (room: Instance<Room.RoomObject>) =>
  Effect.orDie(awaitPromise(() => room.raw.state.storage.get("legation:room:topics")));

// The room's leases renew from its alarm, never a timer, so a room can hibernate. The room runs
// on a TestClock; the shards stamp leases on the real clock, with a TTL no run outlives.
describe("Room hibernation", () => {
  it.live(
    "the alarm renews the leases and re-arms while the room has sockets, and stops without them",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const backend = yield* backendOf();
        const { shards, calls } = yield* makeShards();
        const { room } = yield* makeRooms({
          nodes,
          backend: Effect.succeed(backend),
          policy: publishPolicy,
          shards: Effect.succeed(shards),
          heartbeat: "10 minutes",
          clock,
        });
        const roomA = yield* room("room-a");
        const socket = makeSocket();
        roomA.sockets.push(socket);
        const reader = yield* makeClient(roomA, "client-a", "group-a", {
          pullInterval: "10 minutes",
          pushDebounce: "10 millis",
        });
        yield* observeP1(reader, 1);
        yield* Effect.orDie(reader.pull);

        // The alarm registers the window and arms the next beat, ten minutes on.
        const start = yield* Clock.currentTimeMillis.pipe(
          Effect.provideService(Clock.Clock, clock)
        );
        yield* clock.adjust("10 minutes");
        yield* roomA.run(roomA.object.alarm());
        yield* calls.next(
          (call) => call.shard === "reviews/productId=p-1" && call.roomId === "room-a"
        );
        expect(yield* alarmOf(roomA)).toBe(start + 20 * 60_000);
        // The leased set is persisted, for an instance that wakes without it.
        expect(yield* storedTopics(roomA)).toEqual(["reviews/productId=p-1"]);

        // With its socket gone, the alarm renews nothing and arms no next beat.
        roomA.sockets.length = 0;
        yield* Effect.orDie(awaitPromise(() => roomA.raw.state.storage.deleteAlarm()));
        const mark = yield* calls.count;
        yield* clock.adjust("10 minutes");
        yield* roomA.run(roomA.object.alarm());
        expect(yield* alarmOf(roomA)).toBeNull();
        expect(yield* calls.count).toBe(mark);
      }).pipe(Effect.scoped),
    20_000
  );

  it.live(
    "an instance rebuilt over the same storage leases the persisted topics before any pull",
    () =>
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const backend = yield* backendOf();
        const { shards, calls } = yield* makeShards();
        const config: Room.RoomConfig = {
          nodes,
          backend: Effect.succeed(backend),
          policy: publishPolicy,
          shards: Effect.succeed(shards),
          heartbeat: "10 minutes",
          clock,
        };
        const { room, namespace } = yield* makeRooms(config);
        const roomA = yield* room("room-a");
        roomA.sockets.push({ ...makeSocket(), tags: [RoomProtocol.openedTag(0), "group:group-a"] });
        const reader = yield* makeClient(roomA, "client-a", "group-a", {
          pullInterval: "10 minutes",
          pushDebounce: "10 millis",
        });
        yield* observeP1(reader, 1);
        yield* Effect.orDie(reader.pull);
        yield* beat(roomA, clock, "10 minutes");
        yield* calls.next(
          (call) => call.shard === "reviews/productId=p-1" && call.roomId === "room-a"
        );

        // The registration is persisted once the shard has answered it.
        yield* storedTopics(roomA).pipe(
          Effect.filterOrFail(
            (topics) => Array.isArray(topics) && topics.includes("reviews/productId=p-1"),
            () => new TestFailure({ message: "topics not persisted yet" })
          ),
          Effect.retry(Schedule.spaced("5 millis")),
          Effect.timeout("5 seconds"),
          Effect.orDie
        );
        // The instance is gone (hibernated or evicted); a new one over the same storage and
        // sockets has served no pull, yet leases the window at once, and on its alarm.
        const mark = yield* calls.count;
        const rebuilt = yield* construct("room-a", Room.make(config), namespace, roomA.raw);
        yield* calls.next(
          (call) => call.shard === "reviews/productId=p-1" && call.roomId === "room-a",
          mark
        );
        // It had a socket when it was built, so it armed its alarm.
        expect(yield* alarmOf(rebuilt)).not.toBeNull();
        const renewed = yield* calls.count;
        yield* beat(rebuilt, clock, "10 minutes");
        yield* calls.next(
          (call) => call.shard === "reviews/productId=p-1" && call.roomId === "room-a",
          renewed
        );
      }).pipe(Effect.scoped),
    20_000
  );
});
