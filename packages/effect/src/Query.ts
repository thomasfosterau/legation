/**
 * Query
 *
 * THE read concept (ADR-0022). A query declares what to read — a node
 * collection, a `where`, `include`d edges (with per-edge windows), an
 * `order`, and cursor pagination — and compiles to a **plan** of sync
 * windows the engine tracks; `Subset`/`Predicate` are the plan's internal
 * representation.
 *
 * ```ts
 * Query.make({
 *   collection: "products",
 *   where: { categoryId: "c-audio" },
 *   include: { variants: true, reviews: { first: 10 } },
 *   order: ["name"],
 *   first: 20,
 * });
 * ```
 *
 * **Named queries are the same concept with a name and an args schema**
 * (`Query.named`): defined once and resolved twice — the client resolves
 * args to the plan it renders locally; the server resolves the same args to
 * the *authoritative* window it syncs, with the request's identity in hand
 * (ADR-0009's "what only the app can know").
 *
 * A paginated edge's `first` is a true sync window (ADR-0024): plan
 * execution registers one windowed subset per parent row, so the replica
 * syncs the window — not the dependent collection — and the same
 * `(order, first)` is re-applied to the resolved join locally (the replica
 * is normalized and may hold rows beyond one parent's window).
 */

import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { identity } from "effect/Function";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult } from "effect/reactivity";
import type { SyncContext } from "./Backend.js";
import type * as Client from "./Client.js";
import type { LocalRow } from "./ClientEngine.js";
import type * as ClientView from "./ClientView.js";
import { AuthorizationError, DuplicateNameError, QueryError } from "./Errors.js";
import type * as Node from "./Node.js";
import {
  type ArgsCodec,
  type ArgsInput,
  type ArgsSchema,
  argsSchemaOf,
  type NoArgs,
} from "./internal/Args.js";
import { ClientService } from "./internal/ClientService.js";
import * as Paging from "./Paging.js";
import * as RowPredicate from "./Predicate.js";
import type * as Collection from "./Collection.js";
import * as Edge from "./Edge.js";
import * as Related from "./Related.js";
import * as Subset from "./Subset.js";

/** A named query definition: the shared, serializable contract (name + args). */
export interface Named<Name extends string, Args, ArgsEncoded = unknown> {
  readonly name: Name;
  readonly args: Schema.Codec<Args, ArgsEncoded>;
}

/** @deprecated The named-definition type is {@link Named}. */
export type Query<Name extends string, Args, ArgsEncoded = unknown> = Named<
  Name,
  Args,
  ArgsEncoded
>;

/** Any {@link Named} query definition, whatever its name and args. */
export type AnyQuery = Named<string, any, any>;

/** Define a named query contract (the same concept as {@link Read}, with a name). */
export const named = <const Name extends string, Args, ArgsEncoded>(
  name: Name,
  args: Schema.Codec<Args, ArgsEncoded>
): Named<Name, Args, ArgsEncoded> => ({ name, args });

// ─── The declarative read ────────────────────────────────────────────────────

/** Options for one `include`d edge. `first` windows the edge's rows. */
export interface IncludeOptions {
  readonly first?: number;
}

export const After = Subset.After;

export type After = Subset.After;

/**
 * A declarative read: what to read, shaped like the data. `where` is an
 * equality map over row fields (a full `Predicate` is the escape hatch);
 * `include` names edges on the node; `order` tokens are field names,
 * `-` prefixed for descending; `first`/`after` page the root window by
 * cursor, `offset` by position (mutually exclusive with
 * `after`; a caller compiling from a URL keeps them so, `JsonApiQuery`
 * rejects a request naming both).
 *
 * Declare a read `as const satisfies Query.Read`: `satisfies` checks its
 * shape where it is declared, and `as const` keeps its literal `collection`,
 * `include` keys and `order` tokens, which is what types its rows
 * (`Client.ResolvedRow`) and lets `Client.query`, `Client.observe` and the
 * framework hooks check its names against the node graph
 * ({@link Validate}). Every member is `readonly`, so a read under `as const`
 * satisfies it. An annotation (`const read: Query.Read = …`) widens it to a
 * dynamic read, whose rows are untyped.
 *
 * ```ts
 * export const productDetail = (id: string) =>
 *   ({
 *     collection: "products",
 *     where: { id },
 *     include: { variants: true, seller: true },
 *   }) as const satisfies Query.Read;
 * ```
 */
export interface Read {
  readonly collection: string;
  readonly where?: { readonly [field: string]: RowPredicate.Literal } | RowPredicate.Predicate;
  readonly include?: { readonly [edge: string]: true | IncludeOptions };
  readonly order?: ReadonlyArray<string>;
  readonly first?: number;
  readonly after?: string | After;
  /**
   * Offset pagination: skip this many rows of the window before
   * `first`. The root window's compiled `limit` absorbs it
   * (`offset + first`, see {@link plan}) so the same `Subset` both answers
   * the read and lets `Coverage.covers` judge it by the ordinary
   * limit-prefix rule — a subscription covers an offset read iff its own
   * limit is at least `offset + first`, or it is unwindowed. `offset`
   * itself never reaches `Subset`: it is a read-time slice, applied where
   * the read resolves (`DocumentWriter`), never a subscription's identity —
   * the engine keeps cursors as the only windowed subscription shape
   * (ADR-0024).
   */
  readonly offset?: number;
}

// ─── Reads checked against a graph ───────────────────────────────────────────

/** The literal keys of an object type, or `never` when its keys are `string` (a dynamic map). */
type LiteralKeys<T> = string extends keyof T ? never : keyof T & string;

/** The message a misnamed key of a read is checked against, so the error names the mistake. */
type Unknown<
  What extends string,
  Name,
  Type extends string,
> = `${What} "${Name & string}" is not declared on ${Type}`;

/** An `order` token for a node: one of its row's fields, `-` prefixed for descending. */
type OrderToken<N extends Node.AnyNode> = Node.FieldOf<N> | `-${Node.FieldOf<N>}`;

/** A read's `include`, each key checked against the node's edges. */
type CheckInclude<N extends Node.AnyNode, I> = {
  readonly [E in LiteralKeys<I>]: E extends Node.EdgeOf<N> ? I[E] : Unknown<"edge", E, N["type"]>;
};

/** The literal kind a stored field compares as: a brand or a literal union widens to its base. */
type LiteralKind<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends null
        ? null
        : never;

/** The message a `where` value of the wrong kind is checked against. */
type Mismatch<
  Name,
  Type extends string,
  Expected,
> = `field "${Name & string}" of ${Type} compares as ${[Expected] extends [never] ? "no literal" : Expected extends string ? "string" : Expected extends number ? "number" : Expected extends boolean ? "boolean" : "null"}`;

