/**
 * What moves when an account gets a replica of its own: the mutations and local rows another
 * replica had set aside for it, once, whatever was held there already.
 */
import { expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { KeyValueStore } from "effect/persistence";
import { ClientStore } from "../index.js";
import * as Quarantine from "../internal/Quarantine.js";
import { RowId } from "../Protocol.js";

const ALICE = "alice";

/** A replica under `prefix` that has set aside for ALICE one mutation and the `drafts` given. */
const holding = Effect.fnUntraced(function* (
  prefix: string,
  drafts: Readonly<Record<string, string>>
) {
  const store = yield* ClientStore.makeKeyValue({ prefix, identity: ALICE });
  yield* store.appendNext({ clientId: prefix, mutator: "m", args: {}, createdAt: 0 });
  yield* store.applyLocalOps(
    Object.entries(drafts).map(([id, text]) => ({
      _tag: "Put",
      collection: "drafts",
      id: RowId.make(id),
      version: 1,
      value: text,
    }))
  );
  yield* ClientStore.makeKeyValue({ prefix, identity: "bob" });
});

/** ALICE's replica under `prefix`, opened for her: her drafts, and how much she has unsent. */
const opened = Effect.fnUntraced(function* (prefix: string) {
  const store = yield* ClientStore.makeKeyValue({ prefix, identity: ALICE });
  const drafts = yield* store.listLocalRows("drafts");

  return {
    drafts: Object.fromEntries(drafts.map(({ id, value }) => [id, value])),
    pending: (yield* store.pendingMutations).map(({ clientId }) => clientId),
  };
});

const move = (rows: boolean) =>
  Quarantine.move({
    from: { prefix: "old/", identity: ALICE },
    to: { prefix: "new/", identity: ALICE },
    rows,
  });

layer(KeyValueStore.layerMemory)("moving what is set aside", (it) => {
  it.effect("takes the mutations and local rows, but for a row already held there", () =>
    Effect.gen(function* () {
      yield* holding("old/", { moves: "old", both: "old" });
      yield* holding("new/", { both: "new" });
      yield* move(true);
      expect(yield* opened("new/")).toEqual({
        drafts: { moves: "old", both: "new" },
        pending: ["new/", "old/"],
      });
      // The row that could not go is still held where it was, not deleted.
      expect(yield* opened("old/")).toEqual({ drafts: { both: "old" }, pending: [] });
    })
  );
});

layer(KeyValueStore.layerMemory)("moving the mutations alone", (it) => {
  it.effect("leaves the local rows", () =>
    Effect.gen(function* () {
      yield* holding("old/", { stays: "old" });
      yield* move(false);
      expect(yield* opened("old/")).toEqual({ drafts: { stays: "old" }, pending: [] });
      expect(yield* opened("new/")).toEqual({ drafts: {}, pending: ["old/"] });
    })
  );
});
