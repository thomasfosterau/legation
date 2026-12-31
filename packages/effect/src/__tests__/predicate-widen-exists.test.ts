/** `Predicate.widenExists`: it holds no `Exists` and loses no row, whatever the foreign rows are. */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Predicate from "../Predicate.js";
import { pick } from "./linq/fixtures.js";

const exists = (localField: string) =>
  Predicate.exists({ collection: "other", localField, foreignField: "id" });

const leaf = Effect.fnUntraced(function* (): Effect.fn.Return<Predicate.Predicate> {
  const field = yield* pick(["a", "b"]);
  return yield* pick<Predicate.Predicate>([
    exists(field),
    exists(field),
    Predicate.always,
    Predicate.eq(field, 1),
    Predicate.isIn(field, [0, 1]),
    Predicate.isNull(field),
  ]);
});

const random = (depth: number): Effect.Effect<Predicate.Predicate> =>
  Effect.gen(function* () {
    const kind = depth === 0 ? "leaf" : yield* pick(["and", "or", "not"] as const);
    if (kind === "leaf") return yield* leaf();
    if (kind === "not") return Predicate.not(yield* random(depth - 1));
    const parts = yield* Effect.replicateEffect(random(depth - 1), yield* pick([0, 1, 2, 3]), {
      concurrency: 1,
    });

    return kind === "and" ? Predicate.and(...parts) : Predicate.or(...parts);
  });

const values = [undefined, null, 0, 1, 2];
const rows = Array.flatMap(values, (value) =>
  Array.map(values, (bound) => ({ a: value, b: bound }))
);

describe("Predicate.widenExists", () => {
  it.effect("admits every row the original admits, NULLs and Nots included", () =>
    Effect.gen(function* () {
      const predicates = yield* Effect.replicateEffect(random(3), 500, { concurrency: 1 });
      const lost = yield* Effect.filter(
        predicates,
        Effect.fnUntraced(function* (predicate) {
          const widened = Predicate.widenExists(predicate);
          if (Predicate.hasExists(widened)) return true;
          const resolved = yield* Effect.forEach(
            [[], [0], [1], [0, 1, 2]],
            (foreign) => Predicate.resolveExists(predicate, () => Effect.succeed(foreign)),
            { concurrency: 1 }
          );

          return Array.some(resolved, (exact) =>
            Array.some(rows, (row) => Predicate.test(exact, row) && !Predicate.test(widened, row))
          );
        }),
        { concurrency: 1 }
      );
      expect(lost).toEqual([]);
    }).pipe(Random.withSeed("widen exists"))
  );

  it("keeps what narrows the rows beside an exists", () => {
    const done = Predicate.eq("done", true);
    expect(Predicate.widenExists(Predicate.and(done, exists("a")))).toEqual(done);
    expect(Predicate.widenExists(Predicate.and(done, Predicate.not(exists("a"))))).toEqual(done);
  });
});
