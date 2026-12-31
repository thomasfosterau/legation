/**
 * Shared anonymous pulls (ADR-0032): which collections may share, one patch
 * computation per (subscription, cookie) however many readers ask, and a
 * shared conversation that never holds a row the anonymous identity may not
 * read nor serves a signed-in identity.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import { AuthorizationError, SyncRejectedError } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as SharedConversations from "../internal/SharedConversations.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as RowPredicate from "../Predicate.js";
import { ClientGroupId, MutationId, type PatchOp, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import type { ServerHandler } from "../Transport.js";
import * as Defined from "../Defined.js";
import { defined } from "./defined.js";

const put = Mutator.make(
  "post/put",
  Schema.Struct({ id: Schema.String, isPublished: Schema.Boolean })
);

/** Anonymous readers see published posts; a signed-in one sees every post. */
const postsFilter: Authorization.AuthFilter = (context) =>
  Effect.succeed(
    context.identity === undefined ? RowPredicate.eq("published", true) : Authorization.AllowAll
  );

const posts = Subset.make({ collection: "posts" });

/** A server over a memory backend that counts its evaluations, and whose resolver reads `signedIn`. */
const sharedServer = Effect.fn("sharedServer")(function* () {
  const inner = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(put, (args, backendWriter) =>
        backendWriter.put("posts", RowId.make(args.id), {
          id: args.id,
          published: args.isPublished,
        })
      ),
    ])
  );
  const evaluations = yield* Ref.make(0);
  const counted = inner.evaluateCounted;
  const backend: Backend = {
    ...inner,
    evaluateCounted: (context, subsets) =>
      Ref.update(evaluations, (count) => count + subsets.length).pipe(
        Effect.andThen(
          counted === undefined
            ? inner
                .evaluate(context, subsets[0] ?? posts)
                .pipe(Effect.map((entries) => [{ entries, total: entries.length }]))
            : counted(context, subsets)
        )
      ),
  };
  const signedIn = yield* Ref.make(false);
  const server = yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { posts: postsFilter, drafts: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Authorization.IdentityResolver, {
      resolve: () => Effect.map(Ref.get(signedIn), (yes) => (yes ? "ada" : undefined)),
    }),
    Effect.provideServiceEffect(Cvr.CvrStore, Cvr.makeKeyValueStore()),
    Effect.provideServiceEffect(InvalidationBus.InvalidationBus, InvalidationBus.makeInProcess)
  );

  return { server, evaluations, signedIn };
});

let nextId = 0;
const write = (server: ServerHandler, id: string, published: boolean) =>
  server.handlePush({
    clientGroupId: ClientGroupId.make("writer"),
    mutations: [
      {
        clientId: "w",
        mutationId: MutationId.make((nextId += 1)),
        mutator: put.name,
        args: { id, isPublished: published },
        createdAt: 0,
      },
    ],
  });

const sharedPull = (server: ServerHandler, cookie?: string, subscription = posts) =>
  defined(server.handleSharedPull)({ subscription, ...Defined.fields({ cookie }) });

const putIds = (patch: ReadonlyArray<PatchOp>) =>
  Array.flatMap(patch, (op) => (Predicate.isTagged(op, "Put") ? [op.id] : []));

describe("Authorization.shareableCollections", () => {
  it.effect("shares only filters that are a constant for the anonymous identity", () =>
    Effect.gen(function* () {
      const shareable = yield* Authorization.shareableCollections(
        Authorization.policy(
          {
            open: Authorization.allowAll,
            published: () => Effect.succeed(RowPredicate.eq("published", true)),
            byIdentity: postsFilter,
            denied: () => Effect.succeed(Authorization.Deny),
            sets: () =>
              Effect.succeed(Authorization.filter(RowPredicate.inSet("author", "following"), {})),
            perGroup: (context) => Effect.succeed(RowPredicate.eq("group", context.clientGroupId)),
            failing: () => Effect.fail(new AuthorizationError({ message: "no anonymous access" })),
          },
          { collections: Authorization.filtersUnchecked }
        ),
        { identity: undefined }
      );
      expect(Array.sort(Array.fromIterable(shareable), Order.String)).toEqual([
        "byIdentity",
        "open",
        "published",
      ]);
    })
  );
});

