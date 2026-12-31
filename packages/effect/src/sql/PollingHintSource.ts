/**
 * PollingHintSource
 *
 * A tier-2 change-data-capture hint source (ADR-0019): a scoped fibre polls
 * each configured table on an interval for a cheap change-detector and, when a
 * table's detector moves between polls, publishes a value-less `ChangeHint` for
 * that collection to the InvalidationBus. Out-of-band writes (cron jobs, admin
 * tools, another service, psql) that never went through a mutator therefore
 * still poke subscribed clients, at a bounded staleness of one poll interval.
 *
 * It uses only the existing `SqlExecutor` seam — no new driver dependency
 * (ADR-0006) — so any backend that can already run the `SqlBackend` can also run
 * this.
 *
 * The published hint is value-less (`ids: []`), so the fan-out matcher falls
 * back to a collection-level match: every group subscribed to the collection is
 * poked and the next pull reconciles. That is sound — over-matching a poke costs
 * an empty pull; poke is never a correctness dependency (ADR-0009).
 *
 * Detector coverage (be honest about it): the detector is
 * `SELECT COUNT(*) AS n, MAX(version) AS v` when a `versionColumn` is mapped,
 * else `SELECT COUNT(*) AS n`. `COUNT(*) + MAX(version)` catches inserts,
 * deletes, and version-bumping updates. A table with NO monotonic
 * `versionColumn` can only detect row-count changes: an in-place update that
 * keeps the row count and has no version column is missed. Map a `versionColumn`
 * (or an `updated_at`) for full coverage.
 *
 * A failed detector query skips that collection for the tick and is logged at
 * `Warning` once, until a later poll of it succeeds.
 */

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Duration from "effect/Duration";
import { Backend, BackendError } from "../index.js";
import { HintSource, InvalidationBus } from "../internal.js";
import * as Background from "../internal/Background.js";
import * as Sql from "./Sql.js";
import type * as SqlBackend from "./SqlBackend.js";

/** Configuration for {@link make}. */
export interface PollingHintSourceConfig {
  readonly executor: SqlBackend.SqlExecutor;
  /** Collection → table mapping (the `SqlBackend` mapping, reused). */
  readonly tables: Readonly<Record<string, SqlBackend.TableMapping>>;
  /** Poll cadence — the bounded staleness of an out-of-band write. */
  readonly interval: Duration.Input;
  /** Collections to poll. Defaults to every key of `tables`. */
  readonly collections?: ReadonlyArray<string>;
  /**
   * The SQL dialect, whose identifier quoting the detector query uses. Defaults
   * to SQLite (`Sql.sqlite`), as `SqlBackend` does; pass the backend's own.
   */
  readonly dialect?: Sql.Dialect;
}

/** What one run remembers between polls. */
interface PollState {
  /** Each polled collection's last detector signature. */
  readonly signatures: HashMap.HashMap<string, string>;
  /** Collections whose last poll failed, already logged. */
  readonly failing: HashSet.HashSet<string>;
}

/**
 * The cheap change-detector query for a table: count plus (if a version column
 * is mapped) its running maximum. Identifier quoting only: it binds nothing.
 */
const detectorQuery = (
  mapping: SqlBackend.TableMapping,
  quote: (identifier: string) => string
): Sql.SqlFragment => {
  const table = quote(mapping.table);
  return mapping.versionColumn !== undefined
    ? {
        text: `SELECT COUNT(*) AS n, MAX(${quote(mapping.versionColumn)}) AS v FROM ${table}`,
        params: [],
      }
    : { text: `SELECT COUNT(*) AS n FROM ${table}`, params: [] };
};

/** Collapse a detector row to a comparable signature `${count}|${maxVersion}`. */
const signatureOf = (rows: ReadonlyArray<SqlBackend.SqlRow>): string => {
  const row = rows[0] ?? {};
  const version = Predicate.isNullish(row.v) ? "" : Formatter.format(row.v);
  return `${Formatter.format(row.n ?? 0)}|${version}`;
};

/**
 * A `HintSource` that polls each mapped table for a cheap change detector and publishes a hint
 * when a collection changes out of band.
 */
export const make = (config: PollingHintSourceConfig): HintSource.HintSource => {
  const collections = config.collections ?? Record.keys(config.tables);
  const { quote } = config.dialect ?? Sql.sqlite;

  // Current detector signature for a collection, or `None` when it has no
  // table mapping (nothing to poll).
  const signatureFor = (collection: string): Effect.Effect<Option.Option<string>, BackendError> => {
    const mapping = config.tables[collection];
    if (mapping === undefined) return Effect.succeedNone;
    return config.executor
      .query(detectorQuery(mapping, quote))
      .pipe(Effect.map((rows) => Option.some(signatureOf(rows))));
  };

  // One poll: read every collection's detector, publish a value-less hint for
  // each whose signature moved since the last poll (batched into one publish),
  // and remember the new signatures. The first poll only establishes the
  // baseline — a collection not yet in `signatures` never emits a hint. A
  // failed read skips its collection (the next poll, and the interval pull,
  // recover; poke is never a correctness path) and is logged once until a
  // later read of it succeeds, so a detector that can never run is visible.
  const tick = Effect.fnUntraced(function* (
    bus: InvalidationBus.InvalidationBus,
    state: Ref.Ref<PollState>
  ): Effect.fn.Return<void> {
    const previous = yield* Ref.get(state);
    let { signatures, failing } = previous;
    const changed: Array<Backend.ChangeHint> = [];
    yield* Effect.forEach(
      collections,
      (collection) =>
        Effect.gen(function* () {
          const read = yield* Effect.result(signatureFor(collection));
          if (Result.isFailure(read)) {
            if (HashSet.has(failing, collection)) return;
            failing = HashSet.add(failing, collection);
            yield* Effect.logWarning(
              `PollingHintSource: polling "${collection}" failed; its out-of-band writes poke no client until a poll succeeds`,
              Cause.fail(read.failure)
            );
            return;
          }
          failing = HashSet.remove(failing, collection);
          if (Option.isNone(read.success)) return;
          const signature = read.success.value;
          const before = HashMap.get(previous.signatures, collection);
          if (Option.isSome(before) && before.value !== signature) {
            changed.push({ collection, ids: [] });
          }
          signatures = HashMap.set(signatures, collection, signature);
        }),
      { concurrency: 1, discard: true }
    );
    yield* Ref.set(state, { signatures, failing });
    yield* bus.publish(changed);
  });

  return {
    run: Effect.flatMap(InvalidationBus.InvalidationBus, (bus) =>
      Effect.gen(function* () {
        // Per-run baseline: each fork starts fresh, so no spurious hint fires
        // for the state a previous run already saw.
        const state = yield* Ref.make<PollState>({
          signatures: HashMap.empty(),
          failing: HashSet.empty(),
        });
        yield* Effect.forkScoped(
          tick(bus, state).pipe(
            Effect.repeat(Schedule.spaced(config.interval)),
            Background.reported("PollingHintSource: the poll loop")
          )
        );
      })
    ),
  };
};
