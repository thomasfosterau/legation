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
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import { identity } from "effect/Function";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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
import * as Predicate from "./Predicate.js";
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
  readonly where?: { readonly [field: string]: Predicate.Literal } | Predicate.Predicate;
  readonly include?: { readonly [edge: string]: true | IncludeOptions };
  readonly order?: ReadonlyArray<string>;
  readonly first?: number;
  readonly after?: string;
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

/** A read's equality `where`, each key checked against the node's row fields. */
type CheckWhere<N extends Node.AnyNode, W> = W extends Predicate.Predicate
  ? unknown
  : {
      readonly [F in LiteralKeys<W>]: F extends Node.FieldOf<N>
        ? W[F]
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
  return P.isString(first) ? named(first, args ?? Schema.Unknown) : first;
}

/** Parse `order` tokens ("name", "-createdAt") into sort terms. */
const orderBy = Subset.parseOrder;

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

/** A `where` given as a predicate tree, not a field → literal record: it carries a `_tag`. */
const isPredicateWhere = (where: NonNullable<Read["where"]>): where is Predicate.Predicate =>
  "_tag" in where;

/** Compile a `where` to the plan's predicate representation. */
const compileWhere = (where: Read["where"]): Predicate.Predicate => {
  if (where === undefined) return Predicate.always;
  if (isPredicateWhere(where)) return where;
  const terms = R.toEntries(where).map(([field, value]) => Predicate.eq(field, value));
  const only = terms[0];
  return terms.length === 1 && only !== undefined ? only : Predicate.and(...terms);
};

