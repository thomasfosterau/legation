/**
 * Grace
 *
 * Keyed idle timers: hold a released key for a time to live, then run its
 * expiry, unless it is taken back first. Shared by `Subscriptions` and the
 * Client's window ledger. This module is private.
 */

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";

/** Pending expiries by key. */
export interface Grace {
  /**
   * Run `expire` once `ttl` has passed on the `Clock`, replacing any expiry
   * already pending for `key`. A zero `ttl` runs it now. `expire` must check
   * that the key is still released, since a take-back can race the timer.
   */
  readonly hold: (
    key: string,
    ttl: Duration.Duration,
    expire: Effect.Effect<void>
  ) => Effect.Effect<void>;
  /** Cancel the expiry pending for `key`, if any. */
  readonly cancel: (key: string) => Effect.Effect<void>;
  /** Cancel every pending expiry, without running them. */
  readonly cancelAll: Effect.Effect<void>;
}

/**
 * Build a set of keyed expiries. The timers run detached, so whoever owns the
 * keys calls {@link Grace.cancelAll} when it closes.
 */
export const make = (): Grace => {
  const timers = MutableHashMap.empty<string, Fiber.Fiber<void>>();
  const cancel = (key: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const timer = MutableHashMap.get(timers, key);
      MutableHashMap.remove(timers, key);
      return Option.match(timer, {
        onNone: () => Effect.void,
        onSome: (fiber) => Fiber.interrupt(fiber),
      });
    });
  const hold = (key: string, ttl: Duration.Duration, expire: Effect.Effect<void>) =>
    cancel(key).pipe(
      Effect.andThen(
        Duration.isZero(ttl)
          ? expire
          : Effect.forkDetach(
              Effect.sleep(ttl).pipe(
                // Leave the map before expiring, so a cancel from here on finds
                // nothing to interrupt and `expire` runs whole.
                Effect.andThen(Effect.sync(() => MutableHashMap.remove(timers, key))),
                Effect.andThen(Effect.uninterruptible(expire))
              )
            ).pipe(
              Effect.flatMap((fiber) => Effect.sync(() => MutableHashMap.set(timers, key, fiber)))
            )
      ),
      Effect.asVoid
    );
  const cancelAll = Effect.suspend(() => {
    const fibers = Array.from(MutableHashMap.values(timers));
    MutableHashMap.clear(timers);
    return Fiber.interruptAll(fibers);
  });
  return { hold, cancel, cancelAll };
};
