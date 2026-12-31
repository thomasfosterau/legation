/**
 * NodeBridge
 *
 * The first-class integration ADR-0022 promised: a JSON:API resource
 * definition (`Resource.make` from `@thomasfosterau/effect-jsonapi`) **is**
 * a node definition — same type name, same attributes, and relationships
 * that map one-for-one onto edges. This module derives {@link Node} graphs
 * from resource definitions so an app declares its resources once and gets
 * the sync engine's replica, queries, joins, and fan-out topics from the
 * same source of truth as its HTTP API.
 *
 * The mapping:
 *
 * - `Relationship.one` / `Relationship.optional` → `Edge.one`, stored in
 *   the relationship's declared storage key, `Relationship.one(ref, { key })`,
 *   else the foreign-key field `` `${name}Id` `` (the `via` option
 *   overrides either, per relationship). JSON:API keeps relationship linkage out of `attributes`, so the
 *   engine-side row gains the key field the edge declares. An `optional`
 *   relationship's key is `null` when it links nothing.
 * - The same over a **family** (`Resource.family`) → `Edge.oneOf` its
 *   members: the row also gains the field holding the member's type,
 *   `` `${name}Type` `` or the `type` option's.
 * - `Relationship.many` / `Relationship.paginated` → `Edge.many` /
 *   `Edge.paginated`. The **inverse** — the one-edge on the target holding
 *   the key — is discovered when it is unambiguous, and named explicitly
 *   when it is not: on the resource, with the `@legation/inverses`
 *   annotation ({@link syncAnnotations}), or in the `inverses` option.
 * - A `Relationship.many` that is a list the row carries, with no inverse to
 *   join by, → `Edge.links`, stored in the field the `links` option names. It
 *   is the only to-many a family can have.
 * - A `Relationship.many` over a join resource → `Edge.through`, by the
 *   `through` option.
 * - `paginated` edges need an `order` (cursor pagination requires a stable
 *   order, and it is part of the edge's identity — ADR-0022). It is read off
 *   the relationship's own declaration, `Relationship.paginated(ref, { order })`,
 *   or given in the `order` option.
 *
 * **Sync metadata on the resource.** What only the sync engine needs —
 * an inverse name, the literal kind of a field no schema can tell (an
 * `instant` stored as text) — is declared on the resource as
 * `@legation/`-namespaced annotations: `Resource.make(…, { annotations:
 * syncAnnotations({ inverses, kinds }) })`, or `Resource.annotate`, which
 * `Resource.extend` keeps. The {@link FromResourceOptions} remain, as
 * explicit overrides: an option entry wins over the resource's annotation or
 * declaration for the same relationship or field.
 *
 * **Cyclic and acyclic resource graphs.** A parent ⇄ child pair
 * (`Product ⇄ Review`) is authorable with one interface annotation per
 * resource in the cycle (see `Resource.make`); with the
 * child's key declared on its relationship, it bridges with no options.
 * A graph that points only parent → child, its child carrying the foreign
 * key as a plain attribute (`productId`), uses the `edges` option instead:
 * it promotes such an attribute to a declared one-edge on the bridged node.
 * Either way {@link registry} discovers collection-valued inverses across
 * **bridged** one-edges, declared and relationship-derived alike, so the
 * graph bridges without naming an inverse by hand.
 *
 * **The filterable set** (ADR-0028 rule d) is read off the resource's
 * own declaration (effect-jsonapi, since 0.13: `Filter.able` / `Sort.able` piped
 * onto an attribute schema, `Resource.attribute(schema, { filter, sort })`,
 * `Relationship.one(ref, { filter })`) through `Resource.filterable` /
 * `Resource.sortable`. An attribute keeps its name and derives its literal
 * kind from its schema exactly as `Node.make` does; a to-one relationship's
 * declaration lands on the edge's **key field** (`author` → `authorId`,
 * kind `text`), which is the field the engine filters by. The
 * `filterable` / `sortable` options remain as overrides: an option entry
 * replaces the resource's declaration for that field (the way to give an
 * `instant` its kind, which no schema can tell), and adds fields the
 * resource does not declare.
 *
 * All mismatches are definition-time defects (a thrown
 * {@link ResourceBridgeError}), never runtime failures: a resource graph
 * either bridges completely or not at all.
 *
 * **Identity** is always `id` here: a JSON:API resource is identified by the
 * spec's `id` member, so a bridged node declares no identity attribute of its
 * own (`Node.make`'s `id` option). The JSON:API surface — `/{type}/{id}`
 * widening to `filter[id]`, linkage and `included` reading `id` off a row
 * value — assumes that, so a hand-built node naming a natural key is not yet
 * servable through these handlers.
 */