/**
 * A read's equality `where`, each key checked against the node's stored row
 * fields (ADR-0041) and each value against the field's literal kind (or
 * `null`, which desugars to `IS NULL`).
 */
type CheckWhere<N extends Node.AnyNode, W> = W extends RowPredicate.Predicate
  ? unknown
  : {
      readonly [F in LiteralKeys<W>]: F extends Node.FieldOf<N>
        ? W[F] extends LiteralKind<Node.StoredOf<N>[F]> | LiteralKind<null>
          ? W[F]
          : Mismatch<F, N["type"], LiteralKind<Node.StoredOf<N>[F]>>
        : Unknown<"field", F, N["type"]>;
    };

/** A read's `order`, each literal token checked against the node's row fields. */
type CheckOrder<N extends Node.AnyNode, O extends ReadonlyArray<string>> = {
  readonly [I in keyof O]: string extends O[I]
    ? O[I]
    : O[I] extends OrderToken<N>
      ? O[I]
      : Unknown<"order field", O[I], N["type"]>;
};

/** The checks a literal read of node `N` must pass: its include, where and order keys. */
type CheckIn<N extends Node.AnyNode, R> = (R extends { readonly include: infer I }
  ? { readonly include: CheckInclude<N, I> }
  : unknown) &
  (R extends { readonly where: infer W } ? { readonly where: CheckWhere<N, W> } : unknown) &
  (R extends { readonly order: infer O extends ReadonlyArray<string> }
    ? { readonly order: CheckOrder<N, O> }
    : unknown);

/**
 * The checks a read must pass against a graph — `unknown` for one that passes
 * them. A read whose `collection` is a literal names a node of the graph, and
 * every literal key it names is declared on that node: each `include` key one
 * of its edges, each equality `where` key and `order` token one of its row's
 * fields. A misnamed key is checked against a message naming it, so the
 * compile error points at the mistake.
 *
 * A read the graph cannot describe statically is not checked: a dynamic read
 * (its `collection` is `string`), a dynamic part of a literal read (a
 * `where` built as a `Record<string, …>`, `order` tokens typed `string`, a
 * full `Predicate`), and any read over a graph whose types are erased.
 *
 * `Client.query`, `Client.observe` and the framework hooks take
 * `read: R & Query.Validate<Graph, R>`, so a read is checked where it is used,
 * whatever it was declared as.
 */
export type Validate<Graph extends Node.NodeRegistry, R extends Read> =
  Node.IsTyped<Graph> extends false
    ? unknown
    : R extends Read
      ? string extends R["collection"]
        ? unknown
        : R["collection"] extends Node.TypeOf<Graph>
          ? CheckIn<Node.NodeOf<Graph, R["collection"]>, R>
          : { readonly collection: Node.TypeOf<Graph> }
      : never;

/**
 * Define a read ({@link Read}), or a named contract via `(name, args)`. The
 * read keeps its literal type, as `as const satisfies Query.Read` does.
 */
export function make<const R extends Read>(read: R): R;
/** Define a named query contract (the same as {@link named}). */
export function make<const Name extends string, Args, ArgsEncoded>(
  name: Name,
  args: Schema.Codec<Args, ArgsEncoded>
): Named<Name, Args, ArgsEncoded>;
export function make(
  first: Read | string,
  args?: Schema.Codec<any, any>
): Read | Named<string, any, any> {
  return Predicate.isString(first) ? named(first, args ?? Schema.Unknown) : first;
}

/** Parse `order` tokens ("name", "-createdAt") into sort terms. */
const orderBy = Subset.parseOrder;

export const afterOf = (read: Pick<Read, "order">, row: LocalRow): Option.Option<After> =>
  Subset.afterOf(row, orderBy(read.order));

/**
 * A plan's edge selections for the relational read: paginated edges carry
 * their window (`first`), so each parent registers its own windowed subset
 * (ADR-0024); other kinds select unwindowed. The same selects are what a
 * subscription's coverage of an `include` is judged by (ADR-0029 rule 4).
 */
export const edgeSelects = (compiled: Plan): ReadonlyArray<Related.EdgeSelect> =>
  compiled.edges.map((edge) => ({
    name: edge.edge,
    ...Defined.fields({
      first: edge.kind === "paginated" && edge.first !== undefined ? edge.first : undefined,
    }),
  }));

/**
 * The root window's compiled `limit`: `first` alone for cursor pagination,
 * or `offset + first` for offset pagination — the window
 * over-fetches by `offset` rows so a covering subscription is judged by
 * the ordinary limit-prefix rule and the read can slice its own page back
 * out of what it fetched. `offset` alone (no `first`) compiles to no
 * limit: the read wants every row past `offset`.
 */
const rootLimit = (read: Read): Option.Option<number> =>
  Option.map(Option.fromUndefinedOr(read.first), (first) =>
    read.offset === undefined ? first : read.offset + first
  );

/** Whether a window size is a non-negative safe integer, the only kind every backend cuts alike. */
const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** A `where` given as a predicate tree, not a field → literal record: it carries a `_tag`. */
const isPredicateWhere = (where: NonNullable<Read["where"]>): where is RowPredicate.Predicate =>
  "_tag" in where;

/** Compile a `where` to the plan's predicate representation. */
const compileWhere = (where: Read["where"]): RowPredicate.Predicate => {
  if (where === undefined) return RowPredicate.always;
  if (isPredicateWhere(where)) return where;
  const terms = Record.toEntries(where).map(([field, value]) => RowPredicate.eq(field, value));
  const only = terms[0];
  return terms.length === 1 && only !== undefined ? only : RowPredicate.and(...terms);
};

/** One included edge, compiled: how to join and how to window the result. */
export interface EdgePlan {
  readonly edge: string;
  readonly kind: Collection.Relationship["kind"];
  /** The node types its rows can be of: several for a `oneOf` or `links` edge. */
  readonly targets: ReadonlyArray<string>;
  /** The edge's window: a per-parent sync window for paginated edges (ADR-0024). */
  readonly first?: number;
  /** The edge's declared order (paginated edges own their order). */
  readonly order: ReadonlyArray<Subset.OrderBy>;
}

/** A compiled read: the root sync window plus its edge plans. */
export interface Plan {
  readonly root: Subset.Subset;
  readonly edges: ReadonlyArray<EdgePlan>;
}

/**
 * {@link plan} as a `Result`: the compiled read, or a `QueryError` for an
 * unknown collection or edge, or a `first` / `offset` that is not a
 * non-negative integer. {@link plan} and {@link tryPlan} are this one
 * check, thrown and failed.
 */
