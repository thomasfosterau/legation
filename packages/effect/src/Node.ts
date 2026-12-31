/**
 * Node
 *
 * A typed resource (ADR-0022): scalar attributes plus {@link Edge}s to
 * other nodes. The Node definition is the single source of truth the rest
 * of the system derives from — its row schema (the identity attribute + its
 * attributes + the foreign-key fields its `one` and `oneOf` edges declare
 * and the lists its `links` edges do), the
 * {@link Collection} the engine materializes, the joins and sync windows its
 * edges imply, and the fan-out **derivable set** (ADR-0023: `one`-edge keys
 * + declared `hintKeys`), and the **filterable set** (ADR-0028: the
 * fields a client may filter or sort by, with their operators and kinds).
 *
 * Ids are branded per node type, so a `products` id cannot be passed where
 * a `categories` id is expected; `one`-edge fields carry the **target**
 * type's brand.
 *
 * A node's **identity attribute** is the attribute supplying its row id. It
 * defaults to a synthetic branded `id` added to the row, and a domain with
 * natural keys names one of its own attributes instead (`id: "username"`) —
 * so the key is stored once, not duplicated into an `id` nothing keeps equal
 * to it. Everything downstream reads the declared name: the derived
 * collection's id extractor, both ends of every edge's join (each resolved
 * from its own node, so the two ends may differ), and the filterable set a
 * client's `where` / `order` is admitted against. Row ids are strings on the
 * wire and in CVR bookkeeping either way (ADR-0008) — this names which
 * attribute supplies the string, nothing more.
 *
 * Edges reference targets by name; {@link registry} closes the graph and
 * validates it (targets exist, inverses resolve to a matching `one` edge),
 * then derives the engine's `CollectionRegistry` — so the existing engine,
 * `Related` joins, and auth filters consume Node definitions unchanged
 * while later ADR-0022 program steps move onto them directly.
 */

import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import type * as Brand from "effect/Brand";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Collection from "./Collection.js";
import * as Edge from "./Edge.js";
import {
  DuplicateNameError,
  FilterDeclarationError,
  LocalCollectionError,
  UnknownCollectionError,
} from "./Errors.js";
import * as FilterPolicy from "./FilterPolicy.js";
import type { NoEdges } from "./internal/NoEdges.js";
import * as Ids from "./internal/Ids.js";
import * as RowPredicate from "./Predicate.js";
import * as Subset from "./Subset.js";

/**
 * The branded id schema for a node type: a {@link Collection.RowId} also
 * branded `"<type>/id"`, so a node id passes wherever a row id is expected
 * but not where another node type's id is.
 */
export interface Id<Type extends string> extends Schema.brand<
  Schema.brand<Schema.String, "legation/RowId">,
  `${Type}/id`
> {}

/** Create the branded id schema for a node type. */
export const Id = <const Type extends string>(type: Type): Id<Type> =>
  // SAFETY: effect 4.0.0 types `Schema.brand`'s parameter as
  // `B & EnsureSingleBrandKey<B>`, which TypeScript cannot resolve while `Type`
  // is generic. The guard only checks that the identifier is one concrete
  // (non-union, non-wide) string and is `unknown` for the literal ids callers
  // pass; the cast only satisfies it, the value is the same template string,
  // and the public `Id<Type>` signature is untouched.
  Collection.RowId.pipe(
    Schema.brand<`${Type}/id`>(`${type}/id` as Parameters<typeof Schema.brand<`${Type}/id`>>[0])
  );

/** The branded ids of any of the node types in `Type`. */
type AnyIdOf<Type extends string> = Type extends string ? Id<Type>["Type"] : never;

/** One entry of a `links` list: a reference to a node of one of `Type`, its id branded by its type. */
export type LinkOf<Type extends string> = Type extends string
  ? { readonly type: Type; readonly id: Id<Type>["Type"] }
  : never;

