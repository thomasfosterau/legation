/**
 * JsonApiQuery
 *
 * The bridge between the filter grammar's URL form and the engine's plan
 * (ADR-0028 §5) — a façade-boundary projection for one job
 * (ADR-0029 §6: a URL must mean the same thing answered from the replica as
 * answered by the network), not a general translation between two dialects
 * of one language. effect-jsonapi owns the grammar — its AST (`Filter.Ast`),
 * the `filter[...]` ⇄ AST codec (`Query.Filter`), the whole query codec
 * (`Query.schema`) and the canonical query string (`Query.canonical`); this
 * module owns the three translations legation needs on top of them:
 *
 * - **Filter AST ⇄ `Predicate`** ({@link fromFilterAst}, {@link toFilterAst}):
 *   both directions are partial, and neither is the other's inverse.
 *   {@link fromFilterAst} rejects a literal that is not a wire scalar
 *   (`string | number | boolean`) or a `Date` (encoded to its instant text —
 *   see below) with a typed `QueryError`, since a grammar AST is typed by
 *   the attribute's **decoded** schema and that type is open-ended.
 *   {@link toFilterAst} returns `None` for `Exists`
 *   (server-only, no URL form), an empty `In` / `NotIn` list, and a `null`
 *   literal (the grammar's lists are non-empty and `NULL` is never a
 *   literal — `isnull` names it); those callers fail closed.
 *   {@link foldConstants} removes the two definite cases before encoding:
 *   an empty `In` is false and an empty `NotIn` is true under ADR-0028's
 *   per-operator table, so they fold away exactly. Both functions carry a
 *   **field-namespace precondition**: a field name is copied verbatim
 *   between the two ASTs, which is correct only because every caller in
 *   this module pre-synthesises a resource whose field names are already
 *   the engine's ({@link resourcesOf} — a to-one edge is named by its FK key
 *   field, never the relationship name). Neither function checks that a
 *   field it is given actually names something on the other side; a caller
 *   bridging an AST built over a resource with its own naming must
 *   translate field names first. A `Date` literal's conversion to
 *   `value.toISOString()` is an **encode, not a copy**: ADR-0028 rule (e)
 *   fixes instant comparison to that exact text, so an instant literal that
 *   arrives any other way (a differently-formatted string, say) will not
 *   compare correctly downstream — this is the one step in either direction
 *   that changes a value's representation rather than re-tagging it, which
 *   is also why {@link toFilterAst} is a separate partial function rather
 *   than {@link fromFilterAst}'s inverse: the type erasure `Date → string`
 *   cannot be undone from the `Predicate` side alone.
 * - **URL → `Query.Read`** ({@link parseRead}, {@link parseParams}): a
 *   request URL is decoded with effect-jsonapi's `Query.schema` for the
 *   collection's node — `include`, `fields`, `sort`, `page` and `filter` —
 *   and mapped onto the declarative read: `filter` → `where`, `sort` →
 *   `order`, `page[limit]` / `page[after]` → `first` / `after`, `include`
 *   → the edge selects. `fields[]` is a serialisation-time projection
 *   (ADR-0029 §5) and is carried beside the read, never into the plan.
 *   Every rejection is a `QueryError` naming the parameter, so a façade or
 *   a derived REST handler answers 400 with `source.parameter` set.
 * - **`Query.Read` → canonical string** ({@link canonical}): the read is
 *   compiled with `Query.plan` and its plan is encoded through the
 *   canonical encoder, so two reads with one plan have one string —
 *   subscription identity for `Client.subscribe(url)` (ADR-0029 §2).
 *   {@link urlReads} packages the parse and the canonical string as the
 *   `Client.UrlReads` seam a Client or an engine host is built with.
 *
 * The query codec is derived from the **node graph**, not from an
 * effect-jsonapi resource: {@link resourcesOf} synthesises one resource per
 * node whose filterable attributes carry the node's filterable set (the
 * operators and literal kinds of ADR-0028 rule d) and whose
 * relationships are the node's edges. A filter names the row field the
 * engine evaluates — a `one`-edge is filtered by its key field
 * (`filter[categoryId]=c-audio`, as in ADR-0029's worked examples), not by
 * the edge name. Include paths are single level (decision D1 of ADR-0028):
 * a read includes a node's own edges only, so `include=variants.product` is
 * rejected as a parse failure.
 *
 * The **exact encoder** ({@link defaultEncoder}) is what `JsonApiBackend`
 * pushes to the server: the whole predicate as the grammar's canonical
 * `filter[...]` record (operators, `or`, `not`, `isnull` and `nin`
 * included — nothing is dropped any more), plus `sort`. Order, cursor and
 * limit stay local: `Subset.apply` still finalises the window, which is now
 * redundancy over an exact filter rather than correction of a superset
 * (ADR-0028 §6). A predicate that can never match (an empty allow-set)
 * encodes to `None` and the backend skips the request.
 */

import { type ClientEngine, Defined, Subset } from "@thomasfosterau/legation/internal";
import { Filter, Query as UrlQuery, Relationship, Resource } from "@thomasfosterau/effect-jsonapi";
import * as Array from "effect/Array";
import { identity } from "effect/Function";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as String from "effect/String";
import {
  type Client,
  Edge,
  FilterPolicy,
  type Node,
  Predicate as RowPredicate,
  Query,
  QueryError,
} from "@thomasfosterau/legation";
import type { JsonApiRequestOptions, SortTerm } from "./types.js";

// ─── Filter AST ⇄ Predicate ──────────────────────────────────────────────────

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonText);
/** A value's JSON text for a message, `"undefined"` where JSON has none. */
const showJson = (value: unknown): string =>
  Option.getOrElse(Schema.encodeOption(JsonText)(value), () => "undefined");

/**
 * A grammar literal as a `Predicate` literal: scalars as they are, a `Date`
 * as its instant text (the load-bearing encode of ADR-0028 rule e), or a
 * typed `QueryError` for anything else — a grammar AST is typed by the
 * attribute's decoded schema, which is
 * open-ended, so this is the one place that type meets `Predicate.Literal`'s
 * closed wire-scalar union and can fail.
 */
const literalOf = (
  field: string,
  value: unknown
): Result.Result<RowPredicate.Literal, QueryError> =>
  Match.value(value).pipe(
    Match.withReturnType<Result.Result<RowPredicate.Literal, QueryError>>(),
    Match.whenOr(Match.string, Match.number, Match.boolean, (scalar) => Result.succeed(scalar)),
    Match.orElse((other) =>
      other instanceof Date
        ? Result.succeed(other.toISOString())
        : Result.fail(
            new QueryError({
              message: `Filter literal ${showJson(other)} for field "${field}" is not a scalar`,
              parameter: `filter[${field}]`,
            })
          )
    )
  );

/**
 * The engine form of a filter AST, or a typed `QueryError` naming the field
 * whose literal {@link literalOf} rejects: `Compare` / `In` / `NotIn` /
 * `IsNull` map node for node, `And` / `Or` / `Not` recurse, a `Text`
 * (`contains`, `startsWith`, ...) or `Custom` node fails with a typed
 * `QueryError` (the engine's grammar has no form for either), and the empty
 * conjunction (the grammar's "true") is `Predicate.always`. The map is
 * structural — a singleton group, which the grammar's normal form keeps
 * after deduplicating `Or(x, x)`, stays a singleton group rather than
 * collapsing through `Predicate.or` — so {@link canonical} is idempotent.
 * Literals are the codec's decoded scalars; a `Date` (a `DateFromString`
 * attribute) becomes its ISO-8601 UTC text (see the module doc's encode
 * note). Field names are copied verbatim — the module doc's
 * field-namespace precondition.
 *
 * This module's own callers ({@link readOf}, {@link filterOf}) never see
 * this fail: their ASTs are decoded through {@link resourcesOf}'s synthetic
 * resource, whose filterable attributes admit only wire scalars, or are
 * built by {@link toFilterAst} from a `Predicate.Literal`, which is one
 * already. The typed failure exists for this function's public contract —
 * any caller bridging an AST built over a resource with a richer decoded
 * attribute type (a `Date`-valued one aside, which is handled) — not for
 * either call site here.
 */
export const fromFilterAst = (
  ast: Filter.Node
): Result.Result<RowPredicate.Predicate, QueryError> =>
  Match.value(ast).pipe(
    Match.tag("Compare", (node) =>
      Result.map(literalOf(node.field, node.value), (value) =>
        RowPredicate.compare(node.op, node.field, value)
      )
    ),
    Match.tag("In", (node) =>
      Result.map(Result.all(node.values.map((value) => literalOf(node.field, value))), (values) =>
        RowPredicate.isIn(node.field, values)
      )
    ),
    Match.tag("NotIn", (node) =>
      Result.map(Result.all(node.values.map((value) => literalOf(node.field, value))), (values) =>
        RowPredicate.notIn(node.field, values)
      )
    ),
    Match.tag("IsNull", (node) =>
      Result.succeed(
        node.negated ? RowPredicate.isNotNull(node.field) : RowPredicate.isNull(node.field)
      )
    ),
    Match.tag("And", (node) =>
      Array.isReadonlyArrayEmpty(node.members)
        ? Result.succeed(RowPredicate.always)
        : Result.map(
            Result.all(node.members.map(fromFilterAst)),
            (predicates): RowPredicate.Predicate => ({ _tag: "And", predicates })
          )
    ),
    Match.tag("Or", (node) =>
      Result.map(
        Result.all(node.members.map(fromFilterAst)),
        (predicates): RowPredicate.Predicate => ({ _tag: "Or", predicates })
      )
    ),
    Match.tag("Not", (node) => Result.map(fromFilterAst(node.member), RowPredicate.not)),
    Match.tag("Text", "Custom", (node) =>
      Result.fail(
        new QueryError({
          message: `Filter operator "${node.op}" on field "${node.field}" has no engine form`,
          parameter: `filter[${node.field}]`,
        })
      )
    ),
    Match.exhaustive
  );

