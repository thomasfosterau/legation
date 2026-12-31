/**
 * Reads
 *
 * A LINQ-style `Query` over a node's rows as what legation syncs: a declarative
 * read for a client, or a subset for a named query the server resolves.
 */

import * as Array from "effect/Array";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as SchemaAST from "effect/SchemaAST";
import * as Query from "@thomasfosterau/effect-ext/Query";
import * as Collection from "./Collection.js";
import * as FilterPolicy from "./FilterPolicy.js";
import type * as Node from "./Node.js";
import * as RowPredicate from "./Predicate.js";
import * as Filter from "./QueryFilter.js";
import type * as Subset from "./Subset.js";

export {
  /** A query with no exact predicate; see `readResult` and `subsetResult`. */
  Untranslatable,
} from "./QueryFilter.js";

/** The typed filter and sort constructors of `node`'s stored rows: `Query.fields` for a node. */
export const fields = <N extends Node.AnyNode>(_node: N): Query.Fields<Node.StoredOf<N>> =>
  Query.fields<Node.StoredOf<N>>();

/** Whether a value is a literal a field of each kind stores. */
const holds: Record<FilterPolicy.LiteralKind, (value: unknown) => value is RowPredicate.Literal> = {
  text: Predicate.isString,
  instant: Predicate.isString,
  integer: (value): value is number => Predicate.isNumber(value) && Number.isSafeInteger(value),
  double: (value): value is number => Predicate.isNumber(value) && Number.isFinite(value),
  boolean: Predicate.isBoolean,
};

const cannotHold = (kind: FilterPolicy.LiteralKind, value: unknown): string =>
  `(${kind}) cannot hold ${String(value)}`;

/** A stored field: its literal kind, and whether its encoded form admits `null` or no value. */
const fieldOf = (node: Node.AnyNode, name: string): Result.Result<Filter.Field, string> => {
  const schema = node.row.fields[name];
  if (schema === undefined) return Result.fail(`${name} is not a field of ${node.type}`);
  const kind = FilterPolicy.kindOf(schema);
  if (kind === undefined) return Result.fail(`${name} is not stored as a scalar`);
  const encoded = SchemaAST.toEncoded(schema.ast);
  const admits = (tag: "Null" | "Undefined") =>
    Predicate.isTagged(encoded, "Union") && Array.some(encoded.types, Predicate.isTagged(tag));
  const nullable = admits("Null");
  return Result.succeed({
    optional: SchemaAST.isOptional(encoded) || admits("Undefined"),
    nullable,
    literal: (value) =>
      (nullable && value === null) || holds[kind](value)
        ? Result.succeed(value)
        : Result.fail(cannotHold(kind, value)),
  });
};

/** `rest` with the condition an edge declares of its own, if any. */
const narrowed = (
  own: Option.Option<RowPredicate.Predicate>,
  rest: RowPredicate.Predicate
): RowPredicate.Predicate => RowPredicate.and(...Array.getSomes([own, Option.some(rest)]));

/** An edge as a relation: a correlated `Exists` over its foreign key, through its join node if any. */
const relationOf = (
  nodes: Node.NodeRegistry,
  node: Node.AnyNode,
  name: string
): Result.Result<Filter.Relation, string> => {
  const edge = Array.findFirst(
    nodes.collections.get(node.type)?.relationships ?? [],
    (relationship) => relationship.name === name
  );
  if (Option.isNone(edge)) return Result.fail(`${name} is not an edge of ${node.type}`);
  if (Collection.isLinked(edge.value)) {
    return Result.fail(`${name} may reach several types, and a relation reads one`);
  }
  const { collection, foreignField, localField, select, through, where } = edge.value;
  const target = nodes.nodes.get(collection);
  if (target === undefined) return Result.fail(`${name} reaches no node of the graph`);
  if (select !== undefined) {
    return Result.fail(`${name} selects its rows on the client, which no predicate states`);
  }
  return Result.succeed({
    localField,
    target: sourceOf(nodes, target),
    join: (condition) =>
      through === undefined
        ? RowPredicate.exists({
            collection,
            localField,
            foreignField,
            where: narrowed(Option.fromUndefinedOr(where), condition),
          })
        : RowPredicate.exists({
            collection: through.collection,
            localField,
            foreignField: through.parentField,
            where: narrowed(
              Option.fromUndefinedOr(through.where),
              RowPredicate.exists({
                collection,
                localField: through.targetField,
                foreignField,
                where: condition,
              })
            ),
          }),
  });
};

/** `node`'s rows as a filter sees them, its edges resolved in `nodes`. */
export const sourceOf = (nodes: Node.NodeRegistry, node: Node.AnyNode): Filter.Source => ({
  type: node.type,
  field: (name) => fieldOf(node, name),
  relation: (name) => relationOf(nodes, node, name),
});

