/**
 * Property test: the order `LiveView`
 * maintains incrementally must equal `Subset.apply` recomputed from scratch
 * — after *every prefix* of a randomized delta sequence, not just the final
 * state, so a bug that self-corrects after enough churn can't hide. Runs
 * with and without `orderBy` (exercising the id tie-break), with small rank
 * ranges (forcing genuine ties), and with a `limit` narrow enough that
 * inserts/deletes routinely cross the window boundary (push-out/pull-in).
 *
 * Uses a deterministic xorshift32 PRNG (not `Math.random`) so a failure is
 * reproducible from its seed alone.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Predicate from "effect/Predicate";
import { describe, expect, it } from "vite-plus/test";
import * as LiveView from "../LiveView.js";
import * as Subset from "../Subset.js";
import { defined } from "./defined.js";
import * as Json from "../internal/Json.js";
import { RowId } from "../Protocol.js";

const makePrng = (seed: number) => {
  let state = seed | 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0xffffffff;
  };
};

interface Delta {
  readonly _tag: "put" | "del";
  readonly id: string;
  readonly rank?: number;
}

const ID_SPACE = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];

const randomDeltas = (next: () => number, count: number, rankRange: number): ReadonlyArray<Delta> =>
  globalThis.Array.from({ length: count }, () => {
    const id = defined(ID_SPACE[Math.floor(next() * ID_SPACE.length)]);
    if (next() < 0.15) return { _tag: "del" as const, id };
    return { _tag: "put" as const, id, rank: Math.floor(next() * rankRange) };
  });

/** The incremental view and the from-scratch row map, side by side. */
interface Stepped {
  readonly view: LiveView.LiveView;
  readonly reference: HashMap.HashMap<string, LiveView.Row>;
}

/** Apply one delta to both the incremental view and the from-scratch row map. */
const step = (
  view: LiveView.LiveView,
  reference: HashMap.HashMap<string, LiveView.Row>,
  delta: Delta
): Stepped => {
  if (Predicate.isTagged(delta, "del")) {
    return {
      view: LiveView.del(view, RowId.make(delta.id)),
      reference: HashMap.remove(reference, delta.id),
    };
  }
  const row: LiveView.Row = { id: RowId.make(delta.id), value: { rank: delta.rank } };
  return { view: LiveView.put(view, row), reference: HashMap.set(reference, delta.id, row) };
};

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

const SCENARIOS: ReadonlyArray<{ readonly name: string; readonly subset: Subset.Subset }> = [
  {
    name: "ordered, no limit",
    subset: Subset.make({ collection: "items", orderBy: [{ field: "rank", direction: "asc" }] }),
  },
  {
    name: "ordered, narrow limit (window boundary crossed constantly)",
    subset: Subset.make({
      collection: "items",
      orderBy: [{ field: "rank", direction: "asc" }],
      limit: 3,
    }),
  },
  {
    name: "ordered desc, narrow limit",
    subset: Subset.make({
      collection: "items",
      orderBy: [{ field: "rank", direction: "desc" }],
      limit: 4,
    }),
  },
  {
    name: "no orderBy (id tie-break total order), narrow limit",
    subset: Subset.make({ collection: "items", limit: 3 }),
  },
];

describe("LiveView property: maintained order ≡ Subset.apply after every delta prefix", () => {
  describe.each(SCENARIOS)("$name", ({ subset }) => {
    it.each(SEEDS)("seed %i", (seed) => {
      const next = makePrng(seed * 7919 + 1);
      // A small rank range (0..4) forces frequent ties, exercising the id
      // tie-break; 200 deltas over a 12-id space guarantees the window
      // boundary is crossed by both inserts and deletes many times over.
      const deltas = randomDeltas(next, 200, 5);
      let view = LiveView.make(subset, []);
      let reference = HashMap.empty<string, LiveView.Row>();
      Array.forEach(deltas, (delta, index) => {
        ({ view, reference } = step(view, reference, delta));
        const maintained = LiveView.result(view).map((positionedRow) => positionedRow.id);
        const expected = Subset.apply([...HashMap.values(reference)], subset).map((row) => row.id);
        expect(maintained, `seed ${seed}, step ${index} (${Json.show(delta)})`).toEqual(expected);
      });
    });
  });
});