import { Resource } from "@thomasfosterau/effect-jsonapi";
import { Edge, FilterPolicy, Node } from "@thomasfosterau/legation";
import * as Array from "effect/Array";
import * as HashSet from "effect/HashSet";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Linkage from "./Linkage.js";

/** A definition-time mismatch between a resource graph and the node model. */
export class ResourceBridgeError extends Schema.TaggedError<
  ResourceBridgeError,
  { readonly brand: unique symbol }
>()("ResourceBridgeError", {
  resource: Schema.String,
  relationship: Schema.String,
  message: Schema.String,
}) {}

// ─── Sync annotations ──────────────────────────────────────────────────
//
// What only the sync engine needs to know about a resource is declared on the
// resource itself, as `@legation/`-namespaced annotations (effect-jsonapi's
// `Resource.make({ annotations })` / `Resource.annotate`), so an app declares
// it next to the resource rather than in a per-resource options table.

/** The annotation key naming the inverse edge of collection relationships, by relationship name. */
export const InversesAnnotation = "@legation/inverses";

/** The annotation key naming the literal kind of filterable fields, by row field. */
export const KindsAnnotation = "@legation/kinds";

/** The sync metadata a resource can declare about itself. */
export interface SyncAnnotations {
  /**
   * The inverse edge name on the target, by `many` / `paginated` relationship
   * name — needed only where discovery is ambiguous or impossible.
   */
  readonly inverses?: Readonly<Record<string, string>>;
  /**
   * The literal kind of a filterable field, by row field, where its schema
   * cannot tell it: an `instant` stored as text. The field must be declared
   * filterable on the resource.
   */
  readonly kinds?: Readonly<Record<string, FilterPolicy.LiteralKind>>;
}

/**
 * {@link SyncAnnotations} as resource annotations, under the bridge's keys:
 * the record effect-jsonapi's `Resource.make` / `Resource.annotate` take, so
 * an absent annotation is an absent key.
 */
export type SyncAnnotationRecord = {
  readonly [InversesAnnotation]?: Readonly<Record<string, string>>;
  readonly [KindsAnnotation]?: Readonly<Record<string, FilterPolicy.LiteralKind>>;
};

/**
 * The resource annotations that declare `sync`, to pass as (or merge into)
 * `Resource.make`'s `annotations` or `Resource.annotate`'s.
 */
export const syncAnnotations = (sync: SyncAnnotations): SyncAnnotationRecord => ({
  ...Option.match(Option.fromUndefinedOr(sync.inverses), {
    onNone: () => ({}),
    onSome: (inverses) => ({ [InversesAnnotation]: inverses }),
  }),
  ...Option.match(Option.fromUndefinedOr(sync.kinds), {
    onNone: () => ({}),
    onSome: (kinds) => ({ [KindsAnnotation]: kinds }),
  }),
});

const Inverses = Schema.Record(Schema.String, Schema.String);
const Kinds = Schema.Record(
  Schema.String,
  Schema.Literals(["text", "integer", "double", "boolean", "instant"])
);

/**
 * Read one of the bridge's annotations off a resource: absent reads as empty,
 * and a value of the wrong shape is a definition-time defect.
 */
const annotationOf = <A>(
  resource: Resource.Any,
  key: string,
  schema: Schema.Codec<A, unknown>
): Option.Option<A> =>
  Option.map(Option.fromUndefinedOr(Resource.annotations(resource)[key]), (value) =>
    Option.getOrElse(Schema.decodeUnknownOption(schema)(value), () =>
      fail(resource.type, key, `the "${key}" annotation does not have the shape the bridge reads`)
    )
  );

/** A one-edge declared over a resource's attributes: `FromResourceOptions.edges`. */
export type DeclaredEdge =
  | { readonly target: string; readonly via: string; readonly optional?: boolean }
  | {
      readonly target: ReadonlyArray<string>;
      readonly via: string;
      readonly type: string;
      readonly optional?: boolean;
    };

