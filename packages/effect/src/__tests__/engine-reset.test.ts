/**
 * Unit tests for the extracted identity boundary (`internal/engine/Reset.ts`),
 * over a real overlay and an in-memory store.
 */
import * as IdentityGate from "../internal/IdentityGate.js";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { ViewChange } from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { StoreError } from "../Errors.js";
import * as EngineOverlay from "../internal/engine/Overlay.js";
import * as Identity from "../Identity.js";
import * as EngineReset from "../internal/engine/Reset.js";
import * as Mutator from "../Mutator.js";
import { MutationId, RowId, type Mutation } from "../Protocol.js";
import type * as Subset from "../Subset.js";

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/put", Schema.Struct({ id: Schema.String })),
    local: (args: { id: string }, writer) => writer.put("todos", RowId.make(args.id), args),
  },
]);

const mutation = (clientId: string, mutationId: number): Mutation => ({
  clientId,
  mutationId: MutationId.make(mutationId),
  mutator: "todo/put",
  args: { id: `${clientId}-${mutationId}` },
  createdAt: 0,
});

const setup = Effect.fn("setup")(function* (options: {
  readonly clearFails: Effect.Effect<boolean>;
}) {
  const store = yield* ClientStoreModule.makeMemory;
  const overlay = yield* EngineOverlay.make({
    store,
    mutators,
    checkReplayable: false,
    subscriptions: yield* Ref.make<ReadonlyArray<Subset.Subset>>([]),
    namedSubsets: Effect.succeed([]),
    sampleJournalDepth: Effect.void,
    settleOwnApplied: () => () => Effect.void,
    isCoveredBy: () => false,
  });
  const log = yield* Ref.make<ReadonlyArray<string>>([]);
  const note = (step: string) => Ref.update(log, (steps) => [...steps, step]);
  const reset = EngineReset.make({
    gate: yield* IdentityGate.make,
    turn: yield* Semaphore.make(1),
    holdInput: note("holdInput"),
    renewTransport: Effect.void,
    adoptBeside: () => Effect.void,
    transitionTo: (next) =>
      Effect.map(store.getIdentity, (held) => {
        const current = held ?? Identity.unstamped;
        return { current, transition: Identity.transitionOf(current, next) };
      }),
    countChange: () => Effect.void,
    store,
    overlay,
    clearConfirmedRows: Effect.flatMap(options.clearFails, (fails) =>
      fails ? Effect.fail(new StoreError({ message: "disk full" })) : note("clearRows")
    ),
    forgetSession: note("forgetSession"),
    check: () => Effect.void,
    adoptReplica: note("adoptReplica"),
    switchClient: (next) => note(`switchClient:${next}`),
    reseedStates: (pending) => note(`reseed:${pending.length}`),
    sampleJournalDepth: Effect.void,
    publishChange: (change: ViewChange) => note(`publish:${change._tag}`),
  });

  return { store, overlay, reset, log };
});

describe("Reset", () => {
  it.effect("an unchanged identity with nothing quarantined does nothing", () =>
    Effect.gen(function* () {
      const { store, reset, log } = yield* setup({ clearFails: Effect.succeed(false) });
      yield* store.setIdentity("ada");
      const outcome = yield* reset("ada");
      expect(outcome).toEqual({ transition: "Unchanged", quarantined: 0, released: 0 });
      expect(yield* Ref.get(log)).toEqual([]);
    })
  );

  it.effect("a reset quarantines the journal, forgets the session and stamps last", () =>
    Effect.gen(function* () {
      const { store, reset, log } = yield* setup({ clearFails: Effect.succeed(false) });
      yield* store.setIdentity("ada");
      yield* store.appendMutation(mutation("c-ada", 1));
      const outcome = yield* reset("bob");
      expect(outcome).toEqual({
        transition: "Reset",
        quarantinedUnder: "ada",
        quarantined: 1,
        released: 0,
      });
      expect(yield* store.getIdentity).toBe("bob");
      expect(yield* store.pendingMutations).toEqual([]);
      expect(yield* Ref.get(log)).toEqual([
        "holdInput",
        "clearRows",
        "forgetSession",
        "switchClient:bob",
        "reseed:0",
        "publish:Rebuild",
      ]);
    })
  );

  it.effect("an interrupted reset leaves the old stamp, so the next open re-runs it", () =>
    Effect.gen(function* () {
      const { store, reset, log } = yield* setup({ clearFails: Effect.succeed(true) });
      yield* store.setIdentity("ada");
      const error = yield* Effect.flip(reset("bob"));
      expect(error._tag).toBe("StoreError");
      expect(yield* store.getIdentity).toBe("ada");
      // The view is emptied, so nobody goes on reading the last user's rows.
      expect(yield* Ref.get(log)).toEqual(["holdInput", "reseed:0", "publish:Rebuild"]);
    })
  );

  it.effect("a failed reset hides the rows until one succeeds", () =>
    Effect.gen(function* () {
      const fails = yield* Ref.make(true);
      const { store, overlay, reset, log } = yield* setup({ clearFails: Ref.get(fails) });
      yield* store.setIdentity("ada");
      yield* store.putRow("todos", { id: RowId.make("t1"), value: { id: "t1" }, version: 1 });
      expect((yield* overlay.collectionRows("todos")).size).toBe(1);
      yield* Effect.flip(reset("bob"));
      expect((yield* overlay.collectionRows("todos")).size).toBe(0);
      yield* Ref.set(fails, false);
      yield* Ref.set(log, []);
      yield* reset("bob");
      expect(yield* store.getIdentity).toBe("bob");
      expect(yield* Ref.get(log)).toContain("clearRows");
    })
  );
});
