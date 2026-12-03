/**
 * The Northwind world over durable storage: a write left pending at a reload
 * flushes after it, and a write made after the reload pushes, because the
 * backend replays its ledger from the same storage.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { KeyValueStore } from "effect/persistence";
import { Client, ClientStore } from "@thomasfosterau/legation";
import { allCategories } from "../src/lib/domain";
import { type World, createWorld } from "../src/lib/sync";
import { fakeLocks } from "./support/locks";

/** Poll `check` until it holds, or die after about five seconds. */
const eventually = (label: string, check: () => Promise<boolean>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (yield* Effect.promise(check)) return;
      yield* Effect.sleep("20 millis");
    }
    return yield* Effect.die(new Error(`timed out waiting for ${label}`));
  });

const categoryIds = (world: World) => () =>
  world.runtime.runPromise(
    Effect.flatMap(Client.Client, (client) => client.query(allCategories)).pipe(
      Effect.map((rows) => rows.map((row): string => row.id))
    )
  );

const createCategory = (world: World, id: string) =>
  Effect.promise(() =>
    world.runtime.runPromise(
      Effect.flatMap(Client.Client, (client) =>
        client.mutate("category/create", { id, name: id, description: id })
      )
    )
  );

describe("Northwind world over durable storage", () => {
  it.live("a reload resumes the journal, and new writes push", () =>
    Effect.gen(function* () {
      const kv = yield* Layer.build(KeyValueStore.layerMemory);
      const storage = Layer.succeedContext(kv);
      const locks = fakeLocks();
      // The client store the world keeps, read between worlds as the next boot would.
      const pending = ClientStore.makeKeyValue({ prefix: "northwind/client/" }).pipe(
        Effect.flatMap((store) => store.pendingMutations),
        Effect.provide(storage)
      );

      const first = yield* Effect.promise(() => createWorld({ storage, locks }));
      yield* Effect.promise(() => first.setOnline(false));
      yield* createCategory(first, "pending-at-reload");
      yield* Effect.promise(() => first.runtime.dispose());
      expect((yield* pending).length).toBe(1);

      const second = yield* Effect.promise(() => createWorld({ storage, locks }));
      yield* createCategory(second, "after-reload");
      yield* eventually("both categories to sync", () =>
        categoryIds(second)().then(
          (ids) => ids.includes("pending-at-reload") && ids.includes("after-reload")
        )
      );
      yield* eventually("the journal to drain", () =>
        Effect.runPromise(pending).then((journal) => journal.length === 0)
      );
      yield* Effect.promise(() => second.runtime.dispose());
    })
  );
});
