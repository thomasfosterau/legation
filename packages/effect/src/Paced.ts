/**
 * Paced mutations
 *
 * Debounce/throttle/coalesce strategies for rapid mutation intents — a text
 * field autosaving per keystroke, a slider, a cart-quantity stepper — layered
 * over {@link ClientEngine} the same way {@link Undo} is: no engine surgery,
 * built entirely from `mutateWithAck` + `dropIfPending` + Effect's own timing
 * primitives (`Effect.sleep`, `FiberMap`). No pacer dependency, no
 * general-purpose pacer module — just the journal-compaction rule ADR-0008
 * already permits on the unpushed tail.
 *
 * ## Design: journal-then-compact
 *
 * Every call — debounce, throttle, or coalesce — always journals through the
 * ordinary `mutateWithAck` path immediately: full durability, the usual
 * optimistic overlay render, no separate preview mechanism. What pacing adds
 * is a *compaction* step run after journaling: for the mutation's `key` (a
 * caller-supplied string — e.g. a row id — distinguishing independent rapid
 * intents from each other), drop the previous still-pending entry for that
 * key via {@link ClientEngine.dropIfPending}, so a burst collapses to the
 * newest entry rather than piling one row per call into the journal.
 *
 * This was chosen over journaling once and replacing an unpushed entry's args
 * in place because it needs no new
 * "mutate this pushed-adjacent entry in place" primitive — `dropIfPending`
 * is a narrow, easily-audited addition (drop specific still-pending ids, never
 * touching anything a push may have claimed) that composes with the journal
 * exactly as `acknowledge` already does, and because journal-then-compact
 * gives every strategy the *same* durability profile for the leading and
 * every eagerly-journaled call: nothing is ever held only in memory once it
 * has been accepted as "the current value" for a key.
 *
 * The one place memory-only buffering remains is intentional: `debounce` and
 * `throttle` do not journal *every* call. A call arriving while a burst is
 * already active only updates an in-memory `latestArgs` slot and (for
 * `debounce`) restarts the trailing timer; the store is touched at most twice
 * per debounce window (leading + trailing) or once per throttle window,
 * regardless of how many calls landed inside it — which is what keeps overlay
 * replays bounded for a 50-keystroke burst. **Durability tradeoff:** the
 * args sitting in that in-memory slot between flushes are not journaled, so a
 * crash inside a debounce/throttle window loses the freshest edit — the
 * journal still holds the last successfully flushed (leading-edge) args, not
 * nothing, but not the very latest keystroke either. This mirrors TanStack
 * DB's `createPacedMutations` debounce/throttle strategies exactly. `coalesce`
 * has no such window — every call journals immediately — so its tradeoff is
 * the opposite one: momentarily more journal entries (until the next call's
 * compaction catches up), never a lost edit. Closing the scope is not such a
 * loss: what is held is journaled as it closes, and a later call journals at
 * once. Nor is a change of user: what is held is journaled before the reset, and
 * quarantined with the rest of that user's unsent writes. A held write the engine refuses is reported as a
 * `Problems.BufferedWriteLost`.
 *
 * ## Compaction renumbers
 *
 * The backends reject a gap in a client's mutation ids (ADR-0008), so dropping
 * a superseded entry is not enough: `dropIfPending` also renumbers the
 * surviving unpushed entries, in order, so the journal stays contiguous and a
 * push can drain it. That means an id this module remembered for a key can
 * move — and not only when *its own* instance compacts: any other paced
 * mutation on the same engine shifts every unpushed entry behind the one it
 * drops. Acting on a stale id could drop an unrelated entry that has since
 * taken that number, so every instance's bookkeeping lives in one registry per
 * engine and each compaction's moves are applied to all of it (see
 * {@link Tracker}).
 *
 * ## Undo pairing
 *
 * A caller combining this with {@link Undo}: wrap the whole burst (every
 * `PacedMutation.call` your input handler makes) in `undo.group(...)`. Because
 * `Undo.group` coalesces every `run` made while its effect executes into one
 * step regardless of how many, a coalesced/debounced/throttled burst becomes
 * a single undo step too, matching what the user actually experiences as one
 * edit.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as HashMap from "effect/HashMap";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as Duration from "effect/Duration";
import type * as Scope from "effect/Scope";
import type { ClientEngine } from "./ClientEngine.js";
import { type MutatorError, StoreError } from "./Errors.js";
import * as Problems from "./Problems.js";

/** A paced mutation bound to one mutator: `call(key, args)` supersedes any of
 * this key's own prior calls per the strategy's rule. What it is holding when its
 * scope closes is journaled then, and when the replica is reset for another user it is
 * journaled first, for the user who typed it. */
