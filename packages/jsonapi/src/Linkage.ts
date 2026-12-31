/**
 * Linkage
 *
 * What a document's relationships are resolved from beside the URL's
 * includes — shared by the derived REST handlers ({@link RestHandlers}) and
 * the replica-side writer ({@link ReplicaDocuments}), so both sides resolve
 * the same edges for the same declarations and the one serialiser
 * ({@link DocumentWriter}) writes the same bytes (ADR-0029 §6).
 *
 * **Linkage follows the resource's declaration.** effect-jsonapi's resource
 * schemas require every declared relationship on every resource object, so
 * a read resolves, beside its includes, the rows of every `Relationship.many`
 * the resource declares — on the primary resource, and on each included
 * resource's own declaration — and writes them as linkage, not `included`.
 * A `one` relationship's linkage is the edge's key field and costs nothing,
 * and so is a list the row itself holds (a `links` edge).
 * The primary resource's `many` relationships ride in the read's second
 * phase (they are selected beside its includes, {@link withLinkage}); the
 * included resources' ride in one more batch keyed by the included rows
 * ({@link resolve}). Nothing the resource does not declare is resolved, so a
 * collection the URL never named is never touched — neither for its cost
 * nor for its policy verdict. A paginated node edge is served under either
 * declaration: as `Relationship.many` it carries the spec's `links` and its
 * rows' linkage (the edge's declared order) and can be `include`d; as
 * `Relationship.paginated` it carries `links` only.
 *
 * A declaration the node graph cannot serve (a relationship that is no
 * edge, or of the other kind, or targeting another type) is a
 * definition-time defect ({@link planOf} throws).
 *
 * The rows come from a {@link Fetch}: the server's authorized batch
 * evaluation on the REST side (`SyncServer.readSubsets`), the replica's
 * local view on the worker side. One plan, one join, whichever source
 * answers (ADR-0025).
 *
 * Package-internal: the two callers import it directly; nothing outside
 * `@thomasfosterau/legation-jsonapi` derives linkage.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { type Relationship, Resource } from "@thomasfosterau/effect-jsonapi";
import {
  Collection,
  Edge,
  type Node,
  Predicate as RowPredicate,
  Query,
} from "@thomasfosterau/legation";
import { type Related, Subset } from "@thomasfosterau/legation/internal";
import * as DocumentWriter from "./DocumentWriter.js";
import * as Schema from "effect/Schema";

/** Thrown when a resource's relationship disagrees with its node's edge: a definition defect. */
class LinkageMismatch extends Schema.TaggedError<
  LinkageMismatch,
  { readonly brand: unique symbol }
>()("LinkageMismatch", { message: Schema.String }) {}

/** A batch of subsets evaluated to rows — the row source a read runs over. */
export type Fetch<E> = (
  subsets: ReadonlyArray<Subset.Subset>
) => Effect.Effect<ReadonlyArray<Related.SourcedRow>, E>;

/**
 * The edges resolved beside the URL's includes, read off the resource's
 * declared relationships: the root resource's `Relationship.many` edges,
 * and per includable relationship, each target resource's own — the edge
 * names each included row's linkage is resolved for, by the row's type.
 */
export interface Plan {
  readonly root: ReadonlyArray<string>;
  readonly included: HashMap.HashMap<string, ReadonlyMap<string, ReadonlyArray<string>>>;
}

/** The read's rows with the included resources' linkage resolved beside them. */
export interface Resolved {
  readonly rows: ReadonlyArray<Related.RelatedRow>;
  readonly linkage: DocumentWriter.Linkage;
}

// ─── The plan: what the resource declares ────────────────────────────────────

const declared = (resource: Resource.Any, name: string): string =>
  `Linkage: relationship "${name}" of resource "${resource.type}"`;

const descriptorsOf = (
  resource: Resource.Any
): ReadonlyArray<readonly [string, Relationship.Descriptor]> =>
  Record.toEntries(resource.relationships);

/** The resources a relationship's target stands for: a family's members, or itself. */
export const membersOf = (target: Resource.Any): ReadonlyArray<Resource.Any> =>
  Resource.isFamily(target) ? target.members : [target];