/** A non-empty list of non-null literals, or `None` (the grammar has neither an empty list nor a `NULL` literal). */
const literalList = (
  values: ReadonlyArray<RowPredicate.Literal>
): Option.Option<readonly [RowPredicate.Literal, ...Array<RowPredicate.Literal>]> => {
  const [head, ...tail] = values;
  return head === undefined || head === null || tail.includes(null)
    ? Option.none()
    : Option.some([head, ...tail]);
};

/**
 * The grammar form of a predicate, or `None` where it has no URL form:
 * `Exists` (server-only, ADR-0028 §5), an empty `In` / `NotIn` list, or a
 * `null` literal (the deprecated wire form of `isnull`; it evaluates to
 * unknown and cannot be folded). `True` is the empty conjunction.
 * `fromFilterAst ∘ toFilterAst` is the identity on every constructor-built
 * predicate it accepts.
 */
export const toFilterAst = (predicate: RowPredicate.Predicate): Option.Option<Filter.Node> =>
  Match.value(predicate).pipe(
    Match.tag("True", () => Option.some(Filter.and())),
    Match.tag("Compare", (node) =>
      node.value === null
        ? Option.none()
        : Option.some({
            _tag: "Compare",
            op: node.op,
            field: node.field,
            value: node.value,
          } satisfies Filter.Compare)
    ),
    Match.tag("In", (node) =>
      Option.map(literalList(node.values), (values) => Filter.isIn(node.field, values))
    ),
    Match.tag("NotIn", (node) =>
      Option.map(literalList(node.values), (values) => Filter.notIn(node.field, values))
    ),
    Match.tag("IsNull", (node) => Option.some(Filter.isNull(node.field, node.negated === true))),
    Match.tag("And", (node) =>
      Option.map(Option.all(node.predicates.map(toFilterAst)), (members) => Filter.and(...members))
    ),
    Match.tag("Or", (node) =>
      Option.map(Option.all(node.predicates.map(toFilterAst)), (members) => Filter.or(...members))
    ),
    Match.tag("Not", (node) => Option.map(toFilterAst(node.predicate), Filter.not)),
    Match.tag("Exists", "InSet", () => Option.none()),
    Match.exhaustive
  );

// ─── Constant folding ────────────────────────────────────────────────────────

/** The definite-false predicate: the empty disjunction (`Some(false)` for every row). */
const FALSE: RowPredicate.Predicate = { _tag: "Or", predicates: [] };

const isTrue = (predicate: RowPredicate.Predicate): boolean =>
  Predicate.isTagged(predicate, "True");
const isFalse = (predicate: RowPredicate.Predicate): boolean =>
  Predicate.isTagged(predicate, "Or") && Array.isReadonlyArrayEmpty(predicate.predicates);

/** Kleene `And` over folded members: any false is false; true members vanish. */
const foldAnd = (members: ReadonlyArray<RowPredicate.Predicate>): RowPredicate.Predicate => {
  const folded = members.map(foldConstants);
  if (folded.some(isFalse)) return FALSE;
  const kept = folded.filter((member) => !isTrue(member));
  return Array.isReadonlyArrayEmpty(kept) ? RowPredicate.always : RowPredicate.and(...kept);
};

/** Kleene `Or` over folded members: any true is true; false members vanish. */
const foldOr = (members: ReadonlyArray<RowPredicate.Predicate>): RowPredicate.Predicate => {
  const folded = members.map(foldConstants);
  if (folded.some(isTrue)) return RowPredicate.always;
  const kept = folded.filter((member) => !isFalse(member));
  return Array.isReadonlyArrayEmpty(kept) ? FALSE : RowPredicate.or(...kept);
};

const foldNot = (inner: RowPredicate.Predicate): RowPredicate.Predicate => {
  const folded = foldConstants(inner);
  return isTrue(folded) ? FALSE : isFalse(folded) ? RowPredicate.always : RowPredicate.not(folded);
};

/**
 * Fold the definite constants out of a predicate, exactly under ADR-0028's
 * three-valued semantics: an empty `In` is false and an empty `NotIn` is
 * true for every row (the compilers render them `1 = 0` / `1 = 1`), a
 * false conjunct or a true disjunct decides its connective, and true
 * conjuncts / false disjuncts vanish. Unknown is never folded — a `null`
 * literal stays where it is. The result is `Predicate.always`, the empty
 * `Or` (false), or a predicate free of empty lists.
 */
export const foldConstants = (predicate: RowPredicate.Predicate): RowPredicate.Predicate =>
  Match.value(predicate).pipe(
    Match.tag("In", (node) => (Array.isReadonlyArrayEmpty(node.values) ? FALSE : node)),
    Match.tag("NotIn", (node) =>
      Array.isReadonlyArrayEmpty(node.values) ? RowPredicate.always : node
    ),
    Match.tag("And", (node) => foldAnd(node.predicates)),
    Match.tag("Or", (node) => foldOr(node.predicates)),
    Match.tag("Not", (node) => foldNot(node.predicate)),
    Match.orElse((node) => node)
  );

// ─── The node graph as a query declaration ───────────────────────────────────

/** A check that a decoded literal is a value of the kind (`FilterPolicy.matchesKind`). */
const kindCheck = (kind: FilterPolicy.LiteralKind) =>
  Schema.makeFilter<RowPredicate.Literal>((value) => FilterPolicy.matchesKind(kind, value), {
    identifier: `LiteralKind.${kind}`,
    title: kind,
    description: `a literal of kind "${kind}"`,
  });

/**
 * The attribute schema a filter literal of the kind decodes through: the
 * wire string is parsed as the scalar the schema's encoded form names, then
 * checked against the kind (int4 range, the fixed instant format).
 */
const literalSchema = (kind: FilterPolicy.LiteralKind): Schema.Top =>
  Match.value(kind).pipe(
    Match.withReturnType<Schema.Top>(),
    Match.when("text", () => Schema.String),
    Match.when("instant", () => Schema.String.pipe(Schema.check(kindCheck("instant")))),
    Match.when("integer", () => Schema.Finite.pipe(Schema.check(kindCheck("integer")))),
    Match.when("double", () => Schema.Finite),
    Match.when("boolean", () => Schema.Boolean),
    Match.exhaustive
  );

/**
 * The synthetic resource's attributes: every filterable field (the
 * `one`-edge keys included) with its kind's schema and its operators
 * declared through `Filter.able`; every other attribute as `Unknown`, so
 * `fields[type]` still names it but no filter reaches it. A filterable `id`
 * is not an attribute (JSON:API reserves the name, and effect-jsonapi
 * refuses it since 0.19): it is the resource's id, see {@link idOf}.
 */
const attributesOf = (node: Node.AnyNode) => {
  const filterable: Record<string, Schema.Top> = Record.map(
    Record.filter(node.filterable, (_, field) => field !== RESOURCE_ID),
    (declared) =>
      literalSchema(declared.kind).pipe(
        Filter.able([...declared.operators, ...(declared.text ?? [])])
      )
  );
  // Declared filterable fields first, then the other attributes, untyped.
  return {
    ...filterable,
    ...Record.map(
      Record.filter(
        node.attributes,
        (_, field) => field !== RESOURCE_ID && !Record.has(node.filterable, field)
      ),
      (): Schema.Top => Schema.Unknown
    ),
  };
};

/** The JSON:API member a resource's identity travels in, and the field name it filters under. */
const RESOURCE_ID = "id";

/**
 * The synthetic resource's `id`: the node's filterable `id`, declared
 * through `Filter.able` on `Resource.make`'s `id` option (effect-jsonapi
 * 0.21), so `filter[id]` decodes through the same grammar as any attribute.
 * A node whose `id` is not filterable keeps effect-jsonapi's default id.
 */
const idOf = (node: Node.AnyNode): Option.Option<Schema.Codec<string, string>> =>
  Option.map(
    Option.fromUndefinedOr(node.filterable[RESOURCE_ID]),
    // A row id is text on the wire whatever its declared kind (`RowId` is a string).
    (declared) => Schema.String.pipe(Filter.able(declared.operators))
  );

/**
 * The synthetic resource's relationships: the node's edges, targets
 * resolved lazily through the graph. A paginated edge is a `many`
 * relationship here: effect-jsonapi keeps `Relationship.paginated` out of
 * `include` paths, whereas a read includes a paginated edge like any other
 * (its per-parent window is the plan's, not the URL's — {@link canonical}
 * refuses `include: { first }`).
 */
/**
 * The resource of node `type`. {@link resourcesOf} builds one per node and
 * every edge targets a node, so a miss is a defect, never a request error.
 */
const resourceIn = (resources: ReadonlyMap<string, Resource.Any>, type: string): Resource.Any => {
  const resource = resources.get(type);
  if (resource === undefined) throw new QueryError({ message: `No resource for node "${type}"` });
  return resource;
};

