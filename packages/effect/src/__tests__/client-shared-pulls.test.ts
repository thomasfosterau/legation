/**
 * The client side of shared anonymous pulls (ADR-0032): plain subscriptions
 * pull through shared conversations, the session pull leaves them out, a row
 * two conversations hold stays until neither does, and a refused share falls
 * back to the session.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngine from "../ClientEngine.js";
import * as ClientStore from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Predicate from "../Predicate.js";
import { ClientGroupId, MutationId, type PatchOp, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import * as Transport from "../Transport.js";
import { KeyValueStore } from "effect/persistence";
import { defined } from "./defined.js";
import { eventually } from "./wait.js";
import * as SharedMembership from "../internal/engine/SharedMembership.js";

const put = Mutator.make(
  "post/put",
  Schema.Struct({ id: Schema.String, isPublished: Schema.Boolean })
);

const posts = Subset.make({ collection: "posts" });
const firstPost = Subset.make({ collection: "posts", where: Predicate.eq("id", "p1") });

let servers = 0;
const server = Effect.fn("server")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(put, (args, backendWriter) =>
        backendWriter.put("posts", RowId.make(args.id), {
          id: args.id,
          published: args.isPublished,
        })
      ),
    ])
  );
  const signedIn = yield* Ref.make(false);
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        {
          posts: (context) =>
            Effect.succeed(
              context.identity === undefined
                ? Predicate.eq("published", true)
                : Authorization.AllowAll
            ),
        },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Authorization.IdentityResolver, {
      resolve: () => Effect.map(Ref.get(signedIn), (yes) => (yes ? "ada" : undefined)),
    }),
    Effect.provideServiceEffect(
      Cvr.CvrStore,
      Cvr.makeKeyValueStore({ prefix: `cvr-${(servers += 1)}/` })
    ),
    Effect.provideServiceEffect(InvalidationBus.InvalidationBus, InvalidationBus.makeInProcess)
  );
  const nextId = yield* Ref.make(0);

  const write = (id: string, isPublished: boolean) =>
    Ref.updateAndGet(nextId, (count) => count + 1).pipe(
      Effect.flatMap((mutationId) =>
        handler.handlePush({
          clientGroupId: ClientGroupId.make("writer"),
          mutations: [
            {
              clientId: "w",
              mutationId: MutationId.make(mutationId),
              mutator: put.name,
              args: { id, isPublished },
              createdAt: 0,
            },
          ],
        })
      )
    );
  return { handler, signedIn, write };
});

/** An engine with shared pulls on, and a count of the subsets each session pull sent. */
const engineFor = Effect.fn("engineFor")(function* (
  handler: Transport.ServerHandler,
  options: { readonly store?: ClientStore.ClientStore } = {}
) {
  const store = options.store ?? (yield* ClientStore.makeMemory);
  const loopback = yield* Transport.makeInMemory(handler, ClientGroupId.make("reader"));
  const sessionSubsets = yield* Ref.make(Array.empty<number>());
  const sharedCalls = yield* Ref.make(0);
  const transport: Transport.ClientTransport = {
    ...loopback,
    pull: (request) =>
      Ref.update(sessionSubsets, Array.append(request.subscriptions.length)).pipe(
        Effect.andThen(loopback.pull(request))
      ),
    sharedPull: (request) =>
      Ref.update(sharedCalls, (count) => count + 1).pipe(
        Effect.andThen(defined(loopback.sharedPull)(request))
      ),
  };
  const engine = yield* ClientEngine.make({
    clientId: "reader-1",
    clientGroupId: ClientGroupId.make("reader"),
    mutators: Mutator.registry([]),
    sharedPulls: true,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );

  const ids = Effect.map(store.listRows("posts"), (rows) =>
    Array.sort(
      Array.map(rows, (row) => row.id),
      Order.String
    )
  );
  return { engine, ids, sessionSubsets, sharedCalls, store };
});

describe("ClientEngine shared pulls", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("pulls a public subscription shared and leaves it out of the session pull", () =>
      Effect.gen(function* () {
        const { handler, write } = yield* server();
        yield* write("p1", true);
        yield* write("p2", false);
        const { engine, ids, sessionSubsets, sharedCalls } = yield* engineFor(handler);
        yield* engine.subscribe(posts);
        yield* engine.pull;
        expect(yield* ids).toEqual(["p1"]);
        expect(yield* Ref.get(sharedCalls)).toBe(1);
        expect(yield* Ref.get(sessionSubsets)).toEqual([0]);

        yield* write("p3", true);
        yield* write("p1", false);
        yield* engine.pull;
        expect(yield* ids).toEqual(["p3"]);
      })
    );

    scoped.effect("is poked by a write to a collection it pulls shared", () =>
      Effect.gen(function* () {
        const { handler, write } = yield* server();
        yield* write("p1", true);
        const { engine, ids, sessionSubsets } = yield* engineFor(handler);
        yield* engine.subscribe(posts);
        yield* engine.pull;
        expect(yield* ids).toEqual(["p1"]);
        yield* Effect.forkScoped(engine.runSync.pipe(Effect.orDie));
        // The connect leg's pull lands first, so the write below is only seen through a poke.
        yield* eventually(Ref.get(sessionSubsets), (sent) => sent.length >= 2);

        yield* write("p2", true);
        expect(yield* eventually(ids, (now) => now.length === 2)).toEqual(["p1", "p2"]);
      })
    );

    scoped.effect("keeps a row while another conversation holds it", () =>
      Effect.gen(function* () {
        const { handler, write } = yield* server();
        yield* write("p1", true);
        yield* write("p2", true);
        const { engine, ids } = yield* engineFor(handler);
        yield* engine.subscribe(posts);
        yield* engine.subscribe(firstPost);
        yield* engine.pull;
        expect(yield* ids).toEqual(["p1", "p2"]);

        yield* engine.unsubscribe(posts);
        yield* engine.pull;
        expect(yield* ids).toEqual(["p1"]);
      })
    );

    scoped.effect("starts over on a replica whose membership it does not know", () =>
      Effect.gen(function* () {
        const { handler, write } = yield* server();
        yield* write("p1", true);
        yield* write("p2", true);
        const first = yield* engineFor(handler);
        yield* first.engine.subscribe(posts);
        yield* first.engine.pull;
        expect(yield* first.ids).toEqual(["p1", "p2"]);

        // p2 leaves the shared conversation while no engine follows it.
        yield* write("p2", false);
        const second = yield* engineFor(handler, { store: first.store });
        yield* second.engine.subscribe(posts);
        yield* second.engine.pull;
        expect(yield* second.ids).toEqual(["p1"]);
      })
    );

    scoped.effect("falls back to the session pull when the server refuses to share", () =>
      Effect.gen(function* () {
        const { handler, signedIn, write } = yield* server();
        yield* write("p1", true);
        yield* write("p2", false);
        yield* Ref.set(signedIn, true);
        const { engine, ids, sessionSubsets, sharedCalls } = yield* engineFor(handler);
        yield* engine.subscribe(posts);
        yield* engine.pull;
        expect(yield* ids).toEqual(["p1", "p2"]);
        expect(yield* Ref.get(sessionSubsets)).toEqual([1]);

        // Refused once, it is not asked again.
        yield* engine.pull;
        expect(yield* Ref.get(sharedCalls)).toBe(1);
      })
    );
  });
});

