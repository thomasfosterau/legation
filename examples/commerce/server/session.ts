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
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Cookies } from "effect/http";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/** Better Auth's session cookie. Over HTTPS it is the prefixed one, which a sibling subdomain cannot set. */
const cookieNames = ["__Secure-better-auth.session_token", "better-auth.session_token"] as const;

const sessionCookieOf = (header: string) => {
  const cookies = Cookies.parseHeader(header);
  return Arr.findFirst(cookieNames, (name) =>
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

/** The user whose live session a `cookie` header names, if any. */
export const sessionUser = (
  header: Option.Option<string>
): Effect.Effect<string | undefined, SqlError, SqlClient> =>
  Option.match(Option.flatMap(header, sessionCookieOf), {
    onNone: () => Effect.succeed(undefined),
    onSome: ({ value }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        // Better Auth creates its tables from the SvelteKit process, which may not have started yet.
        const tables = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session'`;
        if (tables.length === 0) return undefined;
        const sessions = yield* sql<{ userId: string }>`
          SELECT userId FROM session
          WHERE token = ${tokenOf(value)} AND expiresAt > ${new Date().toISOString()}`;
        return sessions[0]?.userId;
      }),
  });
