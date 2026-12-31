/**
 * Undo
 *
 * An optional, additive undo/redo module layered over anything that can
 * `mutate(name, args)` — no engine surgery. It follows the
 * *paired-intents* design (the `@rocicorp/undo` shape): the caller supplies
 * both directions of a change at run time, and undo/redo replay through the
 * supplied handle's ordinary `mutate` pipeline — a `ClientEngine`, a
 * `Client`, or a test double all satisfy {@link MutateHandle} structurally.
 * Because they are just mutations, undo and redo are
 * optimistic, journaled, rebased, and offline-safe like any other write —
 * the module adds only the in-memory history.
 *
 * `ClientEngine.mutate` and `Client.mutate` do not share an error channel
 * (the engine fails with its mutator/store union, the Client with its
 * narrower view error), so both {@link MutateHandle} and {@link UndoManager}
 * are generic in that error type: whatever the supplied handle's `mutate`
 * fails with is what `run`/`undo`/`redo` fail with, unchanged.
 *
 * History is a per-client, in-memory pair of stacks (one manager per handle).
 * It does not survive a reload; the journal (which does) still carries any
 * pending undo/redo mutations to the backend.
 *
 * ## One user's history
 *
 * An entry holds what one user wrote, and often a row they could read. When the
 * handle can say its replica changed hands ({@link MutateHandle.identityEpoch},
 * which a `ClientEngine` and a `Client` do), the manager forgets its history at
 * a reset. Over any other handle, call {@link UndoManager.clear} as users change.
 *
 * ## Paired intents
 *
 * Each {@link UndoEntry} names the mutator + args to run now (`execute`) and the
 * mutator + args that reverse it (`undo`). The caller captures whatever the
 * reversal needs at run time — crucially, the *pre-delete value*: read the row
 * from the local view, then `run({ execute: delete, undo: set(capturedValue) })`
 * so an undo re-creates the row exactly.
 *
 * ## Grouping
 *
 * {@link UndoManager.group} coalesces every `run` made while its effect runs
 * into ONE composite step: a single `undo` replays each member's `undo` in
 * reverse order, a single `redo` replays each member's `execute` in order.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/** A mutator invocation: the name and (decoded) args handed to `mutate`. */
export interface MutationIntent {
  readonly mutator: string;
  readonly args: unknown;
}

/**
 * A reversible action as a pair of intents: `execute` applies it, `undo`
 * reverses it. Both replay through `ClientEngine.mutate`, so both are
 * optimistic, journaled, and rebased.
 */
export interface UndoEntry {
  readonly execute: MutationIntent;
  readonly undo: MutationIntent;
}

/** One history step: a single `run`, or a whole {@link UndoManager.group}. */
type Step = ReadonlyArray<UndoEntry>;

/** The in-memory history: the undo stack and the redo stack (top = last). */
interface History {
  readonly undo: ReadonlyArray<Step>;
  readonly redo: ReadonlyArray<Step>;
}

const EMPTY_HISTORY: History = { undo: [], redo: [] };

/**
 * The structural shape {@link make} needs: anything that can run a named
 * mutation. A `ClientEngine` and a `Client` both satisfy this — with
 * different error channels, hence the type parameter.
 */
export interface MutateHandle<E> {
  readonly mutate: (mutator: string, args: unknown) => Effect.Effect<void, E>;
  /** How often the replica was reset for another user; compared before each operation. */
  readonly identityEpoch?: Effect.Effect<{ readonly resets: number }>;
}

/**
 * A per-client undo/redo manager over a {@link MutateHandle}. Every operation
 * runs through the handle's `mutate` pipeline, so a failed mutation surfaces
 * as `E` — the handle's own error type; the manager itself only owns the
 * in-memory history and the grouping flag.
 */
export interface UndoManager<E> {
  /**
   * Run an entry's `execute` through `mutate`, push it onto the undo stack, and
   * clear the redo stack (a new action invalidates any redo). Inside a
   * {@link group}, the entry is instead accumulated into the group's step.
   */
  readonly run: (entry: UndoEntry) => Effect.Effect<void, E>;
  /**
   * Pop the top undo step, replay its members' `undo` intents (in reverse order
   * for a group), and push it onto the redo stack. A no-op when the undo stack
   * is empty.
   */
  readonly undo: Effect.Effect<void, E>;
  /**
   * Pop the top redo step, replay its members' `execute` intents (in order for a
   * group), and push it back onto the undo stack. A no-op when the redo stack is
   * empty.
   */
  readonly redo: Effect.Effect<void, E>;
  /** Forget the whole history. */
  readonly clear: Effect.Effect<void>;
  /** Whether an undo is currently possible. */
  readonly canUndo: Effect.Effect<boolean>;
  /** Whether a redo is currently possible. */
  readonly canRedo: Effect.Effect<boolean>;
  /** Observable {@link canUndo} for bindings (emits now, then on every change). */
  readonly canUndoChanges: Stream.Stream<boolean>;
  /** Observable {@link canRedo} for bindings (emits now, then on every change). */
  readonly canRedoChanges: Stream.Stream<boolean>;
  /**
   * Coalesce every `run` made while `effect` runs into a single undo step. The
   * effect's own result, errors, and requirements pass through unchanged.
   * Nested groups fold into the outermost one.
   */
  readonly group: <A, E2, R>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, R>;
}

/**
 * Build an {@link UndoManager} over any {@link MutateHandle} — a
 * `ClientEngine`, a `Client`, or a test double. History is in-memory, so
 * nothing needs a scope; the manager lives as long as the reference is held.
 * The manager's error type is inferred from the handle's `mutate`, so a
 * `ClientEngine` yields the same mutator/store union it always has, and a
 * `Client` yields its narrower view error.
 */