/** The join resource a `many` relationship hops over: `FromResourceOptions.through`. */
export interface ThroughJoin {
  readonly join: string;
  readonly from: string;
  readonly to: string;
}

/** Per-resource overrides for {@link fromResource} / {@link registry}. */
export interface FromResourceOptions {
  /**
   * The foreign-key field a `one`/`optional` relationship's edge stores its
   * id in, by relationship name. Wins over the relationship's own storage
   * key (`Relationship.one(ref, { key })`), which wins over the
   * `` `${name}Id` `` convention.
   */
  readonly via?: Record<string, string>;
  /**
   * The field a `one`/`optional` relationship over a family stores its
   * target's type in, by relationship name; `` `${name}Type` `` by default.
   */
  readonly type?: Record<string, string>;
  /**
   * The row field holding a `many` relationship's links, by relationship
   * name: the resource's rows carry the list of `{ type, id }` themselves,
   * and no target holds a key back.
   */
  readonly links?: Record<string, string>;
  /**
   * The join a `many` relationship's rows are reached through, by
   * relationship name: the join resource's type, its edge to this resource
   * (`from`) and its edge to the target (`to`).
   */
  readonly through?: Record<string, ThroughJoin>;
  /**
   * One-edges beyond the resource's relationships, by edge name — promote
   * a foreign-key **attribute** to an edge when the resource graph points
   * only parent → child and does not declare the relationship (see the module
   * doc). The attribute named by `via` moves out of the node's attributes;
   * the edge's key field replaces it. A key that may name one of several
   * types gives them all in `target`, and the attribute holding the type in
   * `type`.
   */
  readonly edges?: Record<string, DeclaredEdge>;
  /**
   * The inverse edge name on the target, by relationship name — required
   * only when discovery is ambiguous (the target has several one-edges
   * back) or impossible (it has none).
   */
  readonly inverses?: Record<string, string>;
  /**
   * The edge order for `paginated` relationships, by relationship name
   * (field names, `-` prefixed for descending). Required for every
   * `paginated` relationship — order is part of the edge's identity.
   */
  readonly order?: Record<string, ReadonlyArray<string>>;
  /** Passed through to the node (fine fan-out topics — ADR-0023). */
  readonly hintKeys?: ReadonlyArray<string>;
  /**
   * Overrides and additions to the resource's own filterable declaration
   * (ADR-0028; see the module doc), by row field: the operators
   * alone (the literal kind is derived from the attribute schema), or
   * `{ operators, kind }` where the schema cannot tell the kind (an
   * `instant` stored as text). An entry replaces the resource's declaration
   * for that field. `id` and every bridged one-edge's key field are
   * filterable by `eq` / `in` regardless.
   */
  readonly filterable?: Record<string, FilterPolicy.FilterableInput>;
  /** Sortable fields beyond the resource's `Sort.able` declaration; `id` is always sortable. */
  readonly sortable?: ReadonlyArray<string>;
}

/**
 * Any resource whose attribute schemas decode and encode without services, as a node's must: the
 * replica decodes rows with nothing to provide.
 */
export interface BridgeableResource extends Resource.Any {
  readonly fields: {
    readonly attributes: Schema.Top & { readonly fields: Node.ServiceFreeFields };
  };
}

/** {@link FromResourceOptions} with every absent member at its default: what the bridge reads. */
interface BridgeOptions {
  readonly via: Readonly<Record<string, string>>;
  readonly type: Readonly<Record<string, string>>;
  readonly links: Readonly<Record<string, string>>;
  readonly through: Readonly<Record<string, ThroughJoin>>;
  readonly edges: Readonly<Record<string, DeclaredEdge>>;
  readonly inverses: Readonly<Record<string, string>>;
  readonly order: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly hintKeys: Option.Option<ReadonlyArray<string>>;
  readonly filterable: Readonly<Record<string, FilterPolicy.FilterableInput>>;
  readonly sortable: ReadonlyArray<string>;
}