/** A key field's schema: `null` is a value of it when the reference may be absent. */
type KeyField<Schema_ extends Schema.Top, Optional extends boolean> = [Optional] extends [false]
  ? Schema_
  : Schema.NullOr<Schema_>;

/** The schema of an id of any of the node types in `Type`. */
export interface AnyId<Type extends string> extends Schema.Codec<AnyIdOf<Type>, string> {}

/** The schema of one entry of a `links` list. */
export interface Link<Type extends string> extends Schema.Codec<
  LinkOf<Type>,
  { readonly type: Type; readonly id: string }
> {}

/** The foreign-key fields a node's `one` and `oneOf` edges add to its row schema. */
type ViaFields<Edges extends Record<string, Edge.Edge>> = {
  readonly [
    K in keyof Edges as Edges[K] extends Edge.One<string, infer Via>
      ? Via
      : Edges[K] extends Edge.OneOf<string, infer Via>
        ? Via
        : never
  ]: Edges[K] extends Edge.One<infer Target, string, infer Optional>
    ? KeyField<Id<Target>, Optional>
    : Edges[K] extends Edge.OneOf<infer Target, string, string, infer Optional>
      ? KeyField<AnyId<Target>, Optional>
      : never;
} & {
  readonly [
    K in keyof Edges as Edges[K] extends Edge.OneOf<string, string, infer TypeField>
      ? TypeField
      : never
  ]: Edges[K] extends Edge.OneOf<infer Target, string, string, infer Optional>
    ? KeyField<Schema.Literals<ReadonlyArray<Target>>, Optional>
    : never;
};

/** The fields a node's `links` edges add to its row schema: each a list of references. */
type LinkFields<Edges extends Record<string, Edge.Edge>> = {
  readonly [
    K in keyof Edges as Edges[K] extends Edge.Links<string, infer Via> ? Via : never
  ]: Edges[K] extends Edge.Links<infer Target> ? Schema.$Array<Link<Target>> : never;
};

/**
 * The field names of a node's row: its identity attribute — the synthetic
 * `id` unless the definition names one of its own attributes — plus its
 * attributes and its reference keys (`one` and `oneOf` edges). The list a
 * `links` edge adds is not among them: no filter or order reads it.
 */
export type FieldName<
  Fields extends Schema.Struct.Fields,
  Edges extends Record<string, Edge.Edge>,
  IdField extends string | undefined = undefined,
> =
  | (IdField extends string ? never : "id")
  | (keyof Fields & string)
  | (keyof ViaFields<Edges> & string);

/**
 * The row schema of a node: a synthetic branded `id` plus the attributes and
 * `one`-edge keys, or — when the definition names an attribute as its
 * identity — the attributes and `one`-edge keys alone, the identity among
 * them.
 */
export type Row<
  Type extends string,
  Fields extends Schema.Struct.Fields,
  Edges extends Record<string, Edge.Edge>,
  IdField extends string | undefined = undefined,
> = IdField extends string
  ? Schema.Struct<Fields & ViaFields<Edges> & LinkFields<Edges>>
  : Schema.Struct<{ readonly id: Id<Type> } & Fields & ViaFields<Edges> & LinkFields<Edges>>;

/** A node definition. */
export interface Node<
  Type extends string = string,
  Fields extends Schema.Struct.Fields = Schema.Struct.Fields,
  Edges extends Record<string, Edge.Edge> = Record<string, Edge.Edge>,
  IdField extends string | undefined = string | undefined,
