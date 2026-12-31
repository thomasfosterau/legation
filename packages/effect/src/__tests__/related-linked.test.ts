/**
 * Edges to nodes of several types: `Edge.oneOf` (an id and its type) and
 * `Edge.links` (a list of `{ type, id }`), read from a node graph, live, and
 * kept in step by the join engine.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import type * as ClientView from "../ClientView.js";
import * as Collection from "../Collection.js";
import * as Edge from "../Edge.js";
import * as Node from "../Node.js";
import { RowId } from "../Protocol.js";
import * as Query from "../Query.js";
import * as Related from "../Related.js";
import * as Subset from "../Subset.js";
import { defined } from "./defined.js";

const Name = { name: Schema.String };
const graph = Node.registry([
  Node.make("quotes", {
    attributes: { text: Schema.String },
    edges: {
      source: Edge.oneOf(["books", "articles"], {
        via: "sourceId",
        type: "sourceType",
        optional: true,
      }),
      mentions: Edge.links(["people", "books"], { via: "mentions" }),
      speaker: Edge.one("people", { via: "speakerId", optional: true }),
      translator: Edge.one("people", { via: "translatorId", optional: true }),
    },
  }),
  Node.make("books", {
    attributes: Name,
    edges: {
      quotes: Edge.many("quotes", { inverse: "source" }),
      quoted: Edge.through("people", { join: "quotes", from: "source", to: "speaker" }),
    },
  }),
  Node.make("articles", {
    attributes: Name,
    edges: { quotes: Edge.many("quotes", { inverse: "source" }) },
  }),
  Node.make("people", {
    attributes: Name,
    edges: {
      spoke: Edge.many("quotes", { inverse: "speaker" }),
      translated: Edge.many("quotes", { inverse: "translator" }),
    },
  }),
]);

interface Value {
  readonly id: string;
  readonly [field: string]: Schema.Json;
}
type Rows = { readonly [collection: string]: ReadonlyArray<Value> };

const localRow = (value: Value) => ({ id: RowId.make(value.id), value });

const readerOf = (rows: Rows): ClientView.Reader => {
  const query = (subset: Subset.Subset) =>
    Effect.succeed(Subset.apply((rows[subset.collection] ?? []).map(localRow), subset));
  return { query, observe: (subset) => Stream.fromEffect(query(subset)) };
};

// A book and an article share the id "x"; each quote names one of them.
const book = { id: "x", name: "Book" };
const article = { id: "x", name: "Article" };
const ada = { id: "ada", name: "Ada" };
const grace = { id: "grace", name: "Grace" };
const quote = (id: string, fields: { readonly [field: string]: Schema.Json }): Value => ({
  id,
  text: id,
  sourceId: null,
  sourceType: null,
  mentions: [],
  speakerId: null,
  translatorId: null,
  ...fields,
});
const reader = readerOf({
  books: [book],
  articles: [article],
  people: [ada, grace],
  quotes: [
    quote("q1", {
      sourceId: "x",
      sourceType: "books",
      speakerId: "ada",
      mentions: [
        { type: "books", id: "x" },
        { type: "people", id: "grace" },
        { type: "people", id: "nobody" },
      ],
    }),
    quote("q2", { sourceId: "x", sourceType: "articles", speakerId: "grace", translatorId: "ada" }),
    quote("q3", {}),
  ],
});

const relatedOf = Effect.fn("relatedOf")(function* (read: Query.Read) {
  const rows = yield* Query.run(reader, graph, read);

  return (id: string) => defined(rows.find((row) => row.id === id)).related;
});

describe("Edges to nodes of several types", () => {
  it.effect("resolves each reference in the collection its type names", () =>
    Effect.gen(function* () {
      const related = yield* relatedOf({
        collection: "quotes",
        include: { source: true, mentions: true },
      });
      expect(related("q1")).toEqual({
        source: { type: "books", id: "x", value: book },
        // In the list's order, without the person no row is held for.
        mentions: [
          { type: "books", id: "x", value: book },
          { type: "people", id: "grace", value: grace },
        ],
      });
      expect(related("q2")).toEqual({
        source: { type: "articles", id: "x", value: article },
        mentions: [],
      });
      expect(related("q3")).toEqual({ source: null, mentions: [] });
    })
  );

  it.effect("gives an inverse only the rows whose reference is of its type", () =>
    Effect.gen(function* () {
      const books = yield* relatedOf({
        collection: "books",
        include: { quotes: true, quoted: true },
      });
      expect(books("x")).toEqual({
        quotes: [expect.objectContaining({ id: "q1" })],
        quoted: [ada],
      });
      const articles = yield* relatedOf({ collection: "articles", include: { quotes: true } });
      expect(articles("x")).toEqual({ quotes: [expect.objectContaining({ id: "q2" })] });
    })
  );

  it.effect("keeps two edges into one collection by different fields apart", () =>
    Effect.gen(function* () {
      const related = yield* relatedOf({
        collection: "people",
        include: { spoke: true, translated: true },
      });
      expect(related("ada")).toEqual({
        spoke: [expect.objectContaining({ id: "q1" })],
        translated: [expect.objectContaining({ id: "q2" })],
      });
    })
  );

  it("holds both fields, null when an optional reference is absent, and the list as a field", () => {
    const row = defined(graph.nodes.get("quotes")).row;
    const encoded = quote("q1", { mentions: [{ type: "people", id: "ada" }] });
    expect(Schema.decodeUnknownSync(row)(encoded)).toMatchObject(encoded);
    expect(() =>
      Schema.decodeUnknownSync(row)({ ...encoded, sourceId: "x", sourceType: "people" })
    ).toThrow();
  });

  it("refuses an inverse that never points at the node", () => {
    expect(() =>
      Node.registry([
        ...[...graph.nodes.values()].filter((node) => node.type !== "people"),
        Node.make("people", {
          attributes: Name,
          edges: { quotes: Edge.many("quotes", { inverse: "source" }) },
        }),
      ])
    ).toThrow(/quotes/);
  });
});

// ─── The join engine, against a join from scratch ────────────────────────────

const relationships = [...Collection.relationshipsOf(graph.collections, "quotes").values()];
const strategy = Related.fieldMappingStrategy(relationships);

const Id = Schema.Literals(["a", "b", "c"]);
const Deltas = Schema.Array(
  Schema.Union([
    Schema.Struct({
      collection: Schema.Literal("quotes"),
      id: Id,
      value: Schema.NullOr(
        Schema.Struct({
          sourceId: Id,
          sourceType: Schema.NullOr(Schema.Literals(["books", "articles"])),
          speakerId: Schema.NullOr(Id),
          mentions: Schema.Array(
            Schema.Struct({ type: Schema.Literals(["books", "people"]), id: Id })
          ),
        })
      ),
    }),
    Schema.Struct({
      collection: Schema.Literals(["books", "articles", "people"]),
      id: Id,
      value: Schema.NullOr(Schema.Struct({ name: Schema.Literals(["m", "n"]) })),
    }),
  ])
);

const noRows: Rows = {};

/** The engine driven as `Related.observe` drives it: a snapshot per target, primed as it is added. */
const makeJoin = () => {
  const engine = Related.makeJoinEngine(strategy);
  const observed = new Map<string, string>();
  let truth = noRows;
  let joined: ReadonlyArray<Related.RelatedRow> = [];
  const localRows = (collection: string) => (truth[collection] ?? []).map(localRow);
  const deliver = (key: string, collection: string) => {
    joined = engine.applyForeign(key, localRows(collection)).result ?? joined;
  };
  return {
    apply: ({ collection, id, value }: (typeof Deltas.Type)[number]) => {
      const others = (truth[collection] ?? []).filter((row) => row.id !== id);
      truth = { ...truth, [collection]: value === null ? others : [...others, { id, ...value }] };
      if (collection !== "quotes") {
        observed.forEach((target, key) => {
          if (target === collection) deliver(key, target);
        });
        return;
      }
      const { added, removed, result } = engine.applyBase(localRows("quotes"));
      joined = result ?? joined;
      removed.forEach((key) => observed.delete(key));
      added.forEach((target) => {
        observed.set(target.key, target.collection);
        deliver(target.key, target.collection);
      });
    },
    joined: () => joined,
    fromScratch: () =>
      Related.hydrateFromScratch(
        strategy,
        localRows("quotes"),
        new Map(["books", "articles", "people"].map((name) => [name, localRows(name)]))
      ),
  };
};

describe("The join engine over edges to several types", () => {
  it.prop(
    "matches a join from scratch after every change, whichever collections come and go",
    [Deltas],
    ([deltas]) => {
      const join = makeJoin();
      deltas.forEach((delta) => {
        join.apply(delta);
        expect(join.joined()).toEqual(join.fromScratch());
      });
    }
  );
});
