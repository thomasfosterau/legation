/**
 * Text conjuncts answered from the replica (#948): a façade read with
 * top-level `contains` / `startsWith` / `endsWith` conditions, over rows an
 * unwindowed subscription holds, matches what effect-jsonapi's SQL answers
 * (`SqlService`'s `textMatch` on SQLite, run here against `node:sqlite` as
 * the oracle); text under `or`, or over a windowed subscription, is left to
 * the server.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import type { Filter } from "@thomasfosterau/effect-jsonapi";
import {
  FilterDeclarationError,
  Node,
  Predicate as RowPredicate,
  Query,
  QueryError,
} from "@thomasfosterau/legation";
import {
  type ClientEngine,
  type ClientView,
  Coverage,
  Protocol,
  Subset,
} from "@thomasfosterau/legation/internal";
import * as JsonApiFacade from "../JsonApiFacade.js";
import * as JsonApiQuery from "../JsonApiQuery.js";
import { awaitPromise } from "./await-promise.js";
import { defined } from "./defined.js";

const items = Node.make("items", {
  attributes: { name: Schema.NullOr(Schema.String), category: Schema.String },
  filterable: {
    category: ["eq", "in"],
    name: { operators: ["eq"], text: ["contains", "startsWith", "endsWith"] },
  },
  sortable: ["name"],
});
const nodes = Node.registry([items]);

const corpus = [
  { id: "i-1", name: "Green tea", category: "tea" },
  { id: "i-2", name: "green Tea", category: "tea" },
  { id: "i-3", name: "Sencha 🍵 green", category: "tea" },
  { id: "i-4", name: null, category: "tea" },
  { id: "i-5", name: "🍵", category: "tea" },
  { id: "i-6", name: "Earl Grey", category: "tea" },
  { id: "i-7", name: "Greenhouse", category: "garden" },
  { id: "i-8", name: "", category: "tea" },
  { id: "i-9", name: "𝄞 Green", category: "tea" },
  { id: "i-10", category: "tea", name: "Gree" },
] as const;

const rows: ReadonlyArray<ClientEngine.LocalRow> = corpus.map((value) => ({
  id: Protocol.RowId.make(value.id),
  value,
}));

/** The replica: every row of the corpus, evaluated in memory as the client's view does. */
const view: ClientView.Reader = {
  query: (subset) => Effect.succeed(Subset.apply(rows, subset)),
  observe: (subset) => Stream.make(Subset.apply(rows, subset)),
};

const api = HttpApi.make("shop")
  .add(
    HttpApiGroup.make("catalog").add(
      HttpApiEndpoint.get("items", "/items", { success: Schema.Unknown })
    )
  )
  .prefix("/jsonapi");

/** The one subscription the ledger holds, pulled. */
const ledger = (subscribed: Query.Read): Coverage.Entry => {
  const { root } = Query.plan(nodes, subscribed);
  return { root, edges: [], pulled: { windows: [{ subset: root, pulled: true }] } };
};

const facade = (subscribed: Query.Read) => {
  const entry = ledger(subscribed);
  return JsonApiFacade.fetchHandler({
    nodes,
    api,
    view,
    coverageOf: Coverage.coverageOf(nodes, view.query, Effect.succeed([entry])),
    online: () => true,
    pageSize: "unbounded",
    // A windowed subscription's pulled total, so a read it covers has one.
    totalOf: () => Effect.succeedSome(corpus.length),
  });
};

const teaSubscription: Query.Read = {
  collection: "items",
  where: RowPredicate.eq("category", "tea"),
};

const get = (handler: JsonApiFacade.FetchHandler, url: string) =>
  handler.handle(
    new Request(new URL(url, "http://shop.test"), {
      headers: { accept: "application/vnd.api+json" },
    })
  );

const decodeDocument = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Array(Schema.Struct({ id: Schema.String })),
    meta: Schema.Struct({ total: Schema.Int }),
    links: Schema.Struct({ self: Schema.String, next: Schema.optionalKey(Schema.String) }),
  })
);

// ─── The oracle: effect-jsonapi's SQLite text match ──────────────────────────

