import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestFailure } from "./test-failure.js";

/**
 * Poll `read` until `until` holds, every 5 ms of real time for up to 2
 * seconds by default, so a missed change fails the test rather than hanging
 * it and a slow host only slows it. Use under `it.live`.
 *
 * For a "nothing happened" assertion, wait for a sentinel instead of for
 * time: make a later change the same observer must report, wait for it, and
 * then check that nothing arrived before it.
 */
export const eventually = <A, E = never, R = never>(
  read: Effect.Effect<A, E, R>,
  until: (value: A) => boolean,
  options?: { readonly attempts?: number; readonly every?: Duration.Input }
): Effect.Effect<A, E, R> => {
  const every = options?.every ?? Duration.millis(5);
  const poll = (remaining: number): Effect.Effect<A, E, R> =>
    Effect.flatMap(read, (value) => {
      if (until(value)) return Effect.succeed(value);
      if (remaining <= 1) {
        return Effect.die(new TestFailure({ message: "eventually: condition never held" }));
      }
      return Effect.andThen(Effect.sleep(every), poll(remaining - 1));
    });
  return poll(options?.attempts ?? 400);
};