export const planResult = (nodes: Node.NodeRegistry, read: Read): Result.Result<Plan, QueryError> =>
  Result.gen(function* () {
    const counts = [
      ["first", read.first],
      ["offset", read.offset],
      ...Record.toEntries(read.include ?? {}).map(
        ([name, options]) =>
          [`include.${name}.first`, options === true ? undefined : options.first] as const
      ),
    ] as const;
    const invalid = counts.find(([, value]) => value !== undefined && !isCount(value));
    if (invalid !== undefined) {
      return yield* Result.fail(
        new QueryError({
          message: `${invalid[0]} must be a non-negative integer, got ${String(invalid[1])}`,
          query: read.collection,
        })
      );
    }
    const afterError = (cause: Schema.SchemaError) =>
      new QueryError({
        message: `Invalid after cursor: ${cause.message}`,
        query: read.collection,
        parameter: "after",
      });
    const decodedAfter =
      read.after === undefined
        ? Result.succeed(undefined)
        : Predicate.isString(read.after)
          ? Subset.decodeAfter(read.after).pipe(Result.mapError(afterError))
          : Schema.decodeResult(Subset.After)(read.after).pipe(Result.mapError(afterError));
    const after = yield* decodedAfter;
    const order = orderBy(read.order);
    if (!Predicate.isString(after) && after !== undefined && after.values.length !== order.length) {
      return yield* Result.fail(
        new QueryError({
          message: `after must carry one value per order term (${order.length})`,
          query: read.collection,
          parameter: "after",
        })
      );
    }
    const limit = Option.getOrUndefined(rootLimit(read));
    const root = Subset.make({
      collection: read.collection,
      where: compileWhere(read.where),
      orderBy: order,
      ...Defined.fields({
        limit,
        cursor: Predicate.isString(after) ? after : after?.id,
        after: Predicate.isString(after) ? undefined : after,
      }),
    });
    const includes = Record.toEntries(read.include ?? {});
    if (Array.isReadonlyArrayEmpty(includes)) return { root, edges: [] };
    const node = nodes.nodes.get(read.collection);
    if (node === undefined) {
      return yield* Result.fail(
        new QueryError({
          message: `Unknown collection for include: ${read.collection}`,
          query: read.collection,
        })
      );
    }
    const edges = yield* Result.all(
      Array.map(includes, ([name, options]): Result.Result<EdgePlan, QueryError> => {
        const edge = node.edges[name];
        if (edge === undefined) {
          return Result.fail(
            new QueryError({
              message: `Unknown edge "${name}" on ${read.collection}`,
              query: read.collection,
            })
          );
        }
        const window = options === true ? {} : options;
        return Result.succeed({
          edge: name,
          // A through edge resolves as a `many` over its target.
          kind: Predicate.isTagged(edge, "through") ? "many" : edge._tag,
          targets: Edge.targetsOf(edge),
          ...Defined.fields({ first: window.first }),
          order: Predicate.isTagged(edge, "paginated") ? orderBy(edge.order) : [],
        });
      })
    );

    return { root, edges };
  });

/**
 * Compile a read against the node graph: the root window as a `Subset`,
 * each `include`d edge resolved through the registry (its kind, target,
 * declared order) plus the read's per-edge window. For a read checked
 * against the graph's types (`Validate`), where an unknown collection or
 * edge cannot be written: one that names either throws its `QueryError`,
 * a defect inside an effect. A read built at runtime goes through
 * {@link tryPlan}.
 */
export const plan = (nodes: Node.NodeRegistry, read: Read): Plan =>
  Result.getOrThrowWith(planResult(nodes, read), identity);

/**
 * {@link plan} as an effect: an unknown collection or edge is a typed
 * `QueryError`, for callers that compile a read they did not write (a URL,
 * a message off a channel).
 */
export const tryPlan = (nodes: Node.NodeRegistry, read: Read): Effect.Effect<Plan, QueryError> =>
  Effect.suspend(() => Effect.fromResult(planResult(nodes, read)));

/** The order an edge's terms put its resolved rows in (the first term that differs decides). */
const edgeOrder =
  (edgePlan: EdgePlan): Order.Order<unknown> =>
  (first, second) => {
    // The first term whose fields differ decides; equal on every term is a tie.
    const decided = Array.findFirst(edgePlan.order, (term) => {
      const left = RowPredicate.fieldValue(first, term.field);
      const right = RowPredicate.fieldValue(second, term.field);
      const ordered = RowPredicate.compareLiterals(left, right) ?? 0;
      if (ordered === 0) return Option.none();
      const ascending = ordered < 0;
      return Option.some<-1 | 0 | 1>(
        term.direction === "asc" ? (ascending ? -1 : 1) : ascending ? 1 : -1
      );
    });
    return Option.getOrElse(decided, (): -1 | 0 | 1 => 0);
  };

/** Order + window one edge's resolved rows (the client-side edge window). */
const applyEdgeWindow = (
  values: ReadonlyArray<unknown>,
  edgePlan: EdgePlan
): ReadonlyArray<unknown> => {
  let rows = values;
  if (Array.isReadonlyArrayNonEmpty(edgePlan.order)) {
    rows = Array.sort(rows, edgeOrder(edgePlan));
  }
  return edgePlan.first === undefined ? rows : rows.slice(0, edgePlan.first);
};

/** Apply a plan's edge windows to resolved rows (used by `Client`). */
export const applyWindows = (
  compiled: Plan,
  rows: ReadonlyArray<Related.RelatedRow>
): ReadonlyArray<Related.RelatedRow> => rows.map((row) => windowRow(row, compiled.edges));

/** Apply every collection-valued edge window to one resolved row. */
const windowRow = (row: Related.RelatedRow, edges: ReadonlyArray<EdgePlan>): Related.RelatedRow => {
  let related = row.related;
  Array.forEach(edges, (edgePlan) => {
    const value = related[edgePlan.edge];
    if (!globalThis.Array.isArray(value)) return;
    if (edgePlan.first === undefined && Array.isReadonlyArrayEmpty(edgePlan.order)) return;
    related = { ...related, [edgePlan.edge]: applyEdgeWindow(value, edgePlan) };
  });
  return related === row.related ? row : { ...row, related };
};

/**
 * Run a read once over the local view: the root window's rows, with every
 * `include`d edge resolved (and windowed) onto each row. A failing read of
 * the view fails the effect with the view's error. The read is compiled when
 * the effect runs ({@link plan}).
 */
export const run = (
  view: ClientView.Reader,
  nodes: Node.NodeRegistry,
  read: Read
): Effect.Effect<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError> =>
  Effect.suspend(() => {
    const compiled = plan(nodes, read);
    if (Array.isReadonlyArrayEmpty(compiled.edges)) {
      return view
        .query(compiled.root)
        .pipe(Effect.map((rows) => rows.map((row) => ({ ...row, related: {} }))));
    }
    return Related.query(
      view,
      nodes.collections,
      read.collection,
      compiled.root,
      edgeSelects(compiled)
    ).pipe(Effect.map((rows) => rows.map((row) => windowRow(row, compiled.edges))));
  });

