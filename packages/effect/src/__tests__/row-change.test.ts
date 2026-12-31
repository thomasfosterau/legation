/**
 * RowChange: property test that folding the
 * change feed reproduces `observe()`'s pages exactly. `LiveView.put`/`del`
 * already decide predicate and window membership per row
 * (`live-view.test.ts` covers that in isolation); this drives long randomized
 * sequences of upserts/deletes — interleaved with two distinct Rebuild
 * triggers, a bare gap-collapse and a "pull races a pending mutation" (the
 * two real causes `ClientEngine`/`docs/observing-row-changes.md` document —
 * `observe-changes.test.ts` covered each as a separate deterministic
 * scenario; folded in here so every seed exercises both, interleaved with
 * ordinary mutations rather than in isolation) — and a randomly-timed late
 * subscriber (a second observer seeded mid-session via fresh `enter`s, the
 * same `includeInitial` contract, tracked in parallel from then on) — and
 * checks that folding `RowChange.diff`/`reset` batches into a plain map
 * reproduces `LiveView.result` after every single step, for every observer —
 * not just at the end — across several subset shapes (predicate-only,
 * ordered+limited, unordered).
 *
 * No `fast-check`/`Schema.Arbitrary` dependency exists in this codebase yet
 * (see CONTEXT.md's testing conventions); this follows the repo's existing
 * convention of a tiny seeded PRNG instead, so a failure prints a
 * reproducible seed.
 */
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { describe, expect, it } from "vite-plus/test";
import * as LiveView from "../LiveView.js";
import * as RowPredicate from "../Predicate.js";
import * as RowChange from "../RowChange.js";
import * as Subset from "../Subset.js";
import { defined } from "./defined.js";
import * as Json from "../internal/Json.js";
import { RowId } from "../Protocol.js";

/** mulberry32: tiny deterministic PRNG so a failing seed is reproducible. */
const mulberry32 = (seed: number) => {
  let shifted = seed >>> 0;
  return () => {
    shifted = (shifted + 0x6d2b79f5) | 0;
    let product = Math.imul(shifted ^ (shifted >>> 15), 1 | shifted);
    product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product;
    return ((product ^ (product >>> 14)) >>> 0) / 4294967296;
  };
};

interface Item {
  readonly rank: number;
  readonly open: boolean;
}

const IDS = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;

const sortedEntries = (state: MutableHashMap.MutableHashMap<string, unknown>) =>
  [...state].toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

const pageEntries = (rows: ReadonlyArray<LiveView.Row>) =>
  sortedEntries(MutableHashMap.fromIterable(rows.map((row) => [row.id, row.value])));

const subsets = {
  predicateOnly: Subset.make({ collection: "items", where: RowPredicate.eq("open", true) }),
  orderedLimited: Subset.make({
    collection: "items",
    orderBy: [{ field: "rank", direction: "asc" }],
    limit: 3,
  }),
  unordered: Subset.make({ collection: "items" }),
};

interface Mismatch {
  readonly label: string;
  readonly folded: ReadonlyArray<readonly [string, unknown]>;
  readonly page: ReadonlyArray<readonly [string, unknown]>;
}

type Truth = MutableHashMap.MutableHashMap<string, Item>;

/** Rebuild: reset + fresh enters, as the engine does on ViewChange.Rebuild. */
const applyRebuild = (
  subset: Subset.Subset,
  truth: Truth,
  folded: MutableHashMap.MutableHashMap<string, unknown>
): LiveView.LiveView => {
  const next = LiveView.make(
    subset,
    [...truth].map(([id, value]) => ({ id: RowId.make(id), value }))
  );
  MutableHashMap.clear(folded);
  Array.forEach(LiveView.result(next), (row) => {
    MutableHashMap.set(folded, row.id, row.value);
  });
  return next;
};

