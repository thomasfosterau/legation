/**
 * Streamed patches (`SyncServer`'s `streamPatches`): the fan-out runs a
 * listening group's pull and sends it on the poke, and the engine applies it
 * only from the cookie it holds and for the subscriptions it last pulled.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import { RpcTest } from "effect/rpc";
import * as TestClock from "effect/testing/TestClock";
import * as Authorization from "../Authorization.js";
import * as ClientEngineModule from "../ClientEngine.js";
import { ClientStore } from "../ClientStore.js";
import * as ClientStoreModule from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as RpcTransport from "../RpcTransport.js";
import { ClientGroupId, MutationId, Poke, type PullResponse, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import * as Transport from "../Transport.js";
import { ClientTransport } from "../Transport.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";
import { titleOf } from "./shapes.js";

const Todo = Schema.Struct({ id: Schema.String, title: Schema.String });
type Todo = typeof Todo.Type;
const todoSet = Mutator.make("todo/set", Todo);
const mutators = Mutator.registry([
  {
    mutator: todoSet,
    local: (args: Todo, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);
const handlers = MemoryBackend.validatedHandlers([
  MemoryBackend.handler(todoSet, (args, writer) => writer.put("todos", RowId.make(args.id), args)),
]);
const allTodos = Subset.make({ collection: "todos" });
const writer = ClientGroupId.make("group-writer");
const reader = ClientGroupId.make("group-reader");

/** A request whose resolver answers `identity`. */
const signedInAs = (identity: string): Transport.HandleOptions => ({
  credentials: Option.some(Authorization.credentialsFromHeaders({ authorization: identity })),
});

/** A sync server over a memory backend, with its CVR store and the resolver's calls. */
const makeServer = Effect.fnUntraced(function* (
  options?: SyncServer.SyncServerOptions,
  resolving?: Authorization.IdentityResolver
) {
  const cvrs = yield* Cvr.makeMemoryStore;
  const resolved = yield* Ref.make<ReadonlyArray<Option.Option<string>>>([]);
  const resolver: Authorization.IdentityResolver = {
    resolve: ({ credentials }) =>
      Ref.update(resolved, (all) => [...all, credentials.header("Authorization")]).pipe(
        Effect.as(Option.getOrUndefined(credentials.header("Authorization")))
      ),
  };
  // Built in the test's scope, so the bus outlives the server's construction.
  const context = yield* Layer.build(
    Layer.mergeAll(
      MemoryBackend.layer(handlers),
      Layer.succeed(Authorization.AuthPolicy)(
        Authorization.policy(
          { todos: Authorization.allowAll },
          { collections: Authorization.filtersUnchecked }
        )
      ),
      Layer.succeed(Cvr.CvrStore)(cvrs),
      InvalidationBus.layerInProcess,
      Layer.succeed(Authorization.IdentityResolver)(resolving ?? resolver)
    )
  );
  const handler = yield* SyncServer.makeWith(options).pipe(Effect.provideContext(context));

  return { handler, cvrs, resolved };
});

/** A write from the writer group: one todo set, pushed. */
const write = (handler: Transport.ServerHandler, id: string, title: string, mutationId = 1) =>
  handler.handlePush({
    clientGroupId: writer,
    mutations: [
      {
        clientId: "writer",
        mutationId: MutationId.make(mutationId),
        mutator: "todo/set",
        args: { id, title },
        createdAt: 0,
      },
    ],
  });

/** Run `read` until `until` holds, moving the test clock a millisecond between reads. */
const advanceUntil = <A>(read: Effect.Effect<A>, until: (value: A) => boolean, maxSteps = 200) => {
  const attempt = (step: number): Effect.Effect<A> =>
    Effect.gen(function* () {
      const value = yield* read;
      if (until(value)) return value;
      if (step === maxSteps) {
        return yield* Effect.die(
          new TestFailure({ message: `advanceUntil: condition never held in ${maxSteps} steps` })
        );
      }
      yield* TestClock.adjust(Duration.millis(1));
      return yield* attempt(step + 1);
    });
  return attempt(0);
};

