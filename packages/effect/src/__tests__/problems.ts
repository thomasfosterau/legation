import * as Effect from "effect/Effect";
import * as Problems from "../Problems.js";

/**
 * Run `use` with a recording {@link Problems.Problems} sink: every problem it
 * reports lands in the array `use` is handed.
 */
export const withProblems = <A, E, R>(
  use: (problems: ReadonlyArray<Problems.Any>) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> => {
  const problems: Array<Problems.Any> = [];
  return Effect.provideService(use(problems), Problems.Problems, (problem) => {
    problems.push(problem);
  });
};
