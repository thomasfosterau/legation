/**
 * Integration: each named read, synced from the server to a client, holds
 * exactly the rows `Read.evaluate` returns for the same instances; and the
 * filter translation agrees with `Query`'s two-valued semantics row by row.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as P from "effect/Predicate";
import * as Result from "effect/Result";
import { Predicate } from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import { Read, Type } from "@thomasfosterau/effect-domain";
import * as Query from "@thomasfosterau/effect-ext/Query";
import { Reads } from "@thomasfosterau/legation-domain";
import {
  AuthorsOf,
  collections,
  DraftNote,
  Join,
  LongNotes,
  Note,
  NotesAbout,
  ontology,
  Person,
  Publish,
  PublishedWorks,
  Work,
} from "./fixtures.js";
import { makeWorld, people, works } from "./harness.js";

const notes = [
  { id: "n-1", title: "Engines", words: 900, author: "p-1", about: Option.some("c-1") },
  { id: "n-2", title: "Looms", words: 120, author: "p-2", about: Option.none() },
  { id: "n-3", title: "Tables", words: 500, author: "p-1", about: Option.some("c-2") },
];
const published = ["n-1", "n-3"];

/** The instances the commands below leave on the server, as a read sees them. */
const instances: ReadonlyArray<Read.Stored> = [
  { id: "p-1", instance: Type.of(Person, { name: "Ada", email: "ada@example.com" }) },
  { id: "p-2", instance: Type.of(Person, { name: "Bo", email: "bo@example.com" }) },
  ...Arr.map(notes, ({ id, ...fields }) => ({
    id,
    instance: Type.of(Note, {
      ...fields,
      status: Arr.contains(published, id) ? ("published" as const) : ("draft" as const),
    }),
  })),
];

const ids = (rows: ReadonlyArray<unknown>) =>
  Arr.sort(
    Arr.map(rows, (row) => (P.hasProperty(row, "id") ? String(row.id) : "")),
    Order.String
  );

/** One read to sync, and whether the client can answer it from one row at a time. */
interface Case {
  readonly read: Read.Any;
  readonly params: Read.AnyParams;
  /** `false` for a read with an `Exists`, which the client answers from what synced. */
  readonly answersLocally: boolean;
}

const cases: ReadonlyArray<Case> = [
  { read: PublishedWorks, params: {}, answersLocally: true },
  { read: LongNotes, params: { atLeast: 500 }, answersLocally: true },
  { read: NotesAbout, params: { concept: "c-1" }, answersLocally: true },
  { read: AuthorsOf, params: { status: "published" }, answersLocally: false },
  { read: AuthorsOf, params: { status: "draft" }, answersLocally: false },
];

describe("a named read synced to a client", () => {
  it.effect("holds exactly the rows the read returns", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const writer = yield* world.client("writer");
      yield* Effect.forEach(
        [
          people.issue("p-1", new Join({ name: "Ada", email: "ada@example.com" })),
          people.issue("p-2", new Join({ name: "Bo", email: "bo@example.com" })),
          ...Arr.map(notes, ({ id, ...note }) => works.issue(id, new DraftNote(note))),
          ...Arr.map(published, (id) => works.issue(id, new Publish())),
        ],
        (mutation) => writer.mutate(mutation.name, mutation.args),
        { concurrency: 1, discard: true }
      );
      yield* writer.push;

      const outcomes = yield* Effect.forEach(
        cases,
        Effect.fnUntraced(function* ({ answersLocally, params, read }, index) {
          // A client of its own per read, so its replica holds only what the read synced.
          const reader = yield* world.client(`reader-${index}`);
          yield* reader.subscribeQuery(read.name, params);
          yield* reader.pull;
          const synced = yield* reader.query(Subset.make({ collection: read.type.name }));
          const answered = answersLocally
            ? ids(yield* reader.queryNamed(read.name, params))
            : ids(synced);
          return { read: read.name, params, synced: ids(synced), answered };
        }),
        { concurrency: 1 }
      );
      expect(outcomes).toEqual(
        Arr.map(cases, ({ params, read }) => {
          const expected = ids(Read.evaluate(read, instances, params, Query.make()));
          return { read: read.name, params, synced: expected, answered: expected };
        })
      );
    }).pipe(Effect.scoped)
  );
});

const note = Query.fields<{
  readonly title: string;
  readonly words: number;
  readonly about: Option.Option<string>;
}>();

/** A read of every note, for `Read.evaluate` to filter. */
const AllNotes = Read.make("AllNotes", { ontology, type: Note });

describe("the filter translation", () => {
  const filters = [
    note.eq("about", "c-1"),
    note.ne("about", "c-1"),
    Query.not(note.eq("about", "c-1")),
    note.isNone("about"),
    Query.not(note.isSome("about")),
    note.oneOf("words", [120, 500]),
    Query.or(note.lt("words", 200), note.eq("title", "Tables")),
    Query.or(),
    Query.and(),
  ] as const;

  it.effect("admits exactly the rows Query admits, an absent value included", () =>
    Effect.gen(function* () {
      const rows = Arr.filter(
        Arr.flatten(
          yield* Effect.forEach(instances, ({ id, instance }) => collections.rowsOf(id, instance), {
            concurrency: 1,
          })
        ),
        (row) => row.collection === "Note"
      );
      const translated = yield* Effect.forEach(
        filters,
        (filter) =>
          Effect.map(
            Effect.fromResult(Reads.predicateResult(collections, "test", Note, filter)),
            (predicate) => ids(Arr.filter(rows, (row) => Predicate.test(predicate, row.value)))
          ),
        { concurrency: 1 }
      );
      expect(translated).toEqual(
        Arr.map(filters, (filter) =>
          ids(Read.evaluate(AllNotes, instances, {}, Query.where(Query.make(), filter)))
        )
      );
    })
  );

  it("refuses what has no exact predicate", () => {
    const refused: ReadonlyArray<readonly [Type.Any, Query.Expr]> = [
      [Note, note.contains("title", "En")],
      [Note, Query.fields<{ readonly shipTo: { readonly city: string } }>().eq("shipTo.city", "x")],
      [Person, Query.fields<{ readonly email: string }>().eq("email", "x")],
      [Work, Query.exists("nowhere", Query.all)],
    ];
    expect(
      Arr.map(refused, ([type, filter]) =>
        Result.isFailure(Reads.predicateResult(collections, "test", type, filter))
      )
    ).toEqual(Arr.map(refused, () => true));
  });
});