const sameTypes = Array.makeEquivalence<string>(Equal.asEquivalence());

const sortedTypes = (types: ReadonlyArray<string>): ReadonlyArray<string> =>
  Array.sort(Array.dedupe(types), Order.String);

/** One declared relationship checked against the node's edge of that name: same name, same arity, same targets. */
const checkDeclaration = (
  resource: Resource.Any,
  node: Node.AnyNode,
  name: string,
  descriptor: Relationship.Descriptor
): void => {
  const edge = node.edges[name];
  if (edge === undefined) {
    throw new LinkageMismatch({
      message: `${declared(resource, name)} is not an edge of the "${node.type}" node`,
    });
  }
  const toMany = descriptor.kind === "many" || descriptor.kind === "paginated";
  if (toMany === (Predicate.isTagged(edge, "one") || Predicate.isTagged(edge, "oneOf"))) {
    throw new LinkageMismatch({
      message: `${declared(resource, name)} is "${descriptor.kind}" but the node edge is "${edge._tag}"`,
    });
  }
  const wanted = sortedTypes(membersOf(descriptor.ref()).map((target) => target.type));
  const reached = sortedTypes(Edge.targetsOf(edge));
  if (!sameTypes(wanted, reached)) {
    throw new LinkageMismatch({
      message: `${declared(resource, name)} targets "${wanted.join(", ")}" but the node edge targets "${reached.join(", ")}"`,
    });
  }
};

/**
 * The resource's relationships as node edges, each checked against the
 * node's edge of that name. Returns the `Relationship.many` names — the
 * edges resolved for linkage — but for the `links` edges, whose linkage the
 * row holds.
 */
const manyEdgesOf = (resource: Resource.Any, node: Node.AnyNode): ReadonlyArray<string> => {
  const descriptors = descriptorsOf(resource);
  descriptors.forEach(([name, descriptor]) => checkDeclaration(resource, node, name, descriptor));
  return descriptors.flatMap(([name, descriptor]) => {
    const edge = node.edges[name];
    const held = edge !== undefined && Predicate.isTagged(edge, "links");
    return descriptor.kind === "many" && !held ? [name] : [];
  });
};

/** The linkage plan of a resource over its node (a definition-time check of the whole declaration). */
export const planOf = (
  nodes: Node.NodeRegistry,
  resource: Resource.Any,
  node: Node.AnyNode
): Plan => {
  const root = manyEdgesOf(resource, node);
  const included = HashMap.fromIterable<string, ReadonlyMap<string, ReadonlyArray<string>>>(
    descriptorsOf(resource).flatMap(([name, descriptor]) => {
      if (descriptor.kind === "paginated") return [];
      const edges = membersOf(descriptor.ref()).flatMap((target) => {
        const targetNode = nodes.nodes.get(target.type);
        return targetNode === undefined
          ? []
          : [[target.type, manyEdgesOf(target, targetNode)] as const];
      });
      return [[name, new Map(edges)] as const];
    })
  );
  return { root, included };
};

/** The read to run: the URL's read with the root linkage edges selected beside its includes. */
export const withLinkage = (plan: Plan, read: Query.Read): Query.Read => {
  const include = {
    ...Record.fromIterableWith(plan.root, (name): [string, true] => [name, true]),
    ...read.include,
  } satisfies Record<string, true | Query.IncludeOptions>;
  return Record.isEmptyReadonlyRecord(include) ? read : { ...read, include };
};

/**
 * The collections the declared linkage is resolved from beyond the read's
 * own includes: the targets of the root's declared `many` edges the read
 * does not include, and of every declared `many` edge of each included
 * type. A replica that holds each of these whole answers the linkage
 * exactly as the server does — the coverage requirement
 * `ReplicaDocuments.toCover` states.
 */
