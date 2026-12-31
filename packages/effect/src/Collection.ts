/**
 * Collection
 *
 * A collection is a named, schema-typed set of rows keyed by row id — the
 * unit the client materializes locally and queries (CONTEXT.md). The
 * collection definition is shared by client and server: the row `Schema` is
 * the single source of truth for validation, wire serialization, and
 * persistence encoding.
 *
 * The resource graph ({@link Node}) is the recommended front door: its
 * `Node.registry` derives collections through this module's constructor. For
 * domains the graph cannot express, hand-authoring a collection with
 * {@link make} is a supported lower-level surface. Neither surface is
 * deprecated; the graph is preferred when it applies.
 */

import * as Array from "effect/Array";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import { DuplicateNameError, UnknownCollectionError } from "./Errors.js";
import * as FilterPolicy from "./FilterPolicy.js";
import { fieldValue } from "./internal/EncodedField.js";
import type { Predicate as RowPredicate } from "./Predicate.js";
import { RowId } from "./Protocol.js";

/** The identifier of one row within a collection: a branded string (`RowId.make("…")`). */
export { RowId };

/**
 * A declared relationship from one collection to a foreign collection, by
 * field mapping (ADR-0006). The read-side join a `Related` query
 * resolves and an auto-subscription narrows:
 *
 * - `"one"`: the single foreign row whose `foreignField` equals this row's
 *   `localField` value (e.g. `comment.issueId → issues.id`).
 * - `"many"`: the foreign rows whose `foreignField` equals this row's
 *   `localField` value (e.g. `issue.id → comments.issueId`).
 * - `"paginated"`: `"many"` with a declared stable `order` — the shape a
 *   per-parent sync window needs (ADR-0024): windowed reads register one
 *   `(foreignField = parent, order, limit)` subset per parent row.
 *
 * The mapping is deliberately symmetric so both directions declare the same
 * shape; only `kind` and which side holds the key differ.
 */
export interface KeyedRelationship {
  readonly name: string;
  readonly kind: "one" | "many" | "paginated";
  /** The foreign collection this relationship resolves against. */
  readonly collection: string;
  /**
   * The local row field holding the join value (`"issueId"`, or this
   * collection's identity attribute for `"many"`).
   */
  readonly localField: string;
  /**
   * The foreign row field the join matches (the target's identity attribute
   * for `"one"`, the FK for `"many"`).
   */
  readonly foreignField: string;
  /** The declared sort for `"paginated"` — part of the edge's identity (ADR-0022). */
  readonly order?: ReadonlyArray<{ readonly field: string; readonly direction: "asc" | "desc" }>;
  /**
   * The condition the foreign rows of a `"many"` or `"paginated"` relationship
   * meet, ANDed into each parent's window (the edge's `where`).
   */
  readonly where?: RowPredicate;
  /**
   * For a `"many"` relationship over a join collection (a through edge): the
   * join rows whose `parentField` holds this row's `localField` value, whose
   * `targetField` values are the foreign rows' `foreignField` values.
   */
  readonly through?: Through;
  /**
   * The client-local selection over each parent's rows of a `"many"`
   * relationship: its foreign rows, or a through relationship's join rows,
   * after the `where`. Never on the wire: the window syncs every row the
   * `where` admits, and the read shows what `select` keeps (ADR-0027).
   */
  readonly select?: Select;
}

/**
 * A declared relationship whose foreign rows may be of several collections,
 * named by the references this collection's rows hold:
 *
 * - `"oneOf"`: the single foreign row whose collection is this row's
 *   `typeField` value and whose key is its `localField` value.
 * - `"links"`: the foreign rows this row's `localField` lists, each as
 *   `{ type, id }`, in the list's order.
 */