> {
  readonly type: Type;
  /**
   * The attribute supplying the row id: the declared one (`make`'s `id`
   * option), or `"id"` — the synthetic branded attribute added to the row
   * when a node names none. Every place the graph joins, filters, sorts or
   * keys by identity reads this name, never the literal `"id"`.
   */
  readonly id: IdField extends string ? IdField : "id";
  readonly attributes: Fields;
  readonly edges: Edges;
  /**
   * Extra fields eligible for fine fan-out topics beyond the `one`-edge
   * keys (ADR-0023) — typically the auth-scoping key when it is not
   * already an edge.
   */
  readonly hintKeys: ReadonlyArray<string>;
  /**
   * Fields eligible for secondary indexing, carried through to
   * the derived {@link Collection}'s `indexes`. See
   * {@link Collection.Collection.indexes}.
   */
  readonly indexes: ReadonlyArray<string>;
  /**
   * The **filterable set** (ADR-0028 rule d): every field a client may
   * filter by, with its operators and literal kind. The identity attribute
   * and every `one`-edge `via` field are filterable by `eq` / `in` (kind
   * `text`) by default; everything else is declared via `make`'s
   * `filterable` option. Carried to the derived {@link Collection} and
   * enforced by `Authorization.authorize` before evaluation.
   */
  readonly filterable: Readonly<Record<string, FilterPolicy.FilterableField>>;
  /**
   * The fields a client may order by; always includes the identity
   * attribute (ADR-0026's tie-break).
   */
  readonly sortable: ReadonlyArray<string>;
  /**
   * A local node (ADR-0038): its rows never leave the device. It has no
   * subscriptions, authorization or fan-out topics, and only local mutations
   * write it. A synced node may not point an edge at one.
   */
  readonly local: boolean;
  /** Whether its public rows may be kept once for every account on a device (ADR-0050). */
  readonly shared: boolean;
  /** The branded id schema for this node type. */
  readonly Id: Id<Type>;
  /**
   * The row schema: `attributes & one-edge key fields`, with a branded `id`
   * added in front unless an attribute is declared as the identity.
   */
  readonly row: Row<Type, Fields, Edges, IdField>;
}

/**
 * Struct fields whose schemas decode and encode without services: what a node's attributes must
 * be, since the replica decodes rows with nothing to provide.
 */
export type ServiceFreeFields = { readonly [field: string]: Schema.Codec<unknown, unknown> };

/**
 * A node definition with its type parameters erased.
 *
 * `Id` is bounded rather than erased to `Id<string>`: in Effect 4.0.0 brands
 * are type-only, so a concrete `brand<String, "todos/id">` no longer assigns
 * to a template-literal brand. The bound keeps it a string-encoded branded id
 * schema, whose decoded type is `string & Brand<string>`.
 */
export type AnyNode = Omit<Node, "Id" | "attributes" | "row"> & {
  readonly Id: Schema.Codec<string & Brand.Brand<string>, string>;
  readonly attributes: ServiceFreeFields;
  readonly row: Schema.Struct<ServiceFreeFields>;
};

/** The decoded row type of a node: what a read class's schema decodes a row to. */
export type RowOf<N extends AnyNode> = N["row"]["Type"];

/**
 * The stored row type of a node ({@link Collection.Stored}): what the replica
 * holds, predicates evaluate and graph reads return (ADR-0041). It equals
 * {@link RowOf} unless an attribute's schema transforms its value.
 */
export type StoredOf<N extends AnyNode> = Collection.Stored<N["row"]["Type"], N["row"]["Encoded"]>;

/** Define a node type. */
export const make = <
  const Type extends string,
  const Fields extends Schema.Struct.Fields,
  const Edges extends Record<string, Edge.Edge> = NoEdges,
  const IdField extends (keyof Fields & string) | undefined = undefined,
