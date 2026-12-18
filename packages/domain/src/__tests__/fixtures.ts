/**
 * A small publishing domain over every feature the adapter translates: a
 * subtype with fields of its own, an `Option` field, a to-one relationship
 * and its inverse, and a sensitive field.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  Aggregate,
  Decision,
  FieldRole,
  Ontology,
  Read,
  Relationship,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Testing from "@thomasfosterau/effect-domain/Testing";
import * as Query from "@thomasfosterau/effect-ext/Query";
import { Collections } from "@thomasfosterau/legation-domain";

export const Person = Type.make("Person", {
  fields: { name: Schema.String, email: FieldRole.sensitive(Schema.String) },
});
export const Work = Type.make("Work", {
  fields: {
    title: Schema.String,
    status: Schema.Literals(["draft", "published"]),
    words: Schema.Finite,
    author: Relationship.one("Person", { inverse: "works" }),
  },
});
export const Note = Type.make("Note", {
  supertypes: [Work],
  fields: { about: Schema.Option(Schema.String) },
});

export const ontology = Ontology.make([Person, Work, Note]);
export const collections = Collections.make(ontology);
const partition = Aggregate.partition(ontology, { roots: [Person, Work] });

export class Drafted extends Schema.TaggedClass<Drafted, { readonly brand: unique symbol }>()(
  "Drafted",
  {
    title: Schema.String,
  }
) {}
export class Published extends Schema.TaggedClass<Published, { readonly brand: unique symbol }>()(
  "Published",
  {}
) {}

export class DraftNote extends Schema.TaggedClass<DraftNote, { readonly brand: unique symbol }>()(
  "DraftNote",
  {
    title: Schema.String,
    words: Schema.Finite,
    author: Schema.String,
    about: Schema.Option(Schema.String),
  }
) {}
export class Retitle extends Schema.TaggedClass<Retitle, { readonly brand: unique symbol }>()(
  "Retitle",
  {
    title: Schema.String,
  }
) {}
export class Publish extends Schema.TaggedClass<Publish, { readonly brand: unique symbol }>()(
  "Publish",
  {}
) {}

export class Locked extends Schema.TaggedError<Locked, { readonly brand: unique symbol }>()(
  "Locked",
  { title: Schema.String }
) {}

export const Works = Aggregate.forRoot(Work, {
  partition,
  id: Schema.String,
  events: [Drafted, Published],
})
  .creates(DraftNote, ({ about, author, title, words }) =>
    Effect.succeed(
      Decision.accept(Type.of(Note, { title, words, author, about, status: "draft" }), [
        new Drafted({ title }),
      ])
    )
  )
  .handles(Retitle, (work, { title }) =>
    work.fields.status === "published"
      ? Effect.fail(new Locked({ title: work.fields.title }))
      : Effect.succeed(Decision.accept(Type.patch(work, { title }), []))
  )
  .handles(Publish, (work) =>
    work.fields.status === "published"
      ? Effect.succeed(Decision.unchanged)
      : Effect.succeed(
          Decision.accept(Type.patch(work, { status: "published" as const }), [new Published()])
        )
  );

export class Join extends Schema.TaggedClass<Join, { readonly brand: unique symbol }>()("Join", {
  name: Schema.String,
  email: Schema.String,
}) {}
export class Rename extends Schema.TaggedClass<Rename, { readonly brand: unique symbol }>()(
  "Rename",
  { name: Schema.String }
) {}

export const People = Aggregate.forRoot(Person, { partition, id: Schema.String, events: [] })
  .creates(Join, ({ email, name }) =>
    Effect.succeed(Decision.accept(Type.of(Person, { name, email }), []))
  )
  .handles(Rename, (person, { name }) =>
    Effect.succeed(Decision.accept(Type.patch(person, { name }), []))
  );

export const PublishedWorks = Read.make("PublishedWorks", { ontology, type: Work }).where(
  (_, work) => work.eq("status", "published")
);
export const LongNotes = Read.make("LongNotes", {
  ontology,
  type: Note,
  parameters: { atLeast: Schema.Finite },
}).where(({ atLeast }, note) => note.gte("words", atLeast));
export const NotesAbout = Read.make("NotesAbout", {
  ontology,
  type: Note,
  parameters: { concept: Schema.String },
}).where(({ concept }, note) => note.eq("about", concept));
export const AuthorsOf = Read.make("AuthorsOf", {
  ontology,
  type: Person,
  parameters: { status: Schema.String },
}).where(({ status }) =>
  Query.exists("works", Query.fields<{ readonly status: string }>().eq("status", status))
);

/** The in-memory repositories, transaction and outbox both aggregates execute with. */
export const services = Testing.repository(Works).pipe(
  Layer.merge(Testing.repository(People)),
  Layer.provideMerge(Testing.layer)
);
