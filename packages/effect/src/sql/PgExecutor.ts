/**
 * PgExecutor
 *
 * A `SqlBackend` executor over a PostgreSQL `SqlClient` from `effect/sql`.
 * Pair it with `dialect: Sql.postgres`:
 *
 * ```ts
 * const sql = yield* SqlClient; // from `PgClient.layer(...)` (`@effect/sql-pg`)
 * const backend = SqlBackend.make({
 *   executor: PgExecutor.make(sql),
 *   dialect: Sql.postgres,
 *   tables,
 *   mutators,
 *   handlers,
 * });
 * ```
 *
 * The executor needs only two members of an `effect/sql` client (`Client`),
 * whose types ship in `effect` itself, so this package gains no dependency
 * (ADR-0006): the driver (`@effect/sql-pg`) and its connection settings are the
 * app's choice, and it provides the client. Either the generic `SqlClient`
 * service or the driver's own (`PgClient`) will do.
 *
 * **Transactions:** `transaction` is the client's `withTransaction`, so each
 * mutation batch is one real PostgreSQL transaction on one connection, and
 * `SqlBackend` claims each mutation id in the same transaction as its handler's
 * writes. A push opens its transaction with `BEGIN ISOLATION LEVEL
 * SERIALIZABLE` (`serializableTransaction`, through `SqlClient.BeginTransaction`),
 * so a handler that read a row another transaction then changed is refused with
 * SQLSTATE 40001 and rolled back; that surfaces as a `BackendError`, which the
 * client retries. The transaction must be top-level: inside an outer
 * `withTransaction` of the same client it would be a savepoint at the outer
 * transaction's level, so the push fails instead.
 *
 * **Statements run unprepared** (`.unprepared`): each is parsed per call rather
 * than cached by name on the connection. A transaction-mode pooler in front of
 * the database (PgBouncer, a managed pooler) can hand consecutive statements to
 * different server connections, where a named statement prepared on one does not
 * exist on the next. The cost is a parse per statement.
 */

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { BeginTransaction, type SqlClient } from "effect/sql/SqlClient";
import { BackendError } from "../index.js";
import type * as Sql from "./Sql.js";
import type * as SqlBackend from "./SqlBackend.js";

const asBackendError = (message: string) => (cause: unknown) =>
  new BackendError({ message, cause });

/**
 * Fail a statement's error as a `BackendError` with `message`, and put the statement's text on the
 * current span, where a server's trace keeps it and no client sees it.
 */
const failedAs =
  (message: string, fragment: Sql.SqlFragment) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, BackendError, R> =>
    effect.pipe(
      Effect.tapError(() => Effect.annotateCurrentSpan("db.query.text", fragment.text)),
      Effect.mapError(asBackendError(message))
    );

/** The statement a push's transaction starts with, in place of the client's `BEGIN`. */
const BEGIN_SERIALIZABLE = "BEGIN ISOLATION LEVEL SERIALIZABLE";

/**
 * The members of an `effect/sql` client the executor uses: `unsafe` statements, `withTransaction`, and
 * `transactionService`, which tells a top-level transaction from a nested one.
 *
 * Structural, so the driver's own client is accepted as well as the generic `SqlClient` service: from
 * effect 4.1.3 a driver client such as `@effect/sql-pg`'s `PgClient` extends `SqlClient`'s `Base`,
 * without the `SqlClient` type id, and is no longer a `SqlClient`. These members have the same
 * type on every effect release from 4.0.6, the peer floor.
 */
export type Client = Pick<SqlClient, "unsafe" | "withTransaction" | "transactionService">;

/**
 * The executor over `sql`: unprepared statements, and a real transaction per `transaction` call.
 *
 * `serializableTransaction` opens a top-level transaction with `BEGIN ISOLATION LEVEL SERIALIZABLE`
 * (one round trip, no separate `SET TRANSACTION`), and fails with a `BackendError` when called inside
 * a transaction of the same client.
 *
 * A failed statement or transaction fails as a `BackendError` that carries the driver's `SqlError`
 * as its `cause` (a serialization refusal included). Its message names no statement, since a sync
 * server's refusal can carry it to a client; the failed statement's text, never its parameters, is
 * on the current span as `db.query.text`.
 */
export const make = (sql: Client): SqlBackend.SqlExecutor => {
  // `BEGIN`, `COMMIT` and `ROLLBACK` fail as a `SqlError`; the effect's own failures are already
  // `BackendError`s. A serialization failure can surface at `COMMIT`, so it is mapped here too.
  const transaction = <A, R>(effect: Effect.Effect<A, BackendError, R>) =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.catchTag("SqlError", (error) =>
          Effect.fail(asBackendError("transaction failed")(error))
        )
      );
  return {
    query: (fragment: Sql.SqlFragment) =>
      sql
        .unsafe<SqlBackend.SqlRow>(fragment.text, fragment.params)
        .unprepared.pipe(failedAs("query failed", fragment)),
    run: (fragment: Sql.SqlFragment) =>
      sql
        .unsafe(fragment.text, fragment.params)
        .unprepared.pipe(Effect.asVoid, failedAs("statement failed", fragment)),
    transaction,
    // `BeginTransaction` is ignored by a nested `withTransaction`, which would run the batch as a
    // savepoint at the outer transaction's level without saying so: refuse it instead. Inside, it is
    // reset, so a top-level transaction the effect opens on another client keeps that client's `BEGIN`.
    serializableTransaction: (effect) =>
      Effect.serviceOption(sql.transactionService).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              transaction(Effect.provideService(effect, BeginTransaction, undefined)).pipe(
                Effect.provideService(BeginTransaction, BEGIN_SERIALIZABLE)
              ),
            onSome: () =>
              Effect.fail(
                new BackendError({
                  message:
                    "SERIALIZABLE isolation could not be set for this mutation batch: it was called inside a " +
                    "transaction of the same client, where it would run as a savepoint at that transaction's " +
                    "isolation level. Run the backend outside any withTransaction.",
                })
              ),
          })
        )
      ),
  };
};
