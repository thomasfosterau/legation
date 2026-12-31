/**
 * Public rows kept once for every account on a device (ADR-0050 decision 7), over a real sync server
 * whose articles are public once published, and whose editor sees them all: where the rows are kept,
 * who pulls their own, and that an account's writes stay in view behind a cache that lags.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  Accounts,
  Authorization,
  Backend,
  Client,
  Identity,
  MemoryBackend,
  Mutation,
  Node,
  Predicate,
  SyncRejectedError,
  Transport,
  TransportError,
} from "../index.js";
import { Cvr, InvalidationBus, SharedPullHttp, Subset, SyncServer } from "../internal.js";
import * as Defined from "../Defined.js";
import * as Hash from "../Hash.js";
import {
  ClientGroupId,
  type PullRequest,
  RowId,
  type SharedPullRequest,
  type SharedPullResponse,
} from "../Protocol.js";
import { defined } from "./defined.js";
import { everything, onDevice } from "./device.js";
import { eventually } from "./wait.js";
import { ALICE, BOB } from "./notes-server.js";

const EDITOR = "editor";

const Article = Node.make("articles", {
  attributes: { title: Schema.String, isPublished: Schema.Boolean },
  filterable: { isPublished: ["eq"] },
  indexes: ["isPublished"],
  shared: true,
});
const nodes = Node.registry([Article]);
const ArticleArgs = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  isPublished: Schema.Boolean,
});
const setArticle = Mutation.make("article/set", ArticleArgs);
const mutations = Mutation.registry([
  {
    mutator: setArticle,
    local: (args, writer) => writer.put("articles", RowId.make(args.id), args),
  },
]);
const articles = { collection: "articles" };
const published = Predicate.eq("isPublished", true);

type SharedPull = (
  request: SharedPullRequest
) => Effect.Effect<SharedPullResponse, Transport.CallError>;

/** The server, a cache in front of its shared pulls that can lag, and what each account asked. */
const makeServer = Effect.fnUntraced(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(setArticle, (args, writer) =>
        writer.put("articles", RowId.make(args.id), args)
      ),
    ])
  );
  const memory = yield* Cvr.makeMemoryStore;
  const views = yield* Ref.make(HashSet.empty<string>());
  const cvrs: Cvr.CvrStore = {
    ...memory,
    set: (key, view) => Effect.andThen(Ref.update(views, HashSet.add(key)), memory.set(key, view)),
  };
  const bus = yield* InvalidationBus.makeInProcess;
  const asked = yield* Ref.make<ReadonlyArray<PullRequest>>([]);
  const isSilent = yield* Ref.make(false);
  const onPull = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const isOffline = yield* Ref.make(false);
  const online = <A, E>(call: Effect.Effect<A, E>) =>
    Effect.flatMap(Ref.get(isOffline), (offline): Effect.Effect<A, E | TransportError> =>
      offline ? new TransportError({ message: "offline" }) : call
    );
  const transport = Effect.fnUntraced(function* ({ identity, clientGroupId }: Accounts.Connecting) {
    const handler = yield* SyncServer.make.pipe(
      Effect.provideService(Backend.Backend, backend),
      Effect.provideService(
        Authorization.AuthPolicy,
        Authorization.policy(
          {
            articles: (context) =>
              Effect.succeed(context.identity === EDITOR ? Authorization.AllowAll : published),
          },
          { collections: nodes.collections }
        )
      ),
      Effect.provideService(Authorization.IdentityResolver, {
        resolve: () => Effect.succeed(identity === Identity.anonymous ? undefined : identity),
      }),
      Effect.provideService(Cvr.CvrStore, cvrs),
      Effect.provideService(InvalidationBus.InvalidationBus, bus)
    );
    const inner = yield* Transport.makeInMemory(handler, clientGroupId);

    const carrier: Transport.ClientTransport = {
      ...inner,
      push: (request) => online(inner.push(request)),
      pull: (request) =>
        online(
          Effect.gen(function* () {
            yield* Ref.update(asked, Array.append(request));
            yield* Effect.flatten(Ref.getAndSet(onPull, Effect.void));
            const { notShared, ...response } = yield* inner.pull(request);
            const isKept = !(yield* Ref.get(isSilent));

            return {
              ...response,
              ...Defined.fields({ notShared: isKept ? notShared : undefined }),
            };
          })
        ),
    };
    return carrier;
  });
  const anonymous = yield* transport({
    identity: Identity.anonymous,
    clientGroupId: ClientGroupId.make("edge"),
  });
  const isLagging = yield* Ref.make(false);
  const cached = yield* Ref.make(HashMap.empty<string, SharedPullResponse>());

  const pull: SharedPull = Effect.fnUntraced(function* (request) {
    const key = Hash.canonicalJson(request);
    const held = HashMap.get(yield* Ref.get(cached), key);
    if (Option.isSome(held) && (yield* Ref.get(isLagging))) return held.value;
    const response = yield* online(defined(anonymous.sharedPull)(request));
    // Another reader has been there since, and found nothing new.
    const { cookie } = response;
    const upToDate = Hash.canonicalJson({ ...request, cookie });
    yield* Ref.update(cached, (all) =>
      HashMap.set(HashMap.set(all, key, response), upToDate, { cookie, patch: [] })
    );

    return response;
  });
  return {
    transport,
    pull,
    setOffline: (offline: boolean) => Ref.set(isOffline, offline),
    /** Answer as a server that does not know of shared collections. */
    setSilent: (silent: boolean) => Ref.set(isSilent, silent),
    /** Do something while the server has the next pull. */
    beforeNextPull: (act: Effect.Effect<void>) => Ref.set(onPull, act),
    /** Lose every session's view, so that the next pull of each starts over. */
    forgetViews: Effect.flatMap(Ref.getAndSet(views, HashSet.empty()), (keys) =>
      Effect.forEach(keys, cvrs.remove, { concurrency: 1, discard: true })
    ),
    /** Whether the cache answers what it answered before, where it did. */
    setLagging: (lagging: boolean) => Ref.set(isLagging, lagging),
    /** How many subscriptions each pull since the last call asked for the account itself. */
    asked: Effect.map(
      Ref.getAndSet(asked, []),
      Array.map(({ subscriptions }) => subscriptions.length)
    ),
  };
});

