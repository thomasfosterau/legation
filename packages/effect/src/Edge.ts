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
 * A collection-valued edge may carry a `where`: a static predicate from the
 * filter grammar (ADR-0028), ANDed into each parent's window, so the edge is
 * `inverse = parent AND where` over the target's rows.
 */

import * as Defined from "./Defined.js";
import type * as Predicate from "./Predicate.js";

/** A reference to a single foreign node, held as a foreign-key field. */
export interface One<Target extends string = string, Via extends string = string> {
  readonly _tag: "one";
  readonly target: Target;
  /** The field on THIS node's rows holding the foreign id. */
  readonly via: Via;
}

/** The dependent collection of target nodes whose inverse edge points here. */
export interface Many<Target extends string = string> {
  readonly _tag: "many";
  readonly target: Target;
  /** The name of the `one` edge on the target that holds the key. */
  readonly inverse: string;
  /** The condition the target's rows meet, ANDed into the edge's window. */
  readonly where?: Predicate.Predicate;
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
  /** The name of the `one` edge on the target that holds the key. */
  readonly inverse: string;
  readonly order: ReadonlyArray<string>;
  /** The condition the target's rows meet, ANDed into the edge's window. */
  readonly where?: Predicate.Predicate;
}

/**
 * An edge on a node: a {@link One} reference, a {@link Many} collection or a {@link Paginated} one.
 */
export type Edge = One | Many | Paginated;

/** Declare a reference to a single `target` node, stored in field `via`. */
export const one = <const Target extends string, const Via extends string>(
  target: Target,
  options: { readonly via: Via }
): One<Target, Via> => ({ _tag: "one", target, via: options.via });

/**
 * Declare the dependent collection of `target` nodes (unbounded). A `where`
 * keeps only the target rows that meet it, e.g. `{ where: Predicate.isIn("rank",
 * ["preferred", "normal"]) }`; its fields must be filterable on the target.
 */
export const many = <const Target extends string>(
  target: Target,
  options: { readonly inverse: string; readonly where?: Predicate.Predicate }
): Many<Target> => ({
  _tag: "many",
  target,
  inverse: options.inverse,
  ...Defined.fields({ where: options.where }),
});

/** Declare the dependent collection of `target` nodes, paged by cursor; `where` as for {@link many}. */
export const paginated = <const Target extends string>(
  target: Target,
  options: {
    readonly inverse: string;
    readonly order: ReadonlyArray<string>;
    readonly where?: Predicate.Predicate;
  }
): Paginated<Target> => ({
  _tag: "paginated",
  target,
  inverse: options.inverse,
  order: options.order,
  ...Defined.fields({ where: options.where }),
});