/** A relationship's target: the resource of its one type, or a family of its several. */
const targetIn = (
  resources: ReadonlyMap<string, Resource.Any>,
  name: string,
  types: ReadonlyArray<string>
): (() => Resource.Any) => {
  const members = () => types.map((type) => resourceIn(resources, type));
  // Built on first use, since resources name each other, and kept, so a family is one target.
  let family: Option.Option<Resource.Any> = Option.none();
  return () => {
    const [only] = types;
    if (types.length === 1 && only !== undefined) return resourceIn(resources, only);
    const built = Option.getOrElse(family, () => Resource.family(name, members()));
    family = Option.some(built);
    return built;
  };
};

const relationshipsOf = (
  node: Node.AnyNode,
  resources: ReadonlyMap<string, Resource.Any>
): Record<string, Relationship.Descriptor> => {
  return Record.map(node.edges, (edge, name): Relationship.Descriptor => {
    const target = targetIn(resources, `${node.type}-${name}`, Edge.targetsOf(edge));
    if (!Predicate.isTagged(edge, "one") && !Predicate.isTagged(edge, "oneOf"))
      return Relationship.many(target);
    return edge.optional ? Relationship.optional(target) : Relationship.one(target);
  });
};

/** `Resource.make`'s `id` option, present only when the node declares one. */
const withId = (
  id: Option.Option<Schema.Codec<string, string>>
): { readonly id?: Schema.Codec<string, string> } =>
  Option.match(id, { onNone: () => ({}), onSome: (codec) => ({ id: codec }) });

const resourceGraphs = new WeakMap<Node.NodeRegistry, ReadonlyMap<string, Resource.Any>>();

/**
 * The node graph as effect-jsonapi resource definitions, one per node —
 * the declaration the URL codecs are derived from. Attributes are typed by
 * the node's filterable set (kind and operators), relationships are its
 * edges; nothing else about the resource is faithful (a document is never
 * serialised through it). Memoised per registry.
 */
export const resourcesOf = (nodes: Node.NodeRegistry): ReadonlyMap<string, Resource.Any> => {
  const cached = resourceGraphs.get(nodes);
  if (cached !== undefined) return cached;
  const resources = new Map<string, Resource.Any>();
  nodes.nodes.forEach((node) =>
    resources.set(
      node.type,
      Resource.make(node.type, {
        ...withId(idOf(node)),
        attributes: attributesOf(node),
        relationships: relationshipsOf(node, resources),
      })
    )
  );
  resourceGraphs.set(nodes, resources);
  return resources;
};

/**
 * The root window's page parameters: `page[limit]` is the read's `first`
 * (a positive integer), `page[after]` its `after` cursor (a row id,
 * opaque on the wire), `page[offset]` its `offset` (a non-negative
 * integer — every audited app's pagination idiom). `page[size]` is the
 * Cursor Pagination profile's spelling of `page[limit]` (the same idiom,
 * mapped to the same `first`); a request names one or the other, never
 * both. `page[offset]` and `page[after]` are different pagination idioms;
 * {@link parseParams} rejects a request naming both, and {@link decodedOf}
 * emits `limit` then whichever of `after` / `offset` the read carries —
 * the order the canonical string keeps. The profile's `page[before]` has
 * no engine form (no backwards windows yet) and stays foreign
 * ({@link foreignParameter}).
 */
export const PageWindow = {
  limit: Schema.optionalKey(
    Schema.FiniteFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)))
  ),
  size: Schema.optionalKey(
    Schema.FiniteFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)))
  ),
  after: Schema.optionalKey(Schema.String),
  offset: Schema.optionalKey(
    Schema.FiniteFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))
  ),
};

/** The page size a collection read is answered with (`RestHandlers`' `list`, the façade). */
export interface PageSize {
  /** The `page[limit]` (or `page[size]`) a request that names none is answered with. */
  readonly default: number;
  /**
   * The largest `page[limit]` / `page[size]` a request may name; a larger
   * one is a 400 naming `page[limit]`, the canonical spelling.
   */
  readonly max: number;
  /**
   * The largest `page[offset]` a request may name; a larger one is a 400. The
   * rows an offset skips are read like the rest, so page further with
   * `page[after]`. Default 10,000.
   */
  readonly maxOffset?: number;
}

/** The default {@link PageSize.maxOffset}. */
const DEFAULT_MAX_OFFSET = 10_000;

/** The page size of a collection read whose options name none: 50 rows by default, at most 500. */
export const defaultPageSize: PageSize = { default: 50, max: 500 };

/**
 * A collection read with a page size applied: the default `first` when the
 * request names none, or a `QueryError` on `page[limit]` when it names more
 * than the maximum (whether the request spelled it `page[limit]` or the
 * Cursor Pagination profile's `page[size]` — the read carries only `first`,
 * and `page[limit]` is the canonical name the error names). Likewise on
 * `page[offset]` past its own maximum. `"unbounded"`
 * leaves the read as it is.
 */
export const pageRead = (
  read: Query.Read,
  pageSize: PageSize | "unbounded"
): Effect.Effect<Query.Read, QueryError> => {
  if (pageSize === "unbounded") return Effect.succeed(read);
  const maxOffset = pageSize.maxOffset ?? DEFAULT_MAX_OFFSET;
  if (read.offset !== undefined && read.offset > maxOffset) {
    return Effect.fail(
      new QueryError({
        message: `page[offset] is at most ${maxOffset}: page further with page[after]`,
        parameter: "page[offset]",
      })
    );
  }
  if (read.first === undefined) return Effect.succeed({ ...read, first: pageSize.default });
  return read.first > pageSize.max
    ? Effect.fail(
        new QueryError({
          message: `page[limit] is at most ${pageSize.max}`,
          parameter: "page[limit]",
        })
      )
    : Effect.succeed(read);
};

/** The decoded shape of a collection's query, as the node-derived codec produces it. */
export interface DecodedQuery {
  readonly include?: ReadonlyArray<string>;
  readonly fields?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly sort?: ReadonlyArray<SortTerm>;
  readonly page?: {
    readonly limit?: number;
    readonly size?: number;
    readonly after?: string;
    readonly offset?: number;
  };
  readonly filter?: Filter.Node;
}

/** One collection's query codec and its canonical encoder. */
interface QueryCodec {
  readonly schema: Schema.Codec<DecodedQuery, Readonly<Record<string, unknown>>>;
  readonly canonical: (decoded: DecodedQuery) => string;
}

/** A value derived per node, memoised per registry then per node type. */
const memoised = <A>(
  store: WeakMap<Node.NodeRegistry, MutableHashMap.MutableHashMap<string, A>>,
  nodes: Node.NodeRegistry,
  node: Node.AnyNode,
  build: () => A
): A => {
  let byType = store.get(nodes);
  if (byType === undefined) {
    byType = MutableHashMap.empty();
    store.set(nodes, byType);
  }
  const cached = MutableHashMap.get(byType, node.type);
  if (Option.isSome(cached)) return cached.value;
  const value = build();
  MutableHashMap.set(byType, node.type, value);
  return value;
};

/** The `include` option of a node's query codecs: single-level paths only (ADR-0028 D1); no edges, no `include` at all. */
const includeOption = (node: Node.AnyNode) =>
  !Record.isEmptyReadonlyRecord(node.edges) ? ({ depth: 1 } as const) : false;

const queryCodecs = new WeakMap<
  Node.NodeRegistry,
  MutableHashMap.MutableHashMap<string, QueryCodec>
>();

/** Build (or fetch) the query codec of one node: `Query.schema` over its synthetic resource. */
const codecOf = (nodes: Node.NodeRegistry, node: Node.AnyNode): QueryCodec =>
  memoised(queryCodecs, nodes, node, () => {
    const resource = resourceIn(resourcesOf(nodes), node.type);
    // SAFETY: `Resource.Any` erases the resource's fields, so the codec's types
    // are loose; with these options it decodes to `DecodedQuery`'s `include`,
    // `fields`, `sort`, `page` and `filter`.
    const schema = UrlQuery.schema(resource, {
      include: includeOption(node),
      fields: true,
      sort: node.sortable,
      page: PageWindow,
      filter: true,
    }) as QueryCodec["schema"];
    return {
      schema,
      canonical: UrlQuery.canonical(schema),
    };
  });

/** The node a collection names, or a `QueryError` thrown — a definition-time defect. */
const nodeOrThrow = (nodes: Node.NodeRegistry, collection: string): Node.AnyNode => {
  const node = nodes.nodes.get(collection);
  if (node === undefined) {
    throw new QueryError({ message: `Unknown collection: ${collection}`, query: collection });
  }
  return node;
};

/**
 * The query codec of a collection's `list` endpoint — `include`, `fields[…]`,
 * `sort`, `page[…]` and `filter[…]` exactly as the node graph declares them:
 * the codec {@link parseParams} decodes with, so an effect-jsonapi endpoint
 * served by a derived handler (`RestHandlers.list`) declares the grammar the
 * handler parses when it is passed as `Endpoint.list(R, { query })`.
 * effect-jsonapi's own `filter: true` derives a grammar from the *resource*
 * instead, and the two spell a to-one relationship's filter differently: the
 * resource grammar names the relationship (`filter[category]=c-audio`), the
 * node graph — and every URL the engine emits ({@link canonical}) — names the
 * key field (`filter[categoryId]=c-audio`, as ADR-0029's URLs do). One codec
 * on both sides keeps the endpoint's contract and the handler's parse the
 * same language. Every edge is includable under it, so a resource served
 * with it declares its collection-valued edges `Relationship.many`, never
 * `paginated` (whose `include=` only the resource grammar refuses). Throws a
 * `QueryError` for an unknown collection — a definition-time defect.
 */
