/**
 * Requests in flight when the identity changes: what they bring back belongs to
 * the identity that sent them, so none of it reaches the next one's replica.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ClientStore, type Identity, Mutation, Transport } from "../index.js";
import { ClientEngine, Subset } from "../internal.js";
import {
  ClientGroupId,
  MutationId,
  type PullRequest,
  type PullResponse,
  type PushRequest,
  RowId,
} from "../Protocol.js";

const ALICE: Identity.Fingerprint = "sha256:alice";
const BOB: Identity.Fingerprint = "sha256:bob";

const secretSet = Mutation.make("secret/set", Schema.Struct({ id: Schema.String }));
const mutators = Mutation.registry([
  {
    mutator: secretSet,
    local: (args: { readonly id: string }, writer) =>
      writer.put("secrets", RowId.make(args.id), args),
  },
]);

const answer = (id: string): PullResponse => ({
  cookie: `cookie-${id}`,
  patch: [{ _tag: "Put", collection: "secrets", id: RowId.make(id), version: 1, value: { id } }],
  lastMutationIds: {},
});

/** An engine stamped for Alice over a scripted server, with a log of what reached the wire. */
const harness = Effect.fn("harness")(function* (server: {
  readonly pull: (n: number) => Effect.Effect<PullResponse>;
  readonly push?: (n: number) => Effect.Effect<void>;
}) {
  const store = yield* ClientStore.makeMemory;
  yield* store.setIdentity(ALICE);
  const log = yield* Ref.make<ReadonlyArray<string>>([]);
  const pulls = yield* Ref.make<ReadonlyArray<PullRequest>>([]);
  const pushes = yield* Ref.make<ReadonlyArray<PushRequest>>([]);
  const note = (entry: string) => Ref.update(log, Array.append(entry));
  const transport: Transport.ClientTransport = {
    ...Transport.offline,
    pull: (request) =>
      Ref.updateAndGet(pulls, Array.append(request)).pipe(
        Effect.tap(note("pull")),
        Effect.flatMap((seen) => server.pull(seen.length))
      ),
    push: (request) =>
      Ref.updateAndGet(pushes, Array.append(request)).pipe(
        Effect.tap(note("push")),
        Effect.flatMap((seen) => server.push?.(seen.length) ?? Effect.void),
        Effect.as({
          lastMutationIds: {
            c: MutationId.make(
              Array.reduce(request.mutations, 0, (total, mutation) =>
                Math.max(total, mutation.mutationId)
              )
            ),
          },
        })
      ),
    renew: note("renew"),
  };
  const engine = yield* ClientEngine.make({
    clientId: "c",
    clientGroupId: ClientGroupId.make("g"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );

  return { store, engine, log, pulls, pushes };
});

describe("a request in flight across a reset", () => {
  it.effect("a pull's answer is dropped, and the pull runs again as the new identity", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const { store, engine, pulls } = yield* harness({
        pull: (count) =>
          count === 1
            ? Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(answer("bobs")),
      });
      yield* store.putRow("secrets", { id: RowId.make("old"), version: 1, value: { id: "old" } });
      yield* store.setCookie("cookie-alice");

      const pull = yield* Effect.forkChild(engine.pull);
      yield* Deferred.await(asked);
      yield* engine.reset(BOB);
      yield* Fiber.join(pull);

      expect((yield* store.listRows("secrets")).map((row) => row.id)).toEqual(["bobs"]);
      expect(yield* store.getCookie).toBe("cookie-bobs");
      expect(yield* store.getIdentity).toBe(BOB);
      // Alice's cookie went out with her pull only.
      const cookies = (yield* Ref.get(pulls)).map((request) => request.cookie ?? undefined);
      expect(cookies).toEqual(["cookie-alice", undefined]);
    })
  );

  it.effect("a push's mutations are set aside, and never sent as the new identity", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const { store, engine, pushes } = yield* harness({
        pull: () => Effect.succeed(answer("bobs")),
        push: () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* engine.mutate("secret/set", { id: "draft" });
      const push = yield* Effect.forkChild(engine.push);
      yield* Deferred.await(asked);
      yield* engine.reset(BOB);
      yield* Fiber.join(push);

      expect(yield* Ref.get(pushes)).toHaveLength(1);
      expect(yield* store.pendingMutations).toEqual([]);
      expect(yield* store.quarantinedMutations(ALICE)).toHaveLength(1);
      expect(yield* engine.query(Subset.make({ collection: "secrets" }))).toEqual([]);
    })
  );

  it.effect("the carrier is renewed before anything goes out as the new identity", () =>
    Effect.gen(function* () {
      const { engine, log } = yield* harness({ pull: () => Effect.succeed(answer("row")) });
      yield* engine.pull;
      yield* engine.reset(ALICE);
      expect(yield* Ref.get(log)).toEqual(["pull"]);
      yield* engine.reset(BOB);
      yield* engine.pull;
      expect(yield* Ref.get(log)).toEqual(["pull", "renew", "pull"]);
    })
  );
});

describe("Transport.renewable", () => {
  /** Carriers numbered in the order they were built, whose first pull hangs. */
  const numbered = Effect.fn("numbered")(function* () {
    const built = yield* Ref.make(0);
    const closed = yield* Ref.make<ReadonlyArray<number>>([]);

    const build = Effect.fnUntraced(function* () {
      const total = yield* Ref.updateAndGet(built, (count) => count + 1);
      yield* Effect.addFinalizer(() => Ref.update(closed, Array.append(total)));

      return {
        ...Transport.offline,
        pull: () => (total === 1 ? Effect.never : Effect.succeed(answer(`${total}`))),
        pokes: Stream.concat(Stream.succeed({ reason: `${total}` }), Stream.never),
      } satisfies Transport.ClientTransport;
    });
    return { transport: yield* Transport.renewable(build()), closed };
  });
  const request: PullRequest = {
    clientGroupId: ClientGroupId.make("g"),
    subscriptions: [],
  };

  it.effect("a renewal closes the old carrier, fails its calls and serves the rest anew", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { transport, closed } = yield* numbered();
        const held = yield* Effect.forkChild(transport.pull(request), { startImmediately: true });
        yield* transport.renew ?? Effect.void;
        expect(Exit.isFailure(yield* Fiber.await(held))).toBe(true);
        expect(yield* Ref.get(closed)).toEqual([1]);
        expect((yield* transport.pull(request)).cookie).toBe("cookie-2");
      })
    )
  );

  it.effect("a subscription to its pokes fails, so its reader subscribes to the new carrier", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { transport } = yield* numbered();
        const seen = yield* Queue.unbounded<string | undefined>();
        const read = Stream.runForEach(transport.pokes, (poke) => Queue.offer(seen, poke.reason));
        yield* Effect.forkChild(Effect.eventually(read));
        expect(yield* Queue.take(seen)).toBe("1");
        yield* transport.renew ?? Effect.void;
        expect(yield* Queue.take(seen)).toBe("2");
      })
    )
  );
});
