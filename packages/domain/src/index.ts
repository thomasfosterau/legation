/**
 * @thomasfosterau/legation-domain
 *
 * effect-domain on the legation sync engine:
 *
 * - {@link Collections}: one collection per type of an ontology, holding its extent;
 * - {@link Reads}: a declared read as the subset of its type's collection, its
 *   `Query` translated to a `Predicate`, and as a named query;
 * - {@link Commands}: a rooted aggregate's commands as named mutations,
 *   decided offline on the client and executed on the server.
 */

export * as Collections from "./Collections.js";
export * as Commands from "./Commands.js";
export * as Reads from "./Reads.js";