>(
  type: Type,
  options: {
    /**
     * The attribute supplying the row id — a **natural key**
     * (`id: "username"`), which must be one of this node's own string
     * attributes. Omitted, the row gets a synthetic branded `id` attribute
     * and everything behaves exactly as it did before a node could name its
     * identity, so a domain with surrogate keys declares nothing.
     *
     * Row ids stay strings on the wire and in CVR bookkeeping either way
     * (ADR-0008); this only names which attribute supplies the string.
     */
    readonly id?: IdField;
    readonly attributes: Fields;
    readonly edges?: Edges;
    readonly hintKeys?: ReadonlyArray<string>;
    readonly indexes?: ReadonlyArray<string>;
    /**
     * The fields a client may filter by, beyond the identity / `one`-edge key
     * defaults: the operators alone (the literal kind is derived from the
     * attribute's schema — `FilterPolicy.kindOf`), or `{ operators, kind }`
     * where derivation cannot tell (an `instant` stored as text). A key
     * field may be listed to widen its default operators.
     */
    readonly filterable?: {
      readonly [K in FieldName<Fields, Edges, IdField>]?: FilterPolicy.FilterableInput;
    };
    /** The fields a client may order by, beyond the identity attribute. */
    readonly sortable?: ReadonlyArray<FieldName<Fields, Edges, IdField>>;
    /**
     * Declare a local node (ADR-0038): rows kept on this device only, written
     * by `Mutation.local`, readable by queries beside synced rows, and cleared
     * when the identity changes. Its edges may point at synced nodes; no
     * synced node may point at it.
     */
    readonly local?: boolean;
    /**
     * Declare that most of this node's readers see the same, public rows (ADR-0050): a device that
     * holds several accounts (`Accounts.open({ shared })`) then keeps those once, for all of them,
     * and for whoever uses it next. It grants nobody anything. The server's auth filter still
     * decides, and an account that may see other rows than the public pulls its own.
     */
    readonly shared?: boolean;
  }
): Node<Type, Fields, Edges, IdField> => {
  // SAFETY: `Edges` is inferred from `options.edges`; omitted, it is its
  // default `NoEdges`, which the empty record is.
  const edges = options.edges ?? ({} as Edges);
  const id = Id(type);
  const identity = options.id ?? "id";
  if (options.id !== undefined) assertTextIdentity(type, options.id, options.attributes);
  const { keys, lists } = edgeFields(edges);
  // SAFETY: `filterable` maps field names (strings) to `FilterableInput`s, and
  // `exactOptionalPropertyTypes` rules out an explicit `undefined` value.
  const declaration = FilterPolicy.resolve({
    collection: type,
    attributes: options.attributes,
    identity,
    keyFields: [identity, ...Record.keys(keys)],
    filterable: options.filterable as Readonly<Record<string, FilterPolicy.FilterableInput>>,
    sortable: options.sortable,
  });
  // SAFETY: the struct holds the synthetic `id` exactly when no identity is
  // declared, then the attributes and the fields its edges add, which is the
  // row type `Node` names; TypeScript cannot spread generic field records.
  const row = Schema.Struct({
    // A declared identity is already one of the attributes; only a node
    // without one gets the synthetic branded `id`.
    ...Defined.fields({ id: options.id === undefined ? id : undefined }),
    ...options.attributes,
    ...keys,
    ...lists,
  }) as Node<Type, Fields, Edges, IdField>["row"];
  // SAFETY: `identity` is `options.id` when `IdField` is a string, and `"id"`
  // when it is `undefined`, which is what `Node["id"]` names.
  return {
    type,
    id: identity as Node<Type, Fields, Edges, IdField>["id"],
    attributes: options.attributes,
    edges,
    hintKeys: options.hintKeys ?? [],
    indexes: options.indexes ?? [],
    filterable: declaration.filterable,
    sortable: declaration.sortable,
    local: options.local === true,
    shared: options.shared === true,
    Id: id,
    row,
  };
};

/**
 * The fields a node's edges add to its rows: the keys its `one` and `oneOf`
 * edges hold, which a client may filter by, and the lists its `links` edges
 * hold, which it may not.
 */