export const querySchema = (
  nodes: Node.NodeRegistry,
  collection: string
): Schema.Codec<DecodedQuery, Readonly<Record<string, unknown>>> =>
  codecOf(nodes, nodeOrThrow(nodes, collection)).schema;

/** The decoded shape of a single-resource request's query: `include` and `fields[…]` only. */
export interface SingleRowQuery {
  readonly include?: ReadonlyArray<string>;
  readonly fields?: Readonly<Record<string, ReadonlyArray<string>>>;
}

const singleRowCodecs = new WeakMap<
  Node.NodeRegistry,
  MutableHashMap.MutableHashMap<
    string,
    Schema.Codec<SingleRowQuery, Readonly<Record<string, unknown>>>
  >
>();

/**
 * The query codec of a collection's `get` endpoint — `include` and
 * `fields[…]` exactly as the node graph declares them, the two parameters a
 * single-resource request takes ({@link singleRowParams}) — for
 * `Endpoint.get(R, { query })`, the counterpart of {@link querySchema}: the
 * endpoint's contract and the derived handler's parse are one grammar on
 * the single-row route too. Throws a `QueryError` for an unknown collection.
 */
export const singleRowSchema = (
  nodes: Node.NodeRegistry,
  collection: string
): Schema.Codec<SingleRowQuery, Readonly<Record<string, unknown>>> => {
  const node = nodeOrThrow(nodes, collection);
  return memoised(
    singleRowCodecs,
    nodes,
    node,
    // SAFETY: `Resource.Any` erases the resource's fields, so the codec's types
    // are loose; with only `include` and `fields` it decodes to `SingleRowQuery`.
    () =>
      UrlQuery.schema(resourceIn(resourcesOf(nodes), node.type), {
        include: includeOption(node),
        fields: true,
      }) as Schema.Codec<SingleRowQuery, Readonly<Record<string, unknown>>>
  );
};

// ─── URL → Query.Read ────────────────────────────────────────────────────────

/** A sparse-fieldset projection: attribute names by resource type (ADR-0029 §5). */
export type Projection = Readonly<Record<string, ReadonlyArray<string>>>;

/**
 * A parsed URL: the declarative read, the `fields[]` projection beside it,
 * and — from {@link parseRead} of a `/{type}/{id}` path — the row id the
 * path addressed, so the caller knows to write a single-resource document
 * (the read already carries it as `filter[id]`, first 1).
 */
export interface ParsedRead {
  readonly read: Query.Read;
  /** The read `links.self` names when paging gave `read` a default `first`: the request as asked. */
  readonly self?: Query.Read;
  /** The `fields[]` projection the URL carried; `None` when it carried none. */
  readonly fields: Option.Option<Projection>;
  /** The row id a `/{type}/{id}` path addressed; `None` for a listing. */
  readonly id: Option.Option<string>;
  /**
   * The filter's top-level text conjuncts (`filter[name][contains]=…`), kept
   * out of `read`: the grammar has no form for them (ADR-0028 §3), so a
   * subscription never carries one. Only the façade answers such a read,
   * applying them to the covered rows before the window ({@link meetsResidual}).
   * {@link parseRead} always sets it; a read built by hand may leave it out,
   * which is none.
   */
  readonly residual?: ReadonlyArray<Filter.Text>;
}

/** The flat query record: `URLSearchParams` with repeated keys as arrays (as `UrlParams.toRecord` does). */
const recordOf = (
  params: URLSearchParams | Readonly<Record<string, string | ReadonlyArray<string>>>
) => {
  if (!(params instanceof URLSearchParams)) return { ...params };
  const record: Record<string, string | ReadonlyArray<string>> = {};
  params.forEach((value, key) => {
    const existing = record[key];
    record[key] =
      existing === undefined
        ? value
        : Predicate.isString(existing)
          ? [existing, value]
          : [...existing, value];
  });
  return record;
};

/** The `page[…]` members the engine's read can carry ({@link PageWindow}). */
const pageMembers: ReadonlySet<string> = new Set(Record.keys(PageWindow));
const coreOperators: ReadonlySet<string> = new Set(Filter.coreOperators);

/** The operators a node's filter may name: the core, plus every text operator one of its fields declares. */
const admittedOperators = (node: Option.Option<Node.AnyNode>): ((operator: string) => boolean) => {
  const text = Option.match(node, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (declared) => Record.values(declared.filterable).flatMap((field) => field.text ?? []),
  });
  return (operator) =>
    coreOperators.has(operator) || text.some((declared) => declared === operator);
};

/** A parameter's values, one or many. */
const valuesOf = (value: string | ReadonlyArray<string>): ReadonlyArray<string> =>
  Predicate.isString(value) ? [value] : value;

/** Whether a field path goes through a relationship (`author.name`). */
const isPath = (field: string): boolean => field.includes(".");

/** Whether one query parameter names vocabulary the engine's grammar has no form for. */
const isForeign = (
  key: string,
  value: string | ReadonlyArray<string>,
  admitted: (operator: string) => boolean
): boolean => {
  if (key === "include" || /^fields\[.*\]$/.test(key)) return false;
  const page = /^page\[([^\]]*)\]$/.exec(key);
  if (page !== null) return !pageMembers.has(page[1] ?? "");
  if (key === "sort") {
    return valuesOf(value).some((terms) =>
      terms.split(",").some((term) => isPath(term.replace(/^-/, "")))
    );
  }
  if (!key.startsWith("filter[")) return true;
  const condition = /^filter\[[^\]]*\]\[condition\]\[(path|operator|value)\]$/.exec(key);
  if (condition !== null) {
    if (condition[1] === "value") return false;
    return valuesOf(value).some((member) =>
      condition[1] === "path" ? isPath(member) : !admitted(member)
    );
  }
  const bracket = /^filter\[([^\]]*)\](?:\[([^\]]*)\])?$/.exec(key);
  if (bracket === null) return true;
  const [, field = "", operator] = bracket;
  if (operator === "condition" || operator === "group") return false;
  return isPath(field) || (operator !== undefined && !admitted(operator));
};

/**
 * The first query parameter naming vocabulary the engine's grammar cannot
 * express, or `None`: a `page[…]` member other than `limit`, `size`, `after`
 * and `offset` (the Cursor Pagination profile's `page[before]`, which the
 * engine cannot answer until it has backwards windows), a filter or sort
 * through a relationship path (`filter[author.name]`), or a filter operator
 * outside the core (a text operator such as `contains`, or an app's custom
 * one), or a top-level parameter outside the node's `include` / `fields` /
 * `sort` / `page` / `filter` families. A server whose resources declare that
 * vocabulary may accept the URL, so a reader of the replica treats it as a
 * read it cannot answer rather than one the server rejects. A rejection in
 * vocabulary the engine has (an undeclared field, a core operator a field
 * does not declare, a malformed literal) is not foreign. Given the node read,
 * a text operator one of its fields declares (`FilterPolicy.TextOperator`)
 * is not foreign either: the façade evaluates it ({@link ParsedRead.residual}).
 */
export const foreignParameter = (
  params: URLSearchParams | Readonly<Record<string, string | ReadonlyArray<string>>>,
  node?: Node.AnyNode
): Option.Option<string> => {
  const admitted = admittedOperators(Option.fromUndefinedOr(node));
  return Array.findFirst(Record.toEntries(recordOf(params)), ([key, value]) =>
    isForeign(key, value, admitted)
  ).pipe(Option.map(([key]) => key));
};

/**
 * The rejection of one query parameter, in the shape every check here
 * raises (`parameter` names the offending key, so a caller answers 400 with
 * `source.parameter`). Exported for a caller that checks a parsed URL
 * against a declaration of its own — the replica-side writer against the
 * resource it is bound to — and must reject the way the codec does.
 */
export const invalidParameter = (
  collection: string,
  parameter: string,
  detail: string
): QueryError =>
  new QueryError({
    message: `Invalid query for "${collection}" (${parameter}): ${detail}`,
    query: collection,
    parameter,
  });

const invalid = invalidParameter;

const nodeOf = (
  nodes: Node.NodeRegistry,
  collection: string
): Effect.Effect<Node.AnyNode, QueryError> => {
  const node = nodes.nodes.get(collection);
  return node === undefined
    ? Effect.fail(
        new QueryError({ message: `Unknown collection: ${collection}`, query: collection })
      )
    : Effect.succeed(node);
};

/** The `include` tokens of the wire value: the comma form, the repeated key, or both. */
const includeTokens = (
  value: Option.Option<string | ReadonlyArray<string>>
): ReadonlyArray<string> =>
  Option.match(value, {
    onNone: () => [],
    onSome: (present) =>
      (Predicate.isString(present) ? [present] : present).flatMap((item) => item.split(",")),
  });

/**
 * Check `include` before decoding: every path is one of the node's own
 * edges. A nested path is rejected by decision D1; an undeclared edge is
 * rejected so the caller can rule on it (a façade falls through, ADR-0029
 * §1). The codec would reject both too; the check gives the reason.
 */
