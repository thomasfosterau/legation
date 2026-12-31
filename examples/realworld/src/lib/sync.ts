/**
 * Sync world — RealWorld (Conduit)
 *
 * The whole sync stack wired up in the page: `Server` (the one server-side
 * object — protocol handler plus `broadcast`, with in-memory CVR storage and an
 * in-process fan-out bus by default) over a `MemoryBackend`, reached through a
 * loopback transport that can be taken offline, with a durable
 * `localStorage` client store. The backend logs its pushes to `localStorage`
 * too and replays them on boot, so a reload resumes the same journal against
 * the same ledger; one tab at a time holds that storage (a Web Lock), and a
 * second tab waits until the first closes.
 *
 * The client is `Client.make` — the zero-wiring entry point. It resolves its
 * store and transport from **context**, so both are supplied as layers here and
 * the Client itself takes no wiring beyond the graph and the mutations; it also
 * starts the sync loop, so the class of bug where an app forgets `runSync`
 * cannot happen. A `ManagedRuntime` owns the whole layer's scope, which is what
 * keeps the loop and the server's fan-out alive for the app's lifetime.
 *
 * `setIdentity(username)` is the seam that makes the *server* treat this client
 * as a given logged-in user: the `IdentityResolver` reads a mutable ref, so
 * "logging in" changes the identity the backend's ownership checks see without
 * rebuilding anything.
 *
 * Read auth is allow-all (Conduit articles/profiles are public). Write auth is
 * plain code in the backend handlers: a mutation that edits a user, article, or
 * comment first checks `context.identity` against the row's owner, and rejects
 * a write that isn't the principal's — enforced server-side and impossible for
 * the client to forge.
 */

import * as Context from "effect/Context";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Layer from "effect/Layer";

import * as ManagedRuntime from "effect/ManagedRuntime";

import * as Ref from "effect/Ref";

import * as Schema from "effect/Schema";

