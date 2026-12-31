/**
 * Unit tests for the extracted push loop (`internal/engine/PushLoop.ts`): chunking under the
 * unpulled tail's bound, the pull between chunks, and the in-flight counter, over an in-memory
 * `ClientStore` and a recording transport.
 */
import * as IdentityGate from "../internal/IdentityGate.js";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ActivityLog from "../ActivityLog.js";
import * as ClientStoreModule from "../ClientStore.js";
import { TransportError } from "../Errors.js";
import * as EngineEvents from "../internal/engine/Events.js";
import * as EngineOverlay from "../internal/engine/Overlay.js";
import * as EnginePushLoop from "../internal/engine/PushLoop.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, MutationId, RowId, type Mutation, type PushRequest } from "../Protocol.js";
import type * as Subset from "../Subset.js";
import type { ClientTransport } from "../Transport.js";

const PutArgs = Schema.Struct({ id: Schema.String, value: Schema.Finite });
type PutArgs = typeof PutArgs.Type;

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/put", PutArgs),
    local: (args: PutArgs, writer) => writer.put("todos", RowId.make(args.id), args.value),
  },
]);

const mutation = (mutationId: number): Mutation => ({
  clientId: "c1",
  mutationId: MutationId.make(mutationId),
  mutator: "todo/put",
  args: { id: `r${mutationId}`, value: mutationId },
  createdAt: 0,
});

interface Options {
  readonly pending: number;
  readonly unpulledLimit: number;
  /** Whether the pull between chunks releases the tail. */
  readonly pullReleases?: boolean;
}

/** A push loop over a fresh store holding `pending` journaled mutations. */
const makePushLoop = (options: Options) =>
  Effect.gen(function* () {
    const store = yield* ClientStoreModule.makeMemory;
    yield* Effect.forEach(
      Array.from({ length: options.pending }, (_, index) => mutation(index + 1)),
      (match) => store.appendMutation(match),
      { concurrency: 1, discard: true }
    );
    const overlay = yield* EngineOverlay.make({
      store,
      mutators,
      checkReplayable: false,
      subscriptions: yield* Ref.make<ReadonlyArray<Subset.Subset>>([]),
      namedSubsets: Effect.succeed([]),
      sampleJournalDepth: Effect.void,
      settleOwnApplied: () => () => Effect.void,
      isCoveredBy: (lastMutationIds, match) =>
        Option.exists(
          Option.fromUndefinedOr(lastMutationIds[match.clientId]),
          (upTo) => match.mutationId <= upTo
        ),
    });
    const events = yield* EngineEvents.make({
      activity: ActivityLog.noop,
      changeHubCapacity: 64,
      recentFailureLimit: 8,
      currentClientId: Effect.succeed("c1"),
    });
    const chunks = yield* Ref.make<ReadonlyArray<ReadonlyArray<number>>>([]);
    const pulls = yield* Ref.make(0);
    const inFlight = yield* Ref.make(0);
    const transport: ClientTransport = {
      push: (request: PushRequest) =>
        Ref.update(chunks, (all) => [
          ...all,
          request.mutations.map((match) => match.mutationId),
        ]).pipe(
          Effect.as({
            lastMutationIds: Record.singleton(
              "c1",
              MutationId.make(Math.max(...request.mutations.map((match) => match.mutationId)))
            ),
          })
        ),
      pull: () => Effect.die("unused"),
      pokes: Stream.empty,
      status: Effect.succeed("connected"),
      statusChanges: Stream.empty,
    };
    // A pull stands in for the pull loop: it releases the tail (or not), as a pull that reports
    // the acknowledged entries would.
    const pull = Ref.update(pulls, (count) => count + 1).pipe(
      Effect.andThen(
        options.pullReleases === false
          ? Effect.void
          : Semaphore.withPermit(
              overlay.state.lock,
              Ref.set(overlay.state.unpulled, []).pipe(Effect.andThen(store.clearUnpulled))
            )
      ),
      Effect.orDie
    );
    const pushLoop = yield* EnginePushLoop.make({
      gate: yield* IdentityGate.make,
      store,
      transport,
      overlay,
      events,
      clientGroupId: Effect.succeed(ClientGroupId.make("g1")),
      signedIn: Effect.succeed({}),
      unpulledLimit: options.unpulledLimit,
      pullAheadAt: Math.ceil(options.unpulledLimit / 2),
      inFlight,
      adoptPending: () => Effect.void,
      sampleJournalDepth: Effect.void,
      settleRejected: () => Effect.void,
      settleOwnApplied: () => Effect.void,
      pullBetweenChunks: pull,
      pullAhead: Effect.void,
      pushGate: Effect.succeed,
    });

    return { pushLoop, chunks, pulls, inFlight, store };
  });

describe("PushLoop", () => {
  it.effect("sends the journal in chunks of half the bound, pulling between them", () =>
    Effect.gen(function* () {
      const { pushLoop, chunks, pulls, inFlight, store } = yield* makePushLoop({
        pending: 5,
        unpulledLimit: 4,
      });
      yield* pushLoop.push;
      expect(yield* Ref.get(chunks)).toEqual([[1, 2], [3, 4], [5]]);
      expect(yield* Ref.get(pulls)).toBe(2);
      expect(yield* Ref.get(inFlight)).toBe(0);
      expect(yield* store.pendingMutations).toEqual([]);
    })
  );

  it.effect("stops with the rest journaled when a pull releases no room", () =>
    Effect.gen(function* () {
      const { pushLoop, chunks, inFlight, store } = yield* makePushLoop({
        pending: 5,
        unpulledLimit: 4,
        pullReleases: false,
      });
      const exit = yield* Effect.exit(pushLoop.push);
      expect(
        Exit.findErrorOption(exit).pipe(Option.map((error) => error instanceof TransportError))
      ).toEqual(Option.some(true));
      expect(yield* Ref.get(chunks)).toEqual([
        [1, 2],
        [3, 4],
      ]);
      expect(
        (yield* store.pendingMutations).map((pendingMutation) => pendingMutation.mutationId)
      ).toEqual([5]);
      expect(yield* Ref.get(inFlight)).toBe(0);
    })
  );

  it.effect("a chunk takes only the room a reservation leaves", () =>
    Effect.gen(function* () {
      const { pushLoop, chunks } = yield* makePushLoop({ pending: 2, unpulledLimit: 4 });
      // Another chunk (a form's entry, say) holds three of the four places.
      const reserved = yield* pushLoop.reserveChunk(3);
      expect(reserved).toBe(2);
      expect(yield* pushLoop.reserveChunk(1)).toBe(1);
      yield* pushLoop.push;
      yield* pushLoop.releaseChunk(reserved + 1);
      expect(yield* Ref.get(chunks)).toEqual([[1], [2]]);
    })
  );
});
