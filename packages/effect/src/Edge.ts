/**
 * Edge
 *
 * A node's relationship to other nodes (ADR-0022): `one`, `many`, or
 * `paginated`. An edge is a **view over one foreign key, never storage** —
 * a collection-valued edge from `products` to `reviews` IS the dependent
 * collection `reviews where productId = <parent id>`. The key is declared
 * once, on the child (`Edge.one("products", { via: "productId" })`); the
 * parent's collection-valued edge names the **inverse** rather than
 * restating the mapping, so the two directions cannot drift.
 *
 * Targets are referenced **by name** and closed through the node registry
 * (`Node.registry`), so mutually-referencing definitions carry no
 * type-level cycle.
 *
 * The same key powers the join (`Related`), the sync window (an equality
 * subset), the auth scope (ADR-0015), and the fan-out topic (ADR-0023's
 * derivable set).
 *
 * A reference whose target may be of several types is a `oneOf` (the row
 * holds the target's id and its type), and a list of references the row
 * itself holds is `links`.
 *
 * A collection-valued edge may carry a `where`: a static predicate from the
 * filter grammar (ADR-0028), ANDed into each parent's window, so the edge is
 * `inverse = parent AND where` over the target's rows.
 */

import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Collection from "./Collection.js";
import * as Defined from "./Defined.js";
import type * as RowPredicate from "./Predicate.js";
import { fieldValue } from "./internal/EncodedField.js";

/** A reference to a single foreign node, held as a foreign-key field. */
export interface One<
  Target extends string = string,
  Via extends string = string,
  Optional extends boolean = boolean,
> {
  readonly _tag: "one";
  readonly target: Target;
  /** The field on THIS node's rows holding the foreign id. */
  readonly via: Via;
  /** Whether the reference may be absent: its key field then holds `null`. */
  readonly optional: Optional;
}

/**
 * A reference to a single foreign node of one of several types, held as two
 * fields: the foreign id and the type it is an id of. A `many`, `paginated`
 * or `through` edge may name it as its inverse from any of its targets; the
 * edge's window then also matches the type, so two targets that share an id
 * never share rows. A read resolves it to a `Related.Linked`: the target row
 * with its type.
 */
export interface OneOf<
  Target extends string = string,
  Via extends string = string,
  TypeField extends string = string,
  Optional extends boolean = boolean,
> {
  readonly _tag: "oneOf";
  readonly targets: ReadonlyArray<Target>;
  /** The field on THIS node's rows holding the foreign id. */
  readonly via: Via;
  /** The field on THIS node's rows holding the foreign node's type. */
  readonly type: TypeField;
  /** Whether the reference may be absent: both fields then hold `null`. */
  readonly optional: Optional;
}

/**
 * The references a node's row holds as a list of `{ type, id }`, to nodes of
 * one or more types: a to-many relationship with no node of its own for the
 * link, whose rows neither end holds a key for. The list is part of the row,
 * so it changes only with the row, and no predicate reads it: it has no
 * inverse. Model a link as a node, and the hop as {@link Through}, when the
 * other end must list it or the list is too long to travel with each row. A
 * read resolves it to `Related.Linked` rows in the list's order.
 */
export interface Links<Target extends string = string, Via extends string = string> {
  readonly _tag: "links";
  readonly targets: ReadonlyArray<Target>;
  /** The field on THIS node's rows holding the list. */
  readonly via: Via;
}

/** The dependent collection of target nodes whose inverse edge points here. */
export interface Many<Target extends string = string> {
  readonly _tag: "many";
  readonly target: Target;
  /** The name of the `one` or `oneOf` edge on the target that holds the key. */
  readonly inverse: string;
  /** The condition the target's rows meet, ANDed into the edge's window. */
  readonly where?: RowPredicate.Predicate;
  /** The client-local selection over each parent's rows (see {@link Select}). */
  readonly select?: Select;
}