/** Start collecting a group's pokes; returns what has arrived so far. */
const collectPokes = Effect.fnUntraced(function* (
  handler: Transport.ServerHandler,
  clientGroupId: ClientGroupId,
  options?: Transport.HandleOptions
) {
  const seen = yield* Ref.make<ReadonlyArray<Poke>>([]);
  yield* Effect.forkScoped(
    Stream.runForEach(handler.pokes(clientGroupId, options), (poke) =>
      Ref.update(seen, (all) => [...all, poke])
    )
  );
  // Let the subscription start before anything is published.
  yield* TestClock.adjust(Duration.millis(1));

  return { seen: Ref.get(seen) };
});

const titles = (response: PullResponse) =>
  response.patch.flatMap((op) => (Predicate.isTagged(op, "Put") ? [titleOf(op.value)] : []));

/** The titles every streamed patch in `pokes` put. */
const patches = (pokes: ReadonlyArray<Poke>) =>
  pokes.flatMap((poke) => (poke.streamed === undefined ? [] : titles(poke.streamed.response)));

describe("streamed patches: the server", () => {
  it.effect("sends a listening group its pull on the poke, from the cookie it last pulled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: true });
        const first = yield* handler.handlePull({
          clientGroupId: reader,
          subscriptions: [allTodos],
        });
        const { seen: pokes } = yield* collectPokes(handler, reader);
        yield* write(handler, "1", "streamed");
        const streamed = yield* advanceUntil(pokes, (all) =>
          all.some((poke) => poke.streamed !== undefined)
        );
        const carried = streamed.find((poke) => poke.streamed !== undefined)?.streamed;
        expect(defined(carried).baseCookie).toBe(first.cookie);
        expect(titles(defined(carried).response)).toEqual(["streamed"]);
      })
    )
  );

  it.effect("chains the next streamed patch from the cookie the last one minted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: true });
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] });
        const { seen: pokes } = yield* collectPokes(handler, reader);
        const streamedOf = Effect.map(pokes, (all) => all.flatMap((poke) => poke.streamed ?? []));
        yield* write(handler, "1", "one", 1);
        yield* advanceUntil(streamedOf, (all) => all.length === 1);
        yield* write(handler, "2", "two", 2);
        const [one, two] = yield* advanceUntil(streamedOf, (all) => all.length === 2);
        expect(defined(two).baseCookie).toBe(defined(one).response.cookie);
        expect(titles(defined(two).response)).toEqual(["two"]);
      })
    )
  );

  it.effect("sends nothing when a fanned-out pull changes no row, total or watermark", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, cvrs } = yield* makeServer({ streamPatches: true });
        const first = Subset.make({
          collection: "todos",
          orderBy: [{ field: "id", direction: "asc" }],
          limit: 1,
        });
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [first] });
        const { seen: pokes } = yield* collectPokes(handler, reader);
        const streamedOf = Effect.map(pokes, (all) => all.flatMap((poke) => poke.streamed ?? []));
        yield* write(handler, "a", "in the window", 1);
        yield* advanceUntil(streamedOf, (all) => all.length === 1);
        // Past the window: no row moves, but the total does.
        yield* write(handler, "b", "past the window", 2);
        const [, counted] = yield* advanceUntil(streamedOf, (all) => all.length === 2);
        expect(defined(counted).response.patch).toEqual([]);
        expect(defined(counted).response.cookie).toBe(defined(counted).baseCookie);
        // Past the window again, the total unchanged: nothing to send.
        yield* write(handler, "b", "still past it", 3);
        yield* TestClock.adjust(Duration.millis(50));
        expect(yield* streamedOf).toHaveLength(2);
        // The session still streams from the cookie it kept.
        yield* write(handler, "0", "first now", 4);
        const [, , moved] = yield* advanceUntil(streamedOf, (all) => all.length === 3);
        expect(defined(moved).baseCookie).toBe(defined(counted).response.cookie);
        expect(titles(defined(moved).response)).toEqual(["first now"]);
        expect(yield* cvrs.get(defined(moved).baseCookie)).toBeDefined();
      })
    )
  );

  it.effect("answers another group's cookie with a reset, and keeps its CVRs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, cvrs } = yield* makeServer();
        yield* write(handler, "1", "one");
        const pull = (clientGroupId: ClientGroupId, cookie: string) =>
          handler.handlePull({ clientGroupId, subscriptions: [allTodos], cookie });
        const first = yield* handler.handlePull({
          clientGroupId: reader,
          subscriptions: [allTodos],
        });
        yield* write(handler, "2", "two", 2);
        const second = yield* pull(reader, first.cookie);
        const other = yield* pull(ClientGroupId.make("group-other"), second.cookie);
        // A diff would name the reader's rows; a reset names only the caller's own.
        expect(other.patch[0]).toEqual({ _tag: "Clear" });
        expect(titles(other)).toEqual(["one", "two"]);
        expect(yield* cvrs.get(first.cookie)).toBeDefined();
      })
    )
  );

  it.effect("a pull whose view is unchanged keeps its cookie and writes no CVR", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer();
        yield* write(handler, "1", "one");
        const first = yield* handler.handlePull({
          clientGroupId: reader,
          subscriptions: [allTodos],
        });
        const again = yield* handler.handlePull({
          clientGroupId: reader,
          subscriptions: [allTodos],
          cookie: first.cookie,
        });
        expect(again.cookie).toBe(first.cookie);
        expect(again.patch).toEqual([]);
        yield* write(handler, "2", "two", 2);
        const moved = yield* handler.handlePull({
          clientGroupId: reader,
          subscriptions: [allTodos],
          cookie: again.cookie,
        });
        expect(moved.cookie).not.toBe(first.cookie);
        expect(titles(moved)).toEqual(["two"]);
      })
    )
  );

  it.effect("is off by default: the poke is contentless", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer();
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] });
        const { seen: pokes } = yield* collectPokes(handler, reader);
        yield* write(handler, "1", "plain");
        const seen = yield* advanceUntil(pokes, Array.isReadonlyArrayNonEmpty);
        expect(seen.every((poke) => poke.streamed === undefined)).toBe(true);
      })
    )
  );

  it.effect("pokes instead when the patch is over maxOps", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: { maxOps: 1 } });
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] });
        const { seen: pokes } = yield* collectPokes(handler, reader);
        yield* handler.handlePush({
          clientGroupId: writer,
          mutations: ["1", "2"].map((id, index) => ({
            clientId: "writer",
            mutationId: MutationId.make(index + 1),
            mutator: "todo/set",
            args: { id, title: id },
            createdAt: 0,
          })),
        });
        const seen = yield* advanceUntil(pokes, Array.isReadonlyArrayNonEmpty);
        expect(seen.every((poke) => poke.streamed === undefined)).toBe(true);
      })
    )
  );

  it.effect("presents the credentials of the group's last pull to the resolver again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, resolved } = yield* makeServer({ streamPatches: true });
        const presented = signedInAs("Bearer reader");
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] }, presented);
        const { seen: pokes } = yield* collectPokes(handler, reader, presented);
        yield* write(handler, "1", "seen");
        yield* advanceUntil(pokes, (all) => all.some((poke) => poke.streamed !== undefined));
        const calls = yield* Ref.get(resolved);
        // The reader's pull and poke stream, the writer's push, then the streamed pull.
        expect(calls.at(-1)).toEqual(Option.some("Bearer reader"));
      })
    )
  );

  it.effect("streams a group's patch only to a listener with the identity that pulled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: true });
        const ada = signedInAs("ada");
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] }, ada);
        // Both know the group's id, which is no secret and proves nothing.
        const anonymous = yield* collectPokes(handler, reader);
        const mallory = yield* collectPokes(handler, reader, signedInAs("mallory"));
        const own = yield* collectPokes(handler, reader, ada);
        yield* write(handler, "1", "private");
        yield* advanceUntil(own.seen, (all) => all.some((poke) => poke.streamed !== undefined));
        const late = yield* collectPokes(handler, reader);
        // They are still poked, without the patch, the replayed poke included.
        const others = yield* Effect.forEach(
          [anonymous, mallory, late],
          (other) => advanceUntil(other.seen, Array.isReadonlyArrayNonEmpty),
          { concurrency: 1 }
        );
        expect(others.flat().every((poke) => poke.streamed === undefined)).toBe(true);
      })
    )
  );

  it.effect("streams nothing once the stored credentials resolve to someone else", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const revoked = yield* Ref.make(false);
        const { handler } = yield* makeServer(
          { streamPatches: true },
          {
            resolve: ({ credentials }) =>
              Effect.map(Ref.get(revoked), (gone) =>
                gone ? undefined : Option.getOrUndefined(credentials.header("Authorization"))
              ),
          }
        );
        const ada = signedInAs("ada");
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] }, ada);
        const { seen } = yield* collectPokes(handler, reader, ada);
        yield* Ref.set(revoked, true);
        yield* write(handler, "1", "after the sign-out");
        const pokes = yield* advanceUntil(seen, Array.isReadonlyArrayNonEmpty);
        expect(pokes.every((poke) => poke.streamed === undefined)).toBe(true);
      })
    )
  );

  it.effect("sends nothing of a lapsed session's rows to whoever it resolves to now", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const revoked = yield* Ref.make(false);
        const { handler, cvrs } = yield* makeServer(
          { streamPatches: true },
          {
            resolve: ({ credentials }) =>
              Effect.map(Ref.get(revoked), (gone) =>
                gone ? undefined : Option.getOrUndefined(credentials.header("Authorization"))
              ),
          }
        );
        const ada = signedInAs("ada");
        const first = yield* handler.handlePull(
          { clientGroupId: reader, subscriptions: [allTodos] },
          ada
        );
        yield* collectPokes(handler, reader, ada);
        yield* Ref.set(revoked, true);
        const anonymous = yield* collectPokes(handler, reader);
        yield* write(handler, "1", "after the sign-out");
        const pokes = yield* advanceUntil(anonymous.seen, Array.isReadonlyArrayNonEmpty);
        expect(pokes.every((poke) => poke.streamed === undefined)).toBe(true);
        expect(yield* cvrs.get(first.cookie)).toBeDefined();
      })
    )
  );

  it.effect("someone else's pull under the group's name leaves its stream and CVRs alone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, cvrs } = yield* makeServer({ streamPatches: true });
        const ada = signedInAs("ada");
        const first = yield* handler.handlePull(
          { clientGroupId: reader, subscriptions: [allTodos] },
          ada
        );
        const own = yield* collectPokes(handler, reader, ada);
        yield* handler.handlePull(
          { clientGroupId: reader, subscriptions: [] },
          signedInAs("mallory")
        );
        expect(yield* cvrs.get(first.cookie)).toBeDefined();
        yield* write(handler, "1", "for ada");
        const pokes = yield* advanceUntil(own.seen, (all) =>
          all.some((poke) => poke.streamed !== undefined)
        );
        expect(patches(pokes)).toEqual(["for ada"]);
      })
    )
  );

  it.effect("never removes a stored view its caller only named", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, cvrs } = yield* makeServer({ streamPatches: true });
        const victim = yield* handler.handlePull({
          clientGroupId: reader,
          subscriptions: [allTodos],
        });
        const mallory = ClientGroupId.make("group-mallory");
        yield* handler.handlePull({
          clientGroupId: mallory,
          cookie: victim.cookie,
          subscriptions: [],
        });
        yield* handler.handlePull({ clientGroupId: mallory, subscriptions: [] });
        expect(yield* cvrs.get(victim.cookie)).toBeDefined();
      })
    )
  );

  it.effect("a stream whose session has ended sees no more patches, and others still do", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stolen = yield* Ref.make(Option.some("ada"));
        const { handler } = yield* makeServer(
          { streamPatches: true, pokeIdentityTtl: "1 minute" },
          {
            resolve: ({ credentials }) => {
              const session = Option.getOrUndefined(credentials.header("Authorization"));
              return session === "stolen"
                ? Effect.map(Ref.get(stolen), Option.getOrUndefined)
                : Effect.succeed(session);
            },
          }
        );
        const ada = signedInAs("ada");
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] }, ada);
        const own = yield* collectPokes(handler, reader, ada);
        const thief = yield* collectPokes(handler, reader, signedInAs("stolen"));
        yield* write(handler, "1", "while signed in");
        yield* advanceUntil(thief.seen, (all) => patches(all).includes("while signed in"));

        yield* Ref.set(stolen, Option.none());
        yield* TestClock.adjust("1 minute");
        yield* write(handler, "2", "after the sign-out", 2);
        yield* advanceUntil(own.seen, (all) => patches(all).includes("after the sign-out"));
        const seen = yield* advanceUntil(thief.seen, (all) => all.at(-1)?.streamed === undefined);
        expect(patches(seen)).toEqual(["while signed in"]);
      })
    )
  );

  it.effect("pokes a group nobody is listening to, and streams nothing for it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: true });
        yield* handler.handlePull({ clientGroupId: reader, subscriptions: [allTodos] });
        yield* write(handler, "1", "unheard");
        yield* TestClock.adjust(Duration.millis(5));
        // The hub replays the latest poke to a late subscriber: a contentless one.
        const { seen: pokes } = yield* collectPokes(handler, reader);
        const seen = yield* advanceUntil(pokes, Array.isReadonlyArrayNonEmpty);
        expect(seen.every((poke) => poke.streamed === undefined)).toBe(true);
      })
    )
  );

  it.effect("a client pull removes the cookies streamed since, but the one it presents", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, cvrs } = yield* makeServer({ streamPatches: true });
        const first = yield* handler.handlePull({
          clientGroupId: reader,
          subscriptions: [allTodos],
        });
        const { seen: pokes } = yield* collectPokes(handler, reader);
        const streamedOf = Effect.map(pokes, (all) => all.flatMap((poke) => poke.streamed ?? []));
        yield* write(handler, "1", "one", 1);
        yield* advanceUntil(streamedOf, (all) => all.length === 1);
        yield* write(handler, "2", "two", 2);
        const [one, two] = yield* advanceUntil(streamedOf, (all) => all.length === 2);
        // The client applied the first streamed patch only, and pulls from it.
        const pulled = yield* handler.handlePull({
          clientGroupId: reader,
          cookie: defined(one).response.cookie,
          subscriptions: [allTodos],
        });
        expect(titles(pulled)).toEqual(["two"]);
        const kept = yield* Effect.orDie(
          Effect.forEach(
            [first.cookie, defined(one).response.cookie, defined(two).response.cookie],
            (cookie) => Effect.map(cvrs.get(cookie), (cvr) => cvr !== undefined),
            { concurrency: 1 }
          )
        );
        expect(kept).toEqual([false, true, false]);
      })
    )
  );
});