/** A single put/del against `truth`, folding the resulting diff into `folded`. */
const applyMutation = (
  view: LiveView.LiveView,
  truth: Truth,
  folded: MutableHashMap.MutableHashMap<string, unknown>,
  rand: () => number,
  id: string,
  isDelete: boolean
): LiveView.LiveView => {
  const before = LiveView.result(view);
  let next: LiveView.LiveView;
  if (isDelete) {
    MutableHashMap.remove(truth, id);
    next = LiveView.del(view, RowId.make(id));
  } else {
    const value: Item = { rank: Math.floor(rand() * 6), open: rand() < 0.6 };
    MutableHashMap.set(truth, id, value);
    next = LiveView.put(view, { id: RowId.make(id), value });
  }
  const after = LiveView.result(next);
  Array.forEach(RowChange.diff(before, after), (change) => {
    if (Predicate.isTagged(change, "enter") || Predicate.isTagged(change, "update"))
      MutableHashMap.set(folded, change.row.id, change.row.value);
    else if (Predicate.isTagged(change, "exit")) MutableHashMap.remove(folded, change.id);
  });
  return next;
};

/** A second observer's state: its own fold, seeded at `startedAtStep`. */
interface LateObserver {
  readonly startedAtStep: number;
  readonly folded: MutableHashMap.MutableHashMap<string, unknown>;
}

/** Seed a late subscriber the way `includeInitial` does: fresh `enter`s for
 * the window as it stands right now, no `reset` marker (nothing to reset
 * from yet). */
const seedLateObserver = (view: LiveView.LiveView, startedAtStep: number): LateObserver => {
  const folded = MutableHashMap.empty<string, unknown>();
  Array.forEach(RowChange.enters(LiveView.result(view)), (change) => {
    if (Predicate.isTagged(change, "enter"))
      MutableHashMap.set(folded, change.row.id, change.row.value);
  });
  return { startedAtStep, folded };
};

/** Fold one transition's batch into a late observer's state, same rules `fold` uses. */
const applyToLateObserver = (
  observer: LateObserver,
  batch: ReadonlyArray<RowChange.RowChange<LiveView.Row>>
): void => {
  Array.forEach(batch, (change) => {
    Match.value(change).pipe(
      Match.withReturnType<void>(),
      Match.tag("reset", () => {
        MutableHashMap.clear(observer.folded);
      }),
      Match.tag("enter", "update", (entered) => {
        MutableHashMap.set(observer.folded, entered.row.id, entered.row.value);
      }),
      Match.tag("exit", (exited) => {
        MutableHashMap.remove(observer.folded, exited.id);
      }),
      Match.tag("move", () => {}),
      Match.exhaustive
    );
  });
};

/**
 * Run one randomized session against `subset`, checking every step for the
 * primary observer AND, once spawned, a late subscriber. Returns the first
 * mismatch, or `undefined` if every step matched for every observer — so the
 * caller's `it` block makes the actual assertion (a helper's internal
 * `expect` calls are invisible to static "test has assertions" checks).
 *
 * Two distinct Rebuild triggers are modeled, both real per
 * `docs/observing-row-changes.md`: a bare gap-collapse (an unprompted
 * conservative reset, e.g. a dropped change under hub backpressure) and a
 * "pull races a pending mutation" (a mutation sets `pendingSincePull`; the
 * next `pull` step forces a full Rebuild instead of a diff — `ClientEngine.
 * applyPull`'s exact rule — then clears the flag; a `pull` with nothing
 * pending is a correctness no-op, matching an empty `Patch`).
 */
/** Mutable state threaded through one randomized session (see {@link runSession}). */
interface SessionState {
  view: LiveView.LiveView;
  readonly truth: Truth;
  readonly folded: MutableHashMap.MutableHashMap<string, unknown>;
  pendingSincePull: boolean;
}

/**
 * One randomized step: a bare gap-collapse, a `pull` (Rebuild only if a
 * mutation is still pending, else a no-op), or an ordinary put/del mutation
 * — mutates `state` in place and returns the batch that step produced, for
 * the late observer to fold alongside the primary one.
 */