const checkInclude = (
  node: Node.AnyNode,
  value: Option.Option<string | ReadonlyArray<string>>
): Effect.Effect<void, QueryError> =>
  failFirst(includeTokens(value), (token) =>
    token.includes(".")
      ? Option.some(
          invalid(
            node.type,
            "include",
            `nested include path "${token}" is not supported; a read includes a node's own edges only (ADR-0028 D1)`
          )
        )
      : node.edges[token] === undefined
        ? Option.some(
            invalid(
              node.type,
              "include",
              `"${token}" is not an edge of "${node.type}" (edges: ${Record.keys(node.edges).join(", ")})`
            )
          )
        : Option.none()
  );

/** Fail with the first item's error, in order; succeed when no item has one. */
const failFirst = <A>(
  items: Iterable<A>,
  errorOf: (item: A) => Option.Option<QueryError>
): Effect.Effect<void, QueryError> =>
  Option.match(Array.findFirst(items, errorOf), { onNone: () => Effect.void, onSome: Effect.fail });

/** One segment of a Standard Schema issue path: a key, or an object carrying one. */
type PathSegment = PropertyKey | { readonly key: PropertyKey };

const keyOf = (segment: PathSegment): PropertyKey =>
  Predicate.isObjectOrArray(segment) ? segment.key : segment;

/** The types a read on the node can carry: its own and its edge targets'. */
const carriedTypes = (node: Node.AnyNode): ReadonlyArray<string> =>
  Array.dedupe([node.type, ...Record.values(node.edges).flatMap(Edge.targetsOf)]);

/**
 * The rejection of a `fields[type]` projection the read cannot carry, or
 * `None` when it can. The codec silently drops such a type; a
 * projection nobody can apply is a client mistake worth a 400, and the same
 * rule keeps {@link canonical} and {@link parseParams} in agreement.
 */
const projectionError = (node: Node.AnyNode, type: string): Option.Option<QueryError> => {
  const types = carriedTypes(node);
  return types.includes(type)
    ? Option.none()
    : Option.some(
        invalid(
          node.type,
          `fields[${type}]`,
          `"${type}" is not a type this read can carry (types: ${types.join(", ")})`
        )
      );
};

/** Check every `fields[…]` key before decoding (see {@link projectionError}). */
const checkFields = (
  node: Node.AnyNode,
  record: Readonly<Record<string, string | ReadonlyArray<string>>>
): Effect.Effect<void, QueryError> =>
  failFirst(Record.keys(record), (key) => {
    const match = /^fields\[(.*)\]$/.exec(key);
    return match === null ? Option.none() : projectionError(node, match[1] ?? "");
  });

/**
 * Page-parameter combinations one request cannot name: `page[offset]` with
 * `page[after]` (different pagination idioms), and `page[size]` with
 * `page[limit]` (one idiom, two spellings — which wins would be ambiguous).
 * The schema alone cannot reject a combination (each key decodes fine on
 * its own), so this runs before decoding, the way {@link checkInclude}
 * rejects a nested path.
 */
const checkPage = (
  node: Node.AnyNode,
  record: Readonly<Record<string, string | ReadonlyArray<string>>>
): Effect.Effect<void, QueryError> => {
  if (record["page[size]"] !== undefined && record["page[limit]"] !== undefined) {
    return Effect.fail(
      invalid(
        node.type,
        "page[size]",
        `"page[size]" and "page[limit]" are one pagination idiom; a request names one`
      )
    );
  }
  return record["page[after]"] !== undefined && record["page[offset]"] !== undefined
    ? Effect.fail(
        invalid(
          node.type,
          "page[offset]",
          `"page[offset]" and "page[after]" are different pagination idioms; a request names one`
        )
      )
    : Effect.void;
};

/** The query-string parameter an issue path names: the flat key itself, or `family[member]` for the nested families. */
const parameterOf = (path: Option.Option<ReadonlyArray<PathSegment>>): Option.Option<string> => {
  const [head, second] = Option.getOrElse(path, () => []).map(keyOf);
  if (!Predicate.isString(head)) return Option.none();
  return Option.some(
    (head === "fields" || head === "page") && Predicate.isString(second)
      ? `${head}[${second}]`
      : head
  );
};

/** A codec rejection as a `QueryError` naming the parameter (the issue's path is the flat key). */
const decodeError =
  (collection: string) =>
  (error: Schema.SchemaError): QueryError => {
    const issue = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues[0];
    const parameter = parameterOf(Option.fromUndefinedOr(issue?.path));
    return new QueryError({
      message: `Invalid query for "${collection}"${Option.match(parameter, { onNone: () => "", onSome: (name) => ` (${name})` })}: ${issue?.message ?? error.message}`,
      query: collection,
      parameter: Option.getOrUndefined(parameter),
      cause: error,
    });
  };

/** Sort terms as `order` tokens (`name`, `-createdAt`). */
const orderOf = (sort: ReadonlyArray<SortTerm>): ReadonlyArray<string> =>
  sort.map((term) => (term.direction === "desc" ? `-${term.field}` : term.field));

// ─── Text conjuncts (the façade's residual) ──────────────────────────────────

/** The `QueryError` cause marking a text filter nested under `or` / `not` ({@link isNestedText}). */
const NESTED_TEXT = { _tag: "NestedTextFilter" } as const;

/**
 * Whether a {@link parseParams} rejection is a text filter under `or` or
 * `not`: a request the grammar declares, which the replica cannot answer
 * (only top-level text conjuncts become a {@link ParsedRead.residual}), so
 * the façade forwards it rather than answering 400.
 */
export const isNestedText = (error: QueryError): boolean => error.cause === NESTED_TEXT;

/** Whether a filter mentions a text operator anywhere. */
const containsText = (filter: Filter.Node): boolean =>
  Match.value(filter).pipe(
    Match.tag("Text", () => true),
    Match.tag("And", "Or", (group) => group.members.some(containsText)),
    Match.tag("Not", (negation) => containsText(negation.member)),
    Match.orElse(() => false)
  );

/** The top-level conjuncts of a filter: nested `And`s flattened. */
const conjunctsOf = (filter: Filter.Node): ReadonlyArray<Filter.Node> =>
  Predicate.isTagged(filter, "And") ? filter.members.flatMap(conjunctsOf) : [filter];

/**
 * A filter split into its top-level text conjuncts and the rest. A filter
 * with no text conjunct is returned whole, so a read without one keeps the
 * structure {@link canonical} relies on.
 */
const splitResidual = (filter: Filter.Node) => {
  const conjuncts = conjunctsOf(filter);
  const residual = conjuncts.filter((node): node is Filter.Text =>
    Predicate.isTagged(node, "Text")
  );
  if (Array.isReadonlyArrayEmpty(residual)) return { rest: Option.some(filter), residual } as const;
  const rest = conjuncts.filter((node) => !Predicate.isTagged(node, "Text"));
  return {
    rest: Array.match(rest, {
      onEmpty: () => Option.none(),
      onNonEmpty: (members) =>
        Option.some<Filter.Node>(members.length === 1 ? members[0] : Filter.and(...members)),
    }),
    residual,
  };
};

/**
 * Whether a text field matches one text conjunct, as effect-jsonapi's SQL
 * does (`SqlService`'s `textMatch`): case-sensitive, by code point, so a
 * fragment matches whole characters only (a well-formed UTF-16 fragment
 * cannot match half a surrogate pair).
 */
export const matchesText = (text: Filter.Text, field: string): boolean =>
  Match.value(text.op).pipe(
    Match.when("contains", () => field.includes(text.value)),
    Match.when("startsWith", () => field.startsWith(text.value)),
    Match.when("endsWith", () => field.endsWith(text.value)),
    Match.exhaustive
  );

/**
 * Whether a replica row meets every text conjunct of a {@link ParsedRead.residual}.
 * `NULL`, an absent field or a non-text value is unknown, so the row is excluded.
 */
export const meetsResidual = (
  residual: ReadonlyArray<Filter.Text>,
  row: ClientEngine.LocalRow
): boolean =>
  residual.every((text) => {
    const field = Predicate.hasProperty(row.value, text.field) ? row.value[text.field] : undefined;
    return Predicate.isString(field) && matchesText(text, field);
  });

/**
 * The declarative read a decoded query describes, or the typed `QueryError`
 * {@link fromFilterAst} fails with for `decoded.filter` — unreachable in
 * practice (the module doc's note on this call site), carried as a `Result`
 * rather than thrown so {@link parseParams}'s `Effect.Effect<_, QueryError>`
 * contract holds even if that precondition is ever violated.
 */
const readOf = (
  collection: string,
  decoded: DecodedQuery
): Result.Result<
  { readonly read: Query.Read; readonly residual: ReadonlyArray<Filter.Text> },
  QueryError
