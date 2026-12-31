/**
 * Relationships
 *
 * Read-side relationship resolution: a JSON:API resource row carries
 * relationship *linkage* (`{ type, id }` references), and once the referenced
 * collections are synced into the local mirror, a relationship name resolves
 * to the actual related row value(s) — a client-side join over already-synced
 * data, no extra request.
 *
 * The incremental-join plumbing (base `observe` → target collections →
 * per-collection index → `switchMap` on linkage shift → dedup; auto-subscribe
 * the narrowed foreign subsets + scope teardown) is the protocol-agnostic core
 * `Related` module. This module supplies JSON:API's linkage-based
 * {@link Related.Strategy} — `targets` derived from `{ type, id }` refs,
 * `resolveRow` via {@link hydrate} over those refs — and reuses the shared
 * machinery, so `query`/`observe`/`related` are thin adapters over it with no
 * behaviour change. The linkage extraction stays here; only the
 * generic pipeline is shared.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ClientEngine, type ClientView, Related, Subset } from "@thomasfosterau/legation/internal";
import type { RelationshipRef } from "./CollectionLoader.js";
import type { JsonApiRow } from "./Derive.js";
import type * as ResolvedRelation from "./internal/ResolvedRelation.js";

/**
 * A resolved relationship: a row, a list of rows, `null` (empty linkage), or
 * `undefined` (a to-one whose target is not in the mirror).
 */
export type RelatedValue = ResolvedRelation.RelatedValue;

/** A base row with its named relationships resolved against the mirror. */
export interface RelatedRow {
  readonly id: string;
  readonly value: JsonApiRow;
  readonly related: Record<string, RelatedValue>;
}

/** Look up a row by (collection, id) from the local mirror; `None` when it is not there. */
export type Lookup = (collection: string, id: string) => Option.Option<JsonApiRow>;

const refOf = (value: JsonApiRow, name: string): RelationshipRef =>
  value.relationships?.[name] ?? null;

const isLink = <A>(value: A): value is A & { readonly type: string; readonly id: string } =>
  Predicate.isObjectOrArray(value) && "type" in value && "id" in value;

/** The `{ type, id }` links a row's named relationship points at. */
const linksOf = (
  value: JsonApiRow,
  name: string
): ReadonlyArray<{ readonly type: string; readonly id: string }> => {
  const ref = refOf(value, name);
  if (ref === null || ref === undefined) return [];
  return (globalThis.Array.isArray(ref) ? ref : [ref]).filter(isLink);
};

/** Resolve one relationship of a row against a lookup (linkage → value[s]). */
export const resolve = (lookup: Lookup, value: JsonApiRow, name: string): RelatedValue => {
  const ref = refOf(value, name);
  if (ref === null || ref === undefined) return ref;
  if (globalThis.Array.isArray(ref)) {
    return ref.flatMap((link) => Option.toArray(lookup(link.type, link.id)));
  }
  return isLink(ref) ? Option.getOrUndefined(lookup(ref.type, ref.id)) : undefined;
};

/** Resolve several named relationships of a row. */
export const hydrate = (
  lookup: Lookup,
  value: JsonApiRow,
  names: ReadonlyArray<string>
): Record<string, RelatedValue> => {
  return Record.fromIterableWith(names, (name): [string, RelatedValue] => [
    name,
    resolve(lookup, value, name),
  ]);
};

// ─── Delegation to the core `Related` plumbing ───────────────────────────────
//
// JSON:API's relationship model differs from core's declared field mappings: it
// extracts `{ type, id }` linkage from the row value rather than matching a
// `localField`/`foreignField`. That difference is confined to the strategy; the
// incremental-join pipeline is the shared core module.

/**
 * The linkage strategy: `targets` pins each referenced collection by `id` and
 * the linked ids; `resolveRow` reads the referenced rows out of the index by id
 * and hydrates via {@link hydrate}, so resolution is byte-for-byte the previous
 * behaviour.
 */
const linkageStrategy = (names: ReadonlyArray<string>): Related.Strategy => ({
  targets: (baseRows) => {
    // SAFETY: the subset is of a JSON:API collection (this module's contract),
    // whose rows are `JsonApiRow`s (`Derive.collectionFor`'s schema).
    const links = baseRows.flatMap((row) =>
      names.flatMap((name) => linksOf(row.value as JsonApiRow, name))
    );
    return Related.targetsOf(
      Record.toEntries(Array.groupBy(links, (link) => link.type)).map(([collection, linked]) => ({
        collection,
        field: "id",
        ids: new Set(linked.map((link) => link.id)),
      }))
    );
  },
  resolveRow: (index, baseRow) => {
    // SAFETY: the indexed rows are of the JSON:API collections `targets` named,
    // whose rows are `JsonApiRow`s (`Derive.collectionFor`'s schema).
    const lookup: Lookup = (collection, id) =>
      Option.map(
        Option.fromUndefinedOr(index.get(Related.targetKey(collection, "id"))?.get(id)?.[0]),
        (row) => row.value as JsonApiRow
      );
    // SAFETY: the base row is of a JSON:API collection, as in `targets`.
    return hydrate(lookup, baseRow.value as JsonApiRow, names);
  },
});

/**
 * Resolve a subset's rows together with their named relationships, reading the
 * referenced collections from the engine's local view. Delegates to
 * {@link Related.queryWith} with the linkage strategy.
 */
export const query = (
  engine: ClientEngine.ClientEngine,
  subset: Subset.Subset,
  names: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> =>
  // SAFETY: the rows are of a JSON:API collection, so each value is a
  // `JsonApiRow`; only the row type is narrowed.
  Related.queryWith(engine, linkageStrategy(names), subset) as Effect.Effect<
    ReadonlyArray<RelatedRow>,
    ClientView.ClientViewError
  >;

/**
 * Live version of {@link query} as an incrementally-maintained join. Delegates
 * to {@link Related.observeWith}: a write to a referenced row re-hydrates the
 * join without re-querying the base; a base change that shifts referenced
 * collections re-establishes the observers. A failed read ends the stream
 * with its error.
 */
export const observe = (
  engine: ClientEngine.ClientEngine,
  subset: Subset.Subset,
  names: ReadonlyArray<string>
): Stream.Stream<ReadonlyArray<RelatedRow>, ClientView.ClientViewError> =>
  // SAFETY: as in `query`.
  Related.observeWith(engine, linkageStrategy(names), subset) as Stream.Stream<
    ReadonlyArray<RelatedRow>,
    ClientView.ClientViewError
  >;

/**
 * Auto-subscribing relational read: subscribes the base subset and the narrowed
 * `id IN (...)` subsets of each referenced collection, tracks the live linkage,
 * and tears the subscriptions down when the scope closes. Delegates to
 * {@link Related.relatedWith}. Pair with the backend's `includes` config to
 * deliver the related rows in the parent's response (no extra round trip).
 */
export const related = (
  engine: ClientEngine.ClientEngine,
  subset: Subset.Subset,
  names: ReadonlyArray<string>
): Effect.Effect<
  Stream.Stream<ReadonlyArray<RelatedRow>, ClientView.ClientViewError>,
  never,
  Scope.Scope
> =>
  // SAFETY: as in `query`.
  Related.relatedWith(engine, linkageStrategy(names), subset) as Effect.Effect<
    Stream.Stream<ReadonlyArray<RelatedRow>, ClientView.ClientViewError>,
    never,
    Scope.Scope
  >;