export const collectionsOf = (
  nodes: Node.NodeRegistry,
  node: Node.AnyNode,
  plan: Plan,
  read: Query.Read
): ReadonlyArray<string> => {
  const included = read.include ?? {};
  // An included through edge's join rows are read beside its targets.
  const joins = Record.keys(included).flatMap((name) => {
    const edge = node.edges[name];
    return edge !== undefined && Predicate.isTagged(edge, "through") ? [edge.join] : [];
  });
  const roots = plan.root.flatMap((name) => {
    const edge = node.edges[name];
    return included[name] === undefined && edge !== undefined ? collectionsReached(edge) : [];
  });
  const nested = Record.keys(included).flatMap((name) => includedTargets(nodes, plan, name));
  return Array.dedupe([...joins, ...roots, ...nested]);
};

/** The collections an edge's rows are read from: its targets, and a through edge's join. */
const collectionsReached = (edge: Node.AnyNode["edges"][string]): ReadonlyArray<string> =>
  Predicate.isTagged(edge, "through") ? [edge.join, edge.target] : Edge.targetsOf(edge);

/** The edges the plan resolves for the rows included edge `name` reaches, by their type. */
const includedEdges = (
  plan: Plan,
  name: string
): ReadonlyArray<readonly [string, ReadonlyArray<string>]> =>
  Option.toArray(HashMap.get(plan.included, name)).flatMap((byType) => Array.fromIterable(byType));

/** The targets of the declared `many` edges of included edge `name`'s types. */
const includedTargets = (
  nodes: Node.NodeRegistry,
  plan: Plan,
  name: string
): ReadonlyArray<string> =>
  includedEdges(plan, name).flatMap(([type, edges]) =>
    edges.flatMap((edge) => {
      const next = nodes.nodes.get(type)?.edges[edge];
      return next === undefined ? [] : collectionsReached(next);
    })
  );

// ─── The included resources' batch ───────────────────────────────────────────

/** The ids of the rows of `type` one included edge resolved across the root rows. */
const includedIds = (
  rows: ReadonlyArray<Related.RelatedRow>,
  name: string,
  edge: Edge.Edge,
  type: string
): ReadonlySet<string> =>
  new Set(
    rows.flatMap((row) =>
      DocumentWriter.edgeRowsOf(edge, row.related[name]).flatMap((related) =>
        related.type === type ? [related.id] : []
      )
    )
  );

/** One subset of the included-linkage batch: an edge's rows for a set of included parents. */
interface LinkageQuery {
  readonly type: string;
  readonly edge: string;
  readonly collection: string;
  readonly field: string;
  readonly order: ReadonlyArray<Subset.OrderBy>;
  /** The edge's `where`, ANDed into the subset and checked on each fetched row. */
  readonly where: Option.Option<RowPredicate.Predicate>;
  readonly parents: Set<string>;
  /** The edge's client-local selection over each parent's rows (its join rows, over a through edge). */
  readonly select: Option.Option<Collection.Select>;
  /**
   * A through edge's second hop: `collection` and `field` are then its join
   * rows by parent, and each join row's `targetField` names the row of
   * `target` whose `key` holds it.
   */
  readonly hop: Option.Option<{
    readonly target: string;
    readonly key: string;
    readonly targetField: string;
  }>;
}

/** Add an included type's `many` edge to the batch for a set of parents, merging into the entry the batch already has. */
const addLinkageQuery = (
  nodes: Node.NodeRegistry,
  queries: MutableHashMap.MutableHashMap<string, LinkageQuery>,
  type: string,
  edge: string,
  parents: ReadonlySet<string>
): void => {
  const key = `${type}\0${edge}`;
  const existing = MutableHashMap.get(queries, key);
  if (Option.isSome(existing)) {
    parents.forEach((id) => existing.value.parents.add(id));
    return;
  }
  const relationship = Collection.relationshipsOf(nodes.collections, type).get(edge);
  // A list the row holds has no rows to batch.
  if (relationship === undefined || Collection.isLinked(relationship)) return;
  const through = relationship.through;
  const merged = new Set(parents);
  MutableHashMap.set(
    queries,
    key,
    through === undefined
      ? {
          type,
          edge,
          collection: relationship.collection,
          field: relationship.foreignField,
          order: relationship.order ?? [],
          where: Option.fromUndefinedOr(relationship.where),
          parents: merged,
          select: Option.fromUndefinedOr(relationship.select),
          hop: Option.none(),
        }
      : {
          type,
          edge,
          collection: through.collection,
          field: through.parentField,
          order: [],
          where: Option.fromUndefinedOr(through.where),
          parents: merged,
          select: Option.fromUndefinedOr(relationship.select),
          hop: Option.some({
            target: relationship.collection,
            key: relationship.foreignField,
            targetField: through.targetField,
          }),
        }
  );
};