import * as Stream from "effect/Stream";
import { KeyValueStore } from "effect/persistence";
import { BrowserKeyValueStore } from "@effect/platform-browser";
import {
  Authorization,
  Backend,
  Client,
  ClientStore,
  MemoryBackend,
  MutationRejected,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import type { ClientRuntime } from "@thomasfosterau/legation-svelte";

import {
  type Article,
  ArticleInput,
  CLIENT_GROUP_ID,
  CLIENT_ID,
  type Comment,
  addComment,
  createArticle,
  deleteArticle,
  deleteComment,
  favoriteArticle,
  favoriteId,
  favoriteRow,
  followId,
  followRow,
  followUser,
  mutations,
  nodes,
  registerUser,
  registeredUser,
  shellReads,
  unfavoriteArticle,
  unfollowUser,
  updateArticle,
  updateUser,
} from "./domain";
import * as DurableBackend from "./durable";

/** What `createWorld` resolves to. */
export interface World {
  readonly runtime: ClientRuntime;
  /** Tell the server which user this client is acting as (null = anonymous). */
  readonly setIdentity: (username: string | null) => void;
  /** Flip the loopback transport between online and (failing) offline. */
  readonly setOnline: (online: boolean) => Promise<void>;
  /** Connection status: the current value now, then every change. */
  readonly connection: Stream.Stream<Transport.ConnectionStatus>;
}

// ─── Backend handlers (authoritative, with ownership checks) ─────────────────

/** Refuse a write for good: the queue goes on without it, where a `BackendError` would be sent again. */
const reject = (reason: string): Effect.Effect<never, MutationRejected> =>
  Effect.fail(new MutationRejected({ reason }));

/** Reject a write unless `context.identity` matches the expected owner. */
const requireIdentity = (
  context: { readonly identity?: unknown },
  owner: string
): Effect.Effect<void, MutationRejected> =>
  context.identity === owner
    ? Effect.void
    : reject(
        `Not authorised: identity "${String(context.identity)}" may not write as "${owner}"`
      );

const backendHandlers = MemoryBackend.validatedHandlers([
  MemoryBackend.handler(registerUser, (a, w) =>
    Effect.flatMap(w.get("users", a.username), (existing) =>
      existing !== undefined
        ? reject(`Username "${a.username}" is taken`)
        : w.put("users", a.username, registeredUser(a))
    )
  ),
  MemoryBackend.handler(updateUser, (a, w, ctx) =>
    requireIdentity(ctx, a.username).pipe(Effect.andThen(w.put("users", a.username, a)))
  ),
  MemoryBackend.handler(createArticle, (a, w, ctx) =>
    requireIdentity(ctx, a.authorId).pipe(
      Effect.andThen(w.get("articles", a.slug)),
      Effect.flatMap((existing) =>
        existing !== undefined
          ? reject(`There is already an article at "${a.slug}"`)
          : w.put("articles", a.slug, a)
      )
    )
  ),
  MemoryBackend.handler(updateArticle, (a, w, ctx) =>
    // The stored row says whose article it is and when it was written, not the caller.
    Effect.flatMap(w.get("articles", a.slug), (row) => {
      const stored = row as Article | undefined;
      if (stored === undefined) return reject(`There is no article at "${a.slug}"`);
      const { authorId, createdAt } = stored;
      return requireIdentity(ctx, authorId).pipe(
        Effect.andThen(w.put("articles", a.slug, { ...a, authorId, createdAt }))
      );
    })
  ),
  MemoryBackend.handler(deleteArticle, (a, w, ctx) =>
    // Only the author may delete; look the row up to find the owner.
    Effect.flatMap(w.get("articles", a.slug), (row) => {
      const owner = (row as Article | undefined)?.authorId;
      if (owner === undefined) return Effect.void; // already gone
      return requireIdentity(ctx, owner).pipe(Effect.andThen(w.del("articles", a.slug)));
    })
  ),
  MemoryBackend.handler(favoriteArticle, (a, w, ctx) =>
    requireIdentity(ctx, a.userId).pipe(
      Effect.andThen(
        w.put("favorites", favoriteId(a.userId, a.articleSlug), favoriteRow(a.userId, a.articleSlug))
      )
    )
  ),
  MemoryBackend.handler(unfavoriteArticle, (a, w, ctx) =>
    requireIdentity(ctx, a.userId).pipe(
      Effect.andThen(w.del("favorites", favoriteId(a.userId, a.articleSlug)))
    )
  ),
  MemoryBackend.handler(followUser, (a, w, ctx) =>
    requireIdentity(ctx, a.followerId).pipe(
      Effect.andThen(
        w.put(
          "follows",
          followId(a.followerId, a.followeeId),
          followRow(a.followerId, a.followeeId)
        )
      )
    )
  ),
  MemoryBackend.handler(unfollowUser, (a, w, ctx) =>
    requireIdentity(ctx, a.followerId).pipe(
      Effect.andThen(w.del("follows", followId(a.followerId, a.followeeId)))
    )
  ),
  MemoryBackend.handler(addComment, (a, w, ctx) =>
    requireIdentity(ctx, a.authorId).pipe(
      Effect.andThen(w.get("comments", a.id)),
      Effect.flatMap((existing) =>
        existing !== undefined
          ? reject(`There is already a comment "${a.id}"`)
          : w.put("comments", a.id, a)
      )
    )
  ),
  MemoryBackend.handler(deleteComment, (a, w, ctx) =>
    Effect.flatMap(w.get("comments", a.id), (row) => {
      const owner = (row as Comment | undefined)?.authorId;
      if (owner === undefined) return Effect.void;
      return requireIdentity(ctx, owner).pipe(Effect.andThen(w.del("comments", a.id)));
    })
  ),
]);

/** Reads are public: every collection is allow-all. */
const authPolicy = Authorization.policy(
  {
    users: Authorization.allowAll,
    articles: Authorization.allowAll,
    comments: Authorization.allowAll,
    favorites: Authorization.allowAll,
    follows: Authorization.allowAll,
  },
  // The nodes' filterable sets bound what a client may filter or sort by.
  { collections: nodes.collections }
);

// ─── Seed data ───────────────────────────────────────────────────────────────

const seed = (backend: Backend.Backend): Effect.Effect<void> =>
  Effect.gen(function* () {
    const now = Date.now();
    const people = [
      { username: "emma", email: "emma@conduit.dev", password: "demo" },
      { username: "liang", email: "liang@conduit.dev", password: "demo" },
    ];
    const posts: ReadonlyArray<ArticleInput> = [
      { slug: "welcome-to-conduit", title: "Welcome to Conduit", description: "What this demo shows", body: "This is the RealWorld example driving the **legation** engine.\n\nEverything you do — posting, favoriting, following — is an optimistic mutation that syncs to an in-page backend and rebases.", tagList: ["intro", "effect"], authorId: "emma", createdAt: now, updatedAt: now },
      { slug: "offline-first-writes", title: "Offline-first writes", description: "Queue writes, then converge", body: "Go offline and keep posting. Your mutations pile up in the durable journal and flush on reconnect.", tagList: ["sync", "offline"], authorId: "liang", createdAt: now + 1, updatedAt: now + 1 },
    ];
    // One push per author, since a push runs as one identity; each is one log entry.
    let seq = 0;
    const pushAs = (identity: string, writes: ReadonlyArray<readonly [mutator: string, args: unknown]>) =>
      backend.applyMutations(
        { clientGroupId: Client.ClientGroupId.make("seed"), identity },
        writes.map(([mutator, args]) => ({
          clientId: "seed",
          mutationId: Client.MutationId.make((seq += 1)),
          mutator,
          args,
          createdAt: now,
        }))
      );
    for (const person of people) {
      yield* pushAs(person.username, [
        ["user/register", person],
        ...posts
          .filter((post) => post.authorId === person.username)
          .map((post) => ["article/create", Schema.encodeSync(ArticleInput)(post)] as const),
      ]);
    }
    // The seed's writes are each by their own author, so it cannot fail: a failure is a defect.
  }).pipe(Effect.orDie);

/** Where the world keeps its durable state, and how it claims it; tests swap both. */
export interface WorldOptions {
  /** The durable storage. Defaults to `localStorage`. */
  readonly storage?: Layer.Layer<KeyValueStore.KeyValueStore>;
  /** The Web Locks that keep the storage to one tab. Defaults to `navigator.locks`. */
  readonly locks?: LockManager;
}

const worldLayer = (options: WorldOptions) =>
  Layer.mergeAll(
    options.storage ?? BrowserKeyValueStore.layerLocalStorage,
    options.locks === undefined
      ? Layer.empty
      : Layer.succeed(DurableBackend.TabLocks, options.locks)
  );

// ─── The rig: the demo server and the knobs the shell drives ─────────────────

interface Rig {
  /** The example's durable storage, which the client store shares with the backend's log. */
  readonly storage: KeyValueStore.KeyValueStore;
  /** The loopback transport: offline, its calls fail as a real network's would. */
  readonly transport: Transport.ClientTransport;
  readonly setOnline: (online: boolean) => Effect.Effect<void>;
  readonly setIdentity: (username: string | null) => Effect.Effect<void>;
  readonly connection: Stream.Stream<Transport.ConnectionStatus>;
}
const Rig = Context.Service<Rig>("realworld/Rig");

const rigLayer = Layer.effect(Rig)(
  Effect.gen(function* () {
    // The server's view of "who is this client" — the resolver reads it on
    // every request, so login/logout takes effect without a rebuild.
    const identity = yield* Ref.make<string | undefined>(undefined);
    // One tab at a time owns the durable state: a second tab waits here.
    yield* DurableBackend.holdTab("legation-example/realworld");
    const storage = KeyValueStore.prefix(yield* KeyValueStore.KeyValueStore, "realworld/");
    // The backend replays its logged pushes on boot. CVR storage and the
    // fan-out bus stay in memory: a cookie the new server doesn't know
    // degrades to a full pull.
    const { backend } = yield* DurableBackend.make({ handlers: backendHandlers, seed }).pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, storage),
      // The demo cannot run without its storage: a failure here is a boot defect.
      Effect.orDie
    );
    const server = yield* Server.make({
      backend,
      auth: {
        policy: authPolicy,
        // The server runs in this page and its one client keeps its id whoever signs in, so no
        // user may own that id. A real server leaves `principal` out here (the username is one),
        // and its client passes an `identity`.
        identity: { resolve: () => Ref.get(identity), principal: () => Option.none() },
      },
    });

    const transport = yield* Transport.makeInMemory(server.handler, CLIENT_GROUP_ID);

    return {
      storage,
      transport,
      setOnline: transport.setOnline,
      setIdentity: (username) => Ref.set(identity, username ?? undefined),
      connection: Stream.concat(Stream.fromEffect(transport.status), transport.statusChanges),
    };
  })
);