const bridgeOptionsOf = (options: FromResourceOptions): BridgeOptions => ({
  via: options.via ?? {},
  type: options.type ?? {},
  links: options.links ?? {},
  through: options.through ?? {},
  edges: options.edges ?? {},
  inverses: options.inverses ?? {},
  order: options.order ?? {},
  hintKeys: Option.fromUndefinedOr(options.hintKeys),
  filterable: options.filterable ?? {},
  sortable: options.sortable ?? [],
});

const fail = (resource: string, relationship: string, message: string): never => {
  throw new ResourceBridgeError({ resource, relationship, message });
};

/** The types a relationship targets: a family's members, or its one resource. */
const targetTypesOf = (target: Resource.Any): ReadonlyArray<string> =>
  Linkage.membersOf(target).map((member) => member.type);

/** An edge whose rows hold the reference, by which a target's collection joins back. */
type ReferenceEdge = Edge.One | Edge.OneOf;

const declaredEdge = (edge: DeclaredEdge): ReferenceEdge => {
  const optional = edge.optional ?? false;
  return "type" in edge
    ? Edge.oneOf(edge.target, { via: edge.via, type: edge.type, optional })
    : Edge.one(edge.target, { via: edge.via, optional });
};

/**
 * The one-edges a resource bridges to: its `one`/`optional` relationships
 * plus the option-declared extras. This is the map inverse discovery
 * scans, so declared and relationship-derived edges resolve identically.
 */
const oneEdgesOf = (resource: Resource.Any, options: BridgeOptions) => {
  const related = Record.filterMap(resource.relationships, (descriptor, name) => {
    if (descriptor.kind !== "one" && descriptor.kind !== "optional") return Result.failVoid;
    const target = descriptor.ref();
    // An explicit override wins, then the relationship's declared storage key.
    const via = options.via[name] ?? Option.getOrElse(descriptor.key, () => `${name}Id`);
    const optional = descriptor.kind === "optional";
    return Result.succeed<ReferenceEdge>(
      Resource.isFamily(target)
        ? Edge.oneOf(targetTypesOf(target), {
            via,
            type: options.type[name] ?? `${name}Type`,
            optional,
          })
        : Edge.one(target.type, { via, optional })
    );
  });
  const declared = Record.map(options.edges, declaredEdge);
  return { ...related, ...declared };
};

/**
 * Discover the inverse of a collection-valued relationship: the unique
 * one-edge on the (bridged) target that points back at `source`.
 */
const discoverInverse = (
  source: string,
  name: string,
  target: string,
  targetOneEdges: Record<string, ReferenceEdge>
): string => {
  const candidates = Record.toEntries(targetOneEdges).filter(([, edge]) =>
    Edge.targetsOf(edge).includes(source)
  );
  const only = candidates[0];
  if (candidates.length === 1 && only !== undefined) return only[0];
  return fail(
    source,
    name,
    Array.isReadonlyArrayEmpty(candidates)
      ? `no inverse found: "${target}" bridges no one-edge back to "${source}" — declare one (a relationship, or options.edges over its key attribute), or name it in options.inverses`
      : `ambiguous inverse: "${target}" bridges ${candidates.length} one-edges back to "${source}" (${candidates
          .map(([candidate]) => `"${candidate}"`)
          .join(", ")}) — name the right one in options.inverses`
  );
};

/** A `many` / `paginated` relationship's descriptor, as the bridge reads it. */
type CollectionRelationship = Extract<
  Resource.Any["relationships"][string],
  { readonly kind: "many" | "paginated" }
>;

/**
 * A paginated relationship's own canonical order (effect-jsonapi's
 * `Relationship.paginated(ref, { order })`), as the engine spells an order:
 * field names, `-` prefixed for descending.
 */
const declaredOrder = (descriptor: CollectionRelationship): Option.Option<ReadonlyArray<string>> =>
  descriptor.kind === "paginated"
    ? Option.map(descriptor.order, (order) =>
        order.map((term) => (term.direction === "desc" ? `-${term.field}` : term.field))
      )
    : Option.none();

/**
 * Bridge one collection-valued relationship to its edge: the list or the
 * join the options name; otherwise the inverse is
 * named in the options or discovered on the target; a paginated one also
 * needs its declared order.
 */