const stepSession = (
  subset: Subset.Subset,
  state: SessionState,
  rand: () => number,
  pick: <A>(xs: ReadonlyArray<A>) => A
): ReadonlyArray<RowChange.RowChange<LiveView.Row>> => {
  const action = rand();
  if (action < 0.05) {
    // A bare gap-collapse: unprompted, independent of pending mutations.
    state.view = applyRebuild(subset, state.truth, state.folded);
    return RowChange.reset(LiveView.result(state.view));
  }
  if (action < 0.1) {
    // A `pull`: forces a Rebuild only if a mutation is still pending.
    if (!state.pendingSincePull) return [];
    state.view = applyRebuild(subset, state.truth, state.folded);
    state.pendingSincePull = false;
    return RowChange.reset(LiveView.result(state.view));
  }
  const id = pick(IDS);
  const isDelete = action < 0.1 + 0.25 && MutableHashMap.has(state.truth, id);
  const before = LiveView.result(state.view);
  state.view = applyMutation(state.view, state.truth, state.folded, rand, id, isDelete);
  state.pendingSincePull = true;
  return RowChange.diff(before, LiveView.result(state.view));
};

/** The primary (and, once spawned, the late) observer's fold vs. `LiveView.result`, or the first mismatch. */
const checkSession = (
  seed: number,
  label: string,
  state: SessionState,
  lateObserver: LateObserver | undefined
): Mismatch | undefined => {
  const page = pageEntries(LiveView.result(state.view));
  const foldedEntries = sortedEntries(state.folded);
  if (Json.show(foldedEntries) !== Json.show(page)) {
    return { label: `${label} (seed=${seed})`, folded: foldedEntries, page };
  }
  if (lateObserver === undefined) return undefined;
  const lateEntries = sortedEntries(lateObserver.folded);
  if (Json.show(lateEntries) === Json.show(page)) return undefined;
  return {
    label: `${label} (seed=${seed}, late observer since step ${lateObserver.startedAtStep})`,
    folded: lateEntries,
    page,
  };
};

const runSession = (subset: Subset.Subset, seed: number, steps: number): Mismatch | undefined => {
  const rand = mulberry32(seed);
  const pick = <A>(xs: ReadonlyArray<A>): A => defined(xs[Math.floor(rand() * xs.length)]);

  // The backing "confirmed collection", independent of the subset's filter —
  // put/del apply here first, mirroring the store `LiveView` maintains a
  // window over.
  const state: SessionState = {
    view: LiveView.make(subset, []),
    truth: MutableHashMap.empty(),
    folded: MutableHashMap.empty(),
    pendingSincePull: false,
  };
  let lateObserver: LateObserver | undefined;
  // Spawn the late subscriber at a random step within the session (most
  // sessions get one — only seeds landing past `steps` skip it), so
  // "joining mid-stream" is exercised at varied points, not a fixed step.
  const lateSpawnStep = Math.floor(rand() * steps * 1.3);

  const initial = checkSession(seed, "initial", state, lateObserver);
  if (initial !== undefined) return initial;

  return Option.getOrUndefined(
    Array.findFirst(Array.range(0, steps - 1), (step) => {
      if (step === lateSpawnStep) lateObserver = seedLateObserver(state.view, step);

      const batch = stepSession(subset, state, rand, pick);
      if (lateObserver !== undefined) applyToLateObserver(lateObserver, batch);

      return Option.fromUndefinedOr(checkSession(seed, `step ${step}`, state, lateObserver));
    })
  );
};