export type LinkedRelationship =
  | {
      readonly name: string;
      readonly kind: "oneOf";
      readonly targets: ReadonlyArray<LinkTarget>;
      readonly localField: string;
      readonly typeField: string;
    }
  | {
      readonly name: string;
      readonly kind: "links";
      readonly targets: ReadonlyArray<LinkTarget>;
      readonly localField: string;
    };

/** One collection a {@link LinkedRelationship} may reach, and its rows' key field. */
export interface LinkTarget {
  readonly collection: string;
  readonly foreignField: string;
}

/** A declared relationship: keyed to one collection, or linked to rows of several. */
export type Relationship = KeyedRelationship | LinkedRelationship;

/** Whether a relationship's rows are named by references its own rows hold. */
export const isLinked = (relationship: Relationship): relationship is LinkedRelationship =>
  relationship.kind === "oneOf" || relationship.kind === "links";

/** A reference a row holds: the collection it names and the id in it. */
export interface Link {
  readonly type: string;
  readonly id: string;
}

const isLink = (value: unknown): value is Link =>
  Predicate.isObject(value) &&
  Predicate.isString(fieldValue(value, "type")) &&
  Predicate.isString(fieldValue(value, "id"));

/**
 * The references a row holds for a linked relationship, in order. One to a
 * collection the relationship does not declare is left out.
 */
export const linksOf = (
  relationship: LinkedRelationship,
  { value }: { readonly value: unknown }
): ReadonlyArray<Link> => {
  const held = fieldValue(value, relationship.localField);
  const links =
    relationship.kind === "oneOf"
      ? [{ type: fieldValue(value, relationship.typeField), id: held }]
      : globalThis.Array.isArray(held)
        ? held
        : [];
  return Array.filter(links, isLink).filter((link) =>
    relationship.targets.some((target) => target.collection === link.type)
  );
};

/**
 * A per-parent selection: from one parent's rows (their values), the rows to
 * show. It returns some of the rows it is given, perhaps reordered, and must
 * be pure: it runs again whenever the parent's rows change. Read a row's
 * fields with `Predicate.fieldValue`.
 */
export type Select = <Row extends object>(rows: ReadonlyArray<Row>) => ReadonlyArray<Row>;

/**
 * Apply a relationship's {@link Select} to rows: the rows whose values it
 * returns, in its order. A value it returns that no row carries is dropped,
 * so a selection only ever narrows; without a selection every row is kept.
 */
export const applySelect = <A extends { readonly value: unknown }>(
  rows: ReadonlyArray<A>,
  select?: Select
): ReadonlyArray<A> => {
  if (select === undefined) return rows;
  const given = rows.flatMap((row) => {
    const value = row.value;
    return Predicate.isObject(value) ? [{ row, value }] : [];
  });
  return select(given.map(({ value }) => value)).flatMap((value) =>
    Array.findFirst(given, (entry) => entry.value === value).pipe(
      Option.map(({ row }) => row),
      Option.toArray
    )
  );
};

/** The join hop of a through relationship ({@link KeyedRelationship.through}). */
export interface Through {
  /** The join collection. */
  readonly collection: string;
  /** The join row field holding the parent's key. */
  readonly parentField: string;
  /** The join row field holding the target's key. */
  readonly targetField: string;
  /** The condition the join rows meet, ANDed into the join window. */
  readonly where?: RowPredicate;
}

/**
 * An opaque per-row token the backend changes on every authoritative write.
 * The basis for CVR diffing (ADR-0008).
 */
export type RowVersion = string | number;

/** A row as held by the engine: value plus authoritative version. */
export interface Row<A> {
  readonly id: RowId;
  readonly version: RowVersion;
  readonly value: A;
}

/**
 * A collection definition.
 *
 * `Type` is the decoded row type; `Encoded` is its wire/persistence form.
 */
