/**
 * Ordering under ADR-0028: `Predicate.compareText` is code-point order
 * (property-tested against a reference that compares `Array.from(s)` code
 * points), and `Subset.comparator` places NULL/absent last ascending and
 * first descending with a code-point id tie-break. The differential harness
 * in `@thomasfosterau/legation/sql` checks the same against Postgres `ORDER BY … COLLATE
 * "C"`; this file pins the JS side on its own. Random strings come from
 * Effect's seeded `Random` service (`Random.withSeed`), the repo's idiom.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import { describe, expect, it } from "@effect/vitest";
import * as Predicate from "../Predicate.js";
import * as Subset from "../Subset.js";
import { defined } from "./defined.js";
import { RowId } from "../Protocol.js";

// ─── Reference ───────────────────────────────────────────────────────────────

/** Code-point order by construction: compare the arrays `Array.from` yields. */
const referenceCompare = (left: string, right: string): number => {
  const xs = globalThis.Array.from(left, (character) => defined(character.codePointAt(0)));
  const ys = globalThis.Array.from(right, (character) => defined(character.codePointAt(0)));
  return Option.match(
    Array.findFirst(Array.zip(xs, ys), ([xValue, yValue]) => xValue !== yValue),
    {
      onNone: () => (xs.length === ys.length ? 0 : xs.length < ys.length ? -1 : 1),
      onSome: ([xValue, yValue]) => (xValue < yValue ? -1 : 1),
    }
  );
};

/** UTF-16 code-unit order (JS `<`), the order this ADR moves away from. */
const codeUnitCompare = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const sign = (count: number): -1 | 0 | 1 => (count < 0 ? -1 : count > 0 ? 1 : 0);

// ─── Random strings ──────────────────────────────────────────────────────────
//
// Alphabet chosen to hit every boundary: ASCII, BMP below and above the
// surrogate range (U+E000–U+FFFF is where code-unit and code-point order
// disagree), astral characters, and lone surrogates (invalid, but a JS
// string can hold them; both orders must still agree on them).

const ALPHABET: ReadonlyArray<string> = [
  "a",
  "b",
  " ",
  "\u0000",
  "é",
  "퟿",
  "",
  "�",
  "￿",
  "\u{10000}",
  "😀",
  "\u{10FFFF}",
  "\uD800",
  "\uDFFF",
];

const randomString = Effect.fn("randomString")(function* (): Effect.fn.Return<string> {
  const length = yield* Random.nextIntBetween(0, 5, { halfOpen: true });
  const chars = yield* Random.choice(ALPHABET).pipe(Effect.orDie, Effect.replicateEffect(length));

  return chars.join("");
});

const TRIALS = 5000;
const SEED = 20260903;

/** `TRIALS` random string pairs, deterministic for `SEED`. */
const randomPairs: Effect.Effect<ReadonlyArray<readonly [string, string]>> = Effect.all(
  [randomString(), randomString()],
  { concurrency: 1 }
).pipe(Effect.replicateEffect(TRIALS), Random.withSeed(SEED));