/**
 * {@link run} over the root rows already read from the view: the same
 * edges and windows, joined from `rows` rather than a fresh read of the root,
 * so a caller that judged coverage over `rows` answers from those rows.
 */
export const runRows = (
  view: ClientView.Reader,
  nodes: Node.NodeRegistry,
  read: Read,
  rows: ReadonlyArray<LocalRow>
): Effect.Effect<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError> =>
  Effect.suspend(() => {
    const compiled = plan(nodes, read);
    if (Array.isReadonlyArrayEmpty(compiled.edges)) {
      return Effect.succeed(rows.map((row) => ({ ...row, related: {} })));
    }
    return Related.queryRows(
      view,
      nodes.collections,
      read.collection,
      rows,
      edgeSelects(compiled)
    ).pipe(Effect.map((joined) => joined.map((row) => windowRow(row, compiled.edges))));
  });

/**
 * Run a read once over an **external row source** — the server-fallthrough
 * tier (ADR-0025) and the derived REST handlers alike: the root window is
 * fetched first, then the edge subsets its rows pin in one batch
 * (`Related.queryVia`: `id IN (…)` for `one` edges, `fk IN (…)` for `many`,
 * ADR-0024's per-parent windows for paginated edges), then the plan's edge
 * windows are applied. One plan, one join, whichever source answers.
 * Compiling the read happens inside the effect, so a read the graph
 * refuses (an unknown edge) is a defect of the effect, not of the caller.
 */
export const runVia = <E>(
  fetch: (
    subsets: ReadonlyArray<Subset.Subset>
  ) => Effect.Effect<ReadonlyArray<Related.SourcedRow>, E>,
  nodes: Node.NodeRegistry,
  read: Read
): Effect.Effect<ReadonlyArray<Related.RelatedRow>, E> =>
  Effect.suspend(() => runPlanVia(fetch, nodes, plan(nodes, read)));

/**
 * {@link runVia} over an already-compiled plan, for a caller that compiled
 * the read for its own purposes (the Client's coverage check keys its
 * ledger by the plan's root window) so the read is compiled once.
 */
export const runPlanVia = <E>(
  fetch: (
    subsets: ReadonlyArray<Subset.Subset>
  ) => Effect.Effect<ReadonlyArray<Related.SourcedRow>, E>,
  nodes: Node.NodeRegistry,
  compiled: Plan
): Effect.Effect<ReadonlyArray<Related.RelatedRow>, E> =>
  Related.queryVia(
    fetch,
    nodes.collections,
    compiled.root.collection,
    compiled.root,
    edgeSelects(compiled)
  ).pipe(Effect.map((rows) => applyWindows(compiled, rows)));

/**
 * Observe a read over the local view: emits current rows now and re-emits
 * as the root window or any included edge's rows change. A read of the
 * view that fails ends the stream with its {@link ClientView.ClientViewError}.
 */
export const observe = (
  view: ClientView.Reader,
  nodes: Node.NodeRegistry,
  read: Read
): Stream.Stream<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError> =>
  Stream.suspend(() => {
    const compiled = plan(nodes, read);
    if (Array.isReadonlyArrayEmpty(compiled.edges)) {
      return view
        .observe(compiled.root)
        .pipe(Stream.map((rows) => rows.map((row) => ({ ...row, related: {} }))));
    }
    return Related.observe(
      view,
      nodes.collections,
      read.collection,
      compiled.root,
      edgeSelects(compiled)
    ).pipe(Stream.map((rows) => rows.map((row) => windowRow(row, compiled.edges))));
  });

// ─── Query services ──────────────────────────────────────────────────────────

export type { ArgsCodec, ArgsInput, ArgsSchema } from "./internal/Args.js";

/** The type id of a {@link Service} class. */
export const TypeId = "~@thomasfosterau/legation/Query" as const;

/** What a {@link Service}'s rows resolve to by default: the rows the registered graph types its read with. */
export type RowsOf<R extends Read> = ReadonlyArray<Client.ResolvedRow<R>>;

/** A {@link Service}'s answer: its rows and how complete they are (`Client.Answer`). */
export interface Answer<Success> {
  /** The rows, as the class's `get` resolves them. */
  readonly rows: Success;
  /** Whether {@link rows} are all the rows the read selects, or possibly fewer. */
  readonly completeness: Client.Completeness;
}

/**
 * A read class, as {@link Service} returns it, with the typed statics Effect
 * UI's `Query.StreamService` has. Each runs through the `Client.Client` in
 * context; the engine is its fetcher.
 */
export interface Service<
  in out Self,
  in out Name extends string,
  in out Args extends ArgsCodec,
  in out R extends Read,
  in out Success,
