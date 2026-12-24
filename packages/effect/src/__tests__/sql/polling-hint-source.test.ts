/**
 * PollingHintSource: the polling source reads a cheap change-detector per
 * table on an interval and publishes a value-less `ChangeHint` for a collection
 * whose detector moved between polls — the baseline poll never emits, and an
 * unchanged detector never emits. A final integration test proves the poke
 * reaches a subscribed group through the SyncServer fan-out loop, with no
 * app-authored hint.
 *
 * Polls happen on a forked fibre on a real interval, so the suite uses
 * `it.live` (wall time) with a short interval and real-timer settles/races,
 * mirroring `fanout-matching.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as MutableHashSet from "effect/MutableHashSet";
import * as TestClock from "effect/testing/TestClock";
import { Authorization, Backend, BackendError, MemoryBackend } from "@thomasfosterau/legation";
import {
  Cvr,
  HintSource,
  InvalidationBus,
  Subset,
  SyncServer,
  Telemetry,
} from "@thomasfosterau/legation/internal";
import * as PollingHintSource from "../../sql/PollingHintSource.js";
import * as Sql from "../../sql/Sql.js";
import type * as SqlBackend from "../../sql/SqlBackend.js";
import { ClientGroupId } from "../../Protocol.js";
import { takes } from "../takes.js";

/** A detector reading the test drives between polls (an out-of-band write). */
interface Detector {
  n: number;
  v: string | null;
}

/**
 * An executor whose every query returns the current detector reading as a
 * single `{ n, v }` row — the shape `SELECT COUNT(*) AS n, MAX(version) AS v`
 * produces. The polling source issues only detector queries.
 */
const makeExecutor = (read: () => Detector): SqlBackend.SqlExecutor => ({
  query: () => Effect.sync((): ReadonlyArray<SqlBackend.SqlRow> => [{ ...read() }]),
  run: () => Effect.void,
  transaction: (effect) => effect,
});

const sleepReal = (millis: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), millis);
    return Effect.sync(() => clearTimeout(timer));
  });

const todos = { todos: { table: "todos", versionColumn: "version" } };

