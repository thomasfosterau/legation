/**
 * Windowed-query round-trip benchmark: a no-cursor windowed subset used to
 * cost two statements (the page, then a separate `COUNT(*)`); the total now
 * folds into the page statement as `COUNT(*) OVER ()`, halving the round
 * trips. A cursor windowed subset still reads the cursor row first (removed
 * by #967's keyset cursor), then the page and the count, which run
 * concurrently on a non-transactional executor.
 *
 * Named `*.bench.ts` so `vitest run` (test mode) ignores it; run with
 * `vp run bench` (`vitest bench`). Kept out of the coverage/test path.
 */
import { describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { BackendError, Collection } from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import * as SqlBackend from "../../sql/SqlBackend.js";
import { ClientGroupId, RowId } from "../../Protocol.js";
import { report } from "../bench-report.js";

const ROWS = 10_000;
const context = { clientGroupId: ClientGroupId.make("g") };

const Items = Collection.make({
  name: "items",
  schema: Schema.Struct({
    id: Schema.String,
    rank: Schema.Finite,
    bucket: Schema.String,
  }),
  id: (value) => RowId.make(value.id),
  filterable: {
    rank: { kind: "integer", operators: ["eq", "gt", "lt"] },
    bucket: { kind: "text", operators: ["eq"] },
  },
});

const countedExecutor = (sql: SqlClient, statements: Ref.Ref<number>): SqlBackend.SqlExecutor => ({
  query: (fragment) =>
    Ref.update(statements, (count) => count + 1).pipe(
      Effect.andThen(sql.unsafe<SqlBackend.SqlRow>(fragment.text, fragment.params)),
      Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))
    ),
  run: (fragment) =>
    Ref.update(statements, (count) => count + 1).pipe(
      Effect.andThen(sql.unsafe(fragment.text, fragment.params)),
      Effect.asVoid,
      Effect.mapError((cause) => new BackendError({ message: fragment.text, cause }))
    ),
  transaction: (effect) => effect,
});

const withBackend = <A, E>(
  use: (
    backend: ReturnType<typeof SqlBackend.make>,
    statements: Ref.Ref<number>
  ) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const built = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
      const sql = Context.get(built, SqlClient);
      yield* sql.unsafe(`CREATE TABLE items (id TEXT PRIMARY KEY, rank INTEGER, bucket TEXT)`)
        .unprepared;
      // Seed in batches of 500 with a single multi-row INSERT each.
      const batchSize = 500;
      yield* Effect.forEach(
        Array.range(0, Math.ceil(ROWS / batchSize) - 1).map((batch) => batch * batchSize),
        (start) =>
          Effect.gen(function* () {
            const values = globalThis.Array.from(
              { length: Math.min(batchSize, ROWS - start) },
              (_, index) => {
                const sum = start + index;
                return `('item-${sum}', ${sum % 100}, 'bucket-${sum % 10}')`;
              }
            ).join(", ");
            yield* sql.unsafe(`INSERT INTO items (id, rank, bucket) VALUES ${values}`).unprepared;
          }),
        { concurrency: 1, discard: true }
      );
      const statements = yield* Ref.make(0);
      const mapping = SqlBackend.fromCollection(Items, { table: "items" });
      const backend = SqlBackend.make({
        executor: countedExecutor(sql, statements),
        tables: { items: mapping },
        mutators: new Map(),
        handlers: {},
      });
      return yield* use(backend, statements);
    })
  ).pipe(Effect.orDie);

describe("windowed query round trips", () => {
  it.effect("a no-cursor windowed subset reads one statement (page + total folded)", () =>
    withBackend((backend, statements) =>
      Effect.gen(function* () {
        yield* Ref.set(statements, 0);
        yield* backend.evaluate(
          context,
          Subset.make({
            collection: "items",
            orderBy: [{ field: "rank", direction: "asc" }],
            limit: 20,
          })
        );
        const count = yield* Ref.get(statements);
        report("no-cursor windowed evaluate", `${count} statement(s)`);
        // One statement: the page with COUNT(*) OVER () folded in.
        // Previously two: the page, then a separate COUNT(*).
      })
    )
  );

  it.effect("a cursor windowed subset reads the cursor row, page and count", () =>
    withBackend((backend, statements) =>
      Effect.gen(function* () {
        yield* Ref.set(statements, 0);
        yield* backend.evaluate(
          context,
          Subset.make({
            collection: "items",
            orderBy: [{ field: "rank", direction: "asc" }],
            limit: 20,
            cursor: "item-500",
          })
        );
        const count = yield* Ref.get(statements);
        report("cursor windowed evaluate", `${count} statement(s)`);
        // Three statements: cursor row, page, count. The page and count run
        // concurrently on a non-transactional executor; the cursor-row read
        // goes away with #967's keyset cursor.
      })
    )
  );
});