export interface Collection<A, I = unknown> {
  readonly name: string;
  /** Row codec: decoded type `A`, encoded (JSON-compatible) form `I`. */
  readonly schema: Schema.Codec<A, I>;
  /** Derive the row id from a row value. */
  readonly id: (value: A) => RowId;
  /**
   * The row field the id is derived from — the Node's declared identity
   * attribute (`Node.make`'s `id` option), or `"id"` when it declares none.
   * Unlike {@link Collection.id} it is introspectable, so the engine's joins
   * and the filterable set can name the field the way a query must
   * (`filterDeclarationOf`, `Node.registry`'s edge compilation). Absent on a
   * hand-built collection: `"id"` is assumed, exactly as before this field
   * existed.
   */
  readonly identity?: string;
  /** Declared relationships to other collections. */
  readonly relationships?: ReadonlyArray<Relationship>;
  /**
   * Fields eligible for secondary indexing: `eq`/`In` predicates
   * on a declared field resolve via an in-memory hash index, range
   * `Compare`s via an ordered one, instead of a full collection scan. Purely
   * an engine-level acceleration hint — maintained from row deltas, rebuilt
   * on demand; absent (or an engine with `autoIndex` off) means every
   * predicate scans, exactly like before this field existed.
   */
  readonly indexes?: ReadonlyArray<string>;
  /**
   * The **filterable set** (ADR-0028 rule d): the fields a client may
   * filter by, each with its operators and literal kind. Resolved on the
   * Node (`Node.make`'s `filterable` option plus the identity / `one`-edge
   * key defaults) and carried here so the server enforces it in `authorize`
   * without Node definitions — exactly how `indexes` travels. Absent on a
   * hand-built collection: see {@link filterDeclarationOf} for what is
   * enforced then.
   */
  readonly filterable?: Readonly<Record<string, FilterPolicy.FilterableField>>;
  /** The fields a client may order by; always includes the identity. */
  readonly sortable?: ReadonlyArray<string>;
  /**
   * A local-only collection (ADR-0038): its rows live in the client store
   * under their own keys, are written only by local mutations, and never
   * reach a pull, a push or the server. Absent means synced.
   */
  readonly local?: boolean;
  /**
   * Whether its public rows may be kept once for every account on a device ({@link isShared}).
   * Absent means that each account keeps its own.
   */
  readonly shared?: boolean;
}

/** A collection definition with the row type erased. */
export type AnyCollection = Collection<any, any>;

/** Extract the row type of a collection. */
export type RowOf<C> = C extends Collection<infer A, any> ? A : never;

/**
 * A row as the replica stores it, for a schema decoding `I` to `A`: each
 * field of the encoded form `I`, typed as its decoded type where that
 * decoded value is also what is stored (a branded id is a string, a refined
 * number a number) and as its encoded type where the schema transforms it (a
 * `DateTime` stored as an ISO string). Reads never decode (ADR-0014), so
 * this is the type a row's value actually has (ADR-0041). Shallow: a nested
 * object a schema transforms anywhere inside is typed as encoded.
 */
export type Stored<A, I> = {
  readonly [K in keyof I]: K extends keyof A ? (A[K] extends I[K] ? A[K] : I[K]) : I[K];
};

/**
 * A collection's stored row type ({@link Stored}): what the replica holds,
 * predicates evaluate and typed reads return. It equals {@link RowOf} unless
 * the schema transforms a field.
 */
export type StoredOf<C> = C extends Collection<infer A, infer I> ? Stored<A, I> : never;

/** Define a collection. */
export const make = <A, I>(options: {
  readonly name: string;
  readonly schema: Schema.Codec<A, I>;
  readonly id: (value: A) => RowId;
  readonly identity?: string;
  readonly relationships?: ReadonlyArray<Relationship>;
  readonly indexes?: ReadonlyArray<string>;
  readonly filterable?: Readonly<Record<string, FilterPolicy.FilterableField>>;
  readonly sortable?: ReadonlyArray<string>;
  readonly local?: boolean;
  readonly shared?: boolean;
}): Collection<A, I> => options;

/** Whether a collection is local-only (ADR-0038). */
export const isLocal = (collection: AnyCollection): boolean => collection.local === true;