const sharedOptions: SharedConversations.SharedOptions = {
  namespace: "",
  maxAge: Duration.minutes(1),
  idleTtl: Duration.minutes(15),
};

const anonymousContext = { clientGroupId: ClientGroupId.make("anonymous") };

describe("shared pulls", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("N readers at one cookie cost one evaluation and one patch computation", () =>
      Effect.gen(function* () {
        nextId = 0;
        const { server, evaluations } = yield* sharedServer();
        yield* write(server, "p1", true);
        yield* write(server, "p2", true);
        const answers = yield* Effect.all(
          Array.makeBy(50, () => sharedPull(server)),
          { concurrency: "unbounded" }
        );
        expect(yield* Ref.get(evaluations)).toBe(1);
        const [first] = answers;
        expect(Array.every(answers, (answer) => answer.cookie === first?.cookie)).toBe(true);
        expect(putIds(first?.patch ?? [])).toEqual(["p1", "p2"]);
        expect(first?.total).toBe(2);

        // Readers at that cookie, with no write since, get the empty patch.
        const again = yield* Effect.all(
          Array.makeBy(20, () => sharedPull(server, first?.cookie)),
          { concurrency: "unbounded" }
        );
        expect(Array.every(again, (answer) => Array.isReadonlyArrayEmpty(answer.patch))).toBe(true);
        expect(yield* Ref.get(evaluations)).toBe(1);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("a write advances the generation and readers catch up from theirs", () =>
      Effect.gen(function* () {
        nextId = 0;
        const { server } = yield* sharedServer();
        yield* write(server, "p1", true);
        const first = yield* sharedPull(server);
        yield* write(server, "p2", true);
        yield* write(server, "p1", false);
        const second = yield* sharedPull(server, first.cookie);
        expect(second.cookie).not.toBe(first.cookie);
        expect(putIds(second.patch)).toEqual(["p2"]);
        expect(
          Array.flatMap(second.patch, (op) => (Predicate.isTagged(op, "Del") ? [op.id] : []))
        ).toEqual(["p1"]);
        // An unknown cookie resets.
        const reset = yield* sharedPull(server, "::shared::g-unknown");
        expect(reset.patch[0]?._tag).toBe("Clear");
        expect(putIds(reset.patch)).toEqual(["p2"]);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect(
      "a shared conversation never holds a row the anonymous identity may not read",
      () =>
        Effect.gen(function* () {
          nextId = 0;
          const { server, signedIn } = yield* sharedServer();
          yield* write(server, "public", true);
          yield* write(server, "draft", false);
          // A signed-in reader is refused before anything is evaluated...
          yield* Ref.set(signedIn, true);
          const refused = yield* Effect.exit(sharedPull(server));
          expect(Exit.isFailure(refused)).toBe(true);
          expect(
            Exit.findErrorOption(refused).pipe(
              Option.filter((error) => error instanceof SyncRejectedError),
              Option.map((error) => error.reason)
            )
          ).toEqual(Option.some("Forbidden"));
          // ...so the conversation an anonymous reader then gets holds the public row only.
          yield* Ref.set(signedIn, false);
          const anonymous = yield* sharedPull(server);
          expect(putIds(anonymous.patch)).toEqual(["public"]);
          // A signed-in reader's per-session pull is unaffected and sees both.
          yield* Ref.set(signedIn, true);
          const own = yield* server.handlePull({
            clientGroupId: ClientGroupId.make("g"),
            subscriptions: [posts],
          });
          expect(Array.sort(putIds(own.patch), Order.String)).toEqual(["draft", "public"]);
          // And the shared one still never follows it.
          expect(Exit.isFailure(yield* Effect.exit(sharedPull(server, anonymous.cookie)))).toBe(
            true
          );
        })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("a collection the policy does not let anonymous readers share is refused", () =>
      Effect.gen(function* () {
        const { server } = yield* sharedServer();
        const unknown = yield* Effect.exit(
          sharedPull(server, undefined, Subset.make({ collection: "secrets" }))
        );
        expect(Exit.isFailure(unknown)).toBe(true);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("a pull says which shared collections its user must pull for themselves", () =>
      Effect.gen(function* () {
        const { server, signedIn } = yield* sharedServer();
        const notShared = (sharedCollections: ReadonlyArray<string>) =>
          Effect.map(
            server.handlePull({
              clientGroupId: ClientGroupId.make("g"),
              subscriptions: [],
              ...Defined.fields({
                sharedCollections: Array.isReadonlyArrayEmpty(sharedCollections)
                  ? undefined
                  : sharedCollections,
              }),
            }),
            (response) => response.notShared
          );
        const named = ["posts", "drafts", "secrets"];
        // Signed out, a user reads what the public does; an unknown collection is never shared.
        expect(yield* notShared(named)).toEqual(["secrets"]);
        // Signed in, `posts` has more rows, and `drafts` is the same for everyone.
        yield* Ref.set(signedIn, true);
        expect(yield* notShared(named)).toEqual(["posts", "secrets"]);
        // Empty and absent say different things.
        expect(yield* notShared(["drafts"])).toEqual([]);
        expect(yield* notShared([])).toBeUndefined();
      })
    );
  });

  it.effect("keeps one answer for every made-up cookie", () =>
    Effect.gen(function* () {
      const backend = yield* MemoryBackend.make({});
      const shared = yield* SharedConversations.make(yield* Cvr.makeMemoryStore, sharedOptions);
      yield* Effect.forEach(
        Array.makeBy(20, (index) =>
          index % 2 === 0 ? `made-up-${index}` : `::shared::g-${index}`
        ),
        (cookie) => shared.pull(backend, anonymousContext, posts, Option.some(cookie)),
        { concurrency: 1 }
      );
      expect(yield* shared.computations).toBe(1);
    })
  );

  it.effect("bounds the conversations distinct filters start, and what they store", () =>
    Effect.gen(function* () {
      const backend = yield* MemoryBackend.make({});
      const memory = yield* Cvr.makeMemoryStore;
      const stored = yield* Ref.make(HashSet.empty<string>());
      const shared = yield* SharedConversations.make(
        {
          ...memory,
          set: (key, cvr) =>
            Effect.andThen(Ref.update(stored, HashSet.add(key)), memory.set(key, cvr)),
          remove: (key) =>
            Effect.andThen(Ref.update(stored, HashSet.remove(key)), memory.remove(key)),
        },
        sharedOptions
      );
      const pull = (count: number) =>
        shared.pull(
          backend,
          anonymousContext,
          Subset.make({ collection: "posts", where: RowPredicate.eq("id", `p${count}`) }),
          Option.none()
        );
      yield* Effect.forEach(Array.range(1, 1005), pull, { concurrency: 1, discard: true });
      expect(HashSet.size(yield* Ref.get(stored))).toBe(1000);
    })
  );

  it.effect("servers sharing a CVR store never answer from each other's generations", () =>
    Effect.gen(function* () {
      const memory = yield* Cvr.makeMemoryStore;
      const keys = yield* Ref.make<ReadonlyArray<string>>([]);
      const recording: Cvr.CvrStore = {
        ...memory,
        set: (key, cvr) =>
          Effect.andThen(Ref.update(keys, Array.append(key)), memory.set(key, cvr)),
      };
      const serve = Effect.fnUntraced(function* (namespace: string) {
        const shared = yield* SharedConversations.make(recording, { ...sharedOptions, namespace });
        const backend = yield* MemoryBackend.make({});
        yield* shared.pull(backend, anonymousContext, posts, Option.none());
      });
      // Three servers start in the same millisecond, two of them of one namespace.
      yield* Effect.forEach(["a", "a", "b"], serve, { concurrency: 1, discard: true });
      expect(new Set(yield* Ref.get(keys)).size).toBe(3);
    })
  );
});
