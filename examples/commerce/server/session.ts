/**
 * Who a request is from, as this process decides it: the Better Auth session
 * its cookie names, looked up in the `session` table the SvelteKit process
 * keeps in the same SQLite file. Both tiers use it, the sync tier's
 * `IdentityResolver` (`runtime.ts`) and the JSON:API (`jsonapi.ts`), so
 * neither trusts a client group id or a header that names a user.
 *
 * It is looked up on every request, so an expired or revoked session stops
 * working at once; an open poke stream checks again within `pokeIdentityTtl`.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Cookies } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/** Better Auth's session cookie. Over HTTPS it is the prefixed one, which a sibling subdomain cannot set. */
const cookieNames = ["__Secure-better-auth.session_token", "better-auth.session_token"] as const;

const sessionCookieOf = (header: string) => {
  const cookies = Cookies.parseHeader(header);
  return Array.findFirst(cookieNames, (name) =>
    Option.map(Option.fromUndefinedOr(cookies[name]), (value) => ({ name, value }))
  );
};

/** The one cookie of a `cookie` header the sync server needs, for the SvelteKit process to forward. */
export const forwardedSession = (header: string | null): string | undefined =>
  Option.fromNullOr(header).pipe(
    Option.flatMap(sessionCookieOf),
    Option.map(({ name, value }) => `${name}=${encodeURIComponent(value)}`),
    Option.getOrUndefined
  );

/** The cookie holds `<token>.<signature>`; the token is the secret, and what the table is keyed by. */
const tokenOf = (value: string) => value.split(".", 1)[0]!;

/** Whether a table exists: Better Auth creates its own from the SvelteKit process, which may not have started yet. */
const hasTable = (name: string): Effect.Effect<boolean, SqlError, SqlClient> =>
  Effect.flatMap(SqlClient, (sql) =>
    Effect.map(
      sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${name}`,
      (tables) => tables.length > 0
    )
  );

/**
 * The name a user's public reviews are signed with: their account's, whatever
 * their client sends. An account made without a name once took its email
 * address for one, which must not be published. Nothing without Better Auth's
 * `user` table.
 */
export const publicName = (
  userId: string
): Effect.Effect<Option.Option<string>, SqlError, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    if (!(yield* hasTable("user"))) return Option.none();
    const users = yield* sql<{ name: string; email: string }>`
      SELECT name, email FROM "user" WHERE id = ${userId}`;

    return Option.some(
      Option.match(Array.head(users), {
        onNone: () => "Customer",
        onSome: ({ name, email }) => (name.trim() === "" || name === email ? "Customer" : name),
      })
    );
  });

/** The user whose live session a `cookie` header names, if any. */
export const sessionUser = (
  header: Option.Option<string>
): Effect.Effect<string | undefined, SqlError, SqlClient> =>
  Option.match(Option.flatMap(header, sessionCookieOf), {
    onNone: () => Effect.succeed(undefined),
    onSome: ({ value }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        if (!(yield* hasTable("session"))) return undefined;
        const sessions = yield* sql<{ userId: string }>`
          SELECT userId FROM session
          WHERE token = ${tokenOf(value)} AND expiresAt > ${new Date().toISOString()}`;

        return sessions[0]?.userId;
      }),
  });
