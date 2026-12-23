/**
 * The root SSR load: the session user (Better Auth, resolved by hooks), the
 * browser's client group (read-or-mint cookie), and the app shell's SSR
 * snapshot (`server/snapshot.ts`): the rows the shell keeps live and
 * the CVR cookie they were pulled at, under that group. The tab hands the
 * snapshot to the service worker's engine, which hydrates an empty replica
 * with it; the catalog page renders its first paint from it.
 */
import type { LayoutServerLoad } from "./$types";
import { Identity } from "@thomasfosterau/legation";
import { clientGroupId } from "@thomasfosterau/legation-svelte/kit";
import { shellSnapshot } from "../../server/snapshot.js";

/** Who the replica belongs to: a hash, since it is written to the device's storage. */
const identityOf = async (userId: string | undefined): Promise<Identity.Fingerprint> => {
  if (userId === undefined) return Identity.anonymous;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`commerce:${userId}`));
  return `sha256:${Buffer.from(digest).toString("hex")}`;
};

export const load: LayoutServerLoad = async ({ cookies, locals }) => ({
  user: locals.user,
  clientGroupId: clientGroupId(cookies),
  identity: await identityOf(locals.user?.id),
  snapshot: await shellSnapshot(cookies, locals.user?.id),
});