const collectionEdge = (
  resource: Resource.Any,
  name: string,
  descriptor: CollectionRelationship,
  options: BridgeOptions,
  oneEdgesOfTarget: (target: Resource.Any) => Record<string, ReferenceEdge>
): Edge.Edge => {
  const target = descriptor.ref();
  const list = options.links[name];
  const hop = options.through[name];
  if (descriptor.kind === "paginated" && (list !== undefined || hop !== undefined)) {
    return fail(
      resource.type,
      name,
      `a paginated relationship joins by an inverse — options.links and options.through are for Relationship.many`
    );
  }
  if (list !== undefined) return Edge.links(targetTypesOf(target), { via: list });
  if (Resource.isFamily(target)) {
    return fail(
      resource.type,
      name,
      `a collection over the family "${target.type}" has no one inverse — name the field holding its links in options.links`
    );
  }
  if (hop !== undefined) return Edge.through(target.type, hop);
  const inverse =
    options.inverses[name] ??
    Option.getOrUndefined(
      Option.flatMapNullishOr(
        annotationOf(resource, InversesAnnotation, Inverses),
        (inverses) => inverses[name]
      )
    ) ??
    discoverInverse(resource.type, name, target.type, oneEdgesOfTarget(target));
  if (descriptor.kind === "many") return Edge.many(target.type, { inverse });
  const order = options.order[name] ?? Option.getOrUndefined(declaredOrder(descriptor));
  if (order === undefined) {
    return fail(
      resource.type,
      name,
      `a paginated relationship needs an edge order (cursor pagination requires a stable order) — declare it on the relationship, Relationship.paginated(ref, { order }), or in options.order`
    );
  }
  return Edge.paginated(target.type, { inverse, order });
};

/** The resource's edges: its one-edges plus every collection-valued relationship's. */
const edgesOf = (
  resource: Resource.Any,
  options: BridgeOptions,
  oneEdgesOfTarget: (target: Resource.Any) => Record<string, ReferenceEdge>
) => {
  const collections = Record.filterMap(resource.relationships, (descriptor, name) =>
    descriptor.kind === "many" || descriptor.kind === "paginated"
      ? Result.succeed(collectionEdge(resource, name, descriptor, options, oneEdgesOfTarget))
      : Result.failVoid
  );
  return { ...oneEdgesOf(resource, options), ...collections };
};

/**
 * The resource's attributes minus every field an edge adds: a one-edge's
 * key replaces any attribute of the same name (the promoted-attribute
 * case); the edge's branded id carries the field.
 */
const attributesOf = (
  resource: BridgeableResource,
  edges: Record<string, Edge.Edge>
): Node.ServiceFreeFields => {
  const keys = HashSet.fromIterable(Record.values(edges).flatMap(Edge.fieldsOf));
  return Record.filter(resource.fields.attributes.fields, (_, field) => !HashSet.has(keys, field));
};

/** One entry of `Resource.filterable`, as the bridge reads it. */
interface DeclaredField {
  readonly operators: ReadonlyArray<string>;
}

/** A declared operator list split into the grammar's core and the façade-only text operators. */
const splitOperators = (operators: ReadonlyArray<string>) => ({
  operators: operators.filter(isCoreOperator),
  text: operators.filter(isTextOperator),
});

const isCoreOperator = (operator: string): operator is FilterPolicy.FilterOperator =>
  FilterPolicy.operators.some((core) => core === operator);

const isTextOperator = (operator: string): operator is FilterPolicy.TextOperator =>
  FilterPolicy.textOperators.some((text) => text === operator);

const isReference = (edge?: Edge.Edge): edge is ReferenceEdge =>
  Predicate.isTagged(edge, "one") || Predicate.isTagged(edge, "oneOf");

/**
 * The filterable set the resource declares, keyed by **row field**: an
 * attribute under its own name, with the kind left to `Node.make` to derive
 * from its schema; a to-one relationship under its edge's key field, kind
 * `text` (an id). A key field declared twice — the relationship and the
 * attribute it is stored in both filterable — is a definition-time defect:
 * neither declaration may silently win.
 */
