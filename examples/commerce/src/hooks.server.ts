/**
 * SvelteKit server hooks: Better Auth handles its own `/api/auth/*` routes
 * (`svelteKitHandler`) and resolves the session for everything else, as
 * `locals.user`. `locals.session` is that session's cookie, which every request
 * to the sync server forwards: the sync server looks the session up itself
 * (`server/session.ts`), so nothing here vouches for a user.
 *
 * Better Auth's tables are created by the first request, not at import.
 */
import type { Handle } from "@sveltejs/kit/hooks";
import { auth, clientAddressHeader, migrateAuth } from "#lib/server/auth.js";
import { svelteKitHandler } from "better-auth/svelte-kit";
import { building } from "$app/env";
import { forwardedSession } from "../server/session.js";

let migrated: Promise<void> | undefined;

/** Create Better Auth's tables once; a failure is tried again by the next request. */
const migrateOnce = () =>
  (migrated ??= migrateAuth().catch((error: unknown) => {
    migrated = undefined;
    throw error;
  }));

export const handle: Handle = async ({ event, resolve }) => {
  await migrateOnce();
  if (!building) event.request.headers.set(clientAddressHeader, event.getClientAddress());

  const session = await auth.api.getSession({ headers: event.request.headers });
  if (session?.user) {
    event.locals.user = { id: session.user.id, name: session.user.name, email: session.user.email };
    event.locals.session = forwardedSession(event.request.headers.get("cookie"));
  }

  return svelteKitHandler({ auth, event, resolve, building });
};
