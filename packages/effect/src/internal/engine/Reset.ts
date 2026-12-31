/**
 * Reset
 *
 * The identity boundary at runtime. The transition rule itself lives in
 * `Identity`, so this and the store's open-time check are the same decision
 * applied at two moments: a sign-out mid-session and a reload under a new
 * session must not disagree about whether the replica survives.
 *
 * On a `Reset` the order matters: journal the input held outside the engine, then
 * quarantine the journal and the local rows (nothing is destroyed, and the
 * entries leave the keyspace `push` reads), then drop the confirmed rows,
 * the cookie and the session's subscriptions. The stamp is written last, so an
 * interrupted reset leaves the store stamped for the superseded identity and
 * the next open re-runs the whole transition rather than trusting a
 * half-applied one.
 *
 * No request spans a reset: the gate interrupts the ones in flight and drops
 * their answers, which belong to the superseded identity.
 *
 * This module is private.
 */

import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import type {
  ClientEngine,
  Replicas,
  ResetOptions,
  ResetOutcome,
  ViewChange,
} from "../../ClientEngine.js";
import type { ClientStore } from "../../ClientStore.js";
import * as Defined from "../../Defined.js";
import type { StoreError } from "../../Errors.js";
import * as Identity from "../../Identity.js";
import type { Mutation } from "../../Protocol.js";
import type { IdentityGate } from "../IdentityGate.js";
import type { Overlay } from "./Overlay.js";
import { REBUILD } from "./Overlay.js";

interface ResetDeps {
  /** Ends the requests in flight, and holds their answers off while the reset runs. */
  readonly gate: Pick<IdentityGate, "supersede">;
  /** One reset at a time, from holding the input to its end. */
  readonly turn: Semaphore.Semaphore;
  /**
   * `ClientEngine.beforeReset`: journals the input held outside the engine, and keeps more from
   * being taken for the life of the scope.
   */
  readonly holdInput: Effect.Effect<void, never, Scope.Scope>;
  /** {@link Identity.transitionOf}, under the app's options. */
  readonly transitionTo: (
    identity: Identity.Fingerprint,
    options?: ResetOptions
  ) => Effect.Effect<
    { readonly current: Identity.Fingerprint; readonly transition: Identity.Transition },
    StoreError
  >;
  /** Fails for a reset that was asked for wrongly, which must leave the engine as it was. */
  readonly check: (
    identity: Identity.Fingerprint,
    options: ResetOptions
  ) => Effect.Effect<unknown, StoreError>;
  /** The replicas of a device that holds several accounts: moving between them is then the reset. */
  readonly accounts?: Pick<Replicas, "move" | "sendFirst" | "prepare">;
  /** Reads into memory what the engine keeps of a replica it has not run on yet. */
  readonly adoptReplica: Effect.Effect<void>;
  /** Counts the change of identity (`ClientEngine.identityEpoch`), before anything moves. */
  readonly countChange: (transition: "Upgrade" | "Reset") => Effect.Effect<void>;
  /** Drops the connections opened under the superseded session. */
  readonly renewTransport: Effect.Effect<void>;
  /** `EngineOptions.identityScoped`'s `adopt`: what the app keeps beside the replica. */
  readonly adoptBeside: (identity: Identity.Fingerprint) => Effect.Effect<void, StoreError>;
  readonly store: Pick<
    ClientStore,
    | "setIdentity"
    | "quarantinePending"
    | "releaseQuarantine"
    | "quarantines"
    | "clearUnpulled"
    | "clearCookie"
    | "pendingMutations"
    | "clearLocalRows"
  >;
  readonly overlay: Pick<Overlay, "state" | "invalidate">;
  /** Drops every confirmed row, under the overlay's lock. */
  readonly clearConfirmedRows: Effect.Effect<void, StoreError>;
  /**
   * Forgets the superseded identity's session: its subscriptions, restored
   * windows and totals, and its outstanding outcome deferreds.
   */
  readonly forgetSession: Effect.Effect<void>;
  /** Moves the scoped client id to the new identity, so its mutations get their own id sequence. */
  readonly switchClient: (identity: Identity.Fingerprint) => Effect.Effect<void>;
  /** Reseeds the per-mutation state map from the journal as it now stands. */
  readonly reseedStates: (pending: ReadonlyArray<Mutation>) => Effect.Effect<void>;
  readonly sampleJournalDepth: Effect.Effect<void>;
  readonly publishChange: (change: ViewChange) => Effect.Effect<void>;
}