export interface PacedMutation {
  /**
   * Journal `args` for `key`. `key` scopes compaction — calls with different
   * keys (e.g. different row ids) never supersede one another, only
   * consecutive calls sharing a key do. A call a reset overtakes fails with a
   * `StoreError`: it was the last user's to make.
   */
  readonly call: (key: string, args: unknown) => Effect.Effect<void, MutatorError | StoreError>;
}

/**
 * One paced instance's memory of the last entry it journaled for each key.
 * `Map<key, mutationId>`; the ids are kept current by {@link compact}.
 */
type Tracker = MutableHashMap.MutableHashMap<string, number>;

/**
 * Every live {@link Tracker} for one engine. Weakly held, so an instance that
 * is dropped (a `coalesce` has no scope to release it from) does not pin its
 * map for the engine's lifetime.
 */
const trackersByEngine = new WeakMap<object, Set<WeakRef<Tracker>>>();

/** Trackers already registered, so each is added once. */
const registered = new WeakSet<Tracker>();

/** Register `tracker` so compactions by any instance on `engine` keep it current. */
const track = (engine: ClientEngine, tracker: Tracker): void => {
  if (registered.has(tracker)) return;
  registered.add(tracker);
  let all = trackersByEngine.get(engine);
  if (all === undefined) {
    all = new Set();
    trackersByEngine.set(engine, all);
  }
  all.add(new WeakRef(tracker));
};

/**
 * Drop `previous` (if still compactable) and apply the renumbering it caused
 * to every tracker on the engine, so no instance is left holding an id that
 * now names a different entry.
 */
const compact = (engine: ClientEngine, previous: number): Effect.Effect<void, StoreError> =>
  // Uninterruptible: once the engine has renumbered the journal, every tracker
  // must hear about it, or a later call would drop an unrelated entry.
  Effect.uninterruptible(
    Effect.gen(function* () {
      const { renumbered } = yield* engine.dropIfPending([previous]);
      if (Array.isReadonlyArrayEmpty(renumbered)) return;
      const moves = HashMap.fromIterable(renumbered.map(({ from, to }) => [from, to] as const));
      const all = trackersByEngine.get(engine);
      if (all === undefined) return;
      Array.forEach(all, (ref) => {
        const tracker = ref.deref();
        if (tracker === undefined) {
          all.delete(ref);
          return;
        }
        Array.forEach(tracker, ([key, id]) => {
          const moved = HashMap.get(moves, id);
          if (Option.isSome(moved)) MutableHashMap.set(tracker, key, moved.value);
        });
      });
    })
  );

/** Per-key buffered state shared by `debounce`/`throttle`'s timer loops. */
interface Entry {
  latestArgs: unknown;
  /** Whether `latestArgs` has landed since the last flush for this key. */
  dirty: boolean;
}

/**
 * Runs an instance's steps one at a time, each for the user the replica belonged to when it was
 * asked for. The ids it tracks are forgotten at any change of identity, since they name another
 * client's entries now.
 */
const stepsOf = Effect.fnUntraced(function* (engine: ClientEngine, lastIdByKey: Tracker) {
  const lock = yield* Semaphore.make(1);
  const seen = yield* Effect.flatMap(engine.identityEpoch, Ref.make);

  const step = Effect.fnUntraced(function* <A, E>(run: Effect.Effect<A, E>) {
    const asked = yield* engine.identityEpoch;
    return yield* Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        const now = yield* engine.identityEpoch;
        const before = yield* Ref.getAndSet(seen, now);
        if (now.changes !== before.changes) MutableHashMap.clear(lastIdByKey);
        if (now.resets !== asked.resets) {
          return yield* new StoreError({
            message: "Paced: the replica changed hands while the call waited; it was not made",
          });
        }
        return yield* run;
      })
    );
  });
  // A timer's step. A reset took what the timer was for, so one it overtakes is `idle`.
  const tick = <A>(run: Effect.Effect<A>, idle: A) => Effect.orElseSucceed(step(run), () => idle);
  return { lock, step, tick };
});

/**
 * Journal `args` for `mutator`/`key` via `mutateWithAck`, then drop this
 * key's previously-tracked mutation id if it is still pending — the shared
 * compaction step every strategy below is built from. `lastIdByKey` is the
 * caller's own bookkeeping (not the engine's): each Paced instance tracks
 * only the ids *it* journaled, so it only ever asks to drop its own entries.
 */
const flush = Effect.fnUntraced(function* (
  engine: ClientEngine,
  mutator: string,
  lastIdByKey: Tracker,
  key: string,
  args: unknown
): Effect.fn.Return<void, MutatorError | StoreError> {
  const previous = yield* journal(engine, mutator, lastIdByKey, key, args);
  if (Option.isSome(previous)) yield* compact(engine, previous.value);
});

