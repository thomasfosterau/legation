/**
 * Signed-in users without Better Auth: its `session` table as it creates it
 * (the columns the sync server reads), with a live session for each user, and
 * the cookie or credentials a request under one carries.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Authorization } from "@thomasfosterau/legation";

/** The `cookie` header of a browser signed in as `userId`. */
export const cookieOf = (userId: string): string =>
  `theme=dark; better-auth.session_token=token-${userId}.c2lnbmF0dXJl%3D`;

/** {@link cookieOf} as the credentials an in-memory transport presents. */
export const credentialsOf = (userId: string): Option.Option<Authorization.RequestCredentials> =>
  Option.some(Authorization.credentialsFromHeaders({ cookie: cookieOf(userId) }));

/** Create the table, with a session for each of `userIds` that ends in 2099. */
export const seedSessions = (sql: SqlClient, userIds: ReadonlyArray<string>): Effect.Effect<void, SqlError> =>
  Effect.gen(function* () {
    yield* sql`CREATE TABLE session (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, userId TEXT NOT NULL, expiresAt TEXT NOT NULL
    )`;
    yield* Effect.forEach(
      userIds,
      (userId) => sql`INSERT INTO session (id, token, userId, expiresAt)
        VALUES (${`session-${userId}`}, ${`token-${userId}`}, ${userId}, '2099-01-01T00:00:00.000Z')`,
      { discard: true }
    );
  });