/** `node`'s rows as a client filter sees them: the server refuses an `Exists` from a client. */
const clientSource = (node: Node.AnyNode): Filter.Source => ({
  type: node.type,
  field: (name) => fieldOf(node, name),
  relation: (name) =>
    Result.fail(
      `a client read cannot test ${name}: sync it through a named query, or join it with Live`
    ),
});

/** The read a query over the node `Type` translates to, for `Client.query` and `Client.observe`. */
export interface Translated<Type extends string> {
  readonly collection: Type;
  readonly where: RowPredicate.Predicate;
  readonly order: ReadonlyArray<string>;
  readonly first?: number;
}

/**
 * The declarative read that syncs and answers `query` over `node`, or
 * {@link Untranslatable}. Its fields must be declared `filterable` or
 * `sortable` on the node, as any client read's must. Rows that tie on every
 * sort key come in row id order. An offset is refused: `Client.query` and
 * `Client.observe` answer the window from its first row, so take up to the
 * page's end and drop the rows before it.
 */
export const readResult = <N extends Node.AnyNode>(
  node: N,
  query: Query.Query<Node.StoredOf<N>>
): Result.Result<Translated<N["type"]>, Filter.Untranslatable> =>
  Result.gen(function* () {
    if (query.offset !== 0) {
      return yield* Result.fail(
        new Filter.Untranslatable({
          type: node.type,
          reason: "a client read cannot skip rows: take to the page's end and drop the rest",
        })
      );
    }
    const source = clientSource(node);
    const where = yield* Filter.predicateResult(source, query.filter);
    const order = yield* Filter.orderResult(source, query.sort);

    return {
      collection: node.type,
      where,
      order: Array.map(order, ({ direction, field }) =>
        direction === "asc" ? field : `-${field}`
      ),
      ...Option.match(query.limit, { onNone: () => ({}), onSome: (first) => ({ first }) }),
    };
  });

/**
 * {@link readResult}, throwing {@link Untranslatable}: for a query written
 * in the app, not one a user composed.
 *
 * @example
 * ```ts
 * import { Node, Reads } from "@thomasfosterau/legation";
 * import * as Query from "@thomasfosterau/effect-ext/Query";
 * import { pipe } from "effect/Function";
 * import * as Schema from "effect/Schema";
 *
 * const Todo = Node.make("todos", {
 *   attributes: { title: Schema.String, priority: Schema.Int, done: Schema.Boolean },
 *   filterable: { priority: ["gte"], done: ["eq"] },
 *   sortable: ["priority"],
 * });
 * const todo = Reads.fields(Todo);
 * const urgent = Reads.read(
 *   Todo,
 *   pipe(
 *     Query.make<Node.StoredOf<typeof Todo>>(),
 *     Query.where(Query.and(todo.eq("done", false), todo.gte("priority", 3))),
 *     Query.orderBy(todo.desc("priority")),
 *     Query.take(20)
 *   )
 * );
 * // yield* client.query(urgent), or client.observe(urgent)
 * ```
 */
export const read = <N extends Node.AnyNode>(
  node: N,
  query: Query.Query<Node.StoredOf<N>>
): Translated<N["type"]> => Result.getOrThrowWith(readResult(node, query), identity);

/**
 * The subset `query` selects over `node`, an `Exists` over any edge
 * included, for a named query's `local` and `server` halves. A subset has no
 * offset: its limit is the window's end, and the caller slices.
 *
 * A client pulls the rows an `Exists` tests as reads of its own. Where an
 * `Exists` nests, or crosses an `Edge.through`, the outer read leaves the inner
 * test out, so the client also syncs the rows (of the join node, say) that only
 * the inner test rules out. Leave out the `local` half where those are too many.
 */
export const subsetResult = <N extends Node.AnyNode>(
  nodes: Node.NodeRegistry,
  node: N,
  query: Query.Query<Node.StoredOf<N>>
): Result.Result<Subset.Subset, Filter.Untranslatable> =>
  Result.gen(function* () {
    const source = sourceOf(nodes, node);
    const where = yield* Filter.predicateResult(source, query.filter);
    const orderBy = yield* Filter.orderResult(source, query.sort);

    return {
      collection: node.type,
      where,
      orderBy,
      limit: Option.getOrUndefined(Filter.windowEnd(query)),
      cursor: undefined,
    };
  });

/** {@link subsetResult}, throwing {@link Untranslatable}. */
export const subset = <N extends Node.AnyNode>(
  nodes: Node.NodeRegistry,
  node: N,
  query: Query.Query<Node.StoredOf<N>>
): Subset.Subset => Result.getOrThrowWith(subsetResult(nodes, node, query), identity);
