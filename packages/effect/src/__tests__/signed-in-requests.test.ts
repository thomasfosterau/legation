/**
 * A session that ends before the app hears of it. The requests of a signed-in user's replica say
 * so (`signedIn`), so a server that finds nobody signed in refuses them and the
 * replica keeps its rows.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  Authorization,
  Backend,
  ClientStore,
  Identity,
  MemoryBackend,
  Mutation,
  Predicate as RowPredicate,
  Transport,
} from "../index.js";
import { ClientEngine, Cvr, InvalidationBus, Subset, SyncServer } from "../internal.js";
import {
  ClientGroupId,
  MutationId,
  type PullRequest,
  type PushRequest,
  type ReadRequest,
  RowId,
} from "../Protocol.js";
import * as Defined from "../Defined.js";
import { defined } from "./defined.js";

const NoteArgs = Schema.Struct({ id: Schema.String, owner: Schema.String });
const noteSet = Mutation.make("note/set", NoteArgs);
const mutations = Mutation.registry([
  { mutator: noteSet, local: (args, writer) => writer.put("notes", RowId.make(args.id), args) },
]);
const allNotes = Subset.make({ collection: "notes" });
const ALICE: Identity.Fingerprint = "sha256:alice-subject-hash";
const GROUP = ClientGroupId.make("group-1");

const isNamed = Schema.is(Schema.Struct({ name: Schema.String }));

/** The user a resolved identity names, in each shape these tests resolve one to. */
const nameOf = (identity: unknown): Option.Option<string> => {
  if (Predicate.isString(identity) && identity !== "") return Option.some(identity);
  return isNamed(identity) && identity.name !== "guest"
    ? Option.some(identity.name)
    : Option.none();
};

interface World {
  /** What the server resolves alice's requests to, then those of nobody. `None` has no resolver. */
  readonly identities: Option.Option<{ readonly alice: unknown; readonly nobody: unknown }>;
  readonly principal?: Authorization.IdentityResolver["principal"];
  readonly shared?: SyncServer.SharedPullOptions;
  readonly stamp?: Identity.Fingerprint;
  readonly sharedPulls?: boolean;
  /** A server built before `signedIn`, which never sees it. */
  readonly isOldServer?: boolean;
}

const byName = Option.some({ alice: "alice", nobody: undefined });

type Sent = PullRequest | PushRequest | ReadRequest;

/** A public note and one of alice's on a server, and an engine over a replica stamped `stamp`. */
const makeWorld = Effect.fn("makeWorld")(function* (world: World) {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(noteSet, (args, writer) =>
        writer.put("notes", RowId.make(args.id), args)
      ),
    ])
  );
  const isOver = yield* Ref.make(false);
  const resolver = Option.map(world.identities, ({ alice, nobody }) => ({
    resolve: () => Effect.map(Ref.get(isOver), (over) => (over ? nobody : alice)),
    ...Defined.fields({ principal: world.principal }),
  }));
  const build = SyncServer.makeWith(
    world.shared === undefined ? {} : { shared: world.shared }
  ).pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        {
          notes: ({ identity }) =>
            Effect.succeed(
              Option.match(nameOf(identity), {
                onNone: () => RowPredicate.eq("owner", "public"),
                onSome: () => Authorization.AllowAll,
              })
            ),
        },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
  );
  const handler = yield* Option.match(resolver, {
    onNone: () => build,
    onSome: (service) => Effect.provideService(build, Authorization.IdentityResolver, service),
  });
  yield* handler.handlePush({
    clientGroupId: ClientGroupId.make("writer"),
    mutations: Array.map(["public", "alice"], (owner, index) => ({
      clientId: "writer",
      mutationId: MutationId.make(index + 1),
      mutator: noteSet.name,
      args: { id: owner, owner },
      createdAt: 0,
    })),
  });

  const inner = yield* Transport.makeInMemory(handler, GROUP);
  const sent = yield* Ref.make<ReadonlyArray<Sent>>([]);
  const record = <R extends Sent>(request: R) => {
    const { signedIn: _, ...older } = request;
    return Effect.as(
      Ref.update(sent, Array.append<Sent>(request)),
      world.isOldServer === true ? older : request
    );
  };
  const transport: Transport.ClientTransport = {
    ...inner,
    push: (request) => Effect.flatMap(record(request), inner.push),
    pull: (request) => Effect.flatMap(record(request), inner.pull),
    read: (request) => Effect.flatMap(record(request), defined(inner.read)),
  };
  const store = yield* ClientStore.makeMemory;
  if (world.stamp !== undefined) yield* store.setIdentity(world.stamp);
  const engine = yield* ClientEngine.make({
    clientId: "client-1",
    clientGroupId: GROUP,
    mutators: mutations,
    ...Defined.fields({ sharedPulls: world.sharedPulls }),
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );
  yield* engine.subscribe(allNotes);

  return {
    engine,
    store,
    /** What every request so far said of its sender. */
    said: Effect.map(Ref.get(sent), (all) =>
      Array.dedupe(Array.map(all, ({ signedIn }) => signedIn))
    ),
    expire: Ref.set(isOver, true),
    signInAgain: Ref.set(isOver, false),
    held: Effect.map(store.listRows("notes"), (rows) =>
      Array.sort(
        Array.map(rows, ({ id }) => String(id)),
        Order.String
      )
    ),
  };
});

