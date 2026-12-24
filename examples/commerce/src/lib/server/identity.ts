import { Identity } from "@thomasfosterau/legation";

/** Who the replica belongs to: a hash, since it is written to the device's storage. */
export const identityOf = async (userId: string | undefined): Promise<Identity.Fingerprint> => {
  if (userId === undefined) return Identity.anonymous;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`commerce:${userId}`));
  return `sha256:${Buffer.from(digest).toString("hex")}`;
};
