import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EngineNamedQueries from "../internal/engine/NamedQueries.js";
import * as Predicate from "../Predicate.js";
import * as Query from "../Query.js";
import * as Subset from "../Subset.js";

const Args = Schema.Struct({ isDone: Schema.Boolean, limit: Schema.Finite });
const byDone = Query.make("todos/byDone", Args);
const queries = Query.registry([
  {
    query: byDone,
    local: (args: typeof Args.Type) =>
      Subset.make({
        collection: "todos",
        where: Predicate.eq("isDone", args.isDone),
        limit: args.limit,
      }),
  },
]);

describe("NamedQueries", () => {
  it.effect("keys entries by encoded args, so reordered args are one subscription", () =>
    Effect.gen(function* () {
      const named = yield* EngineNamedQueries.make(queries);
      yield* named.subscribe("todos/byDone", { isDone: true, limit: 5 });
      yield* named.subscribe("todos/byDone", { limit: 5, isDone: true });
      yield* named.subscribe("todos/byDone", { isDone: false, limit: 5 });
      expect(yield* named.entries).toHaveLength(2);

      yield* named.unsubscribe("todos/byDone", { limit: 5, isDone: true });
      expect((yield* named.entries).map((entry) => entry.argsEncoded)).toEqual([
        { isDone: false, limit: 5 },
      ]);
    })
  );

  it.effect("rejects an unknown query or invalid args without touching the registry", () =>
    Effect.gen(function* () {
      const named = yield* EngineNamedQueries.make(queries);
      const unknown = yield* Effect.flip(named.subscribe("todos/missing", {}));
      const invalid = yield* Effect.flip(named.subscribe("todos/byDone", { isDone: "yes" }));
      expect([unknown._tag, invalid._tag]).toEqual(["QueryError", "QueryError"]);
      expect(yield* named.entries).toEqual([]);
    })
  );

  it.effect("resolves an entry whose args no longer decode to None", () =>
    Effect.gen(function* () {
      const named = yield* EngineNamedQueries.make(queries);
      yield* named.subscribe("todos/byDone", { isDone: true, limit: 5 });
      const [subset] = yield* named.subsets;
      expect(
        Option.map(Option.fromUndefinedOr(subset).pipe(Option.flatten), (state) => state.limit)
      ).toEqual(Option.some(5));
      expect(yield* named.resolve({ name: "todos/byDone", argsEncoded: { isDone: 1 } })).toEqual(
        Option.none()
      );

      yield* named.clear;
      expect(yield* named.subsets).toEqual([]);
    })
  );
});
