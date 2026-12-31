/** What the sync loop does with refused requests once a reset says the same user is still here. */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ClientStore, type Identity, Mutation, SyncRejectedError, Transport } from "../index.js";
import { ClientEngine } from "../internal.js";
import { ClientGroupId } from "../Protocol.js";

const ALICE: Identity.Fingerprint = "sha256:alice-subject-hash";

/** Alice's engine with its sync loop running, over a server that refuses or answers each pull. */
const makeWorld = Effect.fn("makeWorld")(function* () {
  const pulls = yield* Ref.make(0);
  const renewals = yield* Ref.make(0);
  const isRefusing = yield* Ref.make(true);
  const transport: Transport.ClientTransport = {
    push: () => Effect.succeed({ lastMutationIds: {} }),
    pull: () =>
      Effect.gen(function* () {
        yield* Ref.update(pulls, (count) => count + 1);
        if (yield* Ref.get(isRefusing)) {
          return yield* new SyncRejectedError({ reason: "Unauthorized", message: "session over" });
        }

        return { cookie: "c1", patch: [], lastMutationIds: {} };
      }),
    pokes: Stream.never,
    status: Effect.succeed("connected"),
    statusChanges: Stream.make("connected"),
    renew: Ref.update(renewals, (count) => count + 1),
  };
  const store = yield* ClientStore.makeMemory;
  yield* store.setIdentity(ALICE);
  const engine = yield* ClientEngine.make({
    clientId: "client-1",
    clientGroupId: ClientGroupId.make("group-1"),
    mutators: Mutation.registry([]),
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );
  yield* engine.runSync;
  // Every retry the loop would make has had its time.
  yield* TestClock.adjust("10 minutes");

  const signInAgain = Effect.andThen(engine.reset(ALICE), TestClock.adjust("10 minutes"));
  return {
    signInAgain,
    accept: Ref.set(isRefusing, false),
    counts: Effect.all({ pulls: Ref.get(pulls), renewals: Ref.get(renewals) }, { concurrency: 1 }),
  };
});

describe("a refused pull, once the same user is signed in again", () => {
  it.effect("is made again over a new connection, and once only", () =>
    Effect.gen(function* () {
      const { signInAgain, accept, counts } = yield* makeWorld();
      expect(yield* counts).toEqual({ pulls: 1, renewals: 0 });
      yield* accept;
      yield* signInAgain;
      expect(yield* counts).toEqual({ pulls: 2, renewals: 1 });
      yield* signInAgain;
      expect(yield* counts).toEqual({ pulls: 2, renewals: 1 });
    })
  );

  it.effect("is asked once for each sign-in by a server that goes on refusing", () =>
    Effect.gen(function* () {
      const { signInAgain, counts } = yield* makeWorld();
      yield* signInAgain;
      expect(yield* counts).toEqual({ pulls: 2, renewals: 1 });
      yield* signInAgain;
      expect(yield* counts).toEqual({ pulls: 3, renewals: 2 });
    })
  );
});