> =>
  Result.gen(function* () {
    const split =
      decoded.filter === undefined
        ? { rest: Option.none<Filter.Node>(), residual: [] }
        : splitResidual(decoded.filter);
    if (Option.exists(split.rest, containsText)) {
      return yield* Result.fail(
        new QueryError({
          message: `A text filter on "${collection}" is not a top-level conjunct, so the replica cannot apply it`,
          query: collection,
          cause: NESTED_TEXT,
        })
      );
    }
    const whereResult = Option.match(split.rest, {
      onNone: () => Result.succeed(Option.none<RowPredicate.Predicate>()),
      onSome: (filter) => Result.map(fromFilterAst(filter), Option.some),
    });
    const where = yield* whereResult;
    const afterResult =
      decoded.page?.after === undefined
        ? Result.succeed(undefined)
        : Subset.decodeAfter(decoded.page.after).pipe(
            Result.mapError(
              (cause) =>
                new QueryError({
                  message: `Invalid page[after] cursor: ${cause.message}`,
                  query: collection,
                  parameter: "page[after]",
                })
            )
          );
    const after = yield* afterResult;
    const order =
      decoded.sort === undefined || Array.isReadonlyArrayEmpty(decoded.sort)
        ? undefined
        : orderOf(decoded.sort);
    if (
      !Predicate.isString(after) &&
      after !== undefined &&
      after.values.length !== (order?.length ?? 0)
    ) {
      return yield* Result.fail(
        new QueryError({
          message: `page[after] must carry one value per sort term (${order?.length ?? 0})`,
          query: collection,
          parameter: "page[after]",
        })
      );
    }

    const read: Query.Read = {
      collection,
      ...Option.match(where, { onNone: () => ({}), onSome: (predicate) => ({ where: predicate }) }),
      ...Defined.fields({
        include:
          decoded.include === undefined || Array.isReadonlyArrayEmpty(decoded.include)
            ? undefined
            : Record.fromEntries(decoded.include.map((edge) => [edge, true as const])),
        order,
        first: decoded.page?.size ?? decoded.page?.limit,
        after,
        offset: decoded.page?.offset,
      }),
    };
    return { read, residual: split.residual };
  });

/**
 * Parse a collection's query parameters into a read. `include`, `fields`,
 * `sort`, `page` and `filter` are decoded with the node-derived query codec
 * (unknown filter fields, undeclared operators, literals of the wrong kind,
 * unsortable fields, unknown sparse fields and nested include paths all
 * fail with a `QueryError` naming the parameter) and mapped onto the read;
 * `fields[]` rides beside it as the projection.
 */
export const parseParams: (
  nodes: Node.NodeRegistry,
  collection: string,
  params: URLSearchParams | Readonly<Record<string, string | ReadonlyArray<string>>>
) => Effect.Effect<ParsedRead, QueryError> = Effect.fnUntraced(
  function* (nodes, collection, params) {
    const node = yield* nodeOf(nodes, collection);
    const record = recordOf(params);
    yield* checkInclude(node, Option.fromUndefinedOr(record["include"]));
    yield* checkFields(node, record);
    yield* checkPage(node, record);
    const decoded = yield* Schema.decodeEffect(codecOf(nodes, node).schema)(record).pipe(
      Effect.mapError(decodeError(collection))
    );
    const { read, residual } = yield* Effect.fromResult(readOf(collection, decoded));

    return { read, residual, fields: Option.fromUndefinedOr(decoded.fields), id: Option.none() };
  }
);

/** A path segment percent-decoded, or a `QueryError` naming `id` when it is malformed. */
const decodeId = (collection: string, segment: string): Effect.Effect<string, QueryError> =>
  Effect.try({
    try: () => decodeURIComponent(segment),
    catch: () => invalid(collection, "id", `path segment "${segment}" is not percent-encoded`),
  });

/**
 * The resource a request path addresses: `…/{type}/{id}` (one row) when the
 * segment before the last names a node, else `…/{type}` (a listing) when
 * the last does. A node named earlier on the path — the spec's related
 * resource (`/products/p-1/variants`) and relationship (`…/relationships/…`)
 * URLs — is not a read this parser serves (read the related collection
 * with its key filter instead), so it is rejected rather than misread as a
 * whole-collection listing.
 */
const locate = (
  nodes: Node.NodeRegistry,
  url: URL
): Effect.Effect<
  { readonly collection: string; readonly id: Option.Option<string> },
  QueryError
> => {
  const segments = url.pathname.split("/").filter((segment) => String.isNonEmpty(segment));
  const last = segments.at(-1);
  const previous = segments.at(-2);
  if (previous !== undefined && last !== undefined && nodes.nodes.has(previous)) {
    return Effect.map(decodeId(previous, last), (id) => ({
      collection: previous,
      id: Option.some(id),
    }));
  }
  const nested = segments.slice(0, -2).some((segment) => nodes.nodes.has(segment));
  return !nested && last !== undefined && nodes.nodes.has(last)
    ? Effect.succeed({ collection: last, id: Option.none() })
    : Effect.fail(
        new QueryError({
          message: nested
            ? `Nested resource path "${url.pathname}" is not a read; filter the related collection by its key instead`
            : `No collection on path "${url.pathname}"`,
          query: url.pathname,
        })
      );
};

/**
 * The query of a single-row read — `filter[id]=…`, first 1 (ADR-0029 §3) —
 * from a `/{type}/{id}` request's own query, which takes `include` and
 * `fields[…]` only. Shared by {@link parseRead} and the derived `get`
 * handler, which has the id from the route instead of the path.
 */
export const singleRowParams = (
  collection: string,
  id: string,
  params: URLSearchParams
): Effect.Effect<URLSearchParams, QueryError> => {
  const extra = Array.findFirst(
    params.keys(),
    (key) => key !== "include" && !key.startsWith("fields[")
  );
  if (Option.isSome(extra)) {
    return Effect.fail(
      invalid(
        collection,
        extra.value,
        `a single-resource request takes "include" and "fields[…]" only`
      )
    );
  }
  const widened = new URLSearchParams(params);
  // Through the grammar's own encoder, so an id carrying `,` or `\` is
  // escaped as a literal rather than read as a list.
  widened.set("filter[id]", flatFilter(Filter.eq("id", id))["filter[id]"] ?? "");
  widened.set("page[limit]", "1");
  return Effect.succeed(widened);
};

/**
 * Parse a request URL into a read. The collection is the path's last
 * segment that names a node (`/api/products?…`, any prefix), or the
 * segment before a row id (`/api/products/p-1?…`, which reads as
 * `filter[id]=p-1` with `first` 1). The query is then {@link parseParams}.
 */
export const parseRead: (
  nodes: Node.NodeRegistry,
  url: string | URL
) => Effect.Effect<ParsedRead, QueryError> = Effect.fnUntraced(function* (nodes, url) {
  const parsed = Predicate.isString(url) ? new URL(url, "http://localhost") : url;
  const located = yield* locate(nodes, parsed);
  const params = yield* Option.match(located.id, {
    onNone: () => Effect.succeed(parsed.searchParams),
    onSome: (id) => singleRowParams(located.collection, id, parsed.searchParams),
  });
  const result = yield* parseParams(nodes, located.collection, params);

  return { ...result, id: located.id };
});

// ─── Query.Read → canonical string ───────────────────────────────────────────

const noUrlForm = (collection: string, detail: string): QueryError =>
  new QueryError({
    message: `Read on "${collection}" has no URL form: ${detail}`,
    query: collection,
  });

/** The plan's edge selects as include paths, in code-point order (the include set is unordered). */
const includeOf = (
  collection: string,
  edges: Query.Plan["edges"]
): Result.Result<ReadonlyArray<string>, QueryError> =>
  Result.all(
    edges.map((edge) =>
      edge.first === undefined
        ? Result.succeed(edge.edge)
        : Result.fail(
            noUrlForm(
              collection,
              `the per-edge window on "${edge.edge}" (include: { first }) has no query parameter`
            )
          )
    )
  ).pipe(
    Result.map((paths) => paths.toSorted((path, right) => RowPredicate.compareText(path, right)))
  );

const astOf = (
  collection: string,
  predicate: RowPredicate.Predicate
): Result.Result<Filter.Node, QueryError> =>
  Result.fromOption(toFilterAst(predicate), () =>
    noUrlForm(collection, `"${predicate._tag}" carries an Exists node or a null literal`)
  );

/** Passes {@link filterOf} allows the normal form to settle in; two suffice in practice. */
const NORMAL_FORM_PASSES = 8;

/**
 * The plan's root predicate as a filter AST in normal form; `None` for
 * the whole collection. Two normalisations meet here: {@link foldConstants}
 * on the engine side (constants, singleton groups) and `Filter.normalise`
 * on the grammar side (member order, deduplication, literal-list order).
 * Each can hand the other new work — deduplicating `Or(x, x)` leaves a
 * singleton group the fold then collapses — so the result is their
 * fixpoint, which makes {@link canonical} idempotent: parsing a canonical
 * string and canonicalising again gives the same string.
 */
const filterOf = (
  collection: string,
  declaration: Filter.LiteralCodecs,
  where: RowPredicate.Predicate
): Result.Result<Option.Option<Filter.Node>, QueryError> => {
  const settle = (
    predicate: RowPredicate.Predicate,
    pass: number
  ): Result.Result<Option.Option<Filter.Node>, QueryError> => {
    if (pass >= NORMAL_FORM_PASSES) return Result.map(astOf(collection, predicate), Option.some);
    if (isTrue(predicate)) return Result.succeed(Option.none());
    const found = astOf(collection, predicate);
    if (Result.isFailure(found)) return Result.fail(found.failure);
    const ast = Filter.normalise(found.success, declaration);
    // `ast` was normalised from `astOf`'s output, whose every literal is
    // copied verbatim from a `Predicate.Literal` (`toFilterAst`'s `Compare`
    // case), already a wire scalar, so `literalOf` cannot reject it; the
    // failure is passed on all the same rather than assumed away.
    const back = fromFilterAst(ast);
    if (Result.isFailure(back)) return Result.fail(back.failure);
    const next = foldConstants(back.success);
    if (encodeJson(next) === encodeJson(predicate)) return Result.succeed(Option.some(ast));
    return settle(next, pass + 1);
  };
  return settle(foldConstants(where), 0);
};