/** A client transport over `handler` that counts the pulls it carries. */
const countingTransport = Effect.fnUntraced(function* (
  handler: Transport.ServerHandler,
  clientGroupId: ClientGroupId
) {
  const inner = yield* Transport.makeInMemory(handler, clientGroupId);
  const pulls = yield* Ref.make(0);

  const transport: ClientTransport = {
    ...inner,
    pull: (request) =>
      Ref.update(pulls, (count) => count + 1).pipe(Effect.andThen(inner.pull(request))),
  };
  return { transport, pulls: Ref.get(pulls) };
});

const makeEngine = Effect.fnUntraced(function* (
  transport: ClientTransport,
  clientGroupId: ClientGroupId
) {
  const store = yield* ClientStoreModule.makeMemory;
  const engine = yield* ClientEngineModule.make({
    clientId: `client-${clientGroupId}`,
    clientGroupId,
    mutators,
  }).pipe(
    Effect.provideService(ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );

  return { engine, store };
});

const confirmedTitles = (store: ClientStoreModule.ClientStore) =>
  Effect.map(Effect.orDie(store.listRows("todos")), (rows) =>
    rows.map((row) => titleOf(row.value))
  );

describe("streamed patches: the engine", () => {
  it.effect("applies a streamed patch without pulling", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: true });
        const { transport, pulls } = yield* countingTransport(handler, reader);
        const { engine, store } = yield* makeEngine(transport, reader);
        yield* engine.subscribe(allTodos);
        yield* engine.runSync;
        // The connect pull, and the one the poke stream's first poke may start.
        const settled = yield* advanceUntil(pulls, (count) => count > 0);
        yield* TestClock.adjust(Duration.millis(10));
        const before = yield* pulls;
        expect(before).toBeGreaterThanOrEqual(settled);

        yield* write(handler, "1", "pushed down");
        yield* advanceUntil(confirmedTitles(store), (all) => all.includes("pushed down"));
        expect(yield* pulls).toBe(before);
      })
    )
  );

  it.effect("drops a streamed patch from another cookie and pulls instead", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer();
        const inner = yield* Transport.makeInMemory(handler, reader);
        const pokes = yield* Queue.unbounded<Poke>();
        const pulls = yield* Ref.make(0);
        const transport: ClientTransport = {
          ...inner,
          pull: (request) =>
            Ref.update(pulls, (count) => count + 1).pipe(Effect.andThen(inner.pull(request))),
          pokes: Stream.fromQueue(pokes),
        };
        const { engine, store } = yield* makeEngine(transport, reader);
        yield* engine.subscribe(allTodos);
        yield* engine.pull;
        yield* engine.runSync;
        yield* TestClock.adjust(Duration.millis(10));
        yield* write(handler, "1", "real");
        const before = yield* Ref.get(pulls);
        // A patch from a cookie the replica does not hold, claiming a row the server lacks.
        yield* Queue.offer(pokes, {
          streamed: {
            baseCookie: "not-mine",
            response: {
              cookie: "forged",
              patch: [
                {
                  _tag: "Put",
                  collection: "todos",
                  id: RowId.make("9"),
                  version: 1,
                  value: { id: "9", title: "forged" },
                },
              ],
              lastMutationIds: {},
            },
          },
        });
        const seen = yield* advanceUntil(confirmedTitles(store), (all) => all.includes("real"));
        expect(seen).toEqual(["real"]);
        expect(yield* Ref.get(pulls)).toBeGreaterThan(before);
      })
    )
  );

  it.effect("drops a streamed patch once its subscriptions changed, and pulls the new ones", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: true });
        const { transport, pulls } = yield* countingTransport(handler, reader);
        const { engine, store } = yield* makeEngine(transport, reader);
        yield* engine.subscribe(allTodos);
        yield* engine.runSync;
        yield* advanceUntil(pulls, (count) => count > 0);
        yield* TestClock.adjust(Duration.millis(10));
        // A subscription the server has not seen yet: the streamed pull replays the old ones.
        yield* engine.subscribe(Subset.make({ collection: "todos", limit: 5 }));
        const before = yield* pulls;
        yield* write(handler, "1", "after the change");
        yield* advanceUntil(confirmedTitles(store), (all) => all.includes("after the change"));
        expect(yield* pulls).toBeGreaterThan(before);
      })
    )
  );
});