/** The included-linkage batch a read needs: one subset per (included type, `many` edge), parents merged. */
const linkageQueries = (
  nodes: Node.NodeRegistry,
  plan: Plan,
  node: Node.AnyNode,
  read: Query.Read,
  rows: ReadonlyArray<Related.RelatedRow>
): ReadonlyArray<LinkageQuery> => {
  const queries = MutableHashMap.empty<string, LinkageQuery>();
  Record.keys(read.include ?? {}).forEach((name) => {
    const via = node.edges[name];
    if (via === undefined) return;
    includedEdges(plan, name).forEach(([type, edges]) => {
      if (Array.isReadonlyArrayEmpty(edges)) return;
      const parents = includedIds(rows, name, via, type);
      if (parents.size === 0) return;
      edges.forEach((edge) => addLinkageQuery(nodes, queries, type, edge, parents));
    });
  });
  return Array.fromIterable(MutableHashMap.values(queries));
};

/** Whether a fetched row meets a query's edge `where` (always, without one). */
const meets = (query: LinkageQuery, row: Related.SourcedRow): boolean =>
  Option.match(query.where, {
    onNone: () => true,
    onSome: (where) => Option.getOrElse(RowPredicate.evaluate(where, row.value), () => false),
  });

/** Rows by an id: a map, because a client chooses its rows' ids and may name one `constructor`. */
type Groups<A> = ReadonlyMap<string, ReadonlyArray<A>>;

const groupById = <A>(rows: ReadonlyArray<A>, idOf: (row: A) => string): Groups<A> => {
  const groups = new Map<string, Array<A>>();
  rows.forEach((row) => {
    const id = idOf(row);
    const group = groups.get(id);
    if (group === undefined) groups.set(id, [row]);
    else group.push(row);
  });
  return groups;
};

const mapGroups = <A, B>(
  groups: Groups<A>,
  each: (rows: ReadonlyArray<A>) => ReadonlyArray<B>
): Groups<B> => new Map(Array.map([...groups], ([id, rows]) => [id, each(rows)] as const));

/** A query's fetched rows, grouped by the parent they belong to, in fetch order. */
const byParent = (
  query: LinkageQuery,
  fetched: ReadonlyArray<Related.SourcedRow>
): Groups<Related.SourcedRow> =>
  groupById(
    fetched.filter(
      (row) =>
        row.collection === query.collection &&
        meets(query, row) &&
        query.parents.has(String(RowPredicate.fieldValue(row.value, query.field)))
    ),
    (row) => String(RowPredicate.fieldValue(row.value, query.field))
  );

/** The keys a through query's join rows name in its target collection. */
const hopKeys = (
  query: LinkageQuery,
  fetched: ReadonlyArray<Related.SourcedRow>
): ReadonlyArray<RowPredicate.Literal> =>
  Option.match(query.hop, {
    onNone: () => [],
    onSome: (hop) =>
      Array.dedupe(
        [...byParent(query, fetched).values()].flatMap((rows) =>
          rows.flatMap((row) => {
            const key = RowPredicate.fieldValue(row.value, hop.targetField);
            return Predicate.isString(key) || Predicate.isNumber(key) ? [key] : [];
          })
        )
      ),
  });

/** The second batch: each through query's targets, by the keys its join rows name. */
const hopSubsets = (
  queries: ReadonlyArray<LinkageQuery>,
  fetched: ReadonlyArray<Related.SourcedRow>
): ReadonlyArray<Subset.Subset> =>
  queries.flatMap((query) =>
    Option.match(query.hop, {
      onNone: () => [],
      onSome: (hop) => {
        const keys = hopKeys(query, fetched);
        return Array.isReadonlyArrayEmpty(keys)
          ? []
          : [Subset.make({ collection: hop.target, where: RowPredicate.isIn(hop.key, keys) })];
      },
    })
  );