/** A read's filter with its text conjuncts AND-ed back in, normalised as the grammar's canonical form. */
const withResidual = (
  filter: Option.Option<Filter.Node>,
  residual: ReadonlyArray<Filter.Text>,
  declaration: Filter.LiteralCodecs
): Option.Option<Filter.Node> =>
  Array.isReadonlyArrayEmpty(residual)
    ? filter
    : Option.some(
        Filter.normalise(
          Filter.and(
            ...Option.match(filter, { onNone: () => [], onSome: conjunctsOf }),
            ...residual
          ),
          declaration
        )
      );

/**
 * The decoded query a compiled read denotes. The page comes from the
 * **read**, not the compiled window: an offset read's `root.limit`
 * absorbs `offset` (`Query.plan`'s `rootLimit`), so reconstructing
 * `page[limit]`/`page[after]` from `root` would leak the inflated fetch
 * size into the URL instead of the request the caller actually made.
 */
const decodedOf = (
  compiled: Query.Plan,
  declaration: Filter.LiteralCodecs,
  fields: Option.Option<Projection>,
  read: Query.Read,
  residual: ReadonlyArray<Filter.Text>
): Result.Result<DecodedQuery, QueryError> => {
  const { root } = compiled;
  const parts = Result.all({
    include: includeOf(root.collection, compiled.edges),
    filter: filterOf(root.collection, declaration, root.where),
  });
  if (Result.isFailure(parts)) return Result.fail(parts.failure);
  const { include } = parts.success;
  const filter = withResidual(parts.success.filter, residual, declaration);
  const page =
    read.offset === undefined
      ? {
          ...Defined.fields({
            limit: root.limit,
            after: root.after === undefined ? root.cursor : Subset.encodeAfter(root.after),
          }),
        }
      : { ...Defined.fields({ limit: read.first }), offset: read.offset };
  return Result.succeed({
    ...Defined.fields({ include: Array.isReadonlyArrayEmpty(include) ? undefined : include }),
    ...Option.match(fields, {
      onNone: () => ({}),
      onSome: (projection) => ({ fields: projectionOf(projection) }),
    }),
    ...Option.match(filter, { onNone: () => ({}), onSome: (node) => ({ filter: node }) }),
    ...Defined.fields({
      sort: Array.isReadonlyArrayEmpty(root.orderBy) ? undefined : root.orderBy,
    }),
    ...Defined.fields({
      page: Record.isEmptyReadonlyRecord<string, unknown>(page) ? undefined : page,
    }),
  });
};

/** A projection with each type's field list in code-point order (a set). */
const projectionOf = (fields: Projection): Projection =>
  Record.fromEntries(
    Record.toEntries(fields).map(([type, names]) => [
      type,
      names.toSorted(RowPredicate.compareText),
    ])
  );

/**
 * The canonical URL of a read — `/{collection}?{query}` (no API prefix;
 * `parseRead` accepts it back) — through effect-jsonapi's canonical encoder
 * over the compiled plan: one string per plan, whatever spelling the read
 * used (`where` as a map or a predicate, conjuncts in any order, `True`
 * conjuncts). It is the subscription identity of ADR-0029 §2. Throws a
 * `QueryError` for a read the plan or the grammar refuses: an unknown
 * collection or edge, a field outside the filterable set, an `Exists`, a
 * `null` literal, or a per-edge window. A `fields[]` projection rides
 * along when given, and so do a façade read's text conjuncts
 * ({@link ParsedRead.residual}), so its links name the request it answered.
 * A read built from runtime input goes through {@link canonicalResult}.
 */
export const canonical = (
  nodes: Node.NodeRegistry,
  read: Query.Read,
  fields?: Projection,
  residual: ReadonlyArray<Filter.Text> = []
): string => Result.getOrThrowWith(canonicalResult(nodes, read, fields, residual), identity);

/**
 * {@link canonical} as a `Result`: the canonical URL, or a `QueryError` for a
 * read the plan or the grammar refuses. {@link canonical} is this one check,
 * thrown.
 */
export const canonicalResult = (
  nodes: Node.NodeRegistry,
  read: Query.Read,
  fields?: Projection,
  residual: ReadonlyArray<Filter.Text> = []
): Result.Result<string, QueryError> =>
  Result.gen(function* () {
    const compiled = yield* Query.planResult(nodes, read);
    const node = yield* Result.fromOption(
      Option.fromUndefinedOr(nodes.nodes.get(read.collection)),
      () =>
        new QueryError({
          message: `Unknown collection: ${read.collection}`,
          query: read.collection,
        })
    );
    const refused = Array.findFirst(Record.keys(fields ?? {}), (type) =>
      projectionError(node, type)
    );
    if (Option.isSome(refused)) return yield* Result.fail(refused.value);
    const declaration = Resource.filterable(resourceIn(resourcesOf(nodes), node.type));
    const decoded = yield* decodedOf(
      compiled,
      declaration,
      Option.fromUndefinedOr(fields),
      read,
      residual
    );
    // effect-jsonapi's encoder is a plain function that throws what it refuses.
    const query = yield* Result.try({
      try: () => codecOf(nodes, node).canonical(decoded),
      catch: (cause) =>
        new QueryError({
          message: `Read on "${read.collection}" has no URL form: ${Predicate.isError(cause) ? cause.message : globalThis.String(cause)}`,
          query: read.collection,
          cause,
        }),
    });

    return query === "" ? `/${read.collection}` : `/${read.collection}?${query}`;
  });

/** {@link canonicalResult} as an effect: a refused read is a typed failure. */
const tryCanonical = (
  nodes: Node.NodeRegistry,
  read: Query.Read
): Effect.Effect<string, QueryError> =>
  Effect.suspend(() => Effect.fromResult(canonicalResult(nodes, read)));

/**
 * The `Client.UrlReads` seam over this bridge (ADR-0029 §2): pass as
 * `urls` to `Client.make` / `Client.connect` / `Client.fromView` so
 * `client.subscribe(url)` parses through {@link parseRead} and keys the pin
 * by {@link canonical}, and to an engine host (`ServiceWorkerHost.run`) so
 * a page with no Client can register by URL. The `fields[]` projection a
 * URL carries is dropped: it never changes what a subscription syncs
 * (ADR-0029 §5), so two URLs differing only in `fields[]` are one
 * subscription. A URL with a text conjunct ({@link ParsedRead.residual}) is
 * refused: text operators are façade-only.
 */
export const urlReads = (nodes: Node.NodeRegistry): Client.UrlReads => ({
  parse: (url) =>
    Effect.flatMap(parseRead(nodes, url), (parsed) => {
      const text = parsed.residual?.[0];
      // A subscription syncs a `Predicate`, which has no text form (ADR-0028 §3).
      return text === undefined
        ? Effect.succeed(parsed.read)
        : Effect.fail(
            invalid(
              parsed.read.collection,
              `filter[${text.field}][${text.op}]`,
              "text operators narrow a façade read; a subscription cannot carry one"
            )
          );
    }),
  canonical: (read) => tryCanonical(nodes, read),
});

// ─── The exact encoder ───────────────────────────────────────────────────────

/** The attribute schema of a field whose literals have the JS type. */
const scalarSchema = (type: string): Schema.Top =>
  type === "string" ? Schema.String : type === "number" ? Schema.Finite : Schema.Boolean;

/** Collect the literal JS types each field of a tree is compared with (mutates `types`). */
const collectLiteralTypes = (
  ast: Filter.Node,
  types: MutableHashMap.MutableHashMap<string, MutableHashSet.MutableHashSet<string>>
): void => {
  const add = (field: string, value: unknown) => {
    const set = Option.getOrElse(MutableHashMap.get(types, field), () =>
      MutableHashSet.empty<string>()
    );
    MutableHashSet.add(set, RowPredicate.typeName(value));
    MutableHashMap.set(types, field, set);
  };
  Match.value(ast).pipe(
    Match.withReturnType<void>(),
    Match.tag("Compare", (node) => add(node.field, node.value)),
    Match.tag("In", "NotIn", (node) => node.values.forEach((value) => add(node.field, value))),
    Match.tag("IsNull", (node) => {
      if (!MutableHashMap.has(types, node.field))
        MutableHashMap.set(types, node.field, MutableHashSet.empty());
    }),
    Match.tag("And", "Or", (node) =>
      node.members.forEach((member) => collectLiteralTypes(member, types))
    ),
    Match.tag("Not", (node) => collectLiteralTypes(node.member, types)),
    Match.tag("Text", "Custom", () => undefined),
    Match.exhaustive
  );
};

/** The one JS type each field of a tree is compared with (`string` for a field only null-tested). */
const literalTypesOf = (
  ast: Filter.Node
): Result.Result<MutableHashMap.MutableHashMap<string, string>, QueryError> => {
  const types = MutableHashMap.empty<string, MutableHashSet.MutableHashSet<string>>();
  collectLiteralTypes(ast, types);
  const mixed = Array.findFirst(types, ([, kinds]) => MutableHashSet.size(kinds) > 1);
  if (Option.isSome(mixed)) {
    const [field, kinds] = mixed.value;
    return Result.fail(
      new QueryError({
        message: `Field "${field}" is compared with literals of several types (${[...kinds].join(", ")}); ADR-0028 rule (d) admits one`,
        parameter: `filter[${field}]`,
      })
    );
  }
  const resolved = MutableHashMap.empty<string, string>();
  MutableHashMap.forEach(types, (kinds, field) => {
    const [kind] = kinds;
    MutableHashMap.set(resolved, field, kind ?? "string");
  });
  return Result.succeed(resolved);
};