type Server = Effect.Success<ReturnType<typeof makeServer>>;

const titles = (rows: ReadonlyArray<{ readonly title: string }>) =>
  Array.sort(
    Array.map(rows, ({ title }) => title),
    Order.String
  );

const titlesOf = (rows: ReadonlyArray<{ readonly value: unknown }>) =>
  titles(Array.map(rows, ({ value }) => Schema.decodeUnknownSync(ArticleArgs)(value)));

/** The app as it starts on the device. */
const start = Effect.fnUntraced(function* (
  server: Server,
  identity: Identity.Fingerprint,
  options: Partial<Accounts.Options> & { readonly pull?: SharedPull } = {}
) {
  const { pull = server.pull, ...others } = options;
  const accounts = yield* Accounts.open({
    identity,
    unlockWith: "none",
    transport: server.transport,
    shared: { nodes, pull },
    ...others,
  });
  const { client, engine } = yield* Client.make({ nodes, mutations, accounts, sync: false });
  yield* client.subscribe(articles);

  const query = (where: Predicate.Predicate) =>
    Effect.map(engine.query(Subset.make({ ...articles, where })), (rows) => titlesOf(rows));
  return {
    accounts,
    engine,
    pull: engine.pull,
    write: (id: string, title: string, isPublished = true) =>
      client.mutate("article/set", { id, title, isPublished }),
    switchTo: (next: Identity.Fingerprint, last: Accounts.Last = "keep") =>
      accounts.switchTo(next, { last }).pipe(Effect.tap(client.subscribe(articles))),
    /** What the replica holds, without asking the server. */
    held: query(Predicate.always),
    heldPublished: query(published),
  };
});

/** Long enough for a write's hint to reach the server that answers shared pulls. */
const settled = Effect.forEach(Array.range(1, 50), () => Effect.yieldNow, {
  concurrency: 1,
  discard: true,
});

/** Someone else, on another device, writes an article. */
const publish = (server: Server, id: string, title: string, isPublished = true) =>
  onDevice(
    Effect.gen(function* () {
      const app = yield* start(server, EDITOR);
      yield* app.write(id, title, isPublished);
      yield* app.engine.push;
      yield* settled;
      yield* server.asked;
    })
  );