describe("RowChange — folding the feed reproduces LiveView.result", () => {
  Array.forEach(Record.toEntries(subsets), ([name, subset]) => {
    it(`matches LiveView.result at every step (${name})`, () => {
      Array.forEach(Array.range(1, 25), (seed) => {
        expect(runSession(subset, seed, 80)).toBeUndefined();
      });
    });
  });

  it("diff is empty for identical references (fast path)", () => {
    const rows: ReadonlyArray<LiveView.Row> = [{ id: RowId.make("a"), value: { rank: 1 } }];
    expect(RowChange.diff(rows, rows)).toEqual([]);
  });

  it("enter/update/exit carry the expected shape", () => {
    const before: ReadonlyArray<LiveView.Row> = [
      { id: RowId.make("a"), value: { rank: 1 } },
      { id: RowId.make("b"), value: { rank: 2 } },
    ];
    const bUpdated = { id: RowId.make("b"), value: { rank: 5 } };
    const after: ReadonlyArray<LiveView.Row> = [
      bUpdated,
      { id: RowId.make("c"), value: { rank: 3 } },
    ];
    const changes = RowChange.diff(before, after);
    expect(changes).toEqual([
      { _tag: "update", row: bUpdated, previous: before[1] },
      { _tag: "enter", row: after[1] },
      { _tag: "exit", id: "a", previous: before[0] },
    ]);
  });

  it("reset batches a marker followed by fresh enters", () => {
    const rows: ReadonlyArray<LiveView.Row> = [{ id: RowId.make("a"), value: { rank: 1 } }];
    expect(RowChange.reset(rows)).toEqual([{ _tag: "reset" }, { _tag: "enter", row: rows[0] }]);
  });

  it("carries position on enter/update when rows have one", () => {
    interface Positioned extends LiveView.Row {
      readonly position: string;
    }
    const before: ReadonlyArray<Positioned> = [
      { id: RowId.make("a"), value: { rank: 1 }, position: "a0" },
      { id: RowId.make("b"), value: { rank: 2 }, position: "a1" },
    ];
    const bUpdated: Positioned = { id: RowId.make("b"), value: { rank: 5 }, position: "a1" };
    const cEnters: Positioned = { id: RowId.make("c"), value: { rank: 3 }, position: "a2" };
    const after: ReadonlyArray<Positioned> = [defined(before[0]), bUpdated, cEnters];
    expect(RowChange.diff(before, after)).toEqual([
      { _tag: "update", row: bUpdated, previous: before[1], position: "a1" },
      { _tag: "enter", row: cEnters, position: "a2" },
    ]);
  });

  it("emits move for a same-value row whose position shifted", () => {
    interface Positioned extends LiveView.Row {
      readonly position: string;
    }
    const before: ReadonlyArray<Positioned> = [
      { id: RowId.make("a"), value: { rank: 1 }, position: "a0" },
      { id: RowId.make("b"), value: { rank: 2 }, position: "a1" },
    ];
    // "b"'s value is unchanged but its position moved ahead of "a" (a
    // neighbor's insert/delete re-ranked it without touching its value).
    const bMoved: Positioned = {
      id: RowId.make("b"),
      value: defined(before[1]).value,
      position: "a-1",
    };
    const after: ReadonlyArray<Positioned> = [bMoved, defined(before[0])];
    expect(RowChange.diff(before, after)).toEqual([
      { _tag: "move", row: bMoved, position: "a-1", previousPosition: "a1" },
    ]);
  });

  it("reset/enters carry position when present, and omit it when absent", () => {
    interface Positioned extends LiveView.Row {
      readonly position: string;
    }
    const positioned: ReadonlyArray<Positioned> = [
      { id: RowId.make("a"), value: { rank: 1 }, position: "a0" },
    ];
    expect(RowChange.enters(positioned)).toEqual([
      { _tag: "enter", row: positioned[0], position: "a0" },
    ]);
    const plain: ReadonlyArray<LiveView.Row> = [{ id: RowId.make("a"), value: { rank: 1 } }];
    expect(RowChange.enters(plain)).toEqual([{ _tag: "enter", row: plain[0] }]);
  });
});