/**
 * Like {@link Many}, but windowed: consumers page through it with cursors,
 * and each `(parent, edge, window)` is its own sync unit (ADR-0022).
 * `order` is part of the edge's identity — connection cursors need a
 * stable order, so it is not a per-query choice. Tokens are field names,
 * `-` prefixed for descending (`"-createdAt"`).
 */
export interface Paginated<Target extends string = string> {
  readonly _tag: "paginated";
  readonly target: Target;
  /** The name of the `one` or `oneOf` edge on the target that holds the key. */
  readonly inverse: string;
  readonly order: ReadonlyArray<string>;
  /** The condition the target's rows meet, ANDed into the edge's window. */
  readonly where?: RowPredicate.Predicate;
}

/**
 * The target nodes reached over a join node in two hops (ADR-0022): the join
 * rows whose `from` edge points at this node, then the rows their `to` edge
 * points at. `person.employers` over `employments` holding `employeeId` and
 * `employerId`. It adds no storage and no sync unit beyond the two windows
 * the hop implies (the join rows by parent, the targets by id); what it adds
 * is a name an `include` and a JSON:API relationship can match.
 */
export interface Through<Target extends string = string, Join extends string = string> {
  readonly _tag: "through";
  readonly target: Target;
  /** The join node whose rows link this node to the target. */
  readonly join: Join;
  /** The name of the `one` or `oneOf` edge on the join node pointing at THIS node. */
  readonly from: string;
  /** The name of the `one` or `oneOf` edge on the join node pointing at the target. */
  readonly to: string;
  /** The condition the join rows meet, ANDed into the join window. */
  readonly where?: RowPredicate.Predicate;
  /** The client-local selection over each parent's join rows (see {@link Select}). */
  readonly select?: Select;
}

/**
 * A client-local selection over one parent's rows of a `many` or `through`
 * edge, after its `where`: the rows to show, chosen from their siblings
 * ("the preferred statements if there are any, otherwise the normal ones").
 * It never reaches the server: the edge's window syncs every row the `where`
 * admits, so the selection never needs a row the client does not hold
 * (ADR-0027). It must return some of the rows it is given, and be pure.
 * A paginated edge takes none: a page is not all of a parent's rows.
 */
export type Select = Collection.Select;

/**
 * The selection that keeps the rows whose `field` holds the first of
 * `values` any of the parent's rows holds: `preferring("rank", ["preferred",
 * "normal"])` shows the preferred rows if there are any, otherwise the
 * normal ones, otherwise none.
 */
export const preferring =
  (field: string, values: ReadonlyArray<RowPredicate.Literal>): Select =>
  (rows) =>
    Option.match(
      Array.findFirst(values, (value) => rows.some((row) => fieldValue(row, field) === value)),
      {
        onNone: () => [],
        onSome: (best) => rows.filter((row) => fieldValue(row, field) === best),
      }
    );

/**
 * An edge on a node: a {@link One} reference, a {@link OneOf} reference to
 * one of several types, the {@link Links} its row lists, a {@link Many}
 * collection, a {@link Paginated} one, or a {@link Through} hop over a join
 * node.
 */
export type Edge = One | OneOf | Links | Many | Paginated | Through;

/** The node types an edge's rows can be of. */
export const targetsOf = (edge: Edge): ReadonlyArray<string> =>
  "targets" in edge ? edge.targets : [edge.target];

/** The fields an edge adds to its own node's rows: none unless the row holds the reference. */
export const fieldsOf = (edge: Edge): ReadonlyArray<string> => {
  if (Predicate.isTagged(edge, "oneOf")) return [edge.via, edge.type];
  return "via" in edge ? [edge.via] : [];
};

/**
 * Declare a reference to a single `target` node, stored in field `via`; an
 * `optional` one may be absent, its key `null`.
 */