> {
  new (_: never): { readonly [TypeId]: Self };
  readonly [TypeId]: typeof TypeId;
  /** The read's name. */
  readonly key: Name;
  /** The args Schema: the one given, or the struct a fields record makes. */
  readonly args: Args;
  /** The Schema the rows are decoded with, when one was given. */
  readonly success: Schema.Codec<Success, any> | undefined;
  /** How long the read's windows are held once nothing observes or pins them. */
  readonly idleTimeToLive: Duration.Duration | undefined;
  /** **Extension:** the declarative read for one call's args. */
  read(args: Args["Type"]): R;
  /** One read, as `Client.query`: from the replica when a subscription covers it, else the server. */
  get(args: Args["Type"]): Effect.Effect<Success, ClientView.ClientViewError, Client.Client>;
  /**
   * Observe the read, as `Client.observe`: each emission a `Success`, and a
   * failure of the view a `Failure` that ends the stream. Observing
   * registers the read's windows for the stream's lifetime.
   */
  changes(
    args: Args["Type"]
  ): Stream.Stream<
    AsyncResult.AsyncResult<Success, ClientView.ClientViewError>,
    never,
    Client.Client
  >;
  /**
   * The replica's current answer, registering no window: a `Success` over
   * the rows it holds now, or a `Failure` when the view fails to read them.
   */
  peek(
    args: Args["Type"]
  ): Effect.Effect<
    AsyncResult.AsyncResult<Success, ClientView.ClientViewError>,
    never,
    Client.Client
  >;
  /**
   * Register the read's windows now and hold them for its idle time to live,
   * so a read that follows within it answers from synced rows.
   */
  prefetch(args: Args["Type"]): Effect.Effect<void, ClientView.ClientViewError, Client.Client>;
  /**
   * Pull now, so every registered window, this read's included, catches up
   * with the server. Over a Client connected to an engine elsewhere the host
   * pulls on its own, and this does nothing. `args` is accepted for Effect
   * UI's shape; a pull covers every window.
   */
  invalidate(args?: Args["Type"]): Effect.Effect<void, ClientView.ClientViewError, Client.Client>;
  /** **Extension:** {@link get} with its completeness, as `Client.answer`. */
  answer(
    args: Args["Type"]
  ): Effect.Effect<Answer<Success>, ClientView.ClientViewError, Client.Client>;
  /** **Extension:** {@link changes} with each emission's completeness, as `Client.observeAnswers`. */
  changesWithCompleteness(
    args: Args["Type"]
  ): Stream.Stream<
    AsyncResult.AsyncResult<Answer<Success>, ClientView.ClientViewError>,
    never,
    Client.Client
  >;
  /** **Extension:** pin the read's windows beyond any observer, as `Client.subscribe`. */
  subscribe(args: Args["Type"]): Effect.Effect<void, ClientView.ClientViewError, Client.Client>;
  /** **Extension:** release one pin, as `Client.unsubscribe`, held for the idle time to live. */
  unsubscribe(args: Args["Type"]): Effect.Effect<void, ClientView.ClientViewError, Client.Client>;
  /**
   * **Extension:** how many rows the read's root window matches on the
   * server, as the last pull reported it (`Client.totalOf`), or `undefined`.
   */
  total(args: Args["Type"]): Effect.Effect<number | undefined, never, Client.Client>;
  /**
   * The rows, streamed as `Client.observe` streams them, for `Client.observe`.
   *
   * @internal
   */
  "~rows"(
    args: Args["Type"],
    options?: Client.ReadOptions
  ): Stream.Stream<Success, ClientView.ClientViewError, Client.Client>;
  /**
   * The answers, streamed as `Client.observeAnswers` streams them, for `Client.observeAnswers`.
   *
   * @internal
   */
  "~answers"(
    args: Args["Type"],
    options?: Client.ReadOptions
  ): Stream.Stream<Answer<Success>, ClientView.ClientViewError, Client.Client>;
}

/** Any {@link Service} class. */
export type AnyService = Service<any, any, any, any, any>;

/** Whether a value is a {@link Service} class. */
export const isService = (input: unknown): input is AnyService =>
  Predicate.hasProperty(input, TypeId);

/** The decoded args of a {@link Service} class. */
export type ArgsOf<S> = S extends Service<any, any, infer Args, any, any> ? Args["Type"] : never;

/** The declarative read a {@link Service} class makes. */
export type ReadOf<S> = S extends Service<any, any, any, infer R, any> ? R : never;

/** The rows a {@link Service} class resolves to. */
export type SuccessOf<S> = S extends Service<any, any, any, any, infer Success> ? Success : never;

/** The options {@link Service} takes. */
export interface ServiceOptions<In extends ArgsInput, R extends Read, Success> {
  /** A fields record or any Schema; an empty struct when omitted. */
  readonly args?: In | undefined;
  /** **Extension:** the declarative read for one call's args (Effect UI's `toLayer` fetcher). */
  readonly read: (args: ArgsSchema<In>["Type"]) => R & Validate<Client.Registered, R>;
  /**
   * A Schema to decode the rows with. Omitted, the rows are the ones the
   * registered graph types the read with (`Client.ResolvedRow`), undecoded.
   * A decode failure is a `QueryError`.
   */
  readonly success?: Schema.Codec<Success, any> | undefined;
  /**
   * How long the read's windows are held once nothing observes or pins
   * them, overriding the Client's `idleTimeToLive`.
   */
  readonly idleTimeToLive?: Duration.Input | undefined;
}

/** A stream of values as `AsyncResult`s: a `Success` each, a `Failure` that ends it. */
const asResults = <A>(
  stream: Stream.Stream<A, ClientView.ClientViewError, Client.Client>
): Stream.Stream<AsyncResult.AsyncResult<A, ClientView.ClientViewError>, never, Client.Client> =>
  stream.pipe(
    Stream.map((value) => AsyncResult.success<A, ClientView.ClientViewError>(value)),
    Stream.catch((error) => Stream.make(AsyncResult.fail<ClientView.ClientViewError, A>(error)))
  );

/** Run with the `Client` in context. */
const withClient = <A, E>(
  transform: (client: Client.Client) => Effect.Effect<A, E>
): Effect.Effect<A, E, Client.Client> => Effect.flatMap(ClientService, transform);

/** Stream with the `Client` in context. */
const streamWithClient = <A, E>(
  transform: (client: Client.Client) => Stream.Stream<A, E>
): Stream.Stream<A, E, Client.Client> => Stream.unwrap(Effect.map(ClientService, transform));

/**
 * Define a read class, shaped like Effect UI's `Query.Service` (its
 * `StreamService`, since a live read stays fresh while observed):
 *
 * ```ts
 * class OpenTodos extends Query.Service<OpenTodos>()("todos/Open", {
 *   args: { listId: Schema.String },
 *   read: ({ listId }) => ({ collection: "todos", where: { listId, done: false } }),
 * }) {}
 *
 * const rows = yield* OpenTodos.get({ listId: "l1" });
 * ```
 *
 * `read` takes the place of Effect UI's `toLayer` fetcher: the engine is the
 * fetcher, so the class needs no layer. Its result is checked against the
 * registered graph (`Validate`) and types the rows. Effect UI's `staleTime`,
 * `refetchInterval` and `persist` have no counterpart: a live read is fresh
 * while observed, and always persisted.
 *
 * `Client.query`, `Client.observe` and the framework hooks take the class
 * with its args too.
 */
export const Service: <Self>() => <
  const Name extends string,
  const In extends ArgsInput = NoArgs,
  const R extends Read = Read,
  Success = RowsOf<R>,
>(
  name: Name,
  options: ServiceOptions<In, R, Success>
) => Service<Self, Name, ArgsSchema<In>, R, Success> =
  () =>
  (name: string, options: ClassOptions): any => {
    // Built at runtime from the options its declared type reads, as Effect
    // UI's is, so the implementation is `any` beneath that declaration. Its
    // rows are the graph's (the trust `Client.query` places in them) or
    // decoded by `success`.
    const readOf = (value: unknown): Read => options.read(value);
    return queryClass(name, options, readOf, {
      now: (_client, value) => Effect.sync(() => readOf(value)),
      follow: (_client, value, transform) =>
        Stream.unwrap(Effect.sync(() => transform(readOf(value)))),
    });
  };

/** The options of a read class, as its builders see them beneath their declared types. */
interface ClassOptions {
  readonly args?: ArgsInput | undefined;
  readonly read: (args: any) => Read;
  readonly success?: Schema.Codec<unknown, any> | undefined;
  readonly idleTimeToLive?: Duration.Input | undefined;
}

