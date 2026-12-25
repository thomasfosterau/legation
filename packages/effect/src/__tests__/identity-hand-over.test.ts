/**
 * What a change of user takes with it, and what a reset that fails keeps out: writes, reads,
 * requests, buffered input and undo history.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  ClientStore,
  Identity,
  Mutation,
  StoreError,
  Transport,
  TransportError,
} from "../index.js";
import { ClientEngine, Paced, Subset, Undo } from "../internal.js";
import { ClientGroupId, type Mutation as Entry, RowId } from "../Protocol.js";
import { idOf } from "./shapes.js";

const ALICE: Identity.Fingerprint = "sha256:alice";
const BOB: Identity.Fingerprint = "sha256:bob";

const Draft = Schema.Struct({ id: Schema.String });
const mutators = Mutation.registry([
  {
    mutator: Mutation.make("draft/set", Draft),
    local: (args, writer) => writer.put("drafts", RowId.make(args.id), args),
  },
]);
const drafts = Subset.make({ collection: "drafts" });
const ids = (entries: ReadonlyArray<Entry>) => entries.map((entry) => idOf(entry.args));

/** An engine over a store stamped for `identity` whose reset can be made to fail. */
const harness = Effect.fn("harness")(function* (
  identity: Identity.Fingerprint = ALICE,
  options: Partial<ClientEngine.ClientEngineOptions> = {}
) {
  const memory = yield* ClientStore.makeMemory;
  yield* memory.setIdentity(identity);
  const broken = yield* Ref.make(false);
  const store: ClientStore.ClientStore = {
    ...memory,
    clearLocalRows: Effect.flatMap(Ref.get(broken), (failing) =>
      failing ? Effect.fail(new StoreError({ message: "disk full" })) : memory.clearLocalRows
    ),
  };
  const sent = yield* Ref.make(0);
  const engine = yield* ClientEngine.make({
    clientId: "c",
    clientGroupId: ClientGroupId.make("g"),
    mutators,
    ...options,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, {
      ...Transport.offline,
      pull: () =>
        Effect.as(
          Ref.update(sent, (n) => n + 1),
          { cookie: "cookie", patch: [], lastMutationIds: {} }
        ),
    })
  );
  return { store, engine, broken, sent };
});

describe("a reset that fails", () => {
  it.effect("shuts the engine to reads and writes until one succeeds", () =>
    Effect.gen(function* () {
      const { store, engine, broken } = yield* harness();
      yield* store.putRow("drafts", { id: RowId.make("hers"), version: 1, value: { id: "hers" } });
      expect(yield* engine.query(drafts)).toHaveLength(1);

      yield* Ref.set(broken, true);
      expect(Exit.isFailure(yield* Effect.exit(engine.reset(BOB)))).toBe(true);
      expect(yield* engine.query(drafts)).toEqual([]);
      const refused = yield* Effect.flip(engine.mutate("draft/set", { id: "his" }));
      expect(refused._tag).toBe("StoreError");
      expect(yield* store.pendingMutations).toEqual([]);

      yield* Ref.set(broken, false);
      yield* engine.reset(BOB);
      yield* engine.mutate("draft/set", { id: "his" });
      expect(ids(yield* store.pendingMutations)).toEqual(["his"]);
      expect((yield* engine.query(drafts)).map((row) => row.id)).toEqual(["his"]);
    })
  );

  it.effect("can be done again for the user the replica still belongs to, who syncs afresh", () =>
    Effect.gen(function* () {
      const { store, engine, broken } = yield* harness();
      yield* store.setCookie("cookie-alice");
      yield* engine.mutate("draft/set", { id: "hers" });
      yield* Ref.set(broken, true);
      yield* Effect.exit(engine.reset(BOB));
      expect((yield* engine.reset(ALICE)).transition).toBe("Unchanged");
      expect((yield* engine.query(drafts)).map((row) => row.id)).toEqual(["hers"]);
      // Her rows may be gone, so the cookie that says she has them is too.
      expect(yield* store.getCookie).toBeUndefined();
    })
  );
});

describe("keepAnonymous: false", () => {
  it.effect("a sign-in resets, and quarantines the signed-out writes", () =>
    Effect.gen(function* () {
      const { store, engine } = yield* harness(Identity.anonymous, { keepAnonymous: false });
      yield* engine.mutate("draft/set", { id: "a stranger's" });
      const outcome = yield* engine.reset(ALICE);
      expect(outcome).toMatchObject({ transition: "Reset", quarantined: 1 });
      expect(yield* store.pendingMutations).toEqual([]);
      expect(ids(yield* store.quarantinedMutations(Identity.anonymous))).toEqual(["a stranger's"]);
    })
  );
});

describe("guardRequests", () => {
  it.effect("stops requests while a check fails, for as long as its scope is open", () =>
    Effect.gen(function* () {
      const { engine, sent } = yield* harness();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* engine.guardRequests(Effect.fail(new TransportError({ message: "not hers" })));
          expect(Exit.isFailure(yield* Effect.exit(engine.pull))).toBe(true);
          expect(yield* Ref.get(sent)).toBe(0);
        })
      );
      yield* engine.pull;
      expect(yield* Ref.get(sent)).toBe(1);
    })
  );
});

describe("Paced across a reset", () => {
  it.effect("what was buffered for the last user is dropped, and hers are not compacted", () =>
    Effect.gen(function* () {
      const { store, engine } = yield* harness();
      const typed = yield* Paced.debounce(engine, "draft/set", "1 second");
      const every = yield* Paced.coalesce(engine, "draft/set");
      yield* every.call("other", { id: "hers" });
      yield* typed.call("field", { id: "hers, first" });
      yield* typed.call("field", { id: "hers, typed" });

      yield* engine.reset(BOB);
      yield* TestClock.adjust("1 second");
      expect(yield* store.pendingMutations).toEqual([]);

      // His mutation takes an id hers had: compacting by a remembered id would drop it.
      yield* typed.call("field", { id: "his" });
      yield* every.call("other", { id: "his too" });
      expect(ids(yield* store.pendingMutations)).toEqual(["his", "his too"]);
    }).pipe(Effect.scoped)
  );
});

const undoable = (id: string): Undo.UndoEntry => ({
  execute: { mutator: "draft/set", args: { id } },
  undo: { mutator: "draft/set", args: { id: `${id}, before` } },
});

describe("Undo across a reset", () => {
  it.effect("the last user's history is forgotten", () =>
    Effect.gen(function* () {
      const { store, engine } = yield* harness();
      const undo = yield* Undo.make(engine);
      yield* undo.run(undoable("hers"));
      expect(yield* undo.canUndo).toBe(true);
      yield* engine.reset(BOB);
      expect(yield* undo.canUndo).toBe(false);
      yield* undo.undo;
      expect(yield* store.pendingMutations).toEqual([]);
      yield* undo.run(undoable("his"));
      yield* undo.undo;
      expect(ids(yield* store.pendingMutations)).toEqual(["his", "his, before"]);
    })
  );
});
