/**
 * Unit tests for the extracted form-submission subsystem
 * (`internal/engine/Forms.ts`), over a real overlay and an in-memory store.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ClientStoreModule from "../ClientStore.js";
import type { ViewChange } from "../ClientEngine.js";
import { StoreError } from "../Errors.js";
import * as EngineForms from "../internal/engine/Forms.js";
import * as EngineOverlay from "../internal/engine/Overlay.js";
import * as Mutator from "../Mutator.js";
import { MutationId, RowId } from "../Protocol.js";
import type * as Subset from "../Subset.js";

const PutArgs = Schema.Struct({ id: Schema.String, value: Schema.Finite });

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/put", PutArgs),
    local: (args: typeof PutArgs.Type, writer) =>
      writer.put("todos", RowId.make(args.id), args.value),
  },
]);

const form = { clientId: "form-1", mutationId: MutationId.make(1) };
const args = { encoded: { id: "a", value: 1 }, decoded: { id: "a", value: 1 } };

const setup = Effect.fn("setup")(function* (options: { readonly parkFails: boolean }) {
  const memory = yield* ClientStoreModule.makeMemory;
  const store = options.parkFails
    ? { ...memory, parkUnpulled: () => Effect.fail(new StoreError({ message: "disk full" })) }
    : memory;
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
  const reserved = yield* Ref.make(0);
  const changes = yield* Ref.make<ReadonlyArray<ViewChange["_tag"]>>([]);
  const pulls = yield* Ref.make(0);

  const forms = EngineForms.make({
    store,
    overlay,
    reserveChunk: (count) =>
      Ref.update(reserved, (result) => result + count).pipe(Effect.as(count)),
    releaseChunk: (count) => Ref.update(reserved, (result) => result - count),
    publishChange: (change) => Ref.update(changes, (all) => [...all, change._tag]),
    signalPull: Ref.update(pulls, (count) => count + 1),
  });
  return { overlay, forms, reserved, changes, pulls };
});

describe("Forms", () => {
  it.effect("an acknowledged submission parks once in the tail and gives its place back", () =>
    Effect.gen(function* () {
      const { overlay, forms, reserved, changes, pulls } = yield* setup({ parkFails: false });
      const submission = yield* forms.begin(form, "todo/put", args);
      expect(yield* Ref.get(overlay.state.formsInFlight)).toHaveLength(1);
      expect(yield* Ref.get(reserved)).toBe(1);

      yield* submission.settle({ phase: "acknowledged" });
      yield* submission.settle({ phase: "acknowledged" });
      expect(yield* Ref.get(overlay.state.formsInFlight)).toEqual([]);
      expect((yield* Ref.get(overlay.state.unpulled)).map((match) => match.clientId)).toEqual([
        "form-1",
      ]);
      expect(yield* Ref.get(reserved)).toBe(0);
      expect((yield* Ref.get(changes)).at(-1)).toBe("Rebuild");
      expect(yield* Ref.get(pulls)).toBe(1);
    })
  );

  it.effect("a rejected or abandoned submission is dropped without parking", () =>
    Effect.gen(function* () {
      const { overlay, forms, reserved, pulls } = yield* setup({ parkFails: false });
      const rejected = yield* forms.begin(form, "todo/put", args);
      yield* rejected.settle({ phase: "rejected", reason: "no" });
      const abandoned = yield* forms.begin(
        { clientId: "form-2", mutationId: MutationId.make(1) },
        "todo/put",
        args
      );
      yield* abandoned.abandon;
      expect(yield* Ref.get(overlay.state.formsInFlight)).toEqual([]);
      expect(yield* Ref.get(overlay.state.unpulled)).toEqual([]);
      expect(yield* Ref.get(reserved)).toBe(0);
      expect(yield* Ref.get(pulls)).toBe(2);
    })
  );

  it.effect("a failed park still ends the entry, invalidates the view and pulls", () =>
    Effect.gen(function* () {
      const { overlay, forms, reserved, pulls } = yield* setup({ parkFails: true });
      const submission = yield* forms.begin(form, "todo/put", args);
      const error = yield* Effect.flip(submission.settle({ phase: "acknowledged" }));
      expect(error._tag).toBe("StoreError");
      expect(yield* Ref.get(overlay.state.formsInFlight)).toEqual([]);
      expect(yield* Ref.get(overlay.state.cache)).toEqual(Option.none());
      expect(yield* Ref.get(reserved)).toBe(0);
      expect(yield* Ref.get(pulls)).toBe(1);
    })
  );

  it.effect("a submission a reset took out is not parked for the next user", () =>
    Effect.gen(function* () {
      const { overlay, forms, reserved } = yield* setup({ parkFails: false });
      const submission = yield* forms.begin(form, "todo/put", args);
      yield* Ref.set(overlay.state.formsInFlight, []);
      yield* submission.settle({ phase: "acknowledged" });
      expect(yield* Ref.get(overlay.state.unpulled)).toEqual([]);
      expect(yield* Ref.get(reserved)).toBe(0);
    })
  );
});
