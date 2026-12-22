/**
 * Local rows in the ClientStore (ADR-0038), on the memory and key-value
 * stores alike: kept apart from the synced rows, left by the resets that
 * discard server state, dropped by `clearLocalRows`, and, in the key-value
 * store, under their own `local/` keys and kept across a reopen.
 */
import { describe, expect, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { KeyValueStore } from "effect/persistence";
import * as ClientStore from "../ClientStore.js";
import { RowId } from "../Protocol.js";

const d1 = RowId.make("d1");
const d2 = RowId.make("d2");
const draft = (id: RowId, body: string): ClientStore.LocalOp => ({
  _tag: "Put",
  collection: "drafts",
  id,
  version: 0,
  value: { body },
});

const stores = [
  ["memory", ClientStore.makeMemory],
  ["key-value", ClientStore.makeKeyValue()],
] as const;

describe("ClientStore local rows", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    Arr.forEach(stores, ([name, make]) => {
      scoped.effect(`${name}: writes local rows apart from the synced ones`, () =>
        Effect.gen(function* () {
          const store = yield* make;
          yield* store.applyLocalOps([draft(d1, "one"), draft(d2, "two")]);
          yield* store.applyLocalOps([{ _tag: "Del", collection: "drafts", id: d2 }]);
          expect(Option.map(yield* store.getLocalRow("drafts", d1), (row) => row.value)).toEqual(
            Option.some({ body: "one" })
          );
          expect(Option.isNone(yield* store.getLocalRow("drafts", d2))).toBe(true);
          expect(Arr.map(yield* store.listLocalRows("drafts"), (row) => row.id)).toEqual([d1]);
          expect(yield* store.listLocalCollections).toEqual(["drafts"]);
          // The synced side doesn't see them.
          expect(yield* store.getRow("drafts", d1)).toBeUndefined();
          expect(yield* store.listCollections).toEqual([]);
        })
      );

      scoped.effect(`${name}: keeps local rows through a server reset, not an identity one`, () =>
        Effect.gen(function* () {
          const store = yield* make;
          yield* store.putRow("posts", { id: RowId.make("p1"), version: 1, value: {} });
          yield* store.applyLocalOps([draft(d1, "kept")]);
          yield* store.applyRowOps([{ _tag: "Clear" }]);
          yield* store.clearRows;
          expect(yield* store.listLocalRows("drafts")).toHaveLength(1);

          yield* store.putRow("posts", { id: RowId.make("p2"), version: 1, value: {} });
          yield* store.clearLocalRows;
          expect(yield* store.listLocalRows("drafts")).toEqual([]);
          expect(yield* store.listLocalCollections).toEqual([]);
          expect(yield* store.listRows("posts")).toHaveLength(1);
        })
      );
    });

    scoped.effect("key-value: keeps local rows under their own keys, across a reopen", () =>
      Effect.gen(function* () {
        const first = yield* ClientStore.makeKeyValue();
        yield* first.applyLocalOps([draft(d1, "persisted")]);
        const kv = yield* KeyValueStore.KeyValueStore;
        expect(yield* kv.has("legation/local/drafts/d1")).toBe(true);
        expect(yield* kv.has("legation/row/drafts/d1")).toBe(false);

        const reopened = yield* ClientStore.makeKeyValue();
        expect(Option.map(yield* reopened.getLocalRow("drafts", d1), (row) => row.value)).toEqual(
          Option.some({ body: "persisted" })
        );
        expect(yield* reopened.listLocalCollections).toEqual(["drafts"]);
      })
    );
  });
});
