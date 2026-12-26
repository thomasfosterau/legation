/**
 * The RealWorld world over durable storage: a write left pending at a reload
 * flushes after it, and a write made after the reload pushes, because the
 * backend replays its ledger from the same storage.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { KeyValueStore } from "effect/persistence";
import { Client, ClientStore } from "@thomasfosterau/legation";
import { type Article, type User, allArticles, allUsers } from "../src/lib/domain";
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

const usernames = (world: World) => () =>
  world.runtime.runPromise(
    Effect.flatMap(Client.Client, (client) => client.query(allUsers)).pipe(
      Effect.map((rows) => rows.map((row): string => (row.value as User).username))
    )
  );

/** Register `username`, acting as them so the backend accepts it. */
const register = (world: World, username: string) =>
  Effect.promise(() => {
    world.setIdentity(username);
    return world.runtime.runPromise(
      Effect.flatMap(Client.Client, (client) =>
        client.mutate("user/register", { username, email: `${username}@conduit.dev`, password: "demo" })
      )
    );
  });

describe("RealWorld world over durable storage", () => {
  it.live("a reload resumes the journal, and new writes push", () =>
    Effect.gen(function* () {
      const kv = yield* Layer.build(KeyValueStore.layerMemory);
      const storage = Layer.succeedContext(kv);
      const locks = fakeLocks();
      // The client store the world keeps, read between worlds as the next boot would.
      const pending = ClientStore.makeKeyValue({ prefix: "realworld/client/" }).pipe(
        Effect.flatMap((store) => store.pendingMutations),
        Effect.provide(storage)
      );

      const first = yield* Effect.promise(() => createWorld({ storage, locks }));
      yield* Effect.promise(() => first.setOnline(false));
      yield* register(first, "pending");
      yield* Effect.promise(() => first.runtime.dispose());
      expect((yield* pending).length).toBe(1);

      const second = yield* Effect.promise(() => createWorld({ storage, locks }));
      yield* register(second, "after");
      yield* eventually("both users to sync", () =>
        usernames(second)().then((names) => names.includes("pending") && names.includes("after"))
      );
      yield* eventually("the journal to drain", () =>
        Effect.runPromise(pending).then((journal) => journal.length === 0)
      );
      yield* Effect.promise(() => second.runtime.dispose());
    })
  );

  it.live("only its author changes an article, whatever the write claims", () =>
    Effect.gen(function* () {
      const storage = Layer.succeedContext(yield* Layer.build(KeyValueStore.layerMemory));
      const world = yield* Effect.promise(() => createWorld({ storage, locks: fakeLocks() }));
      const run = <A, E>(use: (client: Client.Client) => Effect.Effect<A, E>) =>
        Effect.promise(() => world.runtime.runPromise(Effect.flatMap(Client.Client, use)));
      const article = (slug: string) =>
        run((client) =>
          Effect.map(client.query(allArticles), (rows) =>
            rows.map((row) => row.value as Article).find((row) => row.slug === slug)
          )
        );
      const slug = "welcome-to-conduit"; // seeded, by emma
      yield* eventually("the seed", () =>
        Effect.runPromise(article(slug)).then((row) => row !== undefined)
      );
      const { createdAt } = (yield* article(slug))!;
      const draft = { slug, title: "Taken", description: "", body: "", tagList: [], updatedAt: 1 };
      const byLiang = { ...draft, authorId: "liang", createdAt: 1 };

      yield* Effect.promise(() => Promise.resolve(world.setIdentity("liang")));
      yield* run((client) => client.mutate("article/update", byLiang));
      yield* run((client) => client.mutate("article/create", byLiang));
      // A write behind the refused ones still lands, so they did not block the queue.
      yield* run((client) => client.mutate("article/create", { ...byLiang, slug: "liang-writes" }));
      yield* eventually("the refused writes to drop", () =>
        Effect.runPromise(Effect.all([article(slug), article("liang-writes")])).then(
          ([welcome, own]) => welcome?.title === "Welcome to Conduit" && own !== undefined
        )
      );
      expect((yield* article(slug))?.authorId).toBe("emma");

      yield* Effect.promise(() => Promise.resolve(world.setIdentity("emma")));
      yield* run((client) =>
        client.mutate("article/update", { ...byLiang, authorId: "emma", title: "Edited" })
      );
      yield* eventually("the author's edit to sync", () =>
        Effect.runPromise(article(slug)).then(
          (row) => row?.title === "Edited" && row.createdAt === createdAt
        )
      );
      yield* Effect.promise(() => world.runtime.dispose());
    })
  );
});