/** One included edge, compiled: how to join and how to window the result. */
export interface EdgePlan {
  readonly edge: string;
  readonly kind: "one" | "many" | "paginated";
  readonly target: string;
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
 * unknown collection or edge. {@link plan} and {@link tryPlan} are this one
 * check, thrown and failed.
 */
export const planResult = (
  nodes: Node.NodeRegistry,
  read: Read
): Result.Result<Plan, QueryError> => {
  const limit = Option.getOrUndefined(rootLimit(read));
  const root = Subset.make({
    collection: read.collection,
    where: compileWhere(read.where),
    orderBy: orderBy(read.order),
    ...Defined.fields({ limit, cursor: read.after }),
  });
  const includes = R.toEntries(read.include ?? {});
  if (Arr.isReadonlyArrayEmpty(includes)) return Result.succeed({ root, edges: [] });
  const node = nodes.nodes.get(read.collection);
  if (node === undefined) {
    return Result.fail(
      new QueryError({
        message: `Unknown collection for include: ${read.collection}`,
        query: read.collection,
      })
    );
  }
  return Result.all(
    Arr.map(includes, ([name, options]): Result.Result<EdgePlan, QueryError> => {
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
        kind: edge._tag,
        target: edge.target,
        ...Defined.fields({ first: window.first }),
        order: P.isTagged(edge, "paginated") ? orderBy(edge.order) : [],
      });
    })
  ).pipe(Result.map((edges) => ({ root, edges })));
};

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
  (a, b) => {
    // The first term whose fields differ decides; equal on every term is a tie.
    const decided = Arr.findFirst(edgePlan.order, (term) => {
      // SAFETY: only the type changes, so that `<` type-checks: the raw field
      // literals (ADR-0028) are compared as JavaScript compares them.
      const left = Predicate.fieldValue(a, term.field) as string | number;
      // SAFETY: as for `left`.
      const right = Predicate.fieldValue(b, term.field) as string | number;
      if (left === right) return Option.none();
      const ascending = left < right;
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
  if (Arr.isReadonlyArrayNonEmpty(edgePlan.order)) {
    rows = Arr.sort(rows, edgeOrder(edgePlan));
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
  Arr.forEach(edges, (edgePlan) => {
    const value = related[edgePlan.edge];
    if (!Array.isArray(value)) return;
    if (edgePlan.first === undefined && Arr.isReadonlyArrayEmpty(edgePlan.order)) return;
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
    if (Arr.isReadonlyArrayEmpty(compiled.edges)) {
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
    if (Arr.isReadonlyArrayEmpty(compiled.edges)) {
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
    if (Arr.isReadonlyArrayEmpty(compiled.edges)) {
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
export const isService = (u: unknown): u is AnyService => P.hasProperty(u, TypeId);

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
  f: (client: Client.Client) => Effect.Effect<A, E>
): Effect.Effect<A, E, Client.Client> => Effect.flatMap(ClientService, f);

/** Stream with the `Client` in context. */
const streamWithClient = <A, E>(
  f: (client: Client.Client) => Stream.Stream<A, E>
): Stream.Stream<A, E, Client.Client> => Stream.unwrap(Effect.map(ClientService, f));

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
  (
    name: string,
    options: {
      readonly args?: ArgsInput | undefined;
      readonly read: (args: any) => Read;
      readonly success?: Schema.Codec<unknown, any> | undefined;
      readonly idleTimeToLive?: Duration.Input | undefined;
    }
  ): any => {
    // Built at runtime from the options its declared type reads, as Effect
    // UI's is, so the implementation is `any` beneath that declaration. Its
    // rows are the graph's (the trust `Client.query` places in them) or
    // decoded by `success`.
    const args = argsSchemaOf(options.args);
    const success = options.success;
    const idleTimeToLive =
      options.idleTimeToLive === undefined
        ? undefined
        : Duration.fromInputUnsafe(options.idleTimeToLive);
    const readOptions = Defined.fields({ idleTimeToLive });
    const readOf = (value: unknown): Read => options.read(value);
    const decode = (rows: unknown): Effect.Effect<unknown, QueryError> =>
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
    const decodeAnswer = (answer: {
      readonly rows: unknown;
      readonly completeness: Client.Completeness;
    }): Effect.Effect<Answer<unknown>, QueryError> =>
      Effect.map(decode(answer.rows), (rows) => ({ rows, completeness: answer.completeness }));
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
        return withClient((client) => client.query(readOf(value)).pipe(Effect.flatMap(decode)));
      }
      static answer(value: unknown) {
        return withClient((client) =>
          client.answer(readOf(value)).pipe(Effect.flatMap(decodeAnswer))
        );
      }
      static "~rows"(value: unknown, override: Client.ReadOptions = readOptions) {
        return streamWithClient((client) =>
          client.observe(readOf(value), override).pipe(Stream.mapEffect(decode))
        );
      }
      static "~answers"(value: unknown, override: Client.ReadOptions = readOptions) {
        return streamWithClient((client) =>
          client.observeAnswers(readOf(value), override).pipe(Stream.mapEffect(decodeAnswer))
        );
      }
      static changes(value: unknown) {
        return asResults(QueryService["~rows"](value));
      }
      static changesWithCompleteness(value: unknown) {
        return asResults(QueryService["~answers"](value));
      }
      static peek(value: unknown) {
        return withClient((client) =>
          run(client.view, client.nodes, readOf(value)).pipe(
            Effect.flatMap(decode),
            Effect.match({
              onFailure: (error) => AsyncResult.fail<ClientView.ClientViewError, unknown>(error),
              onSuccess: (rows) => AsyncResult.success<unknown, ClientView.ClientViewError>(rows),
            })
          )
        );
      }
      static prefetch(value: unknown) {
        return withClient((client) => {
          const read = readOf(value);
          return client.subscribe(read).pipe(Effect.andThen(client.unsubscribe(read, readOptions)));
        });
      }
      static invalidate(_value?: unknown) {
        return withClient((client) => client.view.pull ?? Effect.void);
      }
      static subscribe(value: unknown) {
        return withClient((client) => client.subscribe(readOf(value)));
      }
      static unsubscribe(value: unknown) {
        return withClient((client) => client.unsubscribe(readOf(value), readOptions));
      }
      static total(value: unknown) {
        return withClient((client) =>
          Effect.suspend(() => client.totalOf(plan(client.nodes, readOf(value)).root))
        );
      }
    }
    return QueryService;
  };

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
  Arr.forEach(entries, ({ query, local }) => {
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
