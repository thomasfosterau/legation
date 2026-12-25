/**
 * Better Auth over the same SQLite file as the commerce data (its own
 * tables, created by `migrateAuth` at boot). Sessions are cookie-based and
 * SvelteKit-integrated: `sveltekitCookies` lets a form action call
 * `auth.api.*` server-side and still change the browser's cookies, which keeps
 * the no-JS baseline intact. Signing in and up go through {@link signWith}
 * instead, since only a request to Better Auth's own routes is rate limited.
 *
 * The sync server reads the `session` table kept here: its
 * `IdentityResolver` and its JSON:API look up the session cookie each request
 * carries (`server/session.ts`), so signing out, expiry and revocation end
 * sync access with the session. That depends on Better Auth's defaults: its
 * `better-auth` cookie prefix, and sessions in the database.
 */
import Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { parseSetCookieHeader, toCookieOptions } from "better-auth/cookies";
import { getMigrations } from "better-auth/db/migration";
import { sveltekitCookies } from "better-auth/svelte-kit";
import type { RequestEvent } from "@sveltejs/kit";
import { dev } from "$app/env";
import { getRequestEvent } from "$app/server";

const DB_PATH = process.env.COMMERCE_DB ?? new URL("../../../commerce.db", import.meta.url).pathname;

/**
 * The header Better Auth counts attempts by. `hooks.server.ts` sets it on every
 * request to the address SvelteKit resolved, over anything the client sent.
 */
export const clientAddressHeader = "x-commerce-client-address";

export const auth = betterAuth({
  database: new Database(DB_PATH),
  emailAndPassword: { enabled: true },
  // On by default only when `NODE_ENV` says production, which `node build` does not set.
  rateLimit: { enabled: !dev },
  advanced: { ipAddress: { ipAddressHeaders: [clientAddressHeader] } },
  plugins: [sveltekitCookies(getRequestEvent)],
});

/**
 * Sign in or up through Better Auth's own route, so its rate limit covers the
 * no-JS forms too (three attempts in ten seconds from one address), and pass its cookies on. Answers the refusal, if it is one.
 */
export const signWith = async (
  { request, url, cookies }: Pick<RequestEvent, "request" | "url" | "cookies">,
  path: "sign-in/email" | "sign-up/email",
  body: { readonly email: string; readonly password: string; readonly name?: string }
): Promise<{ readonly status: number; readonly message: string } | undefined> => {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  const response = await auth.handler(
    new Request(new URL(`/api/auth/${path}`, url), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    })
  );
  if (response.status >= 500) throw new Error(`Better Auth answered ${path} with ${response.status}`);
  if (!response.ok) {
    const refusal = (await response.json().catch(() => ({}))) as { readonly message?: string };
    return { status: response.status, message: refusal.message ?? "That was refused." };
  }
  for (const [name, attributes] of parseSetCookieHeader(response.headers.get("set-cookie") ?? "")) {
    cookies.set(name, attributes.value, {
      ...toCookieOptions(attributes),
      path: attributes.path ?? "/",
    });
  }
  return undefined;
};

/** Create Better Auth's tables (idempotent). */
export const migrateAuth = async (): Promise<void> => {
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
};
