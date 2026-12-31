/**
 * Property test: indexed evaluation must be
 * exactly equivalent to full-scan `Subset.apply` for randomized predicates and
 * data — including null/absent fields and type-mismatched comparisons
 * (`Predicate.ts` semantics: `evaluate` under ADR-0028, where absent ≡ NULL
 * and a NULL field makes every comparison unknown). No `fast-check` in this
 * repo's dependency set, so this is a small hand-rolled seeded-PRNG generator:
 * deterministic (fixed seed) so a failure reproduces exactly, with the seed
 * and failing case printed on assertion failure. The last block runs the
 * same equivalence over the differential harness corpus (`FilterCorpus`)
 * with NULL, absent and astral text on — ADR-0028's acceptance
 * criterion for the index.
 */
import * as Defined from "../Defined.js";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import * as CollectionIndex from "../CollectionIndex.js";
import * as FilterCorpus from "../FilterCorpus.js";
import * as Predicate from "../Predicate.js";
import * as Subset from "../Subset.js";
import { defined } from "./defined.js";
import * as Json from "../internal/Json.js";
import { RowId } from "../Protocol.js";

// ─── Deterministic PRNG (mulberry32) ─────────────────────────────────────────

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let product = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product;
  return ((product ^ (product >>> 14)) >>> 0) / 4294967296;
};

type Rng = () => number;
const int = (rng: Rng, max: number): number => Math.floor(rng() * max);
const pick = <A>(rng: Rng, xs: ReadonlyArray<A>): A => defined(xs[int(rng, xs.length)]);
const chance = (rng: Rng, position: number): boolean => rng() < position;

// ─── Row generation ──────────────────────────────────────────────────────────
//
// Fields chosen to exercise every documented edge case: `a` is a plain
// number, sometimes absent; `b` a plain string, sometimes explicitly `null`;
// `mixed` holds either a number or a string across different rows (so a range
// query against one type must ignore rows holding the other, exactly like
// rule (d)'s unknown on a type mismatch); `flag` is a boolean/null (ADR-0028
// orders booleans `false < true`, so it is range-indexable too); `rank` is
// unique per row, used only as an orderBy tiebreak so sorted-pipeline
// comparisons are order-exact. Absent `a`, null `b` and null `flag` rows are
// generated on purpose: under ADR-0028 rule (b) they share the index's NULL
// bucket, which only `IsNull` may return.

interface TestRow {
  readonly id: RowId;
  readonly value: Record<string, Predicate.Literal>;
}

const INDEXED_FIELDS = ["a", "b", "mixed"];

const makeRows = (rng: Rng, count: number): ReadonlyArray<TestRow> =>
  globalThis.Array.from({ length: count }, (_, index) => {
    const value: Record<string, Predicate.Literal> = {};
    value.rank = index;
    if (!chance(rng, 0.1)) value.a = int(rng, 5);
    value.b = chance(rng, 0.15) ? null : pick(rng, ["x", "y", "z"]);
    value.flag = chance(rng, 0.2) ? null : chance(rng, 0.5);
    if (chance(rng, 0.5)) value.mixed = int(rng, 5);
    else value.mixed = pick(rng, ["p", "q", "r"]);
    return { id: RowId.make(`r${index}`), value };
  });

// ─── Predicate generation ────────────────────────────────────────────────────

const COMPARE_FIELDS = ["a", "b", "mixed", "flag", "unindexedField"];
const COMPARE_VALUES: ReadonlyArray<Predicate.Literal> = [
  0,
  1,
  2,
  3,
  4,
  5,
  "x",
  "y",
  "z",
  "p",
  "q",
  "r",
  true,
  false,
  null,
];
const RANGE_OPS: ReadonlyArray<Predicate.Comparison> = ["gt", "gte", "lt", "lte"];

const randomConjunct = (rng: Rng): Predicate.Predicate => {
  const field = pick(rng, COMPARE_FIELDS);
  const kind = int(rng, 6);
  // `eq`/`ne` with `null` desugar to `IsNull` / negated `IsNull` (ADR-0028).
  if (kind === 0) return Predicate.eq(field, pick(rng, COMPARE_VALUES));
  if (kind === 1) return Predicate.ne(field, pick(rng, COMPARE_VALUES));
  if (kind === 2 || kind === 3) {
    const values = globalThis.Array.from({ length: int(rng, 4) }, () => pick(rng, COMPARE_VALUES));
    return kind === 2 ? Predicate.isIn(field, values) : Predicate.notIn(field, values);
  }
  // A raw `Compare` may carry `null`: unknown for every row, never a match.
  if (kind === 4) return Predicate.compare(pick(rng, RANGE_OPS), field, pick(rng, COMPARE_VALUES));
  return Predicate.compare("eq", field, pick(rng, COMPARE_VALUES));
};

/** A random top-level predicate: mostly an `And` of a few conjuncts (the shape the
 * planner targets), occasionally wrapped in `Or`/`Not` or a bare conjunct. */