/** The first half of {@link flush}: answers the entry this one supersedes. */
const journal = Effect.fnUntraced(function* (
  engine: ClientEngine,
  mutator: string,
  lastIdByKey: Tracker,
  key: string,
  args: unknown
): Effect.fn.Return<Option.Option<number>, MutatorError | StoreError> {
  track(engine, lastIdByKey);
  // Journaling and remembering the id are one uninterruptible step: an
  // interrupt between them would leave an entry no tracker
  // knows, which a later compaction could renumber without anyone noticing.
  return yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const handle = yield* engine.mutateWithAck(mutator, args);

      const before = MutableHashMap.get(lastIdByKey, key);
      MutableHashMap.set(lastIdByKey, key, handle.mutationId);
      return before;
    })
  );
});

/**
 * A flush no caller awaits (debounce's trailing edge, throttle's periodic tick, a
 * reset). A write that cannot be journaled is lost, so it is reported as a problem. One
 * that is journaled but not compacted is only uncoalesced (the same "short-lived extra
 * entries" tradeoff `coalesce` always accepts), so that is logged.
 */
const flushBackground = (
  engine: ClientEngine,
  mutator: string,
  lastIdByKey: Tracker,
  key: string,
  args: unknown
): Effect.Effect<void> =>
  Effect.matchEffect(journal(engine, mutator, lastIdByKey, key, args), {
    onFailure: (error) =>
      Problems.report(new Problems.BufferedWriteLost({ mutator, key, reason: error.message })),
    onSuccess: Option.match({
      onNone: () => Effect.void,
      onSome: (previous) =>
        Effect.catch(compact(engine, previous), (error) =>
          Effect.logWarning("Paced: compaction failed; entry left journaled uncompacted", {
            mutator,
            key,
            error,
          })
        ),
    }),
  });

/**
 * Journals what `entries` holds when the instance's scope closes, and before each reset, for the
 * user who typed it. A reset then keeps the instance's lock until it is done, so nothing more is
 * buffered for them. Answers whether the scope has closed: no timer runs after that, so a
 * call must not buffer. Register it after the timers, whose own finalizer interrupts them.
 */
const settleHeld = Effect.fnUntraced(function* (
  engine: ClientEngine,
  mutator: string,
  lastIdByKey: Tracker,
  entries: MutableHashMap.MutableHashMap<string, Entry>,
  { lock, tick }: Effect.Success<ReturnType<typeof stepsOf>>
): Effect.fn.Return<Ref.Ref<boolean>, never, Scope.Scope> {
  const closed = yield* Ref.make(false);
  const settle = Effect.suspend(() => {
    const held = Array.fromIterable(entries);
    MutableHashMap.clear(entries);
    return Effect.forEach(
      held,
      ([key, { dirty, latestArgs }]) =>
        dirty ? flushBackground(engine, mutator, lastIdByKey, key, latestArgs) : Effect.void,
      { concurrency: 1, discard: true }
    );
  });
  yield* engine.beforeReset(
    Effect.acquireRelease(Semaphore.take(lock, 1), () => Semaphore.release(lock, 1)).pipe(
      Effect.andThen(settle),
      Effect.uninterruptible
    )
  );
  yield* Effect.addFinalizer(() =>
    tick(Effect.andThen(Ref.set(closed, true), settle), undefined).pipe(
      // Also when a reset overtook the step: it took what was held.
      Effect.andThen(Ref.set(closed, true))
    )
  );

  return closed;
});

/**
 * Coalesce: consecutive unpushed invocations of `mutator` for the same `key`
 * collapse to the last one. No timing — every call journals and compacts
 * immediately, so nothing is ever buffered only in memory (fully durable),
 * at the cost of a momentary extra journal entry between a call and its
 * compaction. A push claims the whole unpushed tail and compaction never
 * touches a claimed entry, so under the sync loop's default per-tick
 * auto-push only calls made in the same tick collapse: a burst spread over
 * many ticks (keystrokes) reaches the server with every call in it. Set `syncLoop.pushDebounce`
 * for a window, or use {@link debounce} or {@link throttle}, to bound it.
 */
export const coalesce: (engine: ClientEngine, mutator: string) => Effect.Effect<PacedMutation> =
  Effect.fn("legation/Paced.coalesce")(function* (engine, mutator) {
    const lastIdByKey = MutableHashMap.empty<string, number>();
    const { step } = yield* stepsOf(engine, lastIdByKey);

    const call: PacedMutation["call"] = (key, args) =>
      step(flush(engine, mutator, lastIdByKey, key, args));
    return { call };
  });

/**
 * Debounce: the first call after a quiet period journals immediately (the
 * overlay renders it right away — optimistic rendering never waits for the
 * window); every call inside the window just buffers its args and restarts
 * the trailing timer. When `duration` elapses with no further calls, the
 * latest buffered args flush once, superseding the leading entry. A 50-call
 * burst inside one window therefore produces exactly two journal writes
 * (leading + trailing) no matter how many calls landed in between — see the
 * module doc for the durability tradeoff this implies.
 */