describe("PollingHintSource", () => {
  it.live("emits a value-less hint only when the version-detector moves", () =>
    Effect.gen(function* () {
      const bus = yield* InvalidationBus.makeInProcess;
      const subscription = yield* takes(bus.subscribe);
      const detector: Detector = { n: 1, v: "a" };

      const source = PollingHintSource.make({
        executor: makeExecutor(() => detector),
        tables: todos,
        interval: "10 millis",
      });
      yield* HintSource.run(source).pipe(
        Effect.provideService(InvalidationBus.InvalidationBus, bus)
      );

      // The baseline poll (and repeats over an unchanged detector) emit nothing.
      const baseline = yield* Effect.race(
        subscription.take.pipe(Effect.as("hint" as const)),
        sleepReal(40).pipe(Effect.as("quiet" as const))
      );
      expect(baseline).toBe("quiet");

      // An out-of-band write bumps the count and version; the next poll emits.
      detector.n = 2;
      detector.v = "b";
      const hint = yield* subscription.take;
      expect(hint).toEqual([{ collection: "todos", ids: [] }]);
    }).pipe(Effect.scoped)
  );

  it.live("detects a row-count change when no version column is mapped", () =>
    Effect.gen(function* () {
      const bus = yield* InvalidationBus.makeInProcess;
      const subscription = yield* takes(bus.subscribe);
      const detector: Detector = { n: 1, v: null };

      const source = PollingHintSource.make({
        executor: makeExecutor(() => detector),
        tables: { todos: { table: "todos" } }, // no versionColumn — count only
        interval: "10 millis",
      });
      yield* HintSource.run(source).pipe(
        Effect.provideService(InvalidationBus.InvalidationBus, bus)
      );

      yield* sleepReal(30); // establish the baseline
      detector.n = 2; // an insert changes the count
      const hint = yield* subscription.take;
      expect(hint).toEqual([{ collection: "todos", ids: [] }]);
    }).pipe(Effect.scoped)
  );

  it.live("an out-of-band write pokes a subscribed group with no app-authored hint", () =>
    Effect.gen(function* () {
      // A full server over an in-process bus, with a group subscribed to todos.
      const backend = yield* MemoryBackend.make({});
      const cvrStore = yield* Cvr.makeMemoryStore;
      const bus = yield* InvalidationBus.makeInProcess;
      const handler = yield* SyncServer.make.pipe(
        Effect.provideService(Backend.Backend, backend),
        Effect.provideService(
          Authorization.AuthPolicy,
          Authorization.policy(
            { todos: Authorization.allowAll },
            { collections: Authorization.filtersUnchecked }
          )
        ),
        Effect.provideService(Cvr.CvrStore, cvrStore),
        Effect.provideService(InvalidationBus.InvalidationBus, bus)
      );
      yield* handler.handlePull({
        clientGroupId: ClientGroupId.make("g"),
        cookie: undefined,
        subscriptions: [Subset.make({ collection: "todos" })],
      });

      // The polling source publishes to the same bus the server fans out from.
      const detector: Detector = { n: 1, v: "a" };
      const source = PollingHintSource.make({
        executor: makeExecutor(() => detector),
        tables: todos,
        interval: "10 millis",
      });
      yield* HintSource.run(source).pipe(
        Effect.provideService(InvalidationBus.InvalidationBus, bus)
      );

      yield* sleepReal(30); // let the baseline settle (no poke)
      const before = (yield* Metric.value(Telemetry.pokesTotal)).count;

      // Simulate a write that bypassed every mutator (cron/admin/psql).
      detector.n = 2;
      detector.v = "b";
      yield* sleepReal(50); // one poll detects it → one hint → fan-out pokes g

      const after = (yield* Metric.value(Telemetry.pokesTotal)).count;
      expect(after - before).toBeGreaterThanOrEqual(1);
    }).pipe(Effect.scoped)
  );

  it.effect("quotes the detector query with the configured dialect", () =>
    Effect.gen(function* () {
      const bus = yield* InvalidationBus.makeInProcess;
      const queries: Array<string> = [];
      const executor: SqlBackend.SqlExecutor = {
        ...makeExecutor(() => ({ n: 1, v: "a" })),
        query: (fragment) =>
          Effect.sync((): ReadonlyArray<SqlBackend.SqlRow> => {
            queries.push(fragment.text);
            return [{ n: 1, v: "a" }];
          }),
      };
      const source = PollingHintSource.make({
        executor,
        tables: todos,
        interval: "10 millis",
        dialect: { ...Sql.sqlite, quote: (identifier) => `\`${identifier}\`` },
      });
      yield* HintSource.run(source).pipe(
        Effect.provideService(InvalidationBus.InvalidationBus, bus)
      );
      yield* TestClock.adjust("10 millis");

      expect(queries[0]).toBe("SELECT COUNT(*) AS n, MAX(`version`) AS v FROM `todos`");
    }).pipe(Effect.scoped)
  );

  it.effect("logs a failing collection once until a poll of it succeeds", () => {
    const warnings: Array<string> = [];
    const collector = Logger.make((options) => {
      if (options.logLevel !== "Warn") return;
      const parts: ReadonlyArray<unknown> = Array.isArray(options.message)
        ? options.message
        : [options.message];
      warnings.push(parts.map(String).join(" "));
    });
    // Which tables' detectors fail; the rest read an unchanged detector.
    const broken = MutableHashSet.make("todos", "notes");
    const executor: SqlBackend.SqlExecutor = {
      ...makeExecutor(() => ({ n: 1, v: "a" })),
      query: (fragment) => {
        const table = fragment.text.match(/FROM "([^"]+)"/)?.[1] ?? "";
        return MutableHashSet.has(broken, table)
          ? Effect.fail(new BackendError({ message: `no such table: ${table}` }))
          : Effect.succeed([{ n: 1, v: "a" }]);
      },
    };
    const warnedFor = (collection: string) =>
      warnings.filter((warning) => warning.includes(`"${collection}"`)).length;

    return Effect.gen(function* () {
      const bus = yield* InvalidationBus.makeInProcess;
      const source = PollingHintSource.make({
        executor,
        tables: { ...todos, notes: { table: "notes" } },
        interval: "10 millis",
      });
      yield* HintSource.run(source).pipe(
        Effect.provideService(InvalidationBus.InvalidationBus, bus)
      );
      yield* TestClock.adjust("50 millis");
      // Several failed polls, one warning per collection.
      expect([warnedFor("todos"), warnedFor("notes")]).toEqual([1, 1]);

      // "todos" recovers for a poll, then fails again: a second warning.
      MutableHashSet.remove(broken, "todos");
      yield* TestClock.adjust("20 millis");
      MutableHashSet.add(broken, "todos");
      yield* TestClock.adjust("30 millis");
      expect([warnedFor("todos"), warnedFor("notes")]).toEqual([2, 1]);
    }).pipe(Effect.scoped, Effect.withLogger(collector));
  });
});