// ─── The app layer ───────────────────────────────────────────────────────────
//
// `Client.make` resolves its store and transport from context — options win
// over context, context over defaults — so the two seams are supplied as
// layers and the Client call itself stays declarative.

const storeLayer = Layer.effect(ClientStore.ClientStore)(
  Effect.flatMap(Rig, (rig) =>
    ClientStore.makeKeyValue({ prefix: "client/" }).pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, rig.storage)
    )
  )
);

const transportLayer = Layer.effect(Transport.ClientTransport)(
  Effect.map(Rig, (rig) => rig.transport)
);

const appLayer = (options: WorldOptions) =>
  Layer.effect(Client.Client)(
    Effect.gen(function* () {
      const { client } = yield* Client.make({
        nodes,
        mutations,
        clientId: CLIENT_ID,
        clientGroupId: CLIENT_GROUP_ID,
        // Mutations are pushed at the end of the tick they were journaled in.
        // `pullInterval` is the correctness backstop for when no poke arrives.
        syncLoop: { pullInterval: "15 seconds" },
      });
      // Pin the working set for the tab's lifetime: the feed filters are set
      // operations over whole join collections, and an `include` only resolves
      // against rows this client has synced.
      yield* Effect.forEach(shellReads, (read) => client.subscribe(read), { discard: true }).pipe(
        Effect.orDie
      );

      return client;
    })
  ).pipe(
    Layer.provide(storeLayer),
    Layer.provide(transportLayer),
    Layer.provideMerge(rigLayer),
    Layer.provide(worldLayer(options))
  );

/**
 * Build the world. The `ManagedRuntime` owns the scope for the app's life, and
 * disposing it (or closing the tab) releases the storage to the next tab.
 */
export const createWorld = async (options: WorldOptions = {}): Promise<World> => {
  const runtime = ManagedRuntime.make(appLayer(options));
  const rig = await runtime.runPromise(Rig);
  return {
    runtime,
    setIdentity: (username) => void runtime.runPromise(rig.setIdentity(username)),
    setOnline: (next) => runtime.runPromise(rig.setOnline(next)),
    connection: rig.connection,
  };
};
