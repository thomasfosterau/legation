/**
 * The todo world over durable storage: a reload (a new world over the same
 * storage) resumes the journal against a backend that remembers its ledger,
 * and a second tab waits for the first to release the storage.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { KeyValueStore } from "effect/persistence";
import { Client } from "@thomasfosterau/legation";
import { allTodos } from "../src/lib/domain";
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

const ids = (world: World) =>
  world.runtime.runPromise(
    Effect.flatMap(Client.Client, (client) => client.query(allTodos)).pipe(
      Effect.map((rows) => rows.map((row): string => row.id))
    )
  );

const mutate = (world: World, id: string) =>
  Effect.promise(() =>
    world.runtime.runPromise(
      Effect.flatMap(Client.Client, (client) =>
        client.mutate("todo/set", { id, title: id, done: false, createdAt: Date.now() })
      )
    )
  );

const drained = (world: World) => () => world.demo.pending().then((pending) => pending.length === 0);

/** One storage shared by every world in a test, as `localStorage` is across reloads. */
const sharedStorage = Effect.map(
  Layer.build(KeyValueStore.layerMemory),
  (context) => Layer.succeedContext(context)
);

describe("todo world over durable storage", () => {
  it.live("a reload resumes the journal, and new writes push", () =>
    Effect.gen(function* () {
      const storage = yield* sharedStorage;
      const locks = fakeLocks();

      const first = yield* Effect.promise(() => createWorld({ storage, locks }));
      yield* mutate(first, "before-reload");
      yield* eventually("the first push", drained(first));
      yield* Effect.promise(() => first.demo.simulateRemote());
      // Offline, a write stays in the journal across the reload.
      yield* Effect.promise(() => first.demo.setOnline(false));
      yield* mutate(first, "pending-at-reload");
      expect((yield* Effect.promise(() => first.demo.pending())).length).toBe(1);
      yield* Effect.promise(() => first.runtime.dispose());

      const second = yield* Effect.promise(() => createWorld({ storage, locks }));
      yield* eventually("the pending write to flush", drained(second));
      yield* mutate(second, "after-reload");
      yield* eventually("the new write to push", drained(second));
      // The remote agent's ids continue from the restored ledger.
      yield* Effect.promise(() => second.demo.simulateRemote());
      yield* eventually("every row to sync", () =>
        ids(second).then((rows) =>
          ["before-reload", "pending-at-reload", "after-reload", "remote-1", "remote-2", "seed-welcome"].every(
            (id) => rows.includes(id)
          )
        )
      );
      yield* Effect.promise(() => second.runtime.dispose());
    })
  );

  it.live("a second tab waits until the first releases the storage", () =>
    Effect.gen(function* () {
      const storage = yield* sharedStorage;
      const locks = fakeLocks();

      const first = yield* Effect.promise(() => createWorld({ storage, locks }));
      let secondReady = false;
      const second = createWorld({ storage, locks }).then((world) => {
        secondReady = true;
        return world;
      });
      yield* mutate(first, "first-tab");
      yield* eventually("the first tab's push", drained(first));
      yield* Effect.sleep("100 millis");
      expect(secondReady).toBe(false);

      yield* Effect.promise(() => first.runtime.dispose());
      const next = yield* Effect.promise(() => second);
      yield* eventually("the first tab's row", () =>
        ids(next).then((rows) => rows.includes("first-tab"))
      );
      yield* mutate(next, "second-tab");
      yield* eventually("the second tab's push", drained(next));
      yield* Effect.promise(() => next.runtime.dispose());
    })
  );
});