const declaredFilterable = (resource: Resource.Any, edges: Record<string, Edge.Edge>) => {
  const declared: Record<string, FilterPolicy.FilterableInput> = {};
  const attributes = resource.fields.attributes.fields;
  const filterable: Readonly<Record<string, DeclaredField>> = Resource.filterable(resource);
  const entries = Record.toEntries(filterable);
  entries.forEach(([key, entry]) => {
    const edge = edges[key];
    const viaRelationship = attributes[key] === undefined && isReference(edge);
    const field = viaRelationship ? edge.via : key;
    if (declared[field] !== undefined) {
      fail(
        resource.type,
        key,
        `key field "${field}" is declared filterable twice (by relationship "${key}" and by the attribute it is stored in) — declare it once`
      );
    }
    const split = splitOperators(entry.operators);
    declared[field] = viaRelationship
      ? { operators: split.operators, kind: "text" }
      : Array.isReadonlyArrayEmpty(split.text)
        ? split.operators
        : split;
  });
  return declared;
};

/**
 * The declared filterable set with the resource's `@legation/kinds`
 * annotation applied: each named field keeps its operators and takes the
 * annotated kind. Naming a field the resource does not declare filterable is a
 * definition-time defect.
 */
const withKinds = (
  resource: Resource.Any,
  declared: Record<string, FilterPolicy.FilterableInput>
): Record<string, FilterPolicy.FilterableInput> =>
  Record.reduce(
    Option.getOrElse(annotationOf(resource, KindsAnnotation, Kinds), () => ({})),
    declared,
    (current, kind, field) => {
      const entry = current[field];
      if (entry === undefined) {
        return fail(
          resource.type,
          KindsAnnotation,
          `"${field}" has a kind in "${KindsAnnotation}" but is not declared filterable on the resource`
        );
      }
      return {
        ...current,
        [field]: "operators" in entry ? { ...entry, kind } : { operators: entry, kind },
      };
    }
  );

/** What a bridged node declares besides its attributes and edges. */
interface NodeOptions {
  readonly hintKeys?: ReadonlyArray<string>;
  readonly filterable: Record<string, FilterPolicy.FilterableInput>;
  readonly sortable: ReadonlyArray<string>;
}

/**
 * The per-node options: hint keys from the bridge options; the filterable
 * set and sortable fields from the resource's declaration, each option
 * entry replacing the resource's for its field.
 */
const nodeOptionsOf = (
  resource: Resource.Any,
  edges: Record<string, Edge.Edge>,
  options: BridgeOptions
): NodeOptions => ({
  ...Option.match(options.hintKeys, {
    onNone: () => ({}),
    onSome: (hintKeys) => ({ hintKeys }),
  }),
  filterable: {
    ...withKinds(resource, declaredFilterable(resource, edges)),
    ...options.filterable,
  },
  sortable: [...Resource.sortable(resource), ...options.sortable],
});

/** Bridge one resource, resolving inverses through `oneEdgesOfTarget`. */
const bridge = (
  resource: BridgeableResource,
  options: BridgeOptions,
  oneEdgesOfTarget: (target: Resource.Any) => Record<string, ReferenceEdge>
): Node.AnyNode => {
  const edges = edgesOf(resource, options, oneEdgesOfTarget);
  return Node.make(resource.type, {
    attributes: attributesOf(resource, edges),
    edges,
    ...nodeOptionsOf(resource, edges, options),
  });
};

/**
 * Derive a {@link Node} definition from a single JSON:API resource
 * definition. Inverse discovery here sees only the target resource's own
 * relationships — bridge a whole graph with {@link registry} to discover
 * across option-declared edges too.
 */
export const fromResource = (
  resource: BridgeableResource,
  options: FromResourceOptions = {}
): Node.AnyNode =>
  bridge(resource, bridgeOptionsOf(options), (target) => oneEdgesOf(target, bridgeOptionsOf({})));

/**
 * Bridge a whole resource graph and close it as a validated
 * {@link Node.NodeRegistry} — nodes plus the derived engine
 * `CollectionRegistry`, ready for `Client.make` / `Server.make`.
 * Options are keyed by resource type.
 */
export const registry = (
  resources: ReadonlyArray<BridgeableResource>,
  options: Record<string, FromResourceOptions> = {}
): Node.NodeRegistry =>
  Node.registry(
    resources.map((resource) =>
      bridge(resource, bridgeOptionsOf(options[resource.type] ?? {}), (target) =>
        oneEdgesOf(target, bridgeOptionsOf(options[target.type] ?? {}))
      )
    )
  );
