import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ActivityLog from "../ActivityLog.js";
import type { ViewChange } from "../ClientEngine.js";
import * as CollectionIndex from "../CollectionIndex.js";
import { TransportError } from "../Errors.js";
import * as EngineEvents from "../internal/engine/Events.js";
import { RowId, type PatchOp } from "../Protocol.js";
import * as Telemetry from "../Telemetry.js";

const readOnlySet = (values: ReadonlyArray<string>): ReadonlySet<string> =>
  CollectionIndex.fieldNames(CollectionIndex.empty(values));

const put = (collection: string, id: string, value: string): PatchOp => ({
  _tag: "Put",
  collection,
  id: RowId.make(id),
  version: 1,
  value,
});

const del = (collection: string, id: string): PatchOp => ({
  _tag: "Del",
  collection,
  id: RowId.make(id),
});

const patch = (ops: ReadonlyArray<PatchOp>): ViewChange => ({ _tag: "Patch", ops });

const scopedRebuild = (collections: ReadonlyArray<string>): ViewChange => ({
  _tag: "Rebuild",
  collections: readOnlySet(collections),
});

const makeEvents = (
  options: {
    readonly activity?: ActivityLog.ActivityLog;
    readonly changeHubCapacity?: number;
    readonly recentFailureLimit?: number;
    readonly clientId?: string;
  } = {}
) =>
  EngineEvents.make({
    activity: options.activity ?? ActivityLog.noop,
    changeHubCapacity: options.changeHubCapacity ?? 1024,
    recentFailureLimit: options.recentFailureLimit ?? 50,
    currentClientId: Effect.succeed(options.clientId ?? "client-1"),
  });

describe("Events", () => {
  it.effect("publishChange stamps monotonic seqs on the change hub", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* makeEvents();
        const subscription = yield* PubSub.subscribe(events.state.changes);
        const first = patch([put("todos", "a", "one")]);
        const second = scopedRebuild(["todos"]);

        yield* events.publishChange(first);
        yield* events.publishChange(second);

        expect(yield* PubSub.take(subscription)).toEqual({ seq: 1, change: first });
        expect(yield* PubSub.take(subscription)).toEqual({ seq: 2, change: second });
        expect(yield* Ref.get(events.state.changeSeq)).toBe(2);
      })
    )
  );

  it.effect("revealedChanges projects rows and skips an empty scoped rebuild", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* makeEvents();
        const revealed = yield* events.revealedChanges;
        const collected = yield* Effect.forkScoped(
          Stream.runCollect(revealed.pipe(Stream.take(2))),
          { startImmediately: true }
        );

        yield* events.publishChange(
          patch([put("todos", "a", "one"), del("todos", "b"), put("users", "c", "three")])
        );
        yield* events.publishChange(scopedRebuild([]));
        yield* events.publishChange(scopedRebuild(["todos"]));

        expect(yield* Fiber.join(collected)).toEqual([
          {
            collections: ["todos", "users"],
            rows: [
              { collection: "todos", id: RowId.make("a") },
              { collection: "todos", id: RowId.make("b") },
              { collection: "users", id: RowId.make("c") },
            ],
          },
          { collections: ["todos"], rows: [] },
        ]);
      })
    )
  );

  it.effect("engineEvents emits ViewRebuilt for a rebuild but not a patch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* makeEvents();
        const collected = yield* Effect.forkScoped(
          Stream.runCollect(events.engineEvents.pipe(Stream.take(1))),
          { startImmediately: true }
        );

        yield* events.publishChange(patch([put("todos", "a", "one")]));
        yield* events.publishChange(scopedRebuild(["todos"]));

        expect(yield* Fiber.join(collected)).toEqual([
          { _tag: "ViewRebuilt", collections: ["todos"] },
        ]);
      })
    )
  );

  it.effect("mutationEvents projects lifecycle phases and filters other engine events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* makeEvents();
        const collected = yield* Effect.forkScoped(
          Stream.runCollect(events.mutationEvents.pipe(Stream.take(4))),
          { startImmediately: true }
        );

        yield* events.emitEvent(1, "journaled");
        yield* events.emitEngineEvent({
          _tag: "MutationRenumbered",
          clientId: "client-1",
          previousMutationId: 1,
          mutationId: 2,
        });
        yield* events.emitEvent(2, "acknowledged");
        yield* events.emitEvent(3, "rejected", "permission revoked");
        yield* events.emitEvent(4, "dropped");

        expect(yield* Fiber.join(collected)).toEqual([
          { clientId: "client-1", mutationId: 1, phase: "journaled" },
          { clientId: "client-1", mutationId: 2, phase: "acknowledged" },
          {
            clientId: "client-1",
            mutationId: 3,
            phase: "rejected",
            reason: "permission revoked",
          },
          { clientId: "client-1", mutationId: 4, phase: "dropped" },
        ]);
      })
    )
  );

  it.effect("surfaceFailure publishes each failure and retains only the recent limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* makeEvents({ recentFailureLimit: 2 });
        const collected = yield* Effect.forkScoped(
          Stream.runCollect(events.syncFailures.pipe(Stream.take(3))),
          { startImmediately: true }
        );

        yield* events.surfaceFailure("push", new TransportError({ message: "one" }));
        yield* events.surfaceFailure("pull", new TransportError({ message: "two" }));
        yield* events.surfaceFailure("pokes", new TransportError({ message: "three" }));

        const seen = yield* Fiber.join(collected);
        expect(seen.map((failure) => failure.operation)).toEqual(["push", "pull", "pokes"]);
        const recent = yield* events.recentSyncFailures;
        expect(recent.map((failure) => failure.operation)).toEqual(["pull", "pokes"]);
        expect(recent.map((failure) => failure.error.message)).toEqual(["two", "three"]);
      })
    )
  );

  it.effect("emitEngineEventSeq records activity before returning its cause seq", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const memory = yield* ActivityLog.memory();
        const events = yield* makeEvents({ activity: ActivityLog.make(memory) });

        const started = yield* events
          .emitEngineEventSeq({ _tag: "PushStarted" }, [1, 2], "client-1")
          .pipe(Telemetry.withTrigger("mutation"));
        expect(started).toEqual(Option.some(1));
        yield* events
          .emitEngineEvent({ _tag: "PushCompleted", mutations: 2 })
          .pipe(ActivityLog.causedBy(started));

        const entries = yield* memory.entries;
        expect(entries).toHaveLength(2);
        expect(entries[0]).toMatchObject({
          _tag: "PushStarted",
          seq: 1,
          trigger: "mutation",
          mutationIds: [1, 2],
          clientId: "client-1",
        });
        expect(entries[1]).toMatchObject({
          _tag: "PushCompleted",
          seq: 2,
          cause: 1,
          mutations: 2,
        });
      })
    )
  );

  it.effect("publishChange records ViewRebuilt before RowsRevealed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const memory = yield* ActivityLog.memory();
        const events = yield* makeEvents({ activity: ActivityLog.make(memory) });

        yield* events.publishChange(scopedRebuild(["todos"]));

        const entries = yield* memory.entries;
        expect(entries.map((entry) => entry._tag)).toEqual(["ViewRebuilt", "RowsRevealed"]);
        expect(entries[1]).toMatchObject({ collections: ["todos"], rows: [] });
      })
    )
  );
});
