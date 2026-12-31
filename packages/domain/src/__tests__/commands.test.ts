/**
 * Integration: a command issued on a client that has not synced is decided
 * against its replica at once, then executed on the server when pushed; a
 * command the server rejects is dropped from the client's view on its next
 * pull, which shows the server's rows.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Subset } from "@thomasfosterau/legation/internal";
import { DraftNote, Join, Publish, Rename, Retitle } from "./fixtures.js";
import { makeWorld, people, works } from "./harness.js";

const issued = (mutation: { readonly name: string; readonly args: unknown }) =>
  [mutation.name, mutation.args] as const;

const valueOf = Effect.fnUntraced(function* (
  client: Effect.Success<ReturnType<Effect.Success<ReturnType<typeof makeWorld>>["client"]>>,
  collection: string,
  id: string
) {
  const rows = yield* client.query(Subset.make({ collection }));

  return rows.find((row) => row.id === id)?.value;
});

const draft = new DraftNote({
  title: "Engines",
  words: 900,
  author: "p-1",
  about: Option.some("c-1"),
});

describe("a command as a named mutation", () => {
  it.effect("is decided offline at once, then replayed on the server", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const client = yield* world.client("offline");
      yield* client.mutate(...issued(works.issue("n-1", draft)));
      yield* client.mutate(...issued(works.issue("n-1", new Retitle({ title: "Engines II" }))));

      // Decided against the replica: the note's rows in Work and Note, before any push.
      expect(yield* valueOf(client, "Note", "n-1")).toMatchObject({
        type: "Note",
        title: "Engines II",
        status: "draft",
        about: "c-1",
      });
      expect(yield* valueOf(client, "Work", "n-1")).toEqual({
        id: "n-1",
        type: "Note",
        title: "Engines II",
        status: "draft",
        words: 900,
        author: "p-1",
      });

      yield* client.push;
      const other = yield* world.client("other");
      yield* other.subscribe(Subset.make({ collection: "Note" }));
      yield* other.pull;
      expect(yield* valueOf(other, "Note", "n-1")).toMatchObject({
        title: "Engines II",
        status: "draft",
      });
    }).pipe(Effect.scoped)
  );

  it.effect("rebases the client when the server rejects it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const editor = yield* world.client("editor");
      const publisher = yield* world.client("publisher");
      yield* Effect.forEach(
        [editor, publisher],
        (client) => client.subscribe(Subset.make({ collection: "Note" })),
        { concurrency: 1, discard: true }
      );
      yield* publisher.mutate(...issued(works.issue("n-1", draft)));
      yield* publisher.push;
      yield* editor.pull;

      // The publisher publishes; the editor, not yet aware, retitles.
      yield* publisher.mutate(...issued(works.issue("n-1", new Publish())));
      yield* publisher.push;
      yield* editor.mutate(...issued(works.issue("n-1", new Retitle({ title: "Mine" }))));
      expect(yield* valueOf(editor, "Note", "n-1")).toMatchObject({ title: "Mine" });

      // The server refuses the retitle of a published note.
      yield* editor.push;
      yield* editor.pull;
      expect(yield* valueOf(editor, "Note", "n-1")).toMatchObject({
        title: "Engines",
        status: "published",
      });
    }).pipe(Effect.scoped)
  );

  it.effect("never carries a sensitive field to a client", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const client = yield* world.client("people");
      yield* client.subscribe(Subset.make({ collection: "Person" }));
      yield* client.mutate(
        ...issued(people.issue("p-1", new Join({ name: "Ada", email: "ada@example.com" })))
      );
      expect(yield* valueOf(client, "Person", "p-1")).toEqual({
        id: "p-1",
        type: "Person",
        name: "Ada",
      });

      // Not decided offline, since its replica lacks the sensitive field.
      yield* client.mutate(...issued(people.issue("p-1", new Rename({ name: "Ada L." }))));
      expect(yield* valueOf(client, "Person", "p-1")).toMatchObject({ name: "Ada" });

      yield* client.push;
      yield* client.pull;
      expect(yield* valueOf(client, "Person", "p-1")).toEqual({
        id: "p-1",
        type: "Person",
        name: "Ada L.",
      });
    }).pipe(Effect.scoped)
  );
});