const edgeFields = (edges: Readonly<Record<string, Edge.Edge>>) => {
  const keys: Record<string, Schema.Top> = {};
  const lists: Record<string, Schema.Top> = {};
  Array.forEach(Record.values(edges), (edge) => {
    if (Predicate.isTagged(edge, "one")) {
      const key = Id(edge.target);
      keys[edge.via] = edge.optional ? Schema.NullOr(key) : key;
    } else if (Predicate.isTagged(edge, "oneOf")) {
      const key = Collection.RowId;
      const type = Schema.Literals(edge.targets);
      keys[edge.via] = edge.optional ? Schema.NullOr(key) : key;
      keys[edge.type] = edge.optional ? Schema.NullOr(type) : type;
    } else if (Predicate.isTagged(edge, "links")) {
      lists[edge.via] = Schema.Array(
        Schema.Struct({ type: Schema.Literals(edge.targets), id: Collection.RowId })
      );
    }
  });
  return { keys, lists };
};

/**
 * A declared identity attribute must carry the row id, and a row id is a
 * string on the wire (ADR-0008) — so an attribute whose literal kind is
 * derivably something else is a definition defect, not a runtime surprise at
 * the filter boundary. A kind that cannot be derived at all passes: the
 * declaration is taken at its word, exactly as `filterable` does.
 */
const assertTextIdentity = (
  type: string,
  identity: string,
  attributes: Schema.Struct.Fields
): void => {
  const attribute = attributes[identity];
  const kind = attribute === undefined ? undefined : FilterPolicy.kindOf(attribute);
  if (kind === undefined || kind === "text") return;
  throw new FilterDeclarationError({
    collection: type,
    field: identity,
    message: `Node "${type}" declares "${identity}" as its identity attribute, but its literal kind is "${kind}"; a row id is a string`,
  });
};

/**
 * The fields of a node eligible for fine fan-out topics (ADR-0023): its
 * `one`- and `oneOf`-edge keys plus declared `hintKeys`. Declared on the
 * node, so topic registration and write-derivation cannot disagree. A
 * `oneOf` edge's type field is not one: its id is the finer topic.
 */
export const derivableSet = (node: AnyNode): ReadonlySet<string> => {
  const fields = new Set<string>(node.hintKeys);
  Array.forEach(Record.values(node.edges), (edge) => {
    if (Predicate.isTagged(edge, "one") || Predicate.isTagged(edge, "oneOf")) fields.add(edge.via);
  });
  return fields;
};

/**
 * A closed, validated node graph plus the engine registry derived from it.
 *
 * `Nodes` is the union of the graph's node definitions, as {@link registry}
 * infers it from the nodes it is given, so the graph's types reach what reads
 * it: a `Client` built over this registry types each read's rows from it. The
 * default, {@link AnyNode}, is a graph whose types are erased (one built from
 * nodes typed `AnyNode`, or a parameter that accepts any graph); a read over
 * it resolves to untyped rows.
 */
export interface NodeRegistry<Nodes extends AnyNode = AnyNode> {
  readonly nodes: ReadonlyMap<string, Nodes>;
  /** The engine's collection registry, derived edge-for-edge. */
  readonly collections: Collection.CollectionRegistry;
}

/** The node definitions a graph closes over: the union of its nodes' types. */
export type NodesOf<Graph extends NodeRegistry> =
  Graph extends NodeRegistry<infer Nodes> ? Nodes : never;

/**
 * Whether a graph carries its nodes' types: `false` for an erased
 * {@link NodeRegistry}, whose collection names are `string`.
 */
export type IsTyped<Graph extends NodeRegistry> =
  Graph extends NodeRegistry<infer Nodes> ? (string extends Nodes["type"] ? false : true) : never;

/** The collection names of a graph: its node types. */
export type TypeOf<Graph extends NodeRegistry> = NodesOf<Graph>["type"];

/** The definition of the node named `Type` in a graph. */
export type NodeOf<Graph extends NodeRegistry, Type extends string> = Extract<
  NodesOf<Graph>,
  { readonly type: Type }
>;

/** The field names of a node's row: its identity, attributes and `one`-edge keys. */
export type FieldOf<N extends AnyNode> = keyof StoredOf<N> & string;