const randomPredicate = (rng: Rng): Predicate.Predicate => {
  const conjunctCount = 1 + int(rng, 4);
  const conjuncts = globalThis.Array.from({ length: conjunctCount }, () => randomConjunct(rng));
  const base = Predicate.and(...conjuncts);
  const wrapper = int(rng, 4);
  if (wrapper === 0) return Predicate.not(base);
  if (wrapper === 1) return Predicate.or(base, randomConjunct(rng));
  return base;
};

// ─── Comparison helpers ──────────────────────────────────────────────────────

const idsOf = (rows: ReadonlyArray<{ readonly id: string }>): ReadonlyArray<string> =>
  rows.map((row) => row.id).toSorted();
const same = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  Json.show(left) === Json.show(right);

const TRIALS = 400;
const ROWS_PER_TRIAL = 60;
const SEED = 20260709;

describe("CollectionIndex evaluation ≡ full-scan Subset.apply (property)", () => {
  it(`matches over ${TRIALS} randomized (rows, predicate) trials`, () => {
    const rng = mulberry32(SEED);
    const index = CollectionIndex.empty(INDEXED_FIELDS);

    Array.forEach(Array.range(1, TRIALS), () => {
      const rows = makeRows(rng, ROWS_PER_TRIAL);
      const rowsById = new Map(rows.map((row) => [row.id, row]));
      CollectionIndex.rebuild(index, rows);

      const predicate = randomPredicate(rng);
      const subset = Subset.make({ collection: "t", where: predicate });

      const expected = Subset.apply(rows, subset);
      const actual = Subset.applyIndexed(rowsById, subset, index);

      expect(idsOf(actual)).toEqual(idsOf(expected));
    });
  });

  it(`matches with orderBy + limit + cursor over ${TRIALS} trials (order-exact)`, () => {
    const rng = mulberry32(SEED + 1);
    const index = CollectionIndex.empty(INDEXED_FIELDS);

    Array.forEach(Array.range(1, TRIALS), () => {
      const rows = makeRows(rng, ROWS_PER_TRIAL);
      const rowsById = new Map(rows.map((row) => [row.id, row]));
      CollectionIndex.rebuild(index, rows);

      const predicate = randomPredicate(rng);
      // `rank` is unique per row, so it's a total tiebreak: sort order is
      // exact regardless of which order the filter step produced candidates in.
      const subset = Subset.make({
        collection: "t",
        where: predicate,
        orderBy: [{ field: "rank", direction: chance(rng, 0.5) ? "asc" : "desc" }],
        ...Defined.fields({ limit: chance(rng, 0.5) ? 1 + int(rng, ROWS_PER_TRIAL) : undefined }),
      });

      const expected = Subset.apply(rows, subset);
      const actual = Subset.applyIndexed(rowsById, subset, index);

      expect(actual.map((testRow) => testRow.id)).toEqual(expected.map((testRow) => testRow.id));
    });
  });

  it(`rebuild equals one-at-a-time inserts, and two-sided ranges match, over ${TRIALS} trials`, () => {
    const rng = mulberry32(SEED + 2);
    const bound = (): Predicate.Literal => pick(rng, COMPARE_VALUES);
    /** A conjunction biased to stack several ranges (and sometimes an `eq`) on one field. */
    const rangeConjunction = (): Predicate.Predicate => {
      const field = pick(rng, COMPARE_FIELDS);
      const ranges = globalThis.Array.from({ length: 2 + int(rng, 3) }, () =>
        Predicate.compare(pick(rng, RANGE_OPS), field, bound())
      );
      const extra = chance(rng, 0.3) ? [Predicate.compare("eq", field, bound())] : [];
      const other = chance(rng, 0.3) ? [randomConjunct(rng)] : [];
      return Predicate.and(...ranges, ...extra, ...other);
    };

    Array.forEach(Array.range(1, TRIALS), () => {
      const rows = makeRows(rng, ROWS_PER_TRIAL);
      // Repeat some ids so the rebuild's last-value-wins is exercised too.
      const withRepeats = [...rows, ...makeRows(rng, int(rng, 10))];
      const rebuilt = CollectionIndex.empty(INDEXED_FIELDS);
      CollectionIndex.rebuild(rebuilt, withRepeats);
      const incremental = CollectionIndex.empty(INDEXED_FIELDS);
      Array.forEach(withRepeats, (withRepeat) =>
        CollectionIndex.upsertRow(incremental, withRepeat.id, withRepeat.value)
      );
      expect(rebuilt).toEqual(incremental);

      const latest = new Map(withRepeats.map((withRepeat) => [withRepeat.id, withRepeat]));
      const where = rangeConjunction();
      const expected = idsOf(
        [...latest.values()].filter((testRow) => Predicate.test(where, testRow.value))
      );
      const viaIndex = CollectionIndex.evaluate(rebuilt, latest, where);
      expect({ where, ids: viaIndex === undefined ? expected : idsOf(viaIndex) }).toEqual({
        where,
        ids: expected,
      });
    });
  });

  it("matches for absent/null fields and cross-type range comparisons specifically", () => {
    const rows: ReadonlyArray<TestRow> = [
      { id: RowId.make("absent"), value: { rank: 0 } }, // `a` entirely missing
      { id: RowId.make("null-a"), value: { rank: 1, a: null } },
      { id: RowId.make("num-1"), value: { rank: 2, a: 1 } },
      { id: RowId.make("num-2"), value: { rank: 3, a: 2 } },
      { id: RowId.make("str-a"), value: { rank: 4, a: "1" } }, // same-looking value, different type
    ];
    const rowsById = new Map(rows.map((row) => [row.id, row]));
    const index = CollectionIndex.empty(["a"]);
    CollectionIndex.rebuild(index, rows);

    const cases: ReadonlyArray<Predicate.Predicate> = [
      // ADR-0028: `eq("a", null)` is `IsNull("a")`, selecting the absent row
      // and the null row alike (it used to select only the explicit null).
      Predicate.eq("a", null),
      Predicate.isNull("a"),
      Predicate.isNotNull("a"),
      Predicate.compare("eq", "a", null), // wire form: unknown everywhere
      Predicate.eq("a", 1),
      Predicate.ne("a", 1),
      Predicate.isIn("a", [1, 2]),
      Predicate.isIn("a", [1, null]),
      Predicate.notIn("a", [1]),
      Predicate.notIn("a", []),
      Predicate.gt("a", 0),
      Predicate.gte("a", 1),
      Predicate.lt("a", 2),
      Predicate.compare("gt", "a", "1"), // string literal vs numeric+string rows
      Predicate.and(Predicate.gt("a", 0), Predicate.ne("a", 2)),
      Predicate.and(Predicate.isNull("a"), Predicate.gt("rank", 0)),
    ];
    const mismatches = cases.flatMap((where) => {
      const subset = Subset.make({ collection: "t", where });
      const expected = idsOf(Subset.apply(rows, subset));
      const actual = idsOf(Subset.applyIndexed(rowsById, subset, index));
      return Json.show(actual) === Json.show(expected) ? [] : [{ where, expected, actual }];
    });
    expect(mismatches).toEqual([]);
    // The ADR-0028 rule (b) answer, stated outright.
    expect(
      idsOf(
        Subset.applyIndexed(
          rowsById,
          Subset.make({ collection: "t", where: Predicate.eq("a", null) }),
          index
        )
      )
    ).toEqual(["absent", "null-a"]);
  });

  it.effect("matches the full scan over the differential corpus (NULL, absent, astral text)", () =>
    Effect.gen(function* () {
      // Every corpus column is indexed, so every `eq`/`In`/`IsNull`/range leaf
      // at the top level of an `And` is planned through the index; `ne`,
      // `NotIn`, negated `IsNull`, `Or` and `Not` stay residual.
      const corpus = yield* FilterCorpus.generateCorpus({
        seed: FilterCorpus.DEFAULT_SEED,
        nulls: true,
        astral: true,
        booleanOrder: true,
        predicates: 400,
      });
      const index = CollectionIndex.empty(corpus.columns.map((column) => column.name));
      CollectionIndex.rebuild(index, corpus.rows);
      const rowsById = new Map(corpus.rows.map((row) => [row.id, row]));
      const fullScan = (where: Predicate.Predicate) =>
        idsOf(corpus.rows.filter((row) => Predicate.test(where, row.value)));
      /** Every predicate where the index (planned or fallen back) disagrees with the full scan. */
      const disagreements = (predicates: ReadonlyArray<Predicate.Predicate>) =>
        predicates.flatMap((where) => {
          const expected = fullScan(where);
          const viaIndex = CollectionIndex.evaluate(index, rowsById, where);
          const planned = viaIndex === undefined ? expected : idsOf(viaIndex);
          const subset = Subset.make({ collection: "corpus", where });
          const applied = idsOf(Subset.applyIndexed(rowsById, subset, index));
          return same(planned, expected) && same(applied, expected)
            ? []
            : [{ where, expected, planned, applied }];
        });

      expect(disagreements(corpus.predicates)).toEqual([]);
      // The index must actually have been exercised, not bypassed.
      const planned = corpus.predicates.filter(
        (where) => CollectionIndex.plan(index, where) !== undefined
      );
      expect(planned.length).toBeGreaterThan(100);

      // Incremental maintenance agrees with the rebuild: move every row through
      // a NULL and back, then re-check a slice of the predicates.
      Array.forEach(corpus.rows, (row) => {
        CollectionIndex.upsertRow(index, RowId.make(row.id), {});
        CollectionIndex.upsertRow(index, RowId.make(row.id), row.value);
      });
      expect(disagreements(corpus.predicates.slice(0, 100))).toEqual([]);
    })
  );
});