const putOp = (id: string): PatchOp => ({
  _tag: "Put",
  collection: "posts",
  id: RowId.make(id),
  version: 1,
  value: { id },
});
const delOp = (id: string): PatchOp => ({ _tag: "Del", collection: "posts", id: RowId.make(id) });
const key = (id: string) => SharedMembership.rowKey("posts", id);

describe("SharedMembership", () => {
  it("keeps a row the session held before a shared conversation put it", () => {
    const shared = SharedMembership.foldShared(
      SharedMembership.empty,
      "a",
      "c1",
      [putOp("p1")],
      (row) => row === key("p1")
    );
    expect(HashSet.has(shared.state.alsoSession, key("p1"))).toBe(true);
    const deleted = SharedMembership.foldShared(shared.state, "a", "c2", [delOp("p1")], () => true);
    expect(deleted.ops).toEqual([]);
    // Now the session's alone, so its `Del` goes through.
    expect(SharedMembership.foldSession(deleted.state, [delOp("p1")]).ops).toEqual([delOp("p1")]);
  });

  it("keeps a row the session also holds when the session deletes it", () => {
    const shared = SharedMembership.foldShared(
      SharedMembership.empty,
      "a",
      "c1",
      [putOp("p1")],
      () => false
    );
    const session = SharedMembership.foldSession(shared.state, [putOp("p1"), delOp("p1")]);
    expect(session.ops).toEqual([putOp("p1")]);
    expect(
      SharedMembership.foldShared(session.state, "a", "c2", [delOp("p1")], () => true).ops
    ).toEqual([delOp("p1")]);
  });

  it("releases on a shared reset only the rows the patch does not put again", () => {
    const first = SharedMembership.foldShared(
      SharedMembership.empty,
      "a",
      "c1",
      [putOp("p1"), putOp("p2")],
      () => false
    );
    const reset = SharedMembership.foldShared(
      first.state,
      "a",
      "c9",
      [{ _tag: "Clear" }, putOp("p2")],
      () => true
    );
    expect(reset.ops).toEqual([putOp("p2"), delOp("p1")]);
  });

  it("forgets every shared conversation on a session reset", () => {
    const shared = SharedMembership.foldShared(
      SharedMembership.empty,
      "a",
      "c1",
      [putOp("p1")],
      () => false
    );
    const reset = SharedMembership.foldSession(shared.state, [{ _tag: "Clear" }]);
    expect(reset.state).toBe(SharedMembership.empty);
  });
});
