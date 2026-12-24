/**
 * Relationships to several types: a resource graph with a family target, a
 * list of links on the row and a join resource, bridged to nodes, read as
 * documents and written through the façade's intent mapping.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi";
import { Edge } from "@thomasfosterau/legation";
import { type ClientView, Protocol, Subset } from "@thomasfosterau/legation/internal";
import * as FacadeWrites from "../FacadeWrites.js";
import type * as JsonApiBackend from "../JsonApiBackend.js";
import * as NodeBridge from "../NodeBridge.js";
import * as ReplicaDocuments from "../ReplicaDocuments.js";
import { defined } from "./defined.js";

const attributes = { name: Schema.String };
const Person = Resource.make("people", { attributes });
const Place = Resource.make("places", { attributes });
const Tagging = Resource.make("taggings", {
  attributes: {},
  relationships: { note: Relationship.one(() => Note), tag: Relationship.one(() => Tag) },
});
const Tag = Resource.make("tags", { attributes });
const Entity = Resource.family("entities", [Person, Place]);
interface NoteResource extends Resource.Any {
  readonly type: "notes";
}
const Note: NoteResource & NodeBridge.BridgeableResource = Resource.make("notes", {
  attributes: { title: Schema.String },
  relationships: {
    subject: Relationship.optional(() => Entity, { filter: ["eq", "in"] }),
    entities: Relationship.many(() => Entity),
    tags: Relationship.many(() => Tag),
  },
});
const resources = [Person, Place, Tag, Tagging, Note];
const noteOptions = {
  links: { entities: "entities" },
  through: { tags: { join: "taggings", from: "note", to: "tag" } },
};
const nodes = NodeBridge.registry(resources, {
  notes: noteOptions,
});
const note = defined(nodes.nodes.get("notes"));

const link = (type: string, id: string) => ({ type, id });

interface Row {
  readonly id: string;
  readonly [field: string]: Schema.Json;
}
interface Rows {
  readonly [type: string]: ReadonlyArray<Row>;
}
const rows: Rows = {
  people: [{ id: "x", name: "Ada" }],
  places: [{ id: "x", name: "Turin" }],
  tags: [{ id: "t", name: "History" }],
  taggings: [{ id: "tt", noteId: "n-1", tagId: "t" }],
  notes: [
    {
      id: "n-1",
      title: "One",
      subjectId: "x",
      subjectType: "places",
      entities: [link("people", "x"), link("places", "x"), link("people", "gone")],
    },
    { id: "n-2", title: "Two", subjectId: null, subjectType: null, entities: [] },
  ],
};
const query = (subset: Subset.Subset) =>
  Effect.succeed(
    Subset.apply(
      (rows[subset.collection] ?? []).map((value) => ({
        id: Protocol.RowId.make(value.id),
        value,
      })),
      subset
    )
  );
const reader: ClientView.Reader = {
  query,
  observe: (subset) => Stream.fromEffect(query(subset)),
};

describe("NodeBridge over relationships to several types", () => {
  it("bridges a family, a list of links and a join, and drops their fields from the attributes", () => {
    expect(note.edges).toEqual({
      subject: Edge.oneOf(["people", "places"], {
        via: "subjectId",
        type: "subjectType",
        optional: true,
      }),
      entities: Edge.links(["people", "places"], { via: "entities" }),
      tags: Edge.through("tags", { join: "taggings", from: "note", to: "tag" }),
    });
    expect(note.filterable["subjectId"]).toEqual({ operators: ["eq", "in"], kind: "text" });
  });

  it("joins several resources by one key attribute through the type beside it", () => {
    const Credit = Resource.make("credits", {
      attributes: { role: Schema.String, subjectId: Schema.String, subjectType: Schema.String },
    });
    const credited = <const Type extends string>(type: Type) =>
      Resource.make(type, {
        attributes,
        relationships: { credits: Relationship.many(() => Credit) },
      });
    const graph = NodeBridge.registry([credited("books"), credited("films"), Credit], {
      credits: {
        edges: {
          subject: { target: ["books", "films"], via: "subjectId", type: "subjectType" },
        },
      },
    });
    expect(defined(graph.nodes.get("films")).edges["credits"]).toEqual(
      Edge.many("credits", { inverse: "subject" })
    );
    expect(Object.keys(defined(graph.nodes.get("credits")).attributes)).toEqual(["role"]);
  });

  it("refuses a collection over a family with no field for its links", () => {
    expect(() => NodeBridge.fromResource(Note, { through: noteOptions.through })).toThrow(
      /name the field holding its links in options.links/
    );
  });
});

describe("Documents over relationships to several types", () => {
  const declared = new Map<string, Resource.Any>(
    resources.map((resource) => [resource.type, resource])
  );
  it.effect.each([
    ["the declared resources", ReplicaDocuments.make({ nodes, resources: declared })],
    ["resources derived from the nodes", ReplicaDocuments.make({ nodes })],
  ] as const)("writes linkage by type and includes each target, for %s", ([, documents]) =>
    Effect.gen(function* () {
      const listed = yield* documents.fromUrl(reader, "/notes?include=subject,entities&sort=id");
      expect(listed).toHaveProperty(["data", 0, "relationships"], {
        subject: expect.objectContaining({ data: link("places", "x") }),
        // The list as the row holds it, a target with no row included.
        entities: expect.objectContaining({
          data: [link("people", "x"), link("places", "x"), link("people", "gone")],
        }),
        tags: expect.objectContaining({ data: [link("tags", "t")] }),
      });
      expect(listed).toHaveProperty(["data", 1, "relationships"], {
        subject: expect.objectContaining({ data: null }),
        entities: expect.objectContaining({ data: [] }),
        tags: expect.objectContaining({ data: [] }),
      });
      // The two targets share an id and are both there, once each.
      expect(listed).toHaveProperty("included.length", 2);
      expect(listed).toHaveProperty(
        "included",
        expect.arrayContaining([
          expect.objectContaining({ ...link("people", "x"), attributes: { name: "Ada" } }),
          expect.objectContaining({ ...link("places", "x"), attributes: { name: "Turin" } }),
        ])
      );
    })
  );

  it("refuses a declaration whose targets are not the edge's", () => {
    const Narrow = Resource.make("notes", {
      attributes: { title: Schema.String },
      relationships: { entities: Relationship.many(() => Person) },
    });
    expect(() => ReplicaDocuments.make({ nodes, resources: new Map([["notes", Narrow]]) })).toThrow(
      /targets "people" but the node edge targets "people, places"/
    );
  });
});

describe("Writes of relationships to several types", () => {
  const target = { operation: "update", type: "notes", id: "n-1" } as const;
  const decode = (relationships: Schema.JsonObject) =>
    FacadeWrites.decodeWrite(
      note,
      target,
      Effect.succeed(
        Schema.encodeSync(Schema.fromJsonString(Schema.Json))({
          data: { type: "notes", id: "n-1", relationships },
        })
      )
    );
  const intentOf = FacadeWrites.graphIntentOf(nodes);
  const writes = FacadeWrites.writesOf(nodes);
  const replayed = (write: JsonApiBackend.Write) => {
    const intent = defined(Option.getOrUndefined(intentOf(write)));
    return {
      intent,
      write: defined(
        Option.getOrUndefined(Result.getSuccess(defined(writes.get(intent.mutator))(intent.args)))
      ),
    };
  };

  it.effect("keeps each reference in the row's fields and rebuilds it as linkage", () =>
    Effect.gen(function* () {
      const relationships = {
        subject: { data: link("people", "x") },
        entities: { data: [link("places", "x"), link("people", "x")] },
      };
      const { intent, write } = replayed(yield* decode(relationships));
      expect(intent.args).toHaveProperty("attributes", {
        subjectId: "x",
        subjectType: "people",
        entities: relationships.entities.data,
      });
      expect(write.relationships).toEqual(relationships);
      expect(write.attributes).toEqual({});
    })
  );

  it.effect("clears both fields of an absent reference", () =>
    Effect.gen(function* () {
      const cleared = { subject: { data: null }, entities: { data: [] } };
      const { intent, write } = replayed(yield* decode(cleared));
      expect(intent.args).toHaveProperty("attributes", {
        subjectId: null,
        subjectType: null,
        entities: [],
      });
      expect(write.relationships).toEqual(cleared);
    })
  );

  it.effect("refuses a type the edge does not reach, and a list where one is wanted", () =>
    Effect.gen(function* () {
      const refusals = yield* Effect.forEach(
        [
          { subject: { data: link("tags", "t") } },
          { subject: { data: [link("people", "x")] } },
          { entities: { data: [link("people", "x"), link("tags", "t")] } },
          { entities: { data: null } },
        ],
        (relationships) => Effect.flip(decode(relationships)),
        { concurrency: 1 }
      );
      expect(refusals.map(({ pointer }) => pointer)).toEqual([
        "/data/relationships/subject/data",
        "/data/relationships/subject/data",
        "/data/relationships/entities/data",
        "/data/relationships/entities/data",
      ]);
    })
  );
});