/** How many copies of an article the device holds. */
const copiesOf = (id: string) =>
  Effect.map(everything, (text) => text.split(`row/articles/${id} = `).length - 1);

describe("public rows", () => {
  it.effect("are kept once, and are there for the next account offline", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      yield* publish(server, "b", "draft", false);

      const app = yield* start(server, ALICE);
      yield* app.pull;
      expect(yield* app.held).toEqual(["news"]);
      // Alice's own pull asked for none of them.
      expect(yield* server.asked).toEqual([0]);

      yield* server.setOffline(true);
      yield* app.switchTo(BOB);
      expect(yield* app.held).toEqual(["news"]);
      yield* server.setOffline(false);
      yield* app.pull;
      yield* app.switchTo(ALICE);
      yield* app.pull;
      expect(yield* app.held).toEqual(["news"]);
      expect(yield* copiesOf("a")).toBe(1);
    }).pipe(onDevice)
  );

  it.effect("change and go as others write", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "one");
      yield* publish(server, "b", "two");
      const app = yield* start(server, ALICE);
      yield* app.pull;
      expect(yield* app.heldPublished).toEqual(["one", "two"]);
      yield* publish(server, "a", "changed");
      yield* publish(server, "b", "two", false);
      yield* app.pull;
      expect(yield* app.held).toEqual(["changed"]);
      expect(yield* app.heldPublished).toEqual(["changed"]);
      expect(yield* copiesOf("b")).toBe(0);
    }).pipe(onDevice)
  );

  it.effect("are only those of the reads there are now", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "one");
      yield* publish(server, "b", "two");
      const app = yield* start(server, ALICE);
      yield* app.pull;
      yield* app.engine.unsubscribe(Subset.make(articles));
      yield* app.engine.subscribe(Subset.make({ ...articles, where: published }));
      yield* app.pull;
      yield* publish(server, "b", "two", false);
      yield* app.pull;
      expect(yield* app.held).toEqual(["one"]);
    }).pipe(onDevice)
  );

  it.effect("stay indexed when the server resets the account's own rows", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      const app = yield* start(server, ALICE);
      yield* app.pull;
      expect(yield* app.heldPublished).toEqual(["news"]);
      yield* server.forgetViews;
      yield* app.pull;
      expect(yield* app.heldPublished).toEqual(["news"]);
    }).pipe(onDevice)
  );

  it.effect("give way to the account's own where the server says its user may see others", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      yield* publish(server, "b", "draft", false);
      const app = yield* start(server, EDITOR);
      yield* app.pull;
      expect(yield* app.held).toEqual(["draft", "news"]);
      // The next account reads the public ones.
      yield* app.switchTo(ALICE);
      yield* app.pull;
      expect(yield* app.held).toEqual(["news"]);
      yield* app.switchTo(EDITOR);
      expect(yield* app.held).toEqual(["draft", "news"]);
    }).pipe(onDevice)
  );

  it.effect("are not read from a server that cannot say whether they differ", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      yield* publish(server, "b", "draft", false);
      yield* server.setSilent(true);
      const app = yield* start(server, EDITOR);
      yield* app.pull;
      expect(yield* app.held).toEqual(["draft", "news"]);
    }).pipe(onDevice)
  );

  it.effect.each([
    ["will not share them", new SyncRejectedError({ reason: "Forbidden", message: "no" })],
    ["cannot be reached for them", new TransportError({ message: "down" })],
  ] as const)("are the account's own where the server %s", ([, error]) =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      const app = yield* start(server, ALICE, { pull: () => Effect.fail(error) });
      yield* app.pull;
      expect(yield* app.held).toEqual(["news"]);
      expect(yield* server.asked).toEqual([1]);
    }).pipe(onDevice)
  );

  it.effect("stay at a lock, unless the app has it delete them", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      const app = yield* start(server, ALICE);
      yield* app.pull;
      yield* server.setOffline(true);
      yield* app.switchTo(Identity.anonymous, "lock");
      expect(yield* app.held).toEqual(["news"]);
    }).pipe(onDevice, (kept) =>
      Effect.andThen(
        kept,
        Effect.gen(function* () {
          const server = yield* makeServer();
          yield* publish(server, "a", "news");
          const app = yield* start(server, ALICE, {
            shared: { nodes, pull: server.pull, clearedByLock: true },
          });
          yield* app.pull;
          yield* server.setOffline(true);
          yield* app.switchTo(BOB);
          expect(yield* app.held).toEqual(["news"]);
          yield* app.switchTo(Identity.anonymous, "lock");
          expect(yield* app.held).toEqual([]);
          expect(yield* copiesOf("a")).toBe(0);
          yield* server.setOffline(false);
          yield* app.pull;
          expect(yield* app.held).toEqual(["news"]);
        }).pipe(onDevice)
      )
    )
  );

  it.effect("are not pulled again for an open account that syncs", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      const app = yield* start(server, ALICE, { syncOpen: server.transport });
      yield* app.pull;
      yield* app.switchTo(BOB);
      yield* app.pull;
      yield* app.accounts.replicas.runSync;
      const engines = yield* app.accounts.replicas.open.engines;
      expect(engines).toHaveLength(1);
      yield* Effect.forEach(engines, (engine) => engine.pull, { concurrency: 1 });
      expect(yield* copiesOf("a")).toBe(1);
    }).pipe(onDevice)
  );
});