/** Where a read class's statics find the read for a call: now, or followed as it changes. */
interface ReadSource {
  readonly now: (client: Client.Client, args: unknown) => Effect.Effect<Read>;
  readonly follow: <A, E>(
    client: Client.Client,
    args: unknown,
    f: (read: Read) => Stream.Stream<A, E>
  ) => Stream.Stream<A, E>;
}

/** The rows a read resolved to, as the array they always are. */
const rowsOf = (rows: unknown): ReadonlyArray<unknown> => (Array.isArray(rows) ? rows : []);

/** Split rows into pages. */
type Paginate = (rows: unknown) => ReadonlyArray<ReadonlyArray<unknown>>;

/** The decoders a read class shares: rows through `success`, then split into pages when paged. */
const decoders = (
  name: string,
  success: Schema.Codec<unknown, any> | undefined,
  paginate: Option.Option<Paginate>
) => {
  const decodeRows = (rows: unknown): Effect.Effect<unknown, QueryError> =>
    success === undefined
      ? Effect.succeed(rows)
      : Schema.decodeUnknownEffect(success)(rows).pipe(
          Effect.mapError(
            (cause) =>
              new QueryError({
                message: `Rows of "${name}" failed to decode`,
                query: name,
                cause,
              })
          )
        );
  const decode = (rows: unknown): Effect.Effect<unknown, QueryError> =>
    Option.match(paginate, {
      onNone: () => decodeRows(rows),
      onSome: (split) => Effect.map(decodeRows(rows), split),
    });
  const decodeAnswer = (answer: {
    readonly rows: unknown;
    readonly completeness: Client.Completeness;
  }): Effect.Effect<Answer<unknown>, QueryError> =>
    Effect.map(decode(answer.rows), (rows) => ({ rows, completeness: answer.completeness }));
  return { decodeRows, decode, decodeAnswer };
};

/** The idle time to live a class was given, and the read options that carry it. */
const idleOf = (input: Duration.Input | undefined) => {
  const idleTimeToLive = input === undefined ? undefined : Duration.fromInputUnsafe(input);
  return { idleTimeToLive, readOptions: Defined.fields({ idleTimeToLive }) };
};

/**
 * A read class's statics, over a {@link ReadSource}: the plain class reads
 * one fixed read, an infinite class the window its page count asks for.
 */
const queryClass = (
  name: string,
  options: ClassOptions,
  readOf: (args: unknown) => Read,
  source: ReadSource,
  paginate: Option.Option<Paginate> = Option.none()
) => {
  const args = argsSchemaOf(options.args);
  const success = options.success;
  const { idleTimeToLive, readOptions } = idleOf(options.idleTimeToLive);
  const { decode, decodeAnswer } = decoders(name, success, paginate);
  const withRead = <A, E>(
    value: unknown,
    transform: (client: Client.Client, read: Read) => Effect.Effect<A, E>
  ): Effect.Effect<A, E, Client.Client> =>
    withClient((client) =>
      Effect.flatMap(source.now(client, value), (read) => transform(client, read))
    );
  class QueryService {
    static readonly [TypeId] = TypeId;
    static readonly key = name;
    static readonly args = args;
    static readonly success = success;
    static readonly idleTimeToLive = idleTimeToLive;
    static read(value: unknown): Read {
      return readOf(value);
    }
    static get(value: unknown) {
      return withRead(value, (client, read) => client.query(read).pipe(Effect.flatMap(decode)));
    }
    static answer(value: unknown) {
      return withRead(value, (client, read) =>
        client.answer(read).pipe(Effect.flatMap(decodeAnswer))
      );
    }
    static "~rows"(value: unknown, override: Client.ReadOptions = readOptions) {
      return streamWithClient((client) =>
        source.follow(client, value, (read) =>
          client.observe(read, override).pipe(Stream.mapEffect(decode))
        )
      );
    }
    static "~answers"(value: unknown, override: Client.ReadOptions = readOptions) {
      return streamWithClient((client) =>
        source.follow(client, value, (read) =>
          client.observeAnswers(read, override).pipe(Stream.mapEffect(decodeAnswer))
        )
      );
    }
    static changes(value: unknown) {
      return asResults(QueryService["~rows"](value));
    }
    static changesWithCompleteness(value: unknown) {
      return asResults(QueryService["~answers"](value));
    }
    static peek(value: unknown) {
      return withRead(value, (client, read) =>
        run(client.view, client.nodes, read).pipe(
          Effect.flatMap(decode),
          Effect.match({
            onFailure: (error) => AsyncResult.fail<ClientView.ClientViewError, unknown>(error),
            onSuccess: (rows) => AsyncResult.success<unknown, ClientView.ClientViewError>(rows),
          })
        )
      );
    }
    static prefetch(value: unknown) {
      return withRead(value, (client, read) =>
        client.subscribe(read).pipe(Effect.andThen(client.unsubscribe(read, readOptions)))
      );
    }
    static invalidate(_value?: unknown) {
      return withClient((client) => client.view.pull ?? Effect.void);
    }
    static subscribe(value: unknown) {
      return withRead(value, (client, read) => client.subscribe(read));
    }
    static unsubscribe(value: unknown) {
      return withRead(value, (client, read) => client.unsubscribe(read, readOptions));
    }
    static total(value: unknown) {
      return withClient((client) =>
        Effect.suspend(() => client.totalOf(plan(client.nodes, readOf(value)).root))
      );
    }
  }
  return QueryService;
};

// ─── Infinite reads ──────────────────────────────────────────────────────────

/** The type id an {@link InfiniteService} class carries beside {@link TypeId}. */
export const InfiniteTypeId = "~@thomasfosterau/legation/Query/Infinite" as const;

/**
 * Whether an infinite read holds more pages to load, shaped like Effect UI's
 * `Query.More`:
 *
 * - `End`: the window holds every row the read selects.
 * - `Available`: another page may exist, and nothing is loading it.
 * - `Loading`: a load more is resolving.
 * - `Failed`: the last load more failed with `error`. The pages held before
 *   it stay; the next load more or reset clears it.
 */
export type More<E> =
  | { readonly _tag: "End" }
  | { readonly _tag: "Available" }
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failed"; readonly error: E };

/** What an infinite read's `loadMore` resolves with: every page held, and whether there is a next one. */
export interface LoadedMore<Page> {
  readonly pages: ReadonlyArray<Page>;
  readonly hasMore: boolean;
}

