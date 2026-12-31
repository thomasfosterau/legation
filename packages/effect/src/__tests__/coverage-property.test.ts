/**
 * Coverage soundness as a property (ADR-0029 section 3): for
 * generated `(subscribed, requested)` window pairs over the `FilterCorpus`
 * generators and random rows, whenever `Coverage.covers` says the
 * subscription covers the request, evaluating the request over only the
 * rows the subscription holds is exact — the same ids in the same order as
 * evaluating it over every row. The converse is not claimed: a pair the
 * syntactic rule rejects may still agree (a false negative costs a round
 * trip, never wrong data), and the strict window is pinned: a windowed
 * subscription (a limit, a cursor, or both) never covers a strictly
 * narrower predicate.
 *
 * Seeded through Effect's `Random.withSeed`; `LEGATION_CORPUS_SEED`
 * overrides the seed to reproduce a failure.
 */
import { identity } from "effect/Function";
import * as Result from "effect/Result";
import * as Defined from "../Defined.js";
import { describeWrapped, expect, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Coverage from "../Coverage.js";
import * as FilterCorpus from "../FilterCorpus.js";
import * as Predicate from "../Predicate.js";
import * as Subset from "../Subset.js";
import { defined } from "./defined.js";
import * as Env from "./env.js";

const seed = Result.getOrThrowWith(FilterCorpus.resolveSeed(Env.corpusSeed), identity);
/** Rows in the generated set (the pinned sweep plus random rows). */
const ROWS = 64;
/** Conjunct-built pairs per run. */
const TRIALS = 500;

const int = (max: number): Effect.Effect<number> =>
  Random.nextIntBetween(0, max, { halfOpen: true });
const chance = (position: number): Effect.Effect<boolean> =>
  Effect.map(Random.next, (roll) => roll < position);

interface Pair {
  readonly subscribed: Subset.Subset;
  readonly requested: Subset.Subset;
}

interface Window {
  readonly orderBy: ReadonlyArray<Subset.OrderBy>;
  readonly limit?: number;
  readonly cursor?: string;
  readonly after?: Subset.After;
}

const ids = (rows: ReadonlyArray<Subset.Row>): ReadonlyArray<string> => rows.map((row) => row.id);

const conjunctKeys = (subset: Subset.Subset): ReadonlyArray<string> =>
  Coverage.canonicalConjuncts(subset.where).map((conjunct) => conjunct.key);

/** Whether `requested`'s conjunct set strictly contains `subscribed`'s. */
const strictlyNarrower = (pair: Pair): boolean => {
  const held = Array.dedupe(conjunctKeys(pair.subscribed));
  const wanted = conjunctKeys(pair.requested);
  return wanted.length > held.length && held.every((key) => wanted.includes(key));
};

/** The property: local evaluation over the held rows equals evaluation over all rows. */
const exactLocally = (rows: ReadonlyArray<FilterCorpus.CorpusRow>, pair: Pair): boolean => {
  const held = Subset.apply(rows, pair.subscribed);
  const local = ids(Subset.apply(held, pair.requested));
  const truth = ids(Subset.apply(rows, pair.requested));
  return local.length === truth.length && local.every((id, index) => id === truth[index]);
};

// ─── Generators ──────────────────────────────────────────────────────────────

/**
 * A window: 1–2 order terms, a limit of 1–24 three times in four, and a
 * cursor at a real row three times in ten — so limit-only, cursor-only,
 * both, and (rarely) an ordered but unwindowed subset all occur.
 */
const generateWindow = (rows: ReadonlyArray<FilterCorpus.CorpusRow>): Effect.Effect<Window> =>
  Effect.gen(function* () {
    const orderBy = yield* FilterCorpus.generateOrderBy();
    const limit = (yield* chance(0.75)) ? 1 + (yield* int(24)) : undefined;
    const withCursor = yield* chance(0.3);
    const row = withCursor ? yield* Random.choice(rows).pipe(Effect.orDie) : undefined;
    const captured = row === undefined ? Option.none() : Subset.afterOf(row, orderBy);
    const keyed = Option.isSome(captured) && (yield* chance(0.5));

    const after = keyed && Option.isSome(captured) ? captured.value : undefined;
    return {
      orderBy,
      ...Defined.fields({ limit, cursor: row?.id, after }),
    };
  });

/**
 * The request's window relative to the subscription's: independent (usually
 * different), unwindowed, a shorter prefix of the same window, or identical.
 */
const requestedWindowFor = (
  subscribed: Window,
  rows: ReadonlyArray<FilterCorpus.CorpusRow>
): Effect.Effect<Window> =>
  Effect.gen(function* () {
    const roll = yield* int(4);
    if (roll === 0) return yield* generateWindow(rows);
    if (roll === 1) return { orderBy: [] };
    if (roll === 2) return { ...subscribed, limit: 1 + (yield* int(subscribed.limit ?? 24)) };

    return subscribed;
  });

/** 0–2 conjuncts, each a leaf or a shallow junction (an `And` flattens; `Or`/`Not` stay whole). */
const conjuncts = (
  coverage: FilterCorpus.Coverage
): Effect.Effect<ReadonlyArray<Predicate.Predicate>> =>
  Effect.flatMap(int(3), (count) =>
    FilterCorpus.generatePredicate(FilterCorpus.corpusColumns, undefined, coverage, 1).pipe(
      Effect.replicateEffect(count)
    )
  );

/**
 * A pair: the request carries the subscription's conjuncts plus 0–2 extra
 * ones in shuffled order, so subsumption holds by construction and the
 * window decides; the subscription is unwindowed half the time.
 */
const generatePair = (
  rows: ReadonlyArray<FilterCorpus.CorpusRow>,
  coverage: FilterCorpus.Coverage
): Effect.Effect<Pair> =>
  Effect.gen(function* () {
    const base = yield* conjuncts(coverage);
    const extra = yield* conjuncts(coverage);
    const subscribedWindow: Window = (yield* chance(0.5))
      ? { orderBy: [] }
      : yield* generateWindow(rows);
    const requestedWindow = yield* requestedWindowFor(subscribedWindow, rows);
    const shuffled = yield* Random.shuffle([...base, ...extra]);

    return {
      subscribed: Subset.make({
        collection: "corpus",
        where: Predicate.and(...base),
        ...subscribedWindow,
      }),
      requested: Subset.make({
        collection: "corpus",
        where: Predicate.and(...shuffled),
        ...requestedWindow,
      }),
    };
  });

interface Generated {
  readonly rows: ReadonlyArray<FilterCorpus.CorpusRow>;
  readonly pairs: ReadonlyArray<Pair>;
  readonly coverage: FilterCorpus.Coverage;
}

const generate: Effect.Effect<Generated, FilterCorpus.InvalidCorpusInput> = Effect.suspend(() => {
  const coverage = FilterCorpus.emptyCoverage();
  return Effect.gen(function* () {
    const rows = yield* FilterCorpus.generateRows(ROWS);
    const pairs = yield* generatePair(rows, coverage).pipe(Effect.replicateEffect(TRIALS));

    return { rows, pairs, coverage };
  }).pipe(Random.withSeed(seed));
});

// ─── Properties ──────────────────────────────────────────────────────────────

/** The generated pairs, built once for the soundness suite. */
class GeneratedPairs extends Context.Service<GeneratedPairs, Generated>()(
  "test/CoverageProperty/GeneratedPairs"
) {
  static readonly layer = Layer.effect(GeneratedPairs)(generate);
}

layer(GeneratedPairs.layer)(
  `Coverage soundness (seed ${seed}, ${TRIALS} pairs over ${ROWS} rows)`,
  (it) => {
    it.effect(
      "if covers(subscribed, requested) then local evaluation over the held subset is exact",
      () =>
        Effect.gen(function* () {
          const { rows, pairs } = yield* GeneratedPairs;
          const covered = pairs.filter((pair) => Coverage.covers(pair.subscribed, pair.requested));
          const uncovered = pairs.filter(
            (pair) => !Coverage.covers(pair.subscribed, pair.requested)
          );
          // A covered pair whose local evaluation is not exact would be a false positive.
          const unsound = covered.filter((pair) => !exactLocally(rows, pair));
          expect(unsound).toEqual([]);
          // Both branches are exercised, and a non-covering pair may still agree:
          // the rule is sound, not complete, and never claims the converse.
          expect(covered.length).toBeGreaterThan(TRIALS / 5);
          expect(uncovered.length).toBeGreaterThan(TRIALS / 5);
          expect(uncovered.filter((pair) => exactLocally(rows, pair)).length).toBeGreaterThan(0);
        })
    );

    it.effect(
      "the generators produce cursor-only, limit-only and cursored-and-limited subscriptions",
      () =>
        Effect.gen(function* () {
          const { pairs } = yield* GeneratedPairs;
          const cursorOnly = pairs.filter(
            (pair) => pair.subscribed.cursor !== undefined && pair.subscribed.limit === undefined
          );
          const limitOnly = pairs.filter(
            (pair) => pair.subscribed.cursor === undefined && pair.subscribed.limit !== undefined
          );
          const both = pairs.filter(
            (pair) => pair.subscribed.cursor !== undefined && pair.subscribed.limit !== undefined
          );
          expect(cursorOnly.length).toBeGreaterThan(0);
          expect(limitOnly.length).toBeGreaterThan(0);
          expect(both.length).toBeGreaterThan(0);
          // A cursor-only subscription covers some request (its own window) and
          // never an unwindowed one: it does not hold the rows before its cursor.
          expect(cursorOnly.some((pair) => Coverage.covers(pair.subscribed, pair.requested))).toBe(
            true
          );
          expect(
            cursorOnly.filter(
              (pair) =>
                pair.requested.cursor === undefined &&
                Coverage.covers(pair.subscribed, pair.requested)
            )
          ).toEqual([]);
        })
    );

    it.effect("keyed and legacy cursors have distinct coverage identities", () =>
      Effect.gen(function* () {
        const { pairs } = yield* GeneratedPairs;
        const keyed = pairs.filter((pair) => pair.subscribed.after !== undefined);
        const legacy = pairs.filter(
          (pair) => pair.subscribed.cursor !== undefined && pair.subscribed.after === undefined
        );
        expect(keyed.length).toBeGreaterThan(0);
        expect(legacy.length).toBeGreaterThan(0);
        Array.forEach(keyed, ({ subscribed }) => {
          const asLegacy: Subset.Subset = { ...subscribed, after: undefined };
          expect(Coverage.coversWindow(subscribed, subscribed)).toBe(true);
          expect(Coverage.coversWindow(subscribed, asLegacy)).toBe(false);
          expect(Coverage.windowKey(subscribed)).not.toBe(Coverage.windowKey(asLegacy));
        });
      })
    );

    it.effect("the verdict is invariant under conjunct order", () =>
      Effect.gen(function* () {
        const { pairs } = yield* GeneratedPairs;
        Array.forEach(pairs, (pair) => {
          const members = Coverage.canonicalConjuncts(pair.requested.where).map(
            (conjunct) => conjunct.predicate
          );
          const reversed = { ...pair.requested, where: Predicate.and(...Array.reverse(members)) };
          expect(Coverage.covers(pair.subscribed, reversed)).toBe(
            Coverage.covers(pair.subscribed, pair.requested)
          );
        });
      })
    );

    it.effect("a windowed subscription never covers a strictly narrower predicate", () =>
      Effect.gen(function* () {
        const { pairs } = yield* GeneratedPairs;
        const narrower = pairs.filter(
          (pair) => Coverage.isWindowed(pair.subscribed) && strictlyNarrower(pair)
        );
        expect(narrower.length).toBeGreaterThan(0);
        expect(narrower.filter((pair) => Coverage.covers(pair.subscribed, pair.requested))).toEqual(
          []
        );
      })
    );

    it.effect("the generators reached every conjunct shape", () =>
      Effect.gen(function* () {
        const { coverage } = yield* GeneratedPairs;
        expect(coverage.and + coverage.or + coverage.not).toBeGreaterThan(0);
        expect(coverage.in + coverage.nin + coverage.isnull).toBeGreaterThan(0);
      })
    );
  }
);

/** The harness corpus at the suite's seed, built once. */
class HarnessCorpus extends Context.Service<HarnessCorpus, FilterCorpus.Corpus>()(
  "test/CoverageProperty/HarnessCorpus"
) {
  static readonly layer = Layer.effect(HarnessCorpus)(FilterCorpus.generateCorpus({ seed }));
}

layer(HarnessCorpus.layer)("the harness corpus as subscriptions", (it) => {
  it.effect("every corpus predicate, unwindowed, covers itself under every corpus window", () =>
    Effect.gen(function* () {
      const corpus = yield* HarnessCorpus;
      Array.forEach(corpus.predicates.entries(), ([index, where]) => {
        const subscribed = Subset.make({ collection: "corpus", where });
        const orderBy = defined(corpus.orderBys[index % corpus.orderBys.length]);
        const requested = Subset.make({
          collection: "corpus",
          where,
          orderBy,
          limit: 1 + (index % 20),
        });
        expect(Coverage.covers(subscribed, requested)).toBe(true);
        expect(exactLocally(corpus.rows, { subscribed, requested })).toBe(true);
      });
    })
  );

  it.effect("every corpus predicate, unwindowed, covers itself conjoined with its neighbour", () =>
    Effect.gen(function* () {
      const corpus = yield* HarnessCorpus;
      Array.forEach(corpus.predicates.entries(), ([index, where]) => {
        const neighbour = defined(corpus.predicates[(index + 1) % corpus.predicates.length]);
        const subscribed = Subset.make({ collection: "corpus", where });
        const requested = Subset.make({
          collection: "corpus",
          where: Predicate.and(neighbour, where),
          orderBy: defined(corpus.orderBys[index % corpus.orderBys.length]),
        });
        expect(Coverage.covers(subscribed, requested)).toBe(true);
        expect(exactLocally(corpus.rows, { subscribed, requested })).toBe(true);
      });
    })
  );
});

describeWrapped("the converse is not claimed", (it) => {
  it.effect("an implied but structurally different predicate is a (harmless) false negative", () =>
    Effect.gen(function* () {
      const rows = yield* FilterCorpus.generateRows(ROWS).pipe(Random.withSeed(seed));
      const subscribed = Subset.make({ collection: "corpus", where: Predicate.gt("i", 5) });
      const requested = Subset.make({ collection: "corpus", where: Predicate.gt("i", 10) });
      expect(Coverage.covers(subscribed, requested)).toBe(false);
      expect(exactLocally(rows, { subscribed, requested })).toBe(true);
    })
  );
});