describe("an account's own writes to a shared collection", () => {
  it.effect("stay in view while a cache still answers from before them", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      yield* publish(server, "b", "other");
      const app = yield* start(server, ALICE);
      yield* app.pull;
      yield* app.pull;
      yield* server.setLagging(true);

      yield* app.write("a", "mine");
      expect(yield* app.held).toEqual(["mine", "other"]);
      yield* app.pull;
      expect(yield* app.held).toEqual(["mine", "other"]);
      yield* app.engine.push;
      yield* app.pull;
      expect(yield* app.held).toEqual(["mine", "other"]);
      yield* app.pull;
      expect(yield* app.held).toEqual(["mine", "other"]);
      expect(yield* app.heldPublished).toEqual(["mine", "other"]);
    }).pipe(onDevice)
  );

  it.effect("are still there after a restart, and shared once the cache has them", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* start(server, ALICE);
          yield* app.pull;
          yield* app.pull;
          yield* server.setLagging(true);
          yield* app.write("a", "mine");
          yield* app.engine.push;
          yield* app.pull;
          yield* settled;
        })
      );
      const app = yield* start(server, ALICE);
      expect(yield* app.held).toEqual(["mine"]);
      expect(yield* copiesOf("a")).toBe(2);

      yield* server.setLagging(false);
      yield* server.asked;
      yield* app.pull;
      expect(yield* server.asked).toEqual([0]);
      expect(yield* app.held).toEqual(["mine"]);
      expect(yield* copiesOf("a")).toBe(1);
      // And it follows the public copy again.
      yield* publish(server, "a", "newer");
      yield* app.pull;
      expect(yield* app.held).toEqual(["newer"]);
    }).pipe(onDevice)
  );

  it.effect("are not lost to an answer that confirms them and was asked for before them", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      const app = yield* start(server, ALICE);
      yield* app.pull;
      yield* app.pull;
      yield* server.setLagging(true);
      // The write is made and sent while a pull is on its way.
      yield* server.beforeNextPull(
        Effect.andThen(app.write("a", "mine"), app.engine.push).pipe(Effect.orDie)
      );
      yield* app.pull;
      expect(yield* server.asked).toEqual([0, 0, 0, 1]);
      expect(yield* app.held).toEqual(["mine"]);
    }).pipe(onDevice)
  );

  it.effect("reach a live query as the collection moves between the replicas", () =>
    Effect.gen(function* () {
      const server = yield* makeServer();
      yield* publish(server, "a", "news");
      const app = yield* start(server, EDITOR);
      const seen = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.forkScoped(
        Stream.runForEach(app.engine.observe(Subset.make(articles)), (rows) =>
          Ref.set(seen, titlesOf(rows))
        ),
        { startImmediately: true }
      );
      yield* publish(server, "b", "draft", false);
      yield* app.pull;
      const last = yield* eventually(Ref.get(seen), (now) => Array.contains(now, "draft"));
      expect(last).toEqual(["draft", "news"]);
    }).pipe(onDevice)
  );
});

