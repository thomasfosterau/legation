/**
 * @thomasfosterau/legation-query
 *
 * effect-ext's query engine and differential dataflow on the legation sync
 * engine:
 *
 * - {@link Reads}: a LINQ-style `Query` over a node as the read a client syncs;
 * - {@link Live}: a `Dataflow` over live reads, stepped by their row changes;
 * - {@link Filter}: the exact translation of a `Query` filter to a `Predicate`.
 */

export * as Filter from "./Filter.js";
export * as Live from "./Live.js";
export * as Reads from "./Reads.js";
