/** Who is signed in now, for a tab that has been open a while (`ElectedHost`'s `identity`). */
import { json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { identityOf } from "#lib/server/identity.js";

export const GET: RequestHandler = async ({ locals }) =>
  json(await identityOf(locals.user?.id), { headers: { "cache-control": "no-store" } });
