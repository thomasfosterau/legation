/**
 * Unit tests for the extracted identity boundary (`internal/engine/Reset.ts`),
 * over a real overlay and an in-memory store.
 */
import * as IdentityGate from "../internal/IdentityGate.js";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { ViewChange } from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { StoreError } from "../Errors.js";
import * as EngineOverlay from "../internal/engine/Overlay.js";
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

const setup = Effect.fn("setup")(function* (options: { readonly clearFails: boolean }) {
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
    renewTransport: Effect.void,
    adoptBeside: () => Effect.void,
    store,
    overlay,
    clearConfirmedRows: options.clearFails
      ? Effect.fail(new StoreError({ message: "disk full" }))
      : note("clearRows"),
    forgetSession: note("forgetSession"),
    switchClient: (next) => note(`switchClient:${next}`),
    reseedStates: (pending) => note(`reseed:${pending.length}`),
    sampleJournalDepth: Effect.void,
    publishChange: (change: ViewChange) => note(`publish:${change._tag}`),
  });
  return { store, reset, log };
});

describe("Reset", () => {
  it.effect("an unchanged identity with nothing quarantined does nothing", () =>
    Effect.gen(function* () {
      const { store, reset, log } = yield* setup({ clearFails: false });
      yield* store.setIdentity("ada");
      const outcome = yield* reset("ada");
      expect(outcome).toEqual({ transition: "Unchanged", quarantined: 0, released: 0 });
      expect(yield* Ref.get(log)).toEqual([]);
    })
  );

  it.effect("a reset quarantines the journal, forgets the session and stamps last", () =>
    Effect.gen(function* () {
      const { store, reset, log } = yield* setup({ clearFails: false });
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
      const { store, reset, log } = yield* setup({ clearFails: true });
      yield* store.setIdentity("ada");
      const error = yield* Effect.flip(reset("bob"));
      expect(error._tag).toBe("StoreError");
      expect(yield* store.getIdentity).toBe("ada");
      expect(yield* Ref.get(log)).toEqual([]);
    })
  );
});
