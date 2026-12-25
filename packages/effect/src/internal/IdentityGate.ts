/**
 * IdentityGate
 *
 * Keeps what a request brings back with the identity it was sent under. A
 * request runs in a session; a reset ends the session, so a request still in
 * flight is interrupted and an answer already back is dropped rather than
 * written to the next identity's replica. A reset that fails leaves the gate shut:
 * nothing is sent or written until another one succeeds.
 *
 * This module is private.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/** The identity changed while the work was under way: it is started again, under the new one. */
export class Superseded extends Schema.TaggedError<Superseded, { readonly brand: unique symbol }>()(
  "Superseded",
  {}
) {}

/** One identity's time in the replica: open until a reset. */
export interface Session {
  readonly ended: Deferred.Deferred<void>;
}

/** The boundary a replica's requests and its reset share. */
export interface IdentityGate {
  /**
   * The session in force, once a running reset is done, or a failed one was
   * done again. Enter it before reading anything a request is built from (the
   * cookie, the journal).
   */
  readonly enter: Effect.Effect<Session>;
  /** Make a write in the session in force now: one a reset overtakes is refused, not made after it. */
  readonly writing: <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Superseded, R>;
  /** Run a request, interrupted when the session ends. */
  readonly during: <A, E, R>(
    session: Session,
    request: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | Superseded, R>;
  /** Write what a request brought back, unless its session has ended. A reset waits for it. */
  readonly settle: <A, E, R>(
    session: Session,
    write: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | Superseded, R>;
  /** Run a write that checks for itself what it applies to. A reset waits for it. */
  readonly exclusively: <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * End the session and run the reset, with no request of the old one running or settling. The
   * next session opens when it succeeds. It runs to its end once begun.
   */
  readonly supersede: <A, E, R>(reset: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

const newSession: Effect.Effect<Session> = Effect.map(Deferred.make<void>(), (ended) => ({
  ended,
}));

/** Run `effect` unless its session has ended. */
const whileOpen = <A, E, R>(
  session: Session,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | Superseded, R> =>
  Effect.flatMap(Deferred.isDone(session.ended), (ended): Effect.Effect<A, E | Superseded, R> =>
    ended ? Effect.fail(new Superseded()) : effect
  );

/** Build a gate with a session open. */
export const make: Effect.Effect<IdentityGate> = Effect.all(
  { lock: Semaphore.make(1), current: Effect.flatMap(newSession, Ref.make) },
  { concurrency: 1 }
).pipe(
  Effect.map(({ lock, current }) => {
    const ready = Latch.makeUnsafe(true);
    const end = Effect.flatMap(Ref.get(current), ({ ended }) => Deferred.succeed(ended, undefined));
    const open = Effect.flatMap(newSession, (next) => Ref.set(current, next)).pipe(
      Effect.andThen(ready.open)
    );
    const settle: IdentityGate["settle"] = (session, write) =>
      Semaphore.withPermit(lock, whileOpen(session, write));
    return {
      enter: Effect.andThen(ready.await, Semaphore.withPermit(lock, Ref.get(current))),
      writing: (write) => Effect.flatMap(Ref.get(current), (session) => settle(session, write)),
      during: (session, request) =>
        whileOpen(
          session,
          Effect.raceFirst(
            request,
            Effect.flatMap(Deferred.await(session.ended), () => Effect.fail(new Superseded()))
          )
        ),
      settle,
      exclusively: (write) => Semaphore.withPermit(lock, write),
      // Ended at once, so no request holds the reset up, and again under the lock, for a
      // session another reset opened meanwhile. The next opens only once this one is done:
      // whoever enters before then holds an ended session, and starts again.
      supersede: (reset) =>
        Effect.andThen(
          end,
          Semaphore.withPermit(
            lock,
            Effect.uninterruptible(
              ready.close.pipe(
                Effect.andThen(end),
                Effect.andThen(reset),
                Effect.tap(() => open)
              )
            )
          )
        ),
    } satisfies IdentityGate;
  })
);

/** Whether a failure is that the identity changed. */
export const isSuperseded = Schema.is(Superseded);

/** Run `work` again, from the start, each time a reset ends the session it ran in. */
export const restarting = <A, E, R>(
  work: Effect.Effect<A, E | Superseded, R>
): Effect.Effect<A, E, R> =>
  Effect.matchEffect(work, {
    onSuccess: (value) => Effect.succeed(value),
    onFailure: (error) => (isSuperseded(error) ? restarting(work) : Effect.fail(error)),
  });
