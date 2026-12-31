import { describe, expect, it } from "@effect/vitest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Cvr from "../Cvr.js";
import * as Hash from "../Hash.js";
import * as Predicate from "../Predicate.js";
import * as Protocol from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as Json from "../internal/Json.js";
import { RowId } from "../Protocol.js";
import { defined } from "./defined.js";

describe("Predicate", () => {
  const row = { id: "1", status: "open", priority: 3 };

  it("evaluates comparisons, membership, and boolean composition", () => {
    expect(Predicate.test(Predicate.always, row)).toBe(true);
    expect(Predicate.test(Predicate.eq("status", "open"), row)).toBe(true);
    expect(Predicate.test(Predicate.ne("status", "open"), row)).toBe(false);
    expect(Predicate.test(Predicate.gt("priority", 2), row)).toBe(true);
    expect(Predicate.test(Predicate.lte("priority", 2), row)).toBe(false);
    expect(Predicate.test(Predicate.isIn("status", ["open", "closed"]), row)).toBe(true);
    expect(
      Predicate.test(
        Predicate.and(Predicate.eq("status", "open"), Predicate.gt("priority", 5)),
        row
      )
    ).toBe(false);
    expect(
      Predicate.test(
        Predicate.or(Predicate.eq("status", "closed"), Predicate.gt("priority", 1)),
        row
      )
    ).toBe(true);
    expect(Predicate.test(Predicate.not(Predicate.eq("status", "open")), row)).toBe(false);
  });

  it("mismatched comparison types never match", () => {
    expect(Predicate.test(Predicate.gt("status", 1), row)).toBe(false);
  });

  it.effect("round-trips through its schema", () =>
    Effect.gen(function* () {
      const predicate = Predicate.and(
        Predicate.eq("status", "open"),
        Predicate.not(Predicate.isIn("priority", [1, 2]))
      );
      const encoded = yield* Schema.encodeEffect(Predicate.PredicateSchema)(predicate);
      const decoded = yield* Schema.decodeUnknownEffect(Predicate.PredicateSchema)(
        Json.parse(Json.stringify(encoded))
      );
      expect(decoded).toEqual(predicate);
    })
  );
});

describe("Subset.apply", () => {
  const rows = [
    { id: RowId.make("a"), value: { name: "alpha", rank: 2 } },
    { id: RowId.make("b"), value: { name: "beta", rank: 1 } },
    { id: RowId.make("c"), value: { name: "gamma", rank: 3 } },
  ];

  it("filters, orders, and limits", () => {
    const subset = Subset.make({
      collection: "items",
      where: Predicate.gt("rank", 0),
      orderBy: [{ field: "rank", direction: "desc" }],
      limit: 2,
    });
    expect(Subset.apply(rows, subset).map((result) => result.id)).toEqual(["c", "a"]);
  });

  it("applies the cursor as 'strictly after this row id'", () => {
    const subset = Subset.make({
      collection: "items",
      orderBy: [{ field: "rank", direction: "asc" }],
      cursor: "b",
      limit: 1,
    });
    expect(Subset.apply(rows, subset).map((result) => result.id)).toEqual(["a"]);
  });

  it("seeks past an unknown cursor to nothing over the whole relation, not to the first page", () => {
    const subset = Subset.make({ collection: "items", cursor: "gone", limit: 2 });
    // Over held rows (the client's, a remote backend's) the cursor row is absent by design.
    expect(Subset.apply(rows, subset).map((result) => result.id)).toEqual(["a", "b"]);
    expect(Subset.seekCounted(rows, subset)).toEqual({ rows: [], total: 3 });
    expect(Subset.seekCounted(rows, { ...subset, cursor: "a" }).rows.map((row) => row.id)).toEqual([
      "b",
      "c",
    ]);
  });

  it("seeks past a keyset after its cursor row was deleted or released", () => {
    const orderBy = [{ field: "rank", direction: "asc" as const }];
    const after = { id: "a", values: [2] };
    const subset = Subset.make({ collection: "items", orderBy, after, limit: 1 });
    expect(Subset.afterOf(defined(rows[0]), orderBy)).toEqual(Option.some(after));
    expect(Subset.apply(rows, subset).map((row) => row.id)).toEqual(["c"]);
    expect(Subset.apply([defined(rows[1]), defined(rows[2])], subset).map((row) => row.id)).toEqual(
      ["c"]
    );
    expect(Subset.seekCounted(rows, subset)).toEqual({ rows: [defined(rows[2])], total: 3 });
  });

  it("fails closed on an inconsistent keyset instead of using its bare id", () => {
    const subset = Subset.make({
      collection: "items",
      orderBy: [{ field: "rank", direction: "asc" }],
      after: { id: "a", values: [2] },
      limit: 1,
    });
    expect(Subset.apply(rows, { ...subset, cursor: "b" })).toEqual([]);
    expect(Subset.apply(rows, { ...subset, after: { id: "a", values: [] } })).toEqual([]);
  });

  it("round-trips keyset tokens and leaves legacy ids unchanged", () => {
    const after = { id: "b", values: [1, null, true] };
    const token = Subset.encodeAfter(after);
    expect(Subset.decodeAfter(token)).toEqual(Result.succeed(after));
    expect(Subset.decodeAfter("b")).toEqual(Result.succeed("b"));
    expect(Result.isFailure(Subset.decodeAfter("~legation:after:v1:not-json"))).toBe(true);
  });

  it.effect("decodes a persisted legacy cursor without a keyset", () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeEffect(Subset.Subset)({
        collection: "items",
        where: { _tag: "True" },
        orderBy: [],
        cursor: "b",
        limit: 2,
      });
      expect(decoded.cursor).toBe("b");
      expect(decoded.after).toBeUndefined();
      expect(Subset.apply(rows, decoded).map((row) => row.id)).toEqual(["c"]);
    })
  );
});