/** An infinite read as a view shows it (Effect UI's `InfiniteData`): its rows, its pages and its paging state. */
export interface InfiniteData<Item, E = ClientView.ClientViewError> {
  /** Every page's rows, in order. */
  readonly items: ReadonlyArray<Item>;
  /** The rows split by page size. */
  readonly pages: ReadonlyArray<ReadonlyArray<Item>>;
  readonly more: More<E>;
}

/**
 * An infinite read class, as {@link InfiniteService} returns it: a
 * {@link Service} whose success is its pages, with Effect UI's
 * `Query.InfiniteService` statics `loadMore`, `reset` and `items`.
 */
export interface InfiniteService<
  in out Self,
  in out Name extends string,
  in out Args extends ArgsCodec,
  in out R extends Read,
  in out Item,
> extends Service<Self, Name, Args, R, ReadonlyArray<ReadonlyArray<Item>>> {
  readonly [InfiniteTypeId]: typeof InfiniteTypeId;
  /** Rows per page: the window grows by this on each load more. */
  readonly pageSize: number;
  /**
   * Widen the read's window by one page, and resolve with every page it
   * then holds and whether there is a next one. **Extension:** a load more
   * widens one window (ADR-0024) instead of fetching a separate page, so
   * every observer of the read at these args sees the new page.
   *
   * It fails with the read's error, keeping the pages held before it; the
   * next load more tries again. At the end it widens past the last row,
   * which costs a read and changes nothing.
   */
  loadMore(
    args: Args["Type"]
  ): Effect.Effect<LoadedMore<ReadonlyArray<Item>>, ClientView.ClientViewError, Client.Client>;
  /** Collapse the read at these args back to its first page. */
  reset(args: Args["Type"]): Effect.Effect<void, never, Client.Client>;
  /** The rows of a page array, in order. */
  items(pages: ReadonlyArray<ReadonlyArray<Item>>): ReadonlyArray<Item>;
  /**
   * **Extension:** observe the read with its paging state, each emission
   * its {@link InfiniteData}, following the window as loads more and resets
   * resize it. A failed first page is a `Failure` that ends the stream.
   */
  changesWithMore(
    args: Args["Type"]
  ): Stream.Stream<
    AsyncResult.AsyncResult<InfiniteData<Item>, ClientView.ClientViewError>,
    never,
    Client.Client
  >;
  /**
   * {@link changesWithMore}'s values, failing where it emits a `Failure`, for the framework hooks.
   *
   * @internal
   */
  "~infinite"(
    args: Args["Type"]
  ): Stream.Stream<InfiniteData<Item>, ClientView.ClientViewError, Client.Client>;
}

/** Any {@link InfiniteService} class. */
export type AnyInfiniteService = InfiniteService<any, any, any, any, any>;

/** Whether a value is an {@link InfiniteService} class. */
export const isInfiniteService = (input: unknown): input is AnyInfiniteService =>
  Predicate.hasProperty(input, InfiniteTypeId);

/** The row an {@link InfiniteService} class's pages hold. */
export type ItemOf<S> = S extends InfiniteService<any, any, any, any, infer Item> ? Item : never;

/** The options {@link InfiniteService} takes. */
export interface InfiniteServiceOptions<In extends ArgsInput, R extends Read, Item> {
  /** A fields record or any Schema; an empty struct when omitted. */
  readonly args?: In | undefined;
  /**
   * **Extension:** the declarative read for one call's args. Its window
   * (`first`, `after`, `offset`) is the class's to set, so it is ignored.
   */
  readonly read: (args: ArgsSchema<In>["Type"]) => R & Validate<Client.Registered, R>;
  /** Rows per page. Default 20. */
  readonly pageSize?: number | undefined;
  /** A Schema to decode the window's rows with, as {@link ServiceOptions.success}. */
  readonly success?: Schema.Codec<ReadonlyArray<Item>, any> | undefined;
  /** How long the read's windows are held once nothing observes or pins them. */
  readonly idleTimeToLive?: Duration.Input | undefined;
}

/**
 * Each Client's paging states, by class and encoded args: every observer of
 * an infinite read at the same args shares its page count, as Effect UI's
 * cache entry does. A state lives as long as its Client.
 */
const pagingStates = new WeakMap<Client.Client, Map<string, Paging.Paging>>();

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Define an infinite read class, shaped like Effect UI's
 * `Query.InfiniteService`: a read whose window grows a page at a time, for a
 * feed or a "load more" button.
 *
 * ```ts
 * class ListTodos extends Query.InfiniteService<ListTodos>()("todos/List", {
 *   args: { listId: Schema.String },
 *   read: ({ listId }) => ({ collection: "todos", where: { listId }, order: ["id"] }),
 *   pageSize: 20,
 * }) {}
 *
 * const { pages, hasMore } = yield* ListTodos.loadMore({ listId: "l1" });
 * ```
 *
 * Its success is the page array: `get`, `changes` and `peek` return the
 * window's rows split by `pageSize`. Effect UI's `page`, `items`, `key`,
 * `cursor` and `next` have no counterpart: a page is a slice of one window
 * over the read's `order` (ADR-0024), and the window holds no duplicates.
 * Every call at the same args, on the same Client, shares one page count,
 * which `loadMore` raises and `reset` drops to one. `read`, `subscribe` and
 * `total` name the first page's window.
 */
export const InfiniteService: <Self>() => <
  const Name extends string,
  const In extends ArgsInput = NoArgs,
  const R extends Read = Read,
  Item = Client.ResolvedRow<R>,