/** Builds the engine's `reset`. */
export const make = (deps: ResetDeps): ClientEngine["reset"] => {
  const { store } = deps;
  const { lock, unpulled, formsInFlight, sealed } = deps.overlay.state;
  // The journal and the confirmed rows both moved: reseed the keyed
  // state map from what is actually pending now, drop the materialized
  // overlay, and reveal the whole thing with one unscoped rebuild.
  const reveal = Effect.fnUntraced(function* () {
    yield* deps.reseedStates(yield* store.pendingMutations);
    yield* deps.overlay.invalidate;
    yield* deps.sampleJournalDepth;
    yield* deps.publishChange(REBUILD);
  });
  // Another account's replica takes the last one's place, which `move` has kept or locked.
  const moveTo = Effect.fnUntraced(function* (
    accounts: Pick<Replicas, "move">,
    next: Identity.Fingerprint,
    options: ResetOptions,
    from: { readonly current: Identity.Fingerprint; readonly transition: "Upgrade" | "Reset" }
  ): Effect.fn.Return<ResetOutcome, StoreError> {
    yield* deps.countChange(from.transition);
    // Under the overlay's lock, so no read takes half its rows from each replica.
    const { quarantined, released } = yield* Semaphore.withPermit(
      lock,
      accounts.move(next, options).pipe(Effect.tap(() => Ref.set(formsInFlight, [])))
    );
    if (from.transition === "Reset") yield* deps.forgetSession;
    yield* deps.overlay.invalidate;
    yield* deps.adoptReplica;
    // After the move, as the connection it opens is the new account's.
    yield* deps.renewTransport;
    yield* deps.adoptBeside(next);
    yield* deps.switchClient(next);
    yield* Ref.set(sealed, false);
    yield* reveal();

    return {
      transition: from.transition,
      ...Defined.fields({
        quarantinedUnder: quarantined > 0 ? from.current : undefined,
      }),
      quarantined,
      released,
    };
  });
  const resetTo = Effect.fnUntraced(function* (next: Identity.Fingerprint, options: ResetOptions) {
    const { current, transition } = yield* deps.transitionTo(next, options);
    if (deps.accounts !== undefined && transition !== "Unchanged") {
      return yield* moveTo(deps.accounts, next, options, { current, transition });
    }
    if (transition !== "Unchanged") yield* deps.countChange(transition);
    // First, so no request made for the new identity goes out as the old one.
    if (transition !== "Unchanged") yield* deps.renewTransport;
    const quarantined =
      transition === "Reset"
        ? yield* Effect.gen(function* () {
            const count = yield* store.quarantinePending(current);
            // The unpulled tail's effects belong to the superseded identity's rows,
            // which are cleared just below, so the tail goes with them.
            yield* Semaphore.withPermit(
              lock,
              store.clearUnpulled.pipe(
                Effect.andThen(Ref.set(unpulled, [])),
                Effect.andThen(Ref.set(formsInFlight, []))
              )
            );
            // The cookie before the rows it vouches for: rows gone with it kept, by a reset that fails
            // here, would never be sent again to the user they belong to.
            yield* store.clearCookie;
            yield* deps.clearConfirmedRows;
            // Local rows are the superseded identity's too (ADR-0038 §4), and set aside with the
            // journal above. Whatever a store left in place must not reach the next identity.
            yield* store.clearLocalRows;
            yield* deps.forgetSession;
            // Before the stamp, so no view holds the superseded identity's rows after it.
            yield* deps.overlay.invalidate;

            return count;
          })
        : 0;
    yield* deps.adoptBeside(next);
    if (transition !== "Unchanged") {
      yield* store.setIdentity(next);
      // Journal entries already written keep the client id they were
      // authored under, and push under it: each ledger stays contiguous.
      yield* deps.switchClient(next);
    }
    // Every branch, `Unchanged` included: re-signing in is what makes an
    // identity's own quarantined entries pushable again, and running it
    // unconditionally also closes the window where a reset was
    // interrupted between stamping and releasing.
    const held = (yield* store.quarantines).includes(next);
    const released = yield* store.releaseQuarantine(next);
    const unfinished = yield* Ref.getAndSet(sealed, false);
    if (transition === "Unchanged" && !held && !unfinished) {
      return { transition, quarantined: 0, released: 0 };
    }
    yield* reveal();

    return {
      transition,
      ...Defined.fields({ quarantinedUnder: transition === "Reset" ? current : undefined }),
      quarantined,
      released,
    };
  });
  // Whose rows and writes the store holds after a failure is not known, so the engine shuts until
  // a reset succeeds, as a store that fails to open for its identity is sealed.
  const seal = Ref.set(sealed, true).pipe(
    Effect.andThen(deps.reseedStates([])),
    Effect.andThen(deps.overlay.invalidate),
    Effect.andThen(deps.publishChange(REBUILD))
  );
  return Effect.fn("legation/ClientEngine.reset")((next, options = {}) =>
    Effect.gen(function* () {
      yield* deps.check(next, options);
      // Before the gate ends the session, or the engine would refuse to journal it. A transition
      // that cannot be read fails the reset below, which is no reason to lose the input.
      const { transition } = yield* Effect.orElseSucceed(deps.transitionTo(next, options), () => ({
        transition: "Reset" as const,
      }));
      if (transition === "Reset") yield* deps.holdInput;
      const { accounts } = deps;
      if (accounts !== undefined) yield* accounts.sendFirst(next, options);
      const outcome = yield* deps.gate.supersede(
        (accounts?.prepare(next, options) ?? Effect.void).pipe(
          Effect.matchEffect({
            // Nothing has moved, so the session goes on as it was.
            onFailure: (error) =>
              Effect.flatMap(Ref.get(sealed), (isShut) =>
                isShut ? Effect.fail(error) : Effect.succeed(Result.fail(error))
              ),
            onSuccess: () =>
              Effect.map(resetTo(next, options).pipe(Effect.onError(() => seal)), Result.succeed),
          })
        )
      );
      return yield* Effect.fromResult(outcome);
    }).pipe(Effect.scoped, Semaphore.withPermit(deps.turn))
  );
};