/** The edge names declared on a node. */
export type EdgeOf<N extends AnyNode> = keyof N["edges"] & string;

/** The key an edge holds back to one node: its field, and the condition that the key is that node's. */
interface Reference {
  readonly via: string;
  readonly where: Option.Option<RowPredicate.Predicate>;
}

/**
 * How `edge` references nodes of `target`: by its key alone when it is a
 * `one` edge to it, by its key and its type when it is a `oneOf` edge that
 * reaches it, and not at all otherwise.
 */
const referenceTo = (edge: Edge.Edge | undefined, target: string): Option.Option<Reference> => {
  if (edge === undefined) return Option.none();
  if (Predicate.isTagged(edge, "one") && edge.target === target) {
    return Option.some({ via: edge.via, where: Option.none() });
  }
  return Predicate.isTagged(edge, "oneOf") && edge.targets.includes(target)
    ? Option.some({ via: edge.via, where: Option.some(RowPredicate.eq(edge.type, target)) })
    : Option.none();
};

/** An edge's own `where` and the condition its reference adds, as one predicate. */
const whereOf = (
  reference: Reference,
  own: Option.Option<RowPredicate.Predicate>
): RowPredicate.Predicate | undefined => {
  const conditions = Array.getSomes([reference.where, own]);
  return Array.isReadonlyArrayNonEmpty(conditions) ? RowPredicate.and(...conditions) : undefined;
};

/** Resolve a collection-valued edge's key field from its inverse. */
const inverseOf = (
  node: AnyNode,
  name: string,
  edge: Edge.Many | Edge.Paginated,
  nodes: ReadonlyMap<string, AnyNode>
): Reference => {
  const target = nodes.get(edge.target);
  if (target === undefined) {
    throw new UnknownCollectionError({
      from: node.type,
      relationship: name,
      collection: edge.target,
    });
  }
  return Option.getOrThrowWith(
    referenceTo(target.edges[edge.inverse], node.type),
    () =>
      new UnknownCollectionError({
        from: node.type,
        relationship: `${name} (inverse "${edge.inverse}" is not a one-edge back to ${node.type})`,
        collection: edge.target,
      })
  );
};

/**
 * Resolve a through edge's two keys on its join node: the `from` edge must be
 * a `one` or `oneOf` edge back to the declaring node, the `to` edge one to
 * the target.
 */
const throughVias = (
  node: AnyNode,
  name: string,
  edge: Edge.Through,
  nodes: ReadonlyMap<string, AnyNode>
) => {
  const join = nodes.get(edge.join);
  if (join === undefined) {
    throw new UnknownCollectionError({
      from: node.type,
      relationship: name,
      collection: edge.join,
    });
  }
  const hop = (edgeName: string, target: string, role: string): Reference =>
    Option.getOrThrowWith(
      referenceTo(join.edges[edgeName], target),
      () =>
        new UnknownCollectionError({
          from: node.type,
          relationship: `${name} (${role} "${edgeName}" is not a one-edge of ${edge.join} to ${target})`,
          collection: edge.join,
        })
    );
  const from = hop(edge.from, node.type, "from");
  const to = hop(edge.to, edge.target, "to");
  return {
    from: from.via,
    to: to.via,
    where: whereOf(from, Option.fromUndefinedOr(whereOf(to, Option.fromUndefinedOr(edge.where)))),
  };
};

/**
 * The identity attribute of an edge's target — resolved per-node, because
 * the two ends of one edge may name different identities (`comments.author →
 * users.username` while `comments.article → articles.slug`).
 */
const identityOf = (
  node: AnyNode,
  name: string,
  target: string,
  nodes: ReadonlyMap<string, AnyNode>
): string => {
  const resolved = nodes.get(target);
  if (resolved === undefined) {
    throw new UnknownCollectionError({ from: node.type, relationship: name, collection: target });
  }
  return resolved.id;
};