const unauthorized = { _tag: "SyncRejectedError", reason: "Unauthorized" };

describe("a signed-in user's requests, once the session is over", () => {
  it.effect("are refused, and the replica keeps its rows, cookie and unsent writes", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ identities: byName, stamp: ALICE });
      yield* world.engine.pull;
      expect(yield* world.held).toEqual(["alice", "public"]);
      const cookie = yield* world.store.getCookie;

      yield* world.expire;
      yield* world.engine.mutate(noteSet.name, { id: "draft", owner: "alice" });
      expect(yield* Effect.flip(world.engine.pull)).toMatchObject(unauthorized);
      expect(yield* Effect.flip(world.engine.push)).toMatchObject(unauthorized);
      expect(yield* Effect.flip(defined(world.engine.readThrough)([allNotes]))).toMatchObject(
        unauthorized
      );
      expect(yield* world.held).toEqual(["alice", "public"]);
      expect(yield* world.store.getCookie).toBe(cookie);
      expect(yield* world.store.pendingCount).toBe(1);

      yield* world.signInAgain;
      yield* world.engine.push;
      yield* world.engine.pull;
      expect(yield* world.held).toEqual(["alice", "draft", "public"]);
      expect(yield* world.said).toEqual([true]);
    })
  );

  it.effect("make no shared pull, which is answered for signed-out readers", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        identities: byName,
        stamp: ALICE,
        shared: {},
        sharedPulls: true,
      });
      yield* world.store.applyRowOps([
        {
          _tag: "Put",
          collection: "notes",
          id: RowId.make("alice"),
          version: 1,
          value: { id: "alice", owner: "alice" },
        },
      ]);
      yield* world.expire;
      expect(yield* Effect.flip(world.engine.pull)).toMatchObject(unauthorized);
      expect(yield* world.held).toEqual(["alice"]);
    })
  );

  it.effect.each<{ readonly who: string; readonly world: World }>([
    {
      who: "the server's declared anonymous identity",
      world: {
        identities: Option.some({ alice: { name: "alice" }, nobody: { name: "guest" } }),
        shared: { anonymousIdentity: { name: "guest" } },
      },
    },
    {
      who: "an identity its resolver gives no principal",
      world: {
        identities: Option.some({ alice: { name: "alice" }, nobody: { name: "guest" } }),
        principal: nameOf,
      },
    },
    { who: "null", world: { identities: Option.some({ alice: "alice", nobody: null }) } },
    { who: "an empty name", world: { identities: Option.some({ alice: "alice", nobody: "" }) } },
  ])("are refused when they resolve to $who", ({ world: options }) =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ ...options, stamp: ALICE });
      yield* world.engine.pull;
      yield* world.expire;
      expect(yield* Effect.flip(world.engine.pull)).toMatchObject(unauthorized);
      expect(yield* world.held).toEqual(["alice", "public"]);
    })
  );
});

describe("requests that are answered as before", () => {
  it.effect.each<{ readonly what: string; readonly world: World; readonly held: Array<string> }>([
    {
      what: "a signed-out replica's",
      world: { identities: byName, stamp: Identity.anonymous },
      held: ["public"],
    },
    { what: "an unstamped replica's", world: { identities: byName }, held: ["public"] },
    {
      what: "a signed-in user's, by a server that does not know the field",
      world: { identities: byName, stamp: ALICE, isOldServer: true },
      held: ["public"],
    },
    {
      what: "a signed-in user's, by a server with no resolver",
      world: { identities: Option.none(), stamp: ALICE },
      held: ["public"],
    },
    {
      what: "a signed-in user's, whose identity has no principal to ask for",
      world: {
        identities: Option.some({ alice: { name: "alice" }, nobody: { name: "bea" } }),
        stamp: ALICE,
      },
      held: ["alice", "public"],
    },
  ])("$what", ({ world: options, held }) =>
    Effect.gen(function* () {
      const world = yield* makeWorld(options);
      yield* world.expire;
      yield* world.engine.pull;
      expect(yield* world.held).toEqual(held);
      expect(yield* world.said).toEqual([options.stamp === ALICE ? true : undefined]);
    })
  );
});