>(
  name: Name,
  options: InfiniteServiceOptions<In, R, Item>
) => InfiniteService<Self, Name, ArgsSchema<In>, R, Item> =
  () =>
  (name: string, options: ClassOptions & { readonly pageSize?: number | undefined }): any => {
    const pageSize = options.pageSize ?? 20;
    const argsSchema = argsSchemaOf(options.args);
    const encodeArgs = Schema.encodeUnknownSync(argsSchema);
    const { readOptions } = idleOf(options.idleTimeToLive);
    const { decodeRows } = decoders(name, options.success, Option.none());
    const windowOf = (value: unknown, pages: number): Read => {
      const { first: _first, after: _after, offset: _offset, ...base } = options.read(value);
      return { ...base, first: pages * pageSize };
    };
    const chunk: Paginate = (rows) => Array.chunksOf(rowsOf(rows), pageSize);
    const pagingOf = (client: Client.Client, value: unknown) =>
      Effect.gen(function* () {
        const key = encodeJson(encodeArgs(value));
        const byArgs = pagingStates.get(client) ?? new Map<string, Paging.Paging>();
        pagingStates.set(client, byArgs);
        const found = byArgs.get(key);
        if (found !== undefined) return found;
        const paging = yield* Paging.make;

        // Another fiber may have made it while this one yielded.
        const raced = byArgs.get(key);
        if (raced !== undefined) return raced;
        byArgs.set(key, paging);
        return paging;
      });
    const totalOf = (client: Client.Client, value: unknown) =>
      Effect.suspend(() => client.totalOf(plan(client.nodes, windowOf(value, 1)).root));
    const Base = queryClass(
      name,
      options,
      (value) => windowOf(value, 1),
      {
        now: (client, value) =>
          pagingOf(client, value).pipe(
            Effect.flatMap((paging) => SubscriptionRef.get(paging.state)),
            Effect.map((state) => windowOf(value, state.pages))
          ),
        follow: (client, value, transform) =>
          Stream.unwrap(
            Effect.map(pagingOf(client, value), (paging) =>
              Paging.pagesOf(paging).pipe(
                Stream.switchMap((pages) => transform(windowOf(value, pages)))
              )
            )
          ),
      },
      Option.some(chunk)
    );
    // The window, paged: one observation resized in place where the view can.
    const paged = (client: Client.Client, value: unknown, held: Client.ReadOptions = readOptions) =>
      Stream.unwrap(
        Effect.map(pagingOf(client, value), (paging) =>
          Paging.observe(client, paging, {
            read: options.read(value),
            root: plan(client.nodes, windowOf(value, 1)).root,
            pageSize,
            decode: (rows) => Effect.map(decodeRows(rows), rowsOf),
            readOptions: held,
          })
        )
      );
    const infinite = (client: Client.Client, value: unknown) =>
      paged(client, value).pipe(
        Stream.map((window): InfiniteData<unknown> => ({
          items: window.rows,
          pages: chunk(window.rows),
          more:
            window.state.failure !== undefined
              ? { _tag: "Failed", error: window.state.failure.error }
              : window.state.pages !== window.pages
                ? MORE_LOADING
                : Paging.hasMore(window, pageSize)
                  ? MORE_AVAILABLE
                  : MORE_END,
        }))
      );
    return class extends Base {
      static readonly [InfiniteTypeId] = InfiniteTypeId;
      static readonly pageSize = pageSize;
      static loadMore(value: unknown) {
        return withClient((client) =>
          Effect.flatMap(pagingOf(client, value), (paging) =>
            Semaphore.withPermit(
              paging.lock,
              Effect.gen(function* () {
                const pages = (yield* SubscriptionRef.get(paging.state)).pages + 1;
                yield* Paging.setPages(paging, pages);
                const rows = rowsOf(
                  yield* client.query(windowOf(value, pages)).pipe(
                    Effect.flatMap(decodeRows),
                    Effect.tapError((error) => Paging.widenFailed(paging, pages, error))
                  )
                );
                const total = yield* totalOf(client, value);

                return {
                  pages: chunk(rows),
                  hasMore: Paging.hasMore({ rows, pages, total }, pageSize),
                };
              })
            )
          )
        );
      }
      static reset(value: unknown) {
        return withClient((client) =>
          Effect.flatMap(pagingOf(client, value), (paging) => Paging.setPages(paging, 1))
        );
      }
      static override "~rows"(value: unknown, override: Client.ReadOptions = readOptions) {
        return streamWithClient((client) =>
          paged(client, value, override).pipe(
            // A change of paging state alone leaves the rows as they were.
            Stream.changesWith((left, right) => left.rows === right.rows),
            Stream.map((window) => chunk(window.rows))
          )
        );
      }
      static override changes(value: unknown) {
        return asResults(this["~rows"](value));
      }
      static items(pages: ReadonlyArray<ReadonlyArray<unknown>>) {
        return Array.flatten(pages);
      }
      static "~infinite"(value: unknown) {
        return streamWithClient((client) => infinite(client, value));
      }
      static changesWithMore(value: unknown) {
        return asResults(streamWithClient((client) => infinite(client, value)));
      }
    };
  };

const MORE_AVAILABLE: More<never> = { _tag: "Available" };
const MORE_LOADING: More<never> = { _tag: "Loading" };
const MORE_END: More<never> = { _tag: "End" };

// ─── Client side ─────────────────────────────────────────────────────────────

/** Resolve a query's args to the subset the client renders locally. */
export type LocalQuery<Args> = (args: Args) => Subset.Subset;

/** Query definitions paired with their client-side subset factories. */
export interface QueryRegistry {
  readonly queries: ReadonlyMap<string, AnyQuery>;
  readonly locals: ReadonlyMap<string, LocalQuery<any>>;
}

/** Pair query definitions with client subset factories. Duplicate names throw. */
export const registry = (
  entries: ReadonlyArray<{ readonly query: AnyQuery; readonly local: LocalQuery<any> }>
): QueryRegistry => {
  const queries = new Map<string, AnyQuery>();
  const locals = new Map<string, LocalQuery<any>>();
  Array.forEach(entries, ({ query, local }) => {
    if (queries.has(query.name))
      throw new DuplicateNameError({ kind: "query", duplicate: query.name });
    queries.set(query.name, query);
    locals.set(query.name, local);
  });
  return { queries, locals };
};

// ─── Server side ─────────────────────────────────────────────────────────────

/** Resolve a query's args + request identity to the authoritative subset. */
export type ServerQuery<Args> = (
  args: Args,
  context: SyncContext
) => Effect.Effect<Subset.Subset, AuthorizationError>;

/** Resolve a named subscription (name + encoded args) to a server subset. */
export interface QueryResolver {
  readonly resolve: (
    name: string,
    encodedArgs: unknown,
    context: SyncContext
  ) => Effect.Effect<Subset.Subset, AuthorizationError | QueryError>;
}

/** The {@link QueryResolver} service the sync server resolves named subscriptions with. */
export const QueryResolver = Context.Service<QueryResolver>(
  "@thomasfosterau/legation/QueryResolver"
);

/**
 * Build a server resolver from typed entries. Pushed args are untrusted, so
 * each is schema-validated before the server query runs; an unknown name is
 * denied (a `QueryError`).
 */
export const resolver = (
  entries: ReadonlyArray<{ readonly query: AnyQuery; readonly server: ServerQuery<any> }>
): QueryResolver => {
  const map = HashMap.fromIterable(entries.map((entry) => [entry.query.name, entry] as const));
  return {
    resolve: (name, encodedArgs, context) => {
      const found = HashMap.get(map, name);
      if (Option.isNone(found)) {
        return Effect.fail(new QueryError({ message: `Unknown query: ${name}`, query: name }));
      }
      const entry = found.value;
      return Schema.decodeUnknownEffect(entry.query.args)(encodedArgs).pipe(
        Effect.mapError(
          (cause) =>
            new QueryError({ message: `Invalid args for query "${name}"`, query: name, cause })
        ),
        Effect.flatMap((args) => entry.server(args, context))
      );
    },
  };
};
