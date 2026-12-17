/**
 * `SqlBackend` over a column declared `instant` that the database stores as a
 * `timestamptz`: a driver gives it as a `Date`, `row_to_json` as offset text in
 * the session's zone. The backend's local finishing (`Predicate.test`, then
 * `Subset.comparator`) must agree with the exact `WHERE` on both paths, so the
 * rows are decoded to ADR-0028's fixed `Date#toISOString` text. The fake
 * executor answers every statement with every row, so what is asserted here is
 * the local step alone; `pg-executor.test.ts` runs the same over PostgreSQL.
 */
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Mutation, Predicate } from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import * as Sql from "../../sql/Sql.js";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { defined } from "../defined.js";
import { ClientGroupId, RowId } from "../../Protocol.js";

const context = { clientGroupId: ClientGroupId.make("g") };

/** A backend whose driver answers `evaluate` with `driver` and the batched statement with `json`. */
const makeBackend = (driver: ReadonlyArray<SqlBackend.SqlRow>, json: ReadonlyArray<string>) =>
  SqlBackend.make({
    executor: {
      query: (fragment) =>
        Effect.succeed(
          fragment.text.includes("row_to_json") ? json.map((row) => ({ subset: 0, row })) : driver
        ),
      run: () => Effect.void,
      transaction: (effect) => effect,
    },
    dialect: Sql.postgres,
    tables: {
      events: { table: "events", versionColumn: "version", kinds: { at: "instant" } },
    },
    mutators: Mutation.registry([]).mutators,
    handlers: {},
  });

/** The `Date` a driver gives for a `timestamptz`. */
const instant = (iso: string) => DateTime.toDateUtc(DateTime.makeUnsafe(iso));

// Jan 2 (a Tuesday) and Jan 5 (a Friday): weekday-name order is the reverse
// of chronological order.
const driverRows = [
  { id: "late", version: 1, at: instant("2024-01-05T10:00:00.000Z") },
  { id: "early", version: 1, at: instant("2024-01-02T10:00:00.000Z") },
];
// The same instants as `row_to_json` renders them in a session at +11:00.
const jsonRows = [
  `{"id":"late","version":1,"at":"2024-01-05T21:00:00+11:00"}`,
  `{"id":"early","version":1,"at":"2024-01-02T21:00:00+11:00"}`,
];

const ordered = Subset.make({
  collection: "events",
  where: Predicate.gte("at", "2024-01-02T10:00:00.000Z"),
  orderBy: [{ field: "at", direction: "asc" }],
  limit: 2,
});

describe("SqlBackend over a timestamptz instant", () => {
  it.effect("evaluate keeps the rows the WHERE matched and orders them chronologically", () =>
    Effect.gen(function* () {
      const backend = makeBackend(driverRows, []);
      expect(yield* backend.evaluate(context, ordered)).toEqual([
        { id: "early", version: 1 },
        { id: "late", version: 1 },
      ]);
    })
  );

  it.effect("evaluateMany reads offset text as the same instants", () =>
    Effect.gen(function* () {
      const backend = makeBackend(driverRows, jsonRows);
      const evaluateMany = defined(backend.evaluateMany);
      const exact = Subset.make({
        collection: "events",
        where: Predicate.eq("at", "2024-01-05T10:00:00.000Z"),
      });
      // The fake answers every arm as subset 0, so each pull holds one subset.
      expect(yield* evaluateMany(context, [ordered])).toEqual([
        [
          { id: "early", version: 1 },
          { id: "late", version: 1 },
        ],
      ]);
      expect(yield* evaluateMany(context, [exact])).toEqual([[{ id: "late", version: 1 }]]);
    })
  );

  it.effect("getRows carries the instant in the fixed format", () =>
    Effect.gen(function* () {
      const [first] = yield* makeBackend(driverRows, []).getRows(context, "events", [
        RowId.make("late"),
      ]);
      expect(first?.value).toEqual({ id: "late", version: 1, at: "2024-01-05T10:00:00.000Z" });
    })
  );
});