/** The flat `filter[...]` codec of an untyped declaration. */
type FlatFilterCodec = Schema.Codec<Filter.Node, Readonly<Record<string, string>>>;

/** How many filter shapes {@link flatFilterCodecOf} keeps codecs for. */
const FLAT_FILTER_CODEC_CAPACITY = 256;

/**
 * The flat codecs built so far, by field → type signature, least recently used
 * first (a `Map` keeps insertion order, and a hit re-inserts its entry). Bounded,
 * so a process that sees unboundedly many filter shapes keeps only the recent ones.
 */
const flatFilterCodecs = new Map<string, FlatFilterCodec>();

/**
 * The codec for encoding a tree without a node graph: each field it names
 * admits every operator, typed by the JS type of its literals. The wire
 * form of a scalar does not depend on its declared kind, so this encodes
 * exactly what the typed codec would. Memoised by the field → type
 * signature, since a backend encodes the same shapes on every pull; the
 * memo keeps the {@link FLAT_FILTER_CODEC_CAPACITY} most recently used.
 */
const flatFilterCodecOf = (ast: Filter.Node): Result.Result<FlatFilterCodec, QueryError> =>
  Result.map(literalTypesOf(ast), flatFilterCodecFor);

const flatFilterCodecFor = (
  types: MutableHashMap.MutableHashMap<string, string>
): FlatFilterCodec => {
  const signature = [...types]
    .map(([field, type]) => `${field}:${type}`)
    .toSorted(RowPredicate.compareText)
    .join("\n");
  const cached = flatFilterCodecs.get(signature);
  if (cached !== undefined) {
    flatFilterCodecs.delete(signature);
    flatFilterCodecs.set(signature, cached);
    return cached;
  }
  const attributes = Record.fromIterableWith(
    [...types].filter(([field]) => field !== RESOURCE_ID),
    ([field, type]): [string, Schema.Top] => [field, scalarSchema(type).pipe(Filter.able())]
  );
  // An `id` filter is the resource id's: JSON:API reserves the name for it.
  const id = MutableHashMap.has(types, RESOURCE_ID)
    ? Option.some(Schema.String.pipe(Filter.able()))
    : Option.none<Schema.Codec<string, string>>();
  // SAFETY: the synthetic resource's attributes are `Filter.able()` scalars, so
  // its filter codec decodes `filter[...]` strings to a `Filter.Node`; its
  // erased field types only make that loose.
  const codec = UrlQuery.Filter(
    Resource.make("query", { ...withId(id), attributes })
  ) as FlatFilterCodec;
  flatFilterCodecs.set(signature, codec);
  if (flatFilterCodecs.size > FLAT_FILTER_CODEC_CAPACITY) {
    const [oldest] = flatFilterCodecs.keys();
    if (oldest !== undefined) flatFilterCodecs.delete(oldest);
  }
  return codec;
};

/**
 * The canonical flat `filter[...]` record of a filter AST — the grammar's
 * own encoder (`Query.Filter`), so the shorthand, the group form, escaping
 * and member order are effect-jsonapi's byte for byte. Throws a `QueryError`
 * for a tree its codec cannot encode; a tree built from runtime input goes
 * through {@link flatFilterResult}.
 */
export const flatFilter = (ast: Filter.Node): Readonly<Record<string, string>> =>
  Result.getOrThrowWith(flatFilterResult(ast), identity);

/**
 * {@link flatFilter} as a `Result`: the flat record, or a `QueryError` for a
 * tree its codec cannot encode (a field compared with literals of several
 * types). {@link flatFilter} is this one check, thrown.
 */
export const flatFilterResult = (
  ast: Filter.Node
): Result.Result<Readonly<Record<string, string>>, QueryError> =>
  Result.flatMap(flatFilterCodecOf(ast), (codec) =>
    Schema.encodeResult(codec)(ast).pipe(
      Result.mapError(
        (cause) =>
          new QueryError({ message: `A filter could not be encoded: ${cause.message}`, cause })
      )
    )
  );

/**
 * Serialize sort terms into the JSON:API `sort` value (`-field,field`) through
 * the library's `Query.Sort` codec, so the wire encoding matches the spec's
 * descending-prefix convention by construction.
 *
 * Since effect-jsonapi 0.15 the codec's encoded side is `Repeatable`
 * (`string | ReadonlyArray<string>`) because it also decodes the repeated-key
 * spelling; its encoder emits the comma form, and an array is joined into
 * that same form rather than trusted to never appear.
 */
const encodeSort = (terms: ReadonlyArray<SortTerm>): string => {
  const encoded = Schema.encodeSync(UrlQuery.Sort(terms.map((term) => term.field)))(
    terms.map((term) => ({ field: term.field, direction: term.direction }))
  );
  return Predicate.isString(encoded) ? encoded : encoded.join(",");
};

/**
 * Build the JSON:API query string (with its leading `?`, or `` when empty)
 * for `include` / `fields` / `filter` / `sort` / `page`, in the canonical
 * family order and percent-encoding (`Query.serialise`). `filter` is a
 * filter AST, encoded exactly through {@link flatFilter}: one it cannot
 * encode throws its `QueryError`. Options built from runtime input go
 * through {@link buildQueryStringResult}.
 */
export const buildQueryString = (options?: JsonApiRequestOptions): string =>
  Result.getOrThrowWith(buildQueryStringResult(options), identity);

/**
 * {@link buildQueryString} as a `Result`: the query string, or a `QueryError`
 * for a filter {@link flatFilterResult} cannot encode. {@link buildQueryString}
 * is this one check, thrown.
 */
export const buildQueryStringResult = (
  options?: JsonApiRequestOptions
): Result.Result<string, QueryError> => {
  if (options === undefined) return Result.succeed("");
  const pairs: Array<UrlQuery.Pair> = [];
  if (options.include && Array.isReadonlyArrayNonEmpty(options.include))
    pairs.push(["include", options.include.join(",")]);
  pairs.push(
    ...Record.toEntries(options.fields ?? {}).map(([type, names]): UrlQuery.Pair => [
      `fields[${type}]`,
      names.join(","),
    ])
  );
  if (options.filter !== undefined) {
    const filter = flatFilterResult(options.filter);
    if (Result.isFailure(filter)) return Result.fail(filter.failure);
    pairs.push(...Record.toEntries(filter.success));
  }
  if (options.sort && Array.isReadonlyArrayNonEmpty(options.sort))
    pairs.push(["sort", encodeSort(options.sort)]);
  const page: Readonly<Partial<Record<string, string | number>>> = options.page ?? {};
  pairs.push(
    ...Record.toEntries(page).flatMap(([key, value]): Array<UrlQuery.Pair> =>
      value === undefined ? [] : [[`page[${key}]`, globalThis.String(value)]]
    )
  );
  const query = UrlQuery.serialise(pairs);
  return Result.succeed(query === "" ? "" : `?${query}`);
};

/**
 * Encode a subset into a JSON:API query string (incl. leading `?`, or ``),
 * or `None` when no row can match it (the request is skipped). A predicate
 * without a URL form is a `QueryError`: the backend fails closed.
 */
export interface QueryEncoder {
  readonly encode: (subset: Subset.Subset) => Effect.Effect<Option.Option<string>, QueryError>;
}

/**
 * The request options a subset encodes to, or `None` when its predicate
 * folds to false. The filter is the whole predicate, constants folded;
 * `orderBy` becomes `sort`. Limit and cursor are not pushed: the window is
 * applied locally over the exact filter. Throws a `QueryError` for a
 * predicate with no URL form (`Exists`, a `null` literal); a subset built
 * from runtime input goes through {@link toRequestOptionsResult}.
 */
export const toRequestOptions = (subset: Subset.Subset): Option.Option<JsonApiRequestOptions> =>
  Result.getOrThrowWith(toRequestOptionsResult(subset), identity);

/**
 * {@link toRequestOptions} as a `Result`: the request options (`None` when
 * the predicate folds to false), or a `QueryError` for a predicate with no
 * URL form. {@link toRequestOptions} is this one check, thrown.
 */
export const toRequestOptionsResult = (
  subset: Subset.Subset
): Result.Result<Option.Option<JsonApiRequestOptions>, QueryError> => {
  const where = foldConstants(subset.where);
  if (isFalse(where)) return Result.succeed(Option.none());
  const sort = subset.orderBy.map((term) => ({ field: term.field, direction: term.direction }));
  const options = (filter: Option.Option<Filter.Node>): Option.Option<JsonApiRequestOptions> =>
    Option.some({
      ...Option.match(filter, { onNone: () => ({}), onSome: (node) => ({ filter: node }) }),
      ...Defined.fields({ sort: Array.isReadonlyArrayEmpty(sort) ? undefined : sort }),
    });
  if (isTrue(where)) return Result.succeed(options(Option.none()));
  return Result.fromOption(toFilterAst(where), () =>
    noUrlForm(subset.collection, "the predicate carries an Exists node or a null literal")
  ).pipe(Result.map((node) => options(Option.some(node))));
};

/** The shipped encoder: exact under ADR-0028 (see the module doc). */
export const defaultEncoder: QueryEncoder = {
  encode: (subset) =>
    Effect.suspend(() =>
      Effect.fromResult(
        Result.flatMap(
          toRequestOptionsResult(subset),
          Option.match({
            onNone: () => Result.succeed(Option.none<string>()),
            onSome: (options) => Result.map(buildQueryStringResult(options), Option.some),
          })
        )
      )
    ),
};