/**
 * A query's linkage, per parent: the fetched rows keyed to it, or, over a
 * through edge, the targets its join rows name, in join-row order, each once;
 * the edge's selection first narrows each parent's rows.
 */
const linkageOf = (
  query: LinkageQuery,
  fetched: ReadonlyArray<Related.SourcedRow>,
  targets: ReadonlyArray<Related.SourcedRow>
): Groups<unknown> => {
  const grouped = Option.match(query.select, {
    onNone: () => byParent(query, fetched),
    onSome: (select) =>
      mapGroups(byParent(query, fetched), (rows) => Collection.applySelect(rows, select)),
  });
  return Option.match(query.hop, {
    onNone: () => mapGroups(grouped, (rows) => rows.map((row) => row.value)),
    onSome: (hop) => {
      const byKey = groupById(
        targets.filter((target) => target.collection === hop.target),
        (target) => String(RowPredicate.fieldValue(target.value, hop.key))
      );
      return mapGroups(grouped, (joins) =>
        Array.dedupeWith(
          joins.flatMap((join) => {
            const target = byKey.get(
              String(RowPredicate.fieldValue(join.value, hop.targetField))
            )?.[0];
            return target === undefined ? [] : [target.value];
          }),
          (left, right) => left === right
        )
      );
    },
  });
};

/** The fetched rows of the batch, assigned to their parents: every parent gets every edge, empty or not. */
const assignLinkage = (
  queries: ReadonlyArray<LinkageQuery>,
  fetched: ReadonlyArray<Related.SourcedRow>,
  targets: ReadonlyArray<Related.SourcedRow>
): DocumentWriter.Linkage => {
  const linkage = new Map<string, Map<string, Record<string, Array<unknown>>>>();
  const bucket = (type: string, parent: string, edge: string): Array<unknown> => {
    const byId = linkage.get(type) ?? new Map<string, Record<string, Array<unknown>>>();
    linkage.set(type, byId);
    const edges = byId.get(parent) ?? {};
    byId.set(parent, edges);
    return (edges[edge] ??= []);
  };
  queries.forEach((query) => {
    const linked = linkageOf(query, fetched, targets);
    query.parents.forEach((parent) =>
      bucket(query.type, parent, query.edge).push(...(linked.get(parent) ?? []))
    );
  });
  return linkage;
};

/**
 * Run a read over a row source with the linkage its resource declares:
 * the read's two phases (`Query.runVia`, the root linkage edges selected
 * beside the includes), then the included resources' `many` edges in one
 * more batch, keyed by the included rows. The rows and the linkage are
 * exactly what {@link DocumentWriter} takes.
 */
export const resolve: <E>(
  fetchRows: Fetch<E>,
  nodes: Node.NodeRegistry,
  node: Node.AnyNode,
  plan: Plan,
  read: Query.Read
) => Effect.Effect<Resolved, E> = Effect.fnUntraced(function* <E>(
  fetchRows: Fetch<E>,
  nodes: Node.NodeRegistry,
  node: Node.AnyNode,
  plan: Plan,
  read: Query.Read
) {
  const rows = yield* Query.runVia(fetchRows, nodes, withLinkage(plan, read));
  const queries = linkageQueries(nodes, plan, node, read, rows);
  const fetched = Array.isReadonlyArrayEmpty(queries)
    ? []
    : yield* fetchRows(
        queries.map((query) =>
          Subset.make({
            collection: query.collection,
            where: Option.match(query.where, {
              onNone: () => RowPredicate.isIn(query.field, [...query.parents]),
              onSome: (where) =>
                RowPredicate.and(RowPredicate.isIn(query.field, [...query.parents]), where),
            }),
            orderBy: query.order,
          })
        )
      );
  const second = hopSubsets(queries, fetched);
  const targets = Array.isReadonlyArrayEmpty(second) ? [] : yield* fetchRows(second);

  return { rows, linkage: assignLinkage(queries, fetched, targets) };
});