describe("Cvr.diff", () => {
  it("puts missing and stale rows, deletes departed rows", () => {
    const previous: Cvr.Cvr = {
      rows: new Map([
        [
          "todos",
          new Map([
            [RowId.make("1"), 1],
            [RowId.make("2"), 1],
          ]),
        ],
      ]),
    };
    const next: Cvr.NextView = {
      rows: new Map([
        [
          "todos",
          new Map([
            [RowId.make("1"), 2],
            [RowId.make("3"), 1],
          ]),
        ],
      ]),
    };
    const result = Cvr.diff(previous, next);
    expect(result.puts).toEqual([
      { collection: "todos", id: "1" },
      { collection: "todos", id: "3" },
    ]);
    expect(result.dels).toEqual([{ collection: "todos", id: "2" }]);
  });

  it("is empty for identical views", () => {
    const view = { rows: new Map([["todos", new Map([[RowId.make("1"), 1]])]]) };
    const result = Cvr.diff(view, view);
    expect(result.puts).toEqual([]);
    expect(result.dels).toEqual([]);
  });
});

// The round trips are properties over generated messages: protocol-property.test.ts.
describe("Protocol schemas", () => {
  it.effect("rejects malformed messages with ProtocolError", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(Protocol.decodePushRequest({ nope: true }));
      expect(result._tag).toBe("Failure");
    })
  );
});

describe("Hash", () => {
  // Stored row indexes and room names depend on `fnv1a` and on the canonical text, so neither moves.
  it("keeps every bucket hash and canonical text byte-identical", () => {
    const cases: ReadonlyArray<readonly [unknown, string, string]> = [
      [
        { b: 1, a: [1, { d: undefined, c: "x" }] },
        "5bf1aeba",
        `{"a":[1,{"c":"x","d":null}],"b":1}`,
      ],
      [{ z: null, 'a"b': true, n: -0 }, "6f5011", `{"a\\"b":true,"n":0,"z":null}`],
      [[undefined, {}], "e8e50108", "[null,{}]"],
      ["s", "c9ce0040", `"s"`],
    ];
    expect(
      cases.map(([value]) => [
        Hash.fnv1a(Hash.canonicalJson(value)).toString(16),
        Hash.canonicalJson(value),
      ])
    ).toEqual(cases.map(([, hash, text]) => [hash, text]));
  });

  it.effect("agrees with the runtime's SHA-256 at every padding boundary", () =>
    Effect.gen(function* () {
      const texts = [
        ...[0, 1, 53, 54, 55, 61, 62, 63, 64, 117, 118, 126, 1000].map((count) =>
          "a".repeat(count)
        ),
        "\u00e9\u{1f600}",
      ];
      const expected = yield* Effect.forEach(
        texts,
        (text) =>
          Effect.map(
            Effect.tryPromise({
              try: () =>
                crypto.subtle.digest("SHA-256", new TextEncoder().encode(Json.stringify(text))),
              catch: String,
            }),
            (digest) => Base64Url.encode(new Uint8Array(digest).subarray(0, 16))
          ),
        { concurrency: 1 }
      );
      expect(texts.map(Hash.contentHash)).toEqual(expected);
    })
  );

  it("hashes two insertion orders of one key list alike, and two colliding buckets apart", () => {
    expect(Hash.contentHash({ a: 1, b: 2 })).toBe(Hash.contentHash({ b: 2, a: 1 }));
    // A known 32-bit FNV-1a collision.
    expect(Hash.fnv1a("costarring")).toBe(Hash.fnv1a("liquid"));
    expect(Hash.contentHash("costarring")).not.toBe(Hash.contentHash("liquid"));
  });
});