const database = new DatabaseSync(":memory:");
database.exec("CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT, category TEXT NOT NULL)");
const insert = database.prepare("INSERT INTO items (id, name, category) VALUES (?, ?, ?)");
corpus.forEach((row) => insert.run(row.id, row.name, row.category));

/** `SqlService`'s `textMatch` for SQLite, with its fragment bound. */
const textMatch = (text: Filter.Text): { readonly sql: string; readonly params: Array<string> } =>
  text.op === "contains"
    ? { sql: "instr(name, ?) > 0", params: [text.value] }
    : text.op === "startsWith"
      ? { sql: "substr(name, 1, length(?)) = ?", params: [text.value, text.value] }
      : {
          sql: "(length(?) = 0 OR substr(name, -length(?)) = ?)",
          params: [text.value, text.value, text.value],
        };

/** The ids SQL answers for `category = 'tea'` and the conjuncts, by name then id. */
const oracle = (residual: ReadonlyArray<Filter.Text>): ReadonlyArray<string> => {
  const matches = residual.map(textMatch);
  // `name IS NOT NULL`: a NULL name is unknown, so excluded, as on PostgreSQL. SQLite's
  // `endsWith` alone admits it for an empty fragment (`length('') = 0` short-circuits).
  const where = ["category = 'tea'", "name IS NOT NULL", ...matches.map((match) => match.sql)].join(
    " AND "
  );
  const found = database
    .prepare(`SELECT id FROM items WHERE ${where} ORDER BY name, id`)
    .all(...matches.flatMap((match) => match.params));
  return found.map((row) => String(row["id"]));
};

const text = (op: Filter.Text["op"], value: string): Filter.Text => ({
  _tag: "Text",
  op,
  field: "name",
  value,
});

const conjunctKey = (conjunct: Filter.Text) => `${conjunct.op}:${conjunct.value}`;

const urlOf = (residual: ReadonlyArray<Filter.Text>, page: string) =>
  `/jsonapi/items?filter[category]=tea&sort=name${residual
    .map((conjunct) => `&filter[name][${conjunct.op}]=${encodeURIComponent(conjunct.value)}`)
    .join("")}${page}`;

const cases: ReadonlyArray<ReadonlyArray<Filter.Text>> = [
  [text("contains", "green")],
  [text("contains", "Green")],
  [text("contains", "🍵")],
  [text("startsWith", "𝄞")],
  [text("startsWith", "Gree")],
  [text("endsWith", "green")],
  [text("endsWith", "🍵")],
  [text("contains", "")],
  [text("startsWith", "")],
  [text("endsWith", "")],
  [text("startsWith", "G"), text("contains", "tea")],
  [text("contains", "e"), text("endsWith", "n")],
  [text("contains", "nothing")],
];

describe("JsonApiQuery text conjuncts", () => {
  it.effect("parse into the read's residual, kept out of its where", () =>
    Effect.gen(function* () {
      const parsed = yield* JsonApiQuery.parseRead(
        nodes,
        "/items?filter[category]=tea&filter[name][contains]=green&filter[name][startsWith]=G"
      );
      expect(parsed.read.where).toEqual(RowPredicate.eq("category", "tea"));
      expect(parsed.residual).toEqual([text("contains", "green"), text("startsWith", "G")]);
      // A subscription cannot carry one: the URL seam refuses it.
      const refused = yield* Effect.flip(
        JsonApiQuery.urlReads(nodes).parse("/items?filter[name][contains]=green")
      );
      expect(refused).toBeInstanceOf(QueryError);
      // Under `or`, the replica cannot apply it: a rejection the façade forwards.
      const nested = yield* Effect.flip(
        JsonApiQuery.parseRead(
          nodes,
          "/items?filter[g][group][conjunction]=OR" +
            "&filter[a][condition][path]=name&filter[a][condition][operator]=contains&filter[a][condition][value]=x&filter[a][condition][memberOf]=g" +
            "&filter[b][condition][path]=category&filter[b][condition][operator]=eq&filter[b][condition][value]=tea&filter[b][condition][memberOf]=g"
        )
      );
      expect(JsonApiQuery.isNestedText(nested)).toBe(true);
    })
  );

  it("match as SQL does: case-sensitive, by code point, NULL excluded", () => {
    cases.forEach((residual) => {
      const matched = rows
        .filter(
          (row) =>
            Predicate.hasProperty(row.value, "category") &&
            row.value.category === "tea" &&
            JsonApiQuery.meetsResidual(residual, row)
        )
        .map((row) => row.id)
        .toSorted();
      expect(matched).toEqual(oracle(residual).toSorted());
    });
  });
});