export const make = <E>(handle: MutateHandle<E>): Effect.Effect<UndoManager<E>> => {
  const runIntent = (intent: MutationIntent): Effect.Effect<void, E> =>
    handle.mutate(intent.mutator, intent.args);

  // Replay a step's members: undo runs the `undo` intents in reverse order,
  // redo runs the `execute` intents in order — the mirror of one another.
  const replay = Effect.fn("legation/Undo.replay")(function* (
    step: Step,
    direction: "undo" | "redo"
  ): Effect.fn.Return<void, E> {
    const ordered = direction === "undo" ? Array.reverse(step) : step;
    yield* Effect.forEach(
      ordered,
      (entry) => runIntent(direction === "undo" ? entry.undo : entry.execute),
      { concurrency: 1, discard: true }
    );
  });

  return Effect.gen(function* () {
    const history = yield* SubscriptionRef.make<History>(EMPTY_HISTORY);
    // The current group's accumulator, or `None` when not grouping.
    const groupBuffer = yield* Ref.make(Option.none<ReadonlyArray<UndoEntry>>());

    const resets = Effect.map(
      handle.identityEpoch ?? Effect.succeed({ resets: 0 }),
      (epoch) => epoch.resets
    );
    const seen = yield* Ref.make(yield* resets);
    const clear = Ref.update(groupBuffer, Option.as<ReadonlyArray<UndoEntry>>([])).pipe(
      Effect.andThen(SubscriptionRef.set(history, EMPTY_HISTORY))
    );
    // Forget the last user's history before anything reads it; answers the epoch it was read in.
    const current = Effect.tap(resets, (now) =>
      Effect.flatMap(Ref.getAndSet(seen, now), (before) => (before === now ? Effect.void : clear))
    );
    // Keep what a mutation did only if the user who made it is still here once it is journaled.
    const unlessReset = (since: number, keep: Effect.Effect<void>) =>
      Effect.flatMap(current, (now) => (now === since ? keep : Effect.void));

    // Push a completed step; a new action always clears the redo stack.
    const pushStep = (step: Step): Effect.Effect<void> =>
      SubscriptionRef.update(history, (h) => ({ undo: [...h.undo, step], redo: [] }));

    // Record an executed entry: accumulate into the open group, else push it as
    // its own one-member step.
    const record = (entry: UndoEntry): Effect.Effect<void> =>
      Ref.get(groupBuffer).pipe(
        Effect.flatMap((buffer) =>
          Option.isNone(buffer)
            ? pushStep([entry])
            : Ref.set(groupBuffer, Option.some([...buffer.value, entry]))
        )
      );

    const run: UndoManager<E>["run"] = (entry) =>
      Effect.flatMap(current, (since) =>
        runIntent(entry.execute).pipe(Effect.andThen(unlessReset(since, record(entry))))
      );

    // Pop the top of one stack without touching the other; `None` when empty.
    const take = (from: "undo" | "redo"): Effect.Effect<Option.Option<Step>> =>
      SubscriptionRef.modify(history, (h): readonly [Option.Option<Step>, History] => {
        const stack = h[from];
        const top = Array.last(stack);
        return Option.isNone(top) ? [top, h] : [top, { ...h, [from]: stack.slice(0, -1) }];
      });

    const pushOnto = (onto: "undo" | "redo", step: Step): Effect.Effect<void> =>
      SubscriptionRef.update(history, (h) => ({ ...h, [onto]: [...h[onto], step] }));

    // Pop `from`, replay it, then push it `onto` the opposite stack. Empty → no-op.
    const step = (from: "undo" | "redo", onto: "undo" | "redo"): Effect.Effect<void, E> =>
      Effect.flatMap(current, (since) =>
        Effect.flatMap(take(from), (popped) =>
          Option.isNone(popped)
            ? Effect.void
            : replay(popped.value, from).pipe(
                Effect.andThen(unlessReset(since, pushOnto(onto, popped.value)))
              )
        )
      );

    const canUndo = Effect.andThen(current, SubscriptionRef.get(history)).pipe(
      Effect.map((h) => Array.isReadonlyArrayNonEmpty(h.undo))
    );
    const canRedo = Effect.andThen(current, SubscriptionRef.get(history)).pipe(
      Effect.map((h) => Array.isReadonlyArrayNonEmpty(h.redo))
    );

    const observe = (project: (h: History) => boolean): Stream.Stream<boolean> =>
      SubscriptionRef.changes(history).pipe(Stream.map(project), Stream.changes);

    // Flush the open group as one step (nothing to push for an empty group).
    const flushGroup: Effect.Effect<void> = Ref.get(groupBuffer).pipe(
      Effect.flatMap((buffer) =>
        Option.isSome(buffer) && Array.isReadonlyArrayNonEmpty(buffer.value)
          ? pushStep(buffer.value)
          : Effect.void
      )
    );

    const group: UndoManager<E>["group"] = (effect) =>
      Ref.get(groupBuffer).pipe(
        Effect.flatMap((existing) =>
          // Already grouping → join the outer group; its members keep accumulating.
          Option.isSome(existing)
            ? effect
            : Ref.set(groupBuffer, Option.some<ReadonlyArray<UndoEntry>>([])).pipe(
                Effect.andThen(effect),
                Effect.tap(() => flushGroup),
                Effect.ensuring(Ref.set(groupBuffer, Option.none()))
              )
        )
      );

    return {
      run,
      undo: step("undo", "redo"),
      redo: step("redo", "undo"),
      clear,
      canUndo,
      canRedo,
      canUndoChanges: observe((h) => Array.isReadonlyArrayNonEmpty(h.undo)),
      canRedoChanges: observe((h) => Array.isReadonlyArrayNonEmpty(h.redo)),
      group,
    } satisfies UndoManager<E>;
  });
};