/** What may happen on the device and around it, in any order. */
const Step = Schema.Union([
  Schema.TaggedStruct("Write", { id: Schema.Literals(["a", "b", "c"]) }),
  Schema.TaggedStruct("Publish", { id: Schema.Literals(["a", "b", "c"]) }),
  Schema.TaggedStruct("Push", {}),
  Schema.TaggedStruct("Pull", {}),
  Schema.TaggedStruct("Lag", { lagging: Schema.Boolean }),
  Schema.TaggedStruct("Switch", { to: Schema.Literals([ALICE, BOB, EDITOR]) }),
]);

describe("whatever happens", () => {
  it.effect.prop(
    "an account sees its own writes, live reads follow, and every account ends with the server's rows",
    { steps: Schema.Array(Step).check(Schema.isMinLength(20), Schema.isMaxLength(40)) },
    ({ steps }) =>
      Effect.gen(function* () {
        const server = yield* makeServer();
        const app = yield* start(server, ALICE);
        const count = yield* Ref.make(0);
        const active = yield* Ref.make<string>(ALICE);
        // The last title of each article on the server or on its way there, and who wrote it.
        const written = yield* Ref.make(
          HashMap.empty<string, { readonly by: string; readonly title: string }>()
        );
        const next = Effect.map(
          Ref.updateAndGet(count, (total) => total + 1),
          (total) => `title ${total}`
        );
        const wrote = (id: string, by: string, title: string) =>
          Ref.update(written, HashMap.set(id, { by, title }));
        const act = Match.typeTags<typeof Step.Type>()({
          Write: Effect.fnUntraced(function* ({ id }) {
            const title = yield* next;
            yield* app.write(id, title);
            yield* wrote(id, yield* Ref.get(active), title);
          }),
          Publish: Effect.fnUntraced(function* ({ id }) {
            const title = yield* next;
            yield* publish(server, id, title);
            yield* wrote(id, "someone else", title);
          }),
          Push: () => Effect.andThen(app.engine.push, settled),
          Pull: () => app.pull,
          Lag: ({ lagging }) => server.setLagging(lagging),
          Switch: Effect.fnUntraced(function* ({ to }) {
            // So that what is still to come from one account does not land after another's write.
            yield* app.engine.push;
            yield* settled;
            yield* app.switchTo(to);
            yield* Ref.set(active, to);
          }),
        });
        yield* Effect.forEach(
          steps,
          Effect.fnUntraced(function* (step) {
            yield* act(step);
            const held = yield* app.held;
            const by = yield* Ref.get(active);
            const own = HashMap.toValues(
              HashMap.filter(yield* Ref.get(written), (write) => write.by === by)
            );
            expect(held).toEqual(expect.arrayContaining(Array.map(own, ({ title }) => title)));
            const live = yield* Stream.runHead(app.engine.observe(Subset.make(articles)));
            expect(titlesOf(Option.getOrElse(live, () => []))).toEqual(held);
            expect(yield* app.heldPublished).toEqual(held);
          }),
          { concurrency: 1, discard: true }
        );
        yield* server.setLagging(false);
        yield* app.engine.push;
        yield* settled;
        const converge = Effect.fnUntraced(function* (identity: string) {
          yield* app.switchTo(identity);
          yield* app.pull;
          yield* app.pull;
          return yield* app.held;
        });
        const [first, ...rest] = yield* Effect.forEach([EDITOR, ALICE, BOB], converge, {
          concurrency: 1,
        });
        expect(rest).toEqual([first, first]);
      }).pipe(onDevice),
    { arbitrary: { runs: 60 } }
  );
});

describe("a shared pull for the public replica", () => {
  it.effect("carries no credentials", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(Option.none<RequestInit>());
      const context = yield* Effect.context();
      const fetch: typeof globalThis.fetch = (_url, init) =>
        Effect.runPromiseWith(context)(
          Effect.as(
            Ref.set(sent, Option.fromUndefinedOr(init)),
            Response.json({ cookie: "c", patch: [] })
          )
        );
      const pull = SharedPullHttp.sharedPull({
        url: "https://sync.example.com/sync-shared",
        credentials: "omit",
      });
      yield* pull({ subscription: Subset.make(articles) }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch)
      );
      expect(Option.map(yield* Ref.get(sent), ({ credentials }) => credentials)).toEqual(
        Option.some("omit")
      );
    })
  );
});