/** Derive the engine collection for one node (registry context required). */
const toCollection = (
  node: AnyNode,
  nodes: ReadonlyMap<string, AnyNode>
): Collection.AnyCollection => {
  const relationships: Array<Collection.Relationship> = [];
  Array.forEach(Record.toEntries(node.edges), ([name, edge]) => {
    if (Predicate.isTagged(edge, "through")) {
      const vias = throughVias(node, name, edge, nodes);
      relationships.push({
        name,
        kind: "many",
        collection: edge.target,
        localField: node.id,
        foreignField: identityOf(node, name, edge.target, nodes),
        through: {
          collection: edge.join,
          parentField: vias.from,
          targetField: vias.to,
          ...Defined.fields({ where: vias.where }),
        },
        ...Defined.fields({ select: edge.select }),
      });
    } else if (Predicate.isTagged(edge, "one")) {
      relationships.push({
        name,
        kind: "one",
        collection: edge.target,
        localField: edge.via,
        // The join matches the TARGET's identity attribute.
        foreignField: identityOf(node, name, edge.target, nodes),
      });
    } else if (Predicate.isTagged(edge, "oneOf") || Predicate.isTagged(edge, "links")) {
      const targets = Array.map(edge.targets, (target) => ({
        collection: target,
        foreignField: identityOf(node, name, target, nodes),
      }));
      relationships.push(
        Predicate.isTagged(edge, "oneOf")
          ? { name, kind: "oneOf", targets, localField: edge.via, typeField: edge.type }
          : { name, kind: "links", targets, localField: edge.via }
      );
    } else {
      const inverse = inverseOf(node, name, edge, nodes);
      relationships.push({
        name,
        kind: edge._tag,
        collection: edge.target,
        // The parent side of a dependent collection is this node's identity.
        localField: node.id,
        foreignField: inverse.via,
        ...Defined.fields({
          order: Predicate.isTagged(edge, "paginated") ? Subset.parseOrder(edge.order) : undefined,
          where: whereOf(inverse, Option.fromUndefinedOr(edge.where)),
          select: Predicate.isTagged(edge, "many") ? edge.select : undefined,
        }),
      });
    }
  });
  return Collection.make({
    name: node.type,
    schema: node.row,
    // SAFETY: `value` is a decoded row of this node, whose identity field is a
    // string id: a branded `Node.Id`, or a natural key, which is a row id too.
    id: (value) => Ids.rowId((value as Record<string, string>)[node.id] ?? ""),
    identity: node.id,
    relationships,
    ...Defined.fields({
      indexes: Array.isReadonlyArrayNonEmpty(node.indexes) ? node.indexes : undefined,
    }),
    // The filterable set travels like `indexes`: the server enforces
    // it from the collection alone.
    filterable: node.filterable,
    sortable: node.sortable,
    ...Defined.fields({
      local: node.local ? true : undefined,
      shared: node.shared ? true : undefined,
    }),
  });
};

/**
 * Every field of a node's row: its identity attribute, its attributes, the
 * fields its edges add. A declared identity is one of the attributes already; an
 * undeclared one is the synthetic `id`.
 */
const rowFields = (node: AnyNode): HashSet.HashSet<string> =>
  HashSet.fromIterable([
    node.id,
    ...Record.keys(node.attributes),
    ...Array.flatMap(Record.values(node.edges), Edge.fieldsOf),
  ]);

/**
 * A paginated edge's declared `order` is what its per-parent windows sort
 * the **target** by (ADR-0024), so those fields join the target's
 * `sortable` here — declared on the node graph, so window registration and
 * the filterable set cannot disagree (as `one`-edge keys are `eq` / `in`).
 * An order field the target's row does not carry is a definition defect.
 */