export function one<const Target extends string, const Via extends string>(
  target: Target,
  options: { readonly via: Via; readonly optional?: false }
): One<Target, Via, false>;
export function one<const Target extends string, const Via extends string>(
  target: Target,
  options: { readonly via: Via; readonly optional: boolean }
): One<Target, Via>;
export function one<const Target extends string, const Via extends string>(
  target: Target,
  options: { readonly via: Via; readonly optional?: boolean }
): One<Target, Via> {
  return { _tag: "one", target, via: options.via, optional: options.optional ?? false };
}

/**
 * Declare a reference to a single node of one of `targets`, its id stored in
 * field `via` and its type in field `type`
 * (`Edge.oneOf(["books", "articles"], { via: "sourceId", type: "sourceType" })`);
 * an `optional` one may be absent, both fields `null`.
 */
export function oneOf<
  const Target extends string,
  const Via extends string,
  const TypeField extends string,
>(
  targets: ReadonlyArray<Target>,
  options: { readonly via: Via; readonly type: TypeField; readonly optional?: false }
): OneOf<Target, Via, TypeField, false>;
export function oneOf<
  const Target extends string,
  const Via extends string,
  const TypeField extends string,
>(
  targets: ReadonlyArray<Target>,
  options: { readonly via: Via; readonly type: TypeField; readonly optional: boolean }
): OneOf<Target, Via, TypeField>;
export function oneOf<
  const Target extends string,
  const Via extends string,
  const TypeField extends string,
>(
  targets: ReadonlyArray<Target>,
  options: { readonly via: Via; readonly type: TypeField; readonly optional?: boolean }
): OneOf<Target, Via, TypeField> {
  return {
    _tag: "oneOf",
    targets,
    via: options.via,
    type: options.type,
    optional: options.optional ?? false,
  };
}

/**
 * Declare the references to nodes of `targets` this node's rows list in
 * field `via`, each as `{ type, id }` (`Edge.links(["people", "places"],
 * { via: "mentions" })`).
 */
export const links = <const Target extends string, const Via extends string>(
  targets: ReadonlyArray<Target>,
  options: { readonly via: Via }
): Links<Target, Via> => ({ _tag: "links", targets, via: options.via });

/**
 * Declare the dependent collection of `target` nodes (unbounded). A `where`
 * keeps only the target rows that meet it, e.g. `{ where: Predicate.isIn("rank",
 * ["preferred", "normal"]) }`; its fields must be filterable on the target.
 */
export const many = <const Target extends string>(
  target: Target,
  options: {
    readonly inverse: string;
    readonly where?: RowPredicate.Predicate;
    readonly select?: Select;
  }
): Many<Target> => ({
  _tag: "many",
  target,
  inverse: options.inverse,
  ...Defined.fields({ where: options.where, select: options.select }),
});

/** Declare the dependent collection of `target` nodes, paged by cursor; `where` as for {@link many}. */
export const paginated = <const Target extends string>(
  target: Target,
  options: {
    readonly inverse: string;
    readonly order: ReadonlyArray<string>;
    readonly where?: RowPredicate.Predicate;
  }
): Paginated<Target> => ({
  _tag: "paginated",
  target,
  inverse: options.inverse,
  order: options.order,
  ...Defined.fields({ where: options.where }),
});

/**
 * Declare the `target` nodes reached over the `join` node: the join rows
 * whose `from` edge points here, then the rows their `to` edge points at
 * (`Edge.through("organisations", { join: "employments", from: "employee",
 * to: "employer" })`). A `where` keeps only the join rows that meet it; its
 * fields must be filterable on the join node. The targets come in the join
 * rows' order, each once. A through edge is unbounded: it has no per-parent
 * window.
 */
export const through = <const Target extends string, const Join extends string>(
  target: Target,
  options: {
    readonly join: Join;
    readonly from: string;
    readonly to: string;
    readonly where?: RowPredicate.Predicate;
    readonly select?: Select;
  }
): Through<Target, Join> => ({
  _tag: "through",
  target,
  join: options.join,
  from: options.from,
  to: options.to,
  ...Defined.fields({ where: options.where, select: options.select }),
});