describe("JsonApiFacade text conjuncts", () => {
  it.effect("answers them over an unwindowed subscription as the server's SQL does", () =>
    Effect.gen(function* () {
      const handler = facade(teaSubscription);
      yield* Effect.forEach(
        cases,
        Effect.fnUntraced(function* (residual) {
          const expected = oracle(residual);
          const response = defined(Option.getOrUndefined(yield* get(handler, urlOf(residual, ""))));
          expect(response.status).toBe(200);
          const document = decodeDocument(yield* awaitPromise(() => response.json()));
          expect(document.data.map((row) => row.id)).toEqual(expected);
          expect(document.meta.total).toBe(expected.length);
          // The self link names the request, text conjuncts included, and parses back to it.
          const self = yield* JsonApiQuery.parseRead(nodes, document.links.self);
          expect((self.residual ?? []).map(conjunctKey).toSorted()).toEqual(
            residual.map(conjunctKey).toSorted()
          );
        }),
        { concurrency: 1, discard: true }
      );
    })
  );

  it.effect("windows the conjuncts' matches, with the total before the window", () =>
    Effect.gen(function* () {
      const handler = facade(teaSubscription);
      const residual = [text("contains", "e")];
      const expected = oracle(residual);
      expect(expected.length).toBeGreaterThan(2);
      const firstResponse = defined(
        Option.getOrUndefined(yield* get(handler, urlOf(residual, "&page[limit]=2")))
      );
      const first = decodeDocument(yield* awaitPromise(() => firstResponse.json()));
      expect(first.data.map((row) => row.id)).toEqual(expected.slice(0, 2));
      expect(first.meta.total).toBe(expected.length);
      // The next page keeps the conjuncts and resumes after the last row.
      const next = defined(first.links.next);
      const secondResponse = defined(Option.getOrUndefined(yield* get(handler, next)));
      const second = decodeDocument(yield* awaitPromise(() => secondResponse.json()));
      expect(second.data.map((row) => row.id)).toEqual(expected.slice(2, 4));
    })
  );

  it.effect("leaves text under or, and text over a windowed subscription, to the server", () =>
    Effect.gen(function* () {
      const nested =
        "/jsonapi/items?filter[g][group][conjunction]=OR" +
        "&filter[a][condition][path]=name&filter[a][condition][operator]=contains&filter[a][condition][value]=green&filter[a][condition][memberOf]=g" +
        "&filter[b][condition][path]=category&filter[b][condition][operator]=eq&filter[b][condition][value]=tea&filter[b][condition][memberOf]=g";
      expect(yield* get(facade({ collection: "items" }), nested)).toEqual(Option.none());
      // The windowed subscription covers the read without its conjunct, but may hold too few
      // matches to fill the read's window.
      const windowed = facade({ ...teaSubscription, order: ["name"], first: 3 });
      const url = "/jsonapi/items?filter[category]=tea&sort=name&page[limit]=2";
      expect(Option.isSome(yield* get(windowed, url))).toBe(true);
      expect(yield* get(windowed, `${url}&filter[name][contains]=green`)).toEqual(Option.none());
      // A text operator the field does not declare is the codec's 400, as the server's.
      const undeclared = defined(
        Option.getOrUndefined(
          yield* get(facade(teaSubscription), "/jsonapi/items?filter[category][contains]=t")
        )
      );
      expect(undeclared.status).toBe(400);
    })
  );
});

describe("Node text operators", () => {
  it("are declared beside the operators, façade-only", () => {
    expect(items.filterable["name"]).toEqual({
      kind: "text",
      operators: ["eq"],
      text: ["contains", "startsWith", "endsWith"],
    });
    expect(() =>
      Node.make("counts", {
        attributes: { n: Schema.Int },
        filterable: { n: { operators: ["eq"], text: ["contains"] } },
      })
    ).toThrow(FilterDeclarationError);
  });
});