describe("streamed patches: the wire", () => {
  it.effect("a streamed patch crosses the RPC carrier's poke stream intact", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeServer({ streamPatches: true });
        const rpc = yield* Layer.build(
          RpcTransport.layerHandlers.pipe(
            Layer.provide(Layer.succeed(Transport.ServerHandler)(handler)),
            Layer.provide(RpcTransport.originUnchecked)
          )
        );
        const client = yield* RpcTest.makeClient(RpcTransport.SyncRpcs).pipe(
          Effect.provideContext(rpc)
        );
        const transport = RpcTransport.fromRpcClient(client, { clientGroupId: reader });
        const first = yield* transport.pull({ clientGroupId: reader, subscriptions: [allTodos] });
        const seen = yield* Ref.make<ReadonlyArray<Poke>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(transport.pokes, (poke) => Ref.update(seen, (all) => [...all, poke]))
        );
        yield* TestClock.adjust(Duration.millis(1));
        yield* write(handler, "1", "over rpc");
        const pokes = yield* advanceUntil(Ref.get(seen), (all) =>
          all.some((poke) => poke.streamed !== undefined)
        );
        const streamed = defined(pokes.find((poke) => poke.streamed !== undefined)?.streamed);
        expect(streamed.baseCookie).toBe(first.cookie);
        expect(titles(streamed.response)).toEqual(["over rpc"]);
      })
    )
  );

  it("an older client decodes a poke carrying one as a contentless poke", () => {
    const OldPoke = Schema.Struct({ reason: Schema.optional(Schema.String) });
    const encoded = Schema.encodeSync(Poke)({
      streamed: { baseCookie: "c1", response: { cookie: "c2", patch: [], lastMutationIds: {} } },
    });
    expect(Schema.decodeSync(OldPoke)(encoded)).toEqual({});
  });
});