const withEdgeOrders = <N extends AnyNode>(node: N, definitions: ReadonlyArray<AnyNode>): N => {
  const sortable = new Set<string>(node.sortable);
  const fields = rowFields(node);
  Array.forEach(definitions, (source) =>
    Array.forEach(Record.toEntries(source.edges), ([name, edge]) => {
      if (!Predicate.isTagged(edge, "paginated") || edge.target !== node.type) return;
      Array.forEach(Subset.parseOrder(edge.order), (term) => {
        if (!HashSet.has(fields, term.field)) {
          throw new FilterDeclarationError({
            collection: node.type,
            field: term.field,
            message: `Paginated edge "${name}" on ${source.type} orders "${node.type}" by "${term.field}", which is not a field of its row`,
          });
        }
        sortable.add(term.field);
      });
    })
  );
  return sortable.size === node.sortable.length ? node : { ...node, sortable: [...sortable] };
};

/**
 * A collection-valued edge's `where` is part of every window the edge
 * registers, so the server must admit it: each field it reads must be
 * filterable on the target, with the operator and literal kind it uses.
 */
const checkEdgeWhere = (
  node: AnyNode,
  name: string,
  edge: Edge.Many | Edge.Paginated | Edge.Through,
  nodes: ReadonlyMap<string, AnyNode>
): void => {
  // A through edge's `where` is on its join rows.
  const target = nodes.get(Predicate.isTagged(edge, "through") ? edge.join : edge.target);
  if (edge.where === undefined || target === undefined) return;
  const refused = FilterPolicy.checkWhere(target.type, target, edge.where);
  if (refused !== undefined) {
    throw new FilterDeclarationError({
      collection: target.type,
      field: name,
      message: `The where of edge "${name}" on ${node.type} is not admissible on ${target.type}: ${refused.message}`,
    });
  }
};

/**
 * Close and validate the node graph: unique types, every edge target
 * present, every collection-valued edge's `inverse` resolving to a `one` or
 * `oneOf` edge back to the declaring node, every paginated edge's order over fields
 * its target carries. Returns the graph — each node's `sortable` widened by
 * the paginated edges ordering it — plus the derived engine
 * `CollectionRegistry`.
 */
export const registry = <const Nodes extends AnyNode>(
  definitions: ReadonlyArray<Nodes>
): NodeRegistry<Nodes> => {
  const declared = new Map<string, AnyNode>();
  Array.forEach(definitions, (node) => {
    if (declared.has(node.type)) {
      throw new DuplicateNameError({ kind: "collection", duplicate: node.type });
    }
    declared.set(node.type, node);
  });
  Array.forEach(definitions, (node) => {
    Array.forEach(Record.toEntries(node.edges), ([name, edge]) => {
      Array.forEach(Edge.targetsOf(edge), (target) => {
        if (!declared.has(target)) {
          throw new UnknownCollectionError({
            from: node.type,
            relationship: name,
            collection: target,
          });
        }
      });
      if (Predicate.isTagged(edge, "through")) {
        throughVias(node, name, edge, declared);
        checkEdgeWhere(node, name, edge, declared);
      } else if (Predicate.isTagged(edge, "many") || Predicate.isTagged(edge, "paginated")) {
        inverseOf(node, name, edge, declared);
        checkEdgeWhere(node, name, edge, declared);
      }
      // The server evaluates every synced edge and holds no local rows (ADR-0038 §2).
      const reached = Predicate.isTagged(edge, "through")
        ? [edge.join, edge.target]
        : Edge.targetsOf(edge);
      Array.forEach(reached, (collection) => {
        if (!node.local && declared.get(collection)?.local === true) {
          throw new LocalCollectionError({
            collection,
            refusedBy: `edge "${name}" of synced node "${node.type}"`,
          });
        }
      });
    });
  });
  const nodes = new Map<string, Nodes>();
  Array.forEach(definitions, (node) => {
    nodes.set(node.type, withEdgeOrders(node, definitions));
  });
  const collections = Collection.registry(
    [...nodes.values()].map((node) => toCollection(node, nodes))
  );
  return { nodes, collections };
};