/** Whether a collection's public rows may be kept once for every account on a device (ADR-0050). */
export const isShared = (collection: AnyCollection): boolean =>
  collection.shared === true && !isLocal(collection);

/**
 * The filter declaration `authorize` enforces for a collection: the
 * carried `filterable` / `sortable` (every Node-derived collection has
 * them) overlaid on the key defaults — the {@link Collection.identity}
 * attribute plus every `"one"` relationship's local key field by at least
 * `eq` / `in`, the identity always sortable — so a hand-built collection
 * keeps the same invariants a node does, and one declaring nothing is closed
 * exactly as an undeclared node would be. A collection carrying no
 * `identity` is keyed on `"id"`, as every collection was before a node could
 * name its identity attribute.
 */
export const filterDeclarationOf = (collection: AnyCollection): FilterPolicy.FilterDeclaration => {
  const identity = collection.identity ?? "id";
  const keyFields = [identity];
  Array.forEach(collection.relationships ?? [], (relationship) => {
    if (relationship.kind === "one") keyFields.push(relationship.localField);
  });
  return FilterPolicy.withKeyDefaults(
    keyFields,
    collection.filterable ?? {},
    collection.sortable ?? [],
    identity
  );
};

/**
 * A set of collections, by name — what an engine or backend is configured
 * with. Lookups at the protocol boundary are by name, so registries are
 * intentionally string-keyed.
 */
export type CollectionRegistry = ReadonlyMap<string, AnyCollection>;

/** The collections a relationship's rows are read from: a through relationship's join first. */
export const collectionsReached = (relationship: Relationship): ReadonlyArray<string> => {
  if (isLinked(relationship)) return relationship.targets.map((target) => target.collection);
  return relationship.through === undefined
    ? [relationship.collection]
    : [relationship.through.collection, relationship.collection];
};

/**
 * Validate one collection's relationships against the built registry: a
 * duplicate relationship name within the collection, or a relationship pointing
 * at a collection not in the registry, throws.
 */
const validateRelationships = (
  collection: AnyCollection,
  map: ReadonlyMap<string, AnyCollection>
): void => {
  const seen = MutableHashSet.empty<string>();
  Array.forEach(collection.relationships ?? [], (relationship) => {
    if (MutableHashSet.has(seen, relationship.name)) {
      throw new DuplicateNameError({ kind: "relationship", duplicate: relationship.name });
    }
    MutableHashSet.add(seen, relationship.name);
    Array.forEach(collectionsReached(relationship), (reached) => {
      if (!map.has(reached)) {
        throw new UnknownCollectionError({
          from: collection.name,
          relationship: relationship.name,
          collection: reached,
        });
      }
    });
  });
};

/**
 * Build a registry from collection definitions. Duplicate collection names,
 * duplicate relationship names within a collection, and relationships pointing
 * at an unknown collection all throw at build time.
 */
export const registry = (collections: ReadonlyArray<AnyCollection>): CollectionRegistry => {
  const map = new Map<string, AnyCollection>();
  Array.forEach(collections, (collection) => {
    if (map.has(collection.name)) {
      throw new DuplicateNameError({ kind: "collection", duplicate: collection.name });
    }
    map.set(collection.name, collection);
  });
  Array.forEach(collections, (collection) => {
    validateRelationships(collection, map);
  });
  return map;
};

/**
 * The declared relationships of a collection, by name — `undefined` collection
 * or none declared yields an empty map. A convenience for `Related` resolvers
 * that select relationships by name.
 */
export const relationshipsOf = (
  collections: CollectionRegistry,
  collectionName: string
): ReadonlyMap<string, Relationship> => {
  const map = new Map<string, Relationship>();
  Array.forEach(collections.get(collectionName)?.relationships ?? [], (relationship) => {
    map.set(relationship.name, relationship);
  });
  return map;
};