describe("Predicate.compareText (ADR-0028 rule (c))", () => {
  it.effect(`agrees with the Array.from code-point reference over ${TRIALS} random pairs`, () =>
    Effect.gen(function* () {
      let divergedFromCodeUnits = 0;
      const mismatches: Array<{ a: string; b: string; actual: number; expected: number }> = [];
      Array.forEach(yield* randomPairs, ([left, right]) => {
        const actual = sign(Predicate.compareText(left, right));
        const expected = sign(referenceCompare(left, right));
        // Agreement with the reference, antisymmetry and reflexivity.
        if (
          actual !== expected ||
          sign(Predicate.compareText(right, left)) !== sign(-actual) ||
          Predicate.compareText(left, left) !== 0
        ) {
          mismatches.push({ a: left, b: right, actual, expected });
        }
        if (actual !== sign(codeUnitCompare(left, right))) divergedFromCodeUnits++;
      });
      // Reproduce any failure with `SEED`; the offending pair prints here.
      expect(mismatches).toEqual([]);
      // The generator does exercise the region where the two orders differ.
      expect(divergedFromCodeUnits).toBeGreaterThan(0);
    })
  );

  it("orders the known boundary cases", () => {
    expect(Predicate.compareText("￿", "😀")).toBe(-1); // U+FFFF < U+1F600
    expect(codeUnitCompare("￿", "😀")).toBe(1); // code units say the opposite
    expect(Predicate.compareText("", "\u{10000}")).toBe(-1);
    expect(Predicate.compareText("a", "a😀")).toBe(-1);
    expect(Predicate.compareText("😀", "😀")).toBe(0);
    expect(Predicate.compareText("", "")).toBe(0);
    expect(Predicate.compareText("", "\u0000")).toBe(-1);
    expect(Predicate.compareText("😀", "😁")).toBe(-1);
  });

  it("compareLiterals orders numbers, text and booleans, and refuses mismatches", () => {
    expect(Predicate.compareLiterals(1, 2)).toBe(-1);
    expect(Predicate.compareLiterals(-0, 0)).toBe(0);
    expect(Predicate.compareLiterals("b", "a")).toBe(1);
    expect(Predicate.compareLiterals(false, true)).toBe(-1);
    expect(Predicate.compareLiterals(true, true)).toBe(0);
    expect(Predicate.compareLiterals(1, "1")).toBeUndefined();
    expect(Predicate.compareLiterals(null, null)).toBeUndefined();
    expect(Predicate.compareLiterals(true, 1)).toBeUndefined();
  });

  it("typeName names a value as typeof does", () => {
    const values: ReadonlyArray<unknown> = [
      "a",
      1,
      Number.NaN,
      true,
      1n,
      Symbol("s"),
      undefined,
      () => 0,
      null,
      [],
      {},
    ];
    expect(values.map(Predicate.typeName)).toEqual([
      "string",
      "number",
      "number",
      "boolean",
      "bigint",
      "symbol",
      "undefined",
      "function",
      "object",
      "object",
      "object",
    ]);
  });
});

describe("Subset.comparator (ADR-0028 section 4)", () => {
  const rows: ReadonlyArray<Subset.Row> = [
    { id: RowId.make("r1"), value: { s: "b" } },
    { id: RowId.make("r2"), value: { s: null } },
    { id: RowId.make("r3"), value: { s: "a" } },
    { id: RowId.make("r4"), value: {} },
    { id: RowId.make("r5"), value: { s: "😀" } },
    { id: RowId.make("r6"), value: { s: "￿" } },
  ];
  const ids = (orderBy: ReadonlyArray<Subset.OrderBy>) =>
    rows.toSorted(Subset.comparator(orderBy)).map((row) => row.id);

  it("sorts NULL and absent last ascending and first descending, text by code point", () => {
    expect(ids([{ field: "s", direction: "asc" }])).toEqual(["r3", "r1", "r6", "r5", "r2", "r4"]);
    expect(ids([{ field: "s", direction: "desc" }])).toEqual(["r2", "r4", "r5", "r6", "r1", "r3"]);
  });

  it("orders booleans false < true and numbers numerically", () => {
    const mixed: ReadonlyArray<Subset.Row> = [
      { id: RowId.make("t"), value: { b: true, n: 10 } },
      { id: RowId.make("f"), value: { b: false, n: 9 } },
      { id: RowId.make("z"), value: { n: null } },
    ];
    expect(
      mixed.toSorted(Subset.comparator([{ field: "b", direction: "asc" }])).map((row) => row.id)
    ).toEqual(["f", "t", "z"]);
    expect(
      mixed.toSorted(Subset.comparator([{ field: "n", direction: "desc" }])).map((row) => row.id)
    ).toEqual(["z", "t", "f"]);
  });

  it("breaks ties by id in code-point order", () => {
    const tied: ReadonlyArray<Subset.Row> = [
      { id: RowId.make("😀"), value: {} },
      { id: RowId.make("￿"), value: {} },
      { id: RowId.make("a"), value: {} },
    ];
    expect(tied.toSorted(Subset.comparator([])).map((row) => row.id)).toEqual(["a", "￿", "😀"]);
  });
});