export const debounce: (
  engine: ClientEngine,
  mutator: string,
  duration: Duration.Input
) => Effect.Effect<PacedMutation, never, Scope.Scope> = Effect.fn("legation/Paced.debounce")(
  function* (engine, mutator, duration) {
    const lastIdByKey = MutableHashMap.empty<string, number>();
    const entries = MutableHashMap.empty<string, Entry>();
    const steps = yield* stepsOf(engine, lastIdByKey);
    const { step, tick } = steps;
    // Each key's trailing timer; running a new one for a key interrupts the old.
    const timers = yield* FiberMap.make<string, void>();

    const closed = yield* settleHeld(engine, mutator, lastIdByKey, entries, steps);

    const trailing = (key: string): Effect.Effect<void> =>
      Effect.sleep(duration).pipe(
        Effect.andThen(
          tick(
            Effect.gen(function* () {
              const entry = MutableHashMap.get(entries, key);
              if (Option.isNone(entry) || !entry.value.dirty) {
                MutableHashMap.remove(entries, key);
                return;
              }
              const args = entry.value.latestArgs;
              MutableHashMap.remove(entries, key); // idle again: the next call is a fresh leading edge
              yield* flushBackground(engine, mutator, lastIdByKey, key, args);
            }),
            undefined
          )
        )
      );

    const call: PacedMutation["call"] = (key, args) =>
      step(
        Effect.gen(function* () {
          const found = MutableHashMap.get(entries, key);
          if (Option.isNone(found)) {
            // Leading edge: journal now so the overlay reflects it immediately.
            yield* flush(engine, mutator, lastIdByKey, key, args);
            if (yield* Ref.get(closed)) return;
            MutableHashMap.set(entries, key, { latestArgs: args, dirty: false });
          } else {
            // Stop the running timer first: only the restarted one may flush.
            yield* FiberMap.remove(timers, key);
            found.value.latestArgs = args;
            found.value.dirty = true;
          }
          yield* FiberMap.run(timers, key, trailing(key));
        })
      );

    return { call };
  }
);

/**
 * Throttle: like {@link debounce}'s leading edge, but the window is never
 * reset by later calls — it flushes at most once per `duration` while calls
 * keep arriving (a continuous drag emits periodic journal writes, not just
 * one at the very end), then goes idle once a window elapses with nothing new
 * buffered.
 */
export const throttle: (
  engine: ClientEngine,
  mutator: string,
  duration: Duration.Input
) => Effect.Effect<PacedMutation, never, Scope.Scope> = Effect.fn("legation/Paced.throttle")(
  function* (engine, mutator, duration) {
    const lastIdByKey = MutableHashMap.empty<string, number>();
    const entries = MutableHashMap.empty<string, Entry>();
    const steps = yield* stepsOf(engine, lastIdByKey);
    const { step, tick } = steps;
    // Each key's window loop, from its leading edge until a window passes idle.
    const windows = yield* FiberMap.make<string, void>();

    const closed = yield* settleHeld(engine, mutator, lastIdByKey, entries, steps);

    // One window: wait it out, then flush what it buffered. `true` while the key
    // is still busy, so the loop runs another window.
    const oneWindow = (key: string): Effect.Effect<boolean> =>
      Effect.sleep(duration).pipe(
        Effect.andThen(
          tick(
            Effect.gen(function* () {
              const found = MutableHashMap.get(entries, key);
              if (Option.isNone(found)) return false;
              const entry = found.value;
              if (!entry.dirty) {
                MutableHashMap.remove(entries, key); // idle: the next call is a fresh leading edge
                return false;
              }
              entry.dirty = false;
              yield* flushBackground(engine, mutator, lastIdByKey, key, entry.latestArgs);

              return true;
            }),
            false
          )
        )
      );
    const windowsOf = (key: string): Effect.Effect<void> =>
      Effect.flatMap(oneWindow(key), (busy) => (busy ? windowsOf(key) : Effect.void));

    const call: PacedMutation["call"] = (key, args) =>
      step(
        Effect.gen(function* () {
          const found = MutableHashMap.get(entries, key);
          if (Option.isNone(found)) {
            // Leading edge: journal now and start this key's window.
            yield* flush(engine, mutator, lastIdByKey, key, args);
            if (yield* Ref.get(closed)) return;
            MutableHashMap.set(entries, key, { latestArgs: args, dirty: false });
            yield* FiberMap.run(windows, key, windowsOf(key));
            return;
          }
          // A window is already running for this key: buffer, don't reset it.
          found.value.latestArgs = args;
          found.value.dirty = true;
        })
      );

    return { call };
  }
);
