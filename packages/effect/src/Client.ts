/**
 * Client
 *
 * The one-per-thread object (ADR-0022): it runs many {@link Query} reads
 * and mutations, and **where a read is answered is configuration, never a
 * concept the UI sees**:
 *
 * - {@link make} owns the engine in this thread (store + transport come
 *   from context; the sync loop starts automatically — the class of bug
 *   where an app forgets `runSync` ends here). The loop pulls on poke,
 *   pushes and pulls on reconnect, and pushes each mutation at the end of
 *   the tick it was journaled in, so a burst travels as one push.
 *   `syncLoop.pushDebounce` sets a window instead, or turns auto-push off
 *   (`false`) for a host that pushes by hand.
 * - {@link connect} joins an engine hosted elsewhere — a service worker,
 *   an Electron main process, a daemon — over a `MirrorChannel`; the
 *   machinery behind it (the mirror) is internal vocabulary.
 *
 * Reads are declarative ({@link Query.Read}); **observing subscribes**: a
 * live read registers its windows for the stream's lifetime through a
 * per-window ledger (one voice per window, however many observers), and
 * `subscribe` pins a read's windows — root and, with `include`, edge —
 * beyond any observer. A subscription can also be named by its JSON:API
 * URL (`subscribe(url)`, ADR-0029 section 2) when the Client is built with
 * {@link UrlReads}; the canonical URL is then the subscription's identity
 * for devtools and the façade. Includes resolve through the view's
 * auto-subscribing relational read — host-side on a connected engine,
 * locally on an owned one — with the plan's edge windows applied.
 *
 * **Reads have three tiers and the UI sees none of them** (ADR-0025):
 * `query` answers from the replica when a subscription in this Client's
 * ledger **covers** the read — conjunct subsumption with strict windows
 * (ADR-0029 section 3, `Coverage`); otherwise it falls through to the server — point-in-time,
 * auth-filtered, no CVR, results never entering the replica — degrading
 * back to the local answer when no transport read is available or the
 * server is unreachable (offline-first: local is always an answer).
 * `observe` never falls through: observing subscribes, which IS the
 * upgrade from a one-shot fallthrough to a live, replica-backed read.
 *
 * **An answer can say how complete it is**: `answer` and
 * `observeAnswers` are `query` and `observe` with each answer's
 * {@link Completeness} beside its rows ({@link Answer}). A covered or
 * server-answered read is `"complete"`; an uncovered one answered from the
 * replica (offline, or over a transport without `read`) is `"partial"`: never
 * wider than the policy, but possibly missing rows the server holds.
 */

import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import type * as Accounts from "./Accounts.js";
import * as Attachment from "./Attachment.js";
import * as ClientEngine from "./ClientEngine.js";
import * as ClientStore from "./ClientStore.js";
import * as RpcTransport from "./RpcTransport.js";
import * as Transport from "./Transport.js";
import * as ClientView from "./ClientView.js";
import * as ActivityLog from "./ActivityLog.js";
import * as Coverage from "./Coverage.js";
import { ClientService } from "./internal/ClientService.js";
import * as Grace from "./internal/Grace.js";
import {
  PresenceRejected,
  PresenceUnavailable,
  QueryError,
  StoreError,
  TransportError,
} from "./Errors.js";
import * as Presence from "./Presence.js";
import * as Identity from "./Identity.js";
import * as Ids from "./internal/Ids.js";
import type * as Edge from "./Edge.js";
import * as Mutator from "./Mutator.js";
import { ClientGroupId, type Mutation, MutationId, type RowId } from "./Protocol.js";
import type * as MutationState from "./MutationState.js";
import * as Collection from "./Collection.js";
import type * as Node from "./Node.js";
import * as Query from "./Query.js";
import type * as QueryModule from "./Query.js";
import * as Related from "./Related.js";
import * as Subset from "./Subset.js";
import type { MirrorChannel } from "./MirrorChannel.js";
import * as Mirror from "./Mirror.js";
import * as MirrorProtocol from "./MirrorProtocol.js";

export {
  /**
   * A client group's id: a branded string. Build one from a stored or literal
   * value with `Client.ClientGroupId.make("…")`.
   */
  ClientGroupId,
  /** A mutation's per-client sequence number: a branded number (`Client.MutationId.make(1)`). */
  MutationId,
};

// ─── Typed reads ─────────────────────────────────────────────────────────────

/**
 * The app's node graph, registered once by declaration merging so the
 * surfaces that find the Client in context — the framework hooks
 * (`@thomasfosterau/legation-svelte`'s `useQuery`, `useConnection`) — check
 * reads against it and type their rows by it:
 *
 * ```ts
 * declare module "@thomasfosterau/legation" {
 *   interface Register {
 *     readonly nodes: typeof nodes;
 *   }
 * }
 * ```
 *
 * Unregistered, those surfaces accept any read and resolve it to untyped
 * rows. A Client an app holds directly (`Client.make`, `Client.connect`,
 * `Client.fromView`) is typed by the graph it was built over, registered or
 * not; the {@link Client} service in context is a Client over any graph.
 * Register the graph the app's Client is built over: the hooks trust that
 * the rows the context Client emits are that graph's.
 */
export interface Register {}

/** The graph an app {@link Register}ed, or an erased graph when it registered none. */
export type Registered = Register extends { readonly nodes: infer Graph extends Node.NodeRegistry }
  ? Graph
  : Node.NodeRegistry;

/**
 * An included edge's resolved value: the target row or `null` for `one`, a
 * {@link Related.Linked} row or `null` for `oneOf`, the linked rows for
 * `links`, the target rows otherwise.
 */
export type RelatedOf<Graph extends Node.NodeRegistry, E extends Edge.Edge> =
  E extends Edge.One<infer To>
    ? Node.StoredOf<Node.NodeOf<Graph, To>> | null
    : E extends Edge.OneOf<infer To>
      ? LinkedOf<Graph, To> | null
      : E extends Edge.Links<infer To>
        ? ReadonlyArray<LinkedOf<Graph, To>>
        : E extends Edge.Many<infer To> | Edge.Paginated<infer To> | Edge.Through<infer To>
          ? ReadonlyArray<Node.StoredOf<Node.NodeOf<Graph, To>>>
          : never;

/** A row of any of the node types in `To`, with its type and id. */
type LinkedOf<Graph extends Node.NodeRegistry, To extends string> = To extends string
  ? Related.Linked<To, Node.StoredOf<Node.NodeOf<Graph, To>>>
  : never;

/** The edges a read includes: the literal keys of its `include`. */
type IncludedOf<R> = R extends { readonly include: infer I }
  ? string extends keyof I
    ? never
    : keyof I & string
  : never;

/** A row of a read of node `N`: its row value and the edges the read includes. */
interface TypedRow<Graph extends Node.NodeRegistry, N extends Node.AnyNode, R> {
  readonly id: RowId;
  readonly value: Node.StoredOf<N>;
  readonly related: {
    readonly [E in IncludedOf<R> & Node.EdgeOf<N>]: RelatedOf<Graph, N["edges"][E]>;
  };
}

/**
 * The rows a read resolves to: node values with their included edges.
 *
 * For a read whose `collection` is a literal node of `Graph` (a read declared
 * `as const satisfies Query.Read`, or written inline), `value` is that node's
 * stored row type ({@link Node.StoredOf}: reads do not decode, ADR-0041) and `related` carries exactly the edges the
 * read `include`s: a `one` edge's target row, or `null` when the row it
 * references is absent; a `many` or `paginated` edge's target rows. An edge
 * the read does not include is not on `related`, so reading one is a compile
 * error. `Graph` defaults to the {@link Registered} graph.
 *
 * A read the graph cannot describe statically — `collection` typed `string`,
 * or any read over an erased graph — resolves to the untyped row, `value:
 * unknown` and `related` keyed by `string`; so does `ResolvedRow` with no
 * arguments.
 */
export type ResolvedRow<
  R extends QueryModule.Read = QueryModule.Read,
  Graph extends Node.NodeRegistry = Registered,
> =
  Node.IsTyped<Graph> extends false
    ? Related.RelatedRow
    : R extends QueryModule.Read
      ? string extends R["collection"]
        ? Related.RelatedRow
        : R["collection"] extends Node.TypeOf<Graph>
          ? TypedRow<Graph, Node.NodeOf<Graph, R["collection"]>, R>
          : Related.RelatedRow
      : never;

/** {@link Client.query} of a read class ({@link Query.Service}) and its args: the class's rows. */
export type QueryService = <S extends QueryModule.AnyService>(
  query: S,
  args: QueryModule.ArgsOf<S>
) => Effect.Effect<QueryModule.SuccessOf<S>, ClientView.ClientViewError>;

/** {@link Client.observe} of a read class ({@link Query.Service}) and its args. */
export type ObserveService = <S extends QueryModule.AnyService>(
  query: S,
  args: QueryModule.ArgsOf<S>,
  options?: ReadOptions
) => Stream.Stream<QueryModule.SuccessOf<S>, ClientView.ClientViewError>;

/** {@link Client.answer} of a read class ({@link Query.Service}) and its args. */
export type AnswerService = <S extends QueryModule.AnyService>(
  query: S,
  args: QueryModule.ArgsOf<S>
) => Effect.Effect<QueryModule.Answer<QueryModule.SuccessOf<S>>, ClientView.ClientViewError>;

/** {@link Client.observeAnswers} of a read class ({@link Query.Service}) and its args. */
export type ObserveAnswersService = <S extends QueryModule.AnyService>(
  query: S,
  args: QueryModule.ArgsOf<S>,
  options?: ReadOptions
) => Stream.Stream<QueryModule.Answer<QueryModule.SuccessOf<S>>, ClientView.ClientViewError>;

/**
 * {@link Client.query} over a graph: a read class ({@link Query.Service})
 * with its args, or a declarative read, generic in the read, its rows typed
 * by the graph, for a graph that carries its types; over an erased graph, a
 * read in and untyped rows out.
 */
export type QueryOf<Graph extends Node.NodeRegistry> = QueryService &
  (Node.IsTyped<Graph> extends false
    ? (
        read: QueryModule.Read
      ) => Effect.Effect<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError>
    : <const R extends QueryModule.Read>(
        read: R & QueryModule.Validate<Graph, R>
      ) => Effect.Effect<ReadonlyArray<ResolvedRow<R, Graph>>, ClientView.ClientViewError>);

/** {@link Client.observe} over a graph: as {@link QueryOf}, streaming the rows. */
export type ObserveOf<Graph extends Node.NodeRegistry> = ObserveService &
  (Node.IsTyped<Graph> extends false
    ? (
        read: QueryModule.Read,
        options?: ReadOptions
      ) => Stream.Stream<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError>
    : <const R extends QueryModule.Read>(
        read: R & QueryModule.Validate<Graph, R>,
        options?: ReadOptions
      ) => Stream.Stream<ReadonlyArray<ResolvedRow<R, Graph>>, ClientView.ClientViewError>);

/**
 * Per-read options for {@link Client.observe}, {@link Client.observeAnswers}
 * and {@link Client.unsubscribe}.
 */
export interface ReadOptions {
  /**
   * How long the read's windows are held once this read was the last to
   * release them, overriding the Client's {@link ViewOptions.idleTimeToLive}.
   * Zero releases them at once.
   */
  readonly idleTimeToLive?: Duration.Input;
}

/**
 * How completely an answer holds the rows its read selects: `"complete"` when
 * a pulled subscription covered the read (ADR-0029) or the server answered it
 * (ADR-0025); `"partial"` when an uncovered read was answered from the replica
 * (offline, or no transport `read`), so the server may hold rows it lacks.
 */
export type Completeness = "complete" | "partial";

/**
 * A read's answer with its {@link Completeness}: the rows, typed as
 * {@link ResolvedRow} types them, and whether they are all the rows the read
 * selects.
 *
 * `rows` is exactly what {@link Client.query} resolves to for the same read;
 * `completeness` is a value beside it, so filtering or copying the rows never
 * loses it. `Graph` defaults to the {@link Registered} graph, as
 * {@link ResolvedRow}'s does.
 */
export interface Answer<
  R extends QueryModule.Read = QueryModule.Read,
  Graph extends Node.NodeRegistry = Registered,
> {
  /** The rows the read resolved to: node values with their included edges. */
  readonly rows: ReadonlyArray<ResolvedRow<R, Graph>>;
  /** Whether {@link rows} are all the rows the read selects, or possibly fewer. */
  readonly completeness: Completeness;
}

/**
 * {@link Client.answer} over a graph: as {@link QueryOf}, resolving to the
 * rows with their completeness ({@link Answer}).
 */
export type AnswerOf<Graph extends Node.NodeRegistry> = AnswerService &
  (Node.IsTyped<Graph> extends false
    ? (
        read: QueryModule.Read
      ) => Effect.Effect<Answer<QueryModule.Read, Graph>, ClientView.ClientViewError>
    : <const R extends QueryModule.Read>(
        read: R & QueryModule.Validate<Graph, R>
      ) => Effect.Effect<Answer<R, Graph>, ClientView.ClientViewError>);

/**
 * {@link Client.observeAnswers} over a graph: as {@link ObserveOf}, streaming
 * the rows with their completeness ({@link Answer}).
 */
export type ObserveAnswersOf<Graph extends Node.NodeRegistry> = ObserveAnswersService &
  (Node.IsTyped<Graph> extends false
    ? (
        read: QueryModule.Read,
        options?: ReadOptions
      ) => Stream.Stream<Answer<QueryModule.Read, Graph>, ClientView.ClientViewError>
    : <const R extends QueryModule.Read>(
        read: R & QueryModule.Validate<Graph, R>,
        options?: ReadOptions
      ) => Stream.Stream<Answer<R, Graph>, ClientView.ClientViewError>);

/** {@link Client.subscribe}: a read, a JSON:API URL, or a read class with its args. */
export interface Subscribe {
  (read: QueryModule.Read | string): Effect.Effect<void, ClientView.ClientViewError>;
  <S extends QueryModule.AnyService>(
    query: S,
    args: QueryModule.ArgsOf<S>
  ): Effect.Effect<void, ClientView.ClientViewError>;
}

/** {@link Client.unsubscribe}: as {@link Subscribe}, with the read's options. */
export interface Unsubscribe {
  (
    read: QueryModule.Read | string,
    options?: ReadOptions
  ): Effect.Effect<void, ClientView.ClientViewError>;
  <S extends QueryModule.AnyService>(
    query: S,
    args: QueryModule.ArgsOf<S>,
    options?: ReadOptions
  ): Effect.Effect<void, ClientView.ClientViewError>;
}

/** {@link Client.mutate}: an issued mutation ({@link Mutation.Service}), or a name and its args. */
export interface Mutate {
  (mutation: Mutator.AnyIssued): Effect.Effect<void, ClientView.ClientViewError>;
  /** @deprecated Issue a `Mutation.Service`: `client.mutate(SetTodo.make(args))`. */
  (mutation: string, args: unknown): Effect.Effect<void, ClientView.ClientViewError>;
}

/** {@link Client.mutateWithAck}: as {@link Mutate}, resolving with the authoritative outcome. */
export interface MutateWithAck {
  (
    mutation: Mutator.AnyIssued
  ): Effect.Effect<ClientEngine.MutationOutcome, ClientView.ClientViewError>;
  /** @deprecated Issue a `Mutation.Service`: `client.mutateWithAck(SetTodo.make(args))`. */
  (
    mutation: string,
    args: unknown
  ): Effect.Effect<ClientEngine.MutationOutcome, ClientView.ClientViewError>;
}

/** {@link Client.beginFormMutation}: as {@link Mutate}, under a form client. */
export interface BeginFormMutation {
  (
    form: ClientEngine.FormClient,
    mutation: Mutator.AnyIssued
  ): Effect.Effect<ClientEngine.FormSubmission, ClientView.ClientViewError>;
  /** @deprecated Issue a `Mutation.Service`: `client.beginFormMutation(form, SetTodo.make(args))`. */
  (
    form: ClientEngine.FormClient,
    mutation: string,
    args: unknown
  ): Effect.Effect<ClientEngine.FormSubmission, ClientView.ClientViewError>;
}

/**
 * The one-per-thread object an app reads and writes through (ADR-0022): queries, observed reads,
 * pins, mutations and the identity boundary, whether the engine is owned or hosted elsewhere.
 *
 * `Graph` is the node graph it reads: a Client built over a registry
 * ({@link make}, {@link connect}, {@link fromView}) types each read's rows by
 * it ({@link ResolvedRow}). `Client` alone is a Client over any graph, with
 * untyped rows, and a typed Client is one.
 */
export interface Client<Graph extends Node.NodeRegistry = Node.NodeRegistry> {
  /** The node graph this Client reads (bindings compile plans against it). */
  readonly nodes: Graph;
  /**
   * Run a read once (no subscription), answered from the replica when a
   * subscription covers it and from the server otherwise. The read is checked
   * against the graph ({@link Query.Validate}) and its rows typed by it
   * ({@link ResolvedRow}).
   */
  readonly query: QueryOf<Graph>;
  /**
   * Observe a read: current rows now, re-emitting as they change. The
   * read's windows are registered for the stream's lifetime — observing
   * IS subscribing — and held for the idle time to live after it ends
   * ({@link ReadOptions.idleTimeToLive}), so observing the read again
   * inside that time reuses the synced rows. Checked and typed as
   * {@link Client.query} is. A registration the view refuses, or a read of
   * it that fails, ends the stream with that {@link ClientView.ClientViewError}.
   */
  readonly observe: ObserveOf<Graph>;
  /**
   * Run a read once as {@link Client.query} does, resolving to its rows and
   * their {@link Completeness} ({@link Answer}): `"complete"` when a pulled
   * subscription covered the read or the server answered it, `"partial"` when
   * an uncovered read was answered from the replica (offline, or over a
   * transport without `read`). Checked and typed as {@link Client.query} is.
   *
   * A covered answer is complete only when its rows were read after the pull
   * marks that cover them, so rows that predate the covering pull are never
   * called complete.
   */
  readonly answer: AnswerOf<Graph>;
  /**
   * Observe a read as {@link Client.observe} does, emitting its rows with
   * their {@link Completeness} ({@link Answer}): `"partial"` until a pull
   * covers the read's windows, then the rows again as `"complete"`, and
   * partial again if the cover is lost. Each emission's rows are read after
   * the marks it is judged by. Checked and typed as {@link Client.query} is.
   */
  readonly observeAnswers: ObserveAnswersOf<Graph>;
  /**
   * Pin a read beyond any observer's lifetime: its root window and, for a
   * read with `include`, its edge windows — the same relational
   * registration `observe` runs (ADR-0029 section 2), so a subscription
   * that covers a read really holds the foreign rows rule 4 promises. A
   * string is a JSON:API URL, parsed and canonicalised through the
   * Client's {@link UrlReads}; `subscribe(url)` and `subscribe(read)` of
   * one query share one ledger entry. Pins are counted: release one per
   * subscribe. Fails with a `QueryError` for a URL the Client cannot
   * parse, or any URL when it was built without `urls`, and with the
   * view's error when the view refuses the registration; nothing is
   * registered or counted then, so a later subscribe registers afresh.
   */
  readonly subscribe: Subscribe;
  /**
   * Release one pin of a read. When nothing else holds its windows, they are
   * held for the idle time to live ({@link ReadOptions.idleTimeToLive}) and
   * then unsubscribed, unless the read is observed or pinned again first.
   */
  readonly unsubscribe: Unsubscribe;
  /**
   * The canonical URLs of this Client's explicit pins, in registration
   * order — the subscription identities of ADR-0029 section 2, for
   * devtools. A pin whose read has no URL form (a per-edge window) is not
   * listed; a Client built without {@link UrlReads} lists nothing.
   */
  readonly subscriptions: Effect.Effect<ReadonlyArray<string>>;
  /**
   * The window ledger, for devtools: every read this Client registers (live
   * observers and pins, and released reads held for their idle time to live),
   * now and again whenever an entry moves or a pull lands. Never carries rows.
   */
  readonly ledger: Stream.Stream<ReadonlyArray<LedgerEntry>>;
  /**
   * Which subscription in this Client's ledger covers a read, if any — the
   * check {@link Client.query} makes before answering locally, exposed for
   * devtools (ADR-0029 section 4: "which subscription covered the request
   * is recorded beside it").
   *
   * `options.snapshot`, when given, is the root rows the caller already read for
   * this read (with the subset they are of): the verdict is judged over those rows
   * instead of a fresh read, so a caller that answers from the same rows judges
   * exactly what it answers. A snapshot of any other subset is not used; the
   * verdict then reads its root as usual. Omit it to judge a fresh read.
   *
   * This judges a read before it is answered; {@link Client.answer} and
   * {@link Client.observeAnswers} say how each answer was answered.
   */
  readonly coverageOf: (
    read: QueryModule.Read,
    options?: Coverage.JudgeOptions
  ) => Effect.Effect<Coverage.Verdict>;
  /**
   * A subscription's **total** as the last pull reported it: how many
   * rows its `where` matches on the server, whatever its window. This is what
   * a JSON:API façade over this Client writes as `meta.total` for a read a
   * windowed subscription covers. `undefined` when no pull has reported one,
   * and always over a Client connected to an engine elsewhere (`connect`),
   * whose host holds the totals (`host.engine.totalOf`).
   */
  readonly totalOf: (subset: Subset.Subset) => Effect.Effect<number | undefined>;
  /**
   * Journal a mutation and apply it optimistically; resolves on journal. An
   * issued mutation ({@link Mutation.Service}'s `make`) piped through
   * `Mutation.afterRefetch(budget)` resolves once the pull that covers it
   * has revealed its confirmed rows instead, waiting at most the budget.
   */
  readonly mutate: Mutate;
  /** Like {@link Client.mutate}, resolving with the authoritative outcome. */
  readonly mutateWithAck: MutateWithAck;
  /**
   * The client half of an enhanced form submit (ADR-0030 §4): apply the
   * Mutation optimistically under the form client's id, without journaling it
   * (the form action delivers it), and settle the returned submission on the
   * action's receipt. An acknowledgement parks the effect in the unpulled
   * tail until the pull that covers the form client releases it; a rejection
   * drops it. Over a connected host (`connect`) the host's engine holds the
   * entry and every mirror sees its overlay; a host that predates that
   * answers with a `TransportError`, as does a view that carries no form
   * submit at all.
   */
  readonly beginFormMutation: BeginFormMutation;
  /**
   * The keyed mutation-state map — TanStack Query's
   * `useMutationState` analogue: every journaled mutation's current
   * lifecycle state, current value now then every fold. Works identically
   * over an owned engine and a connected host (ADR-0021).
   */
  readonly mutationStates: Stream.Stream<MutationState.MutationStateMap>;
  /**
   * Adopt an identity, scoping the durable replica to it. **The
   * invariant: a durable replica belongs to exactly one resolved identity,
   * and an identity change is a reset, not a rebase** (CONTEXT.md, "Identity
   * boundary").
   *
   * Call this whenever the app's session changes — signing in, signing out,
   * switching accounts — passing the opaque {@link Identity.Fingerprint} of
   * the new principal (never PII, never a credential; see the type's docs).
   * The engine applies one rule, the same one the store applies at boot:
   *
   * - **Unchanged** — same principal; the replica is untouched. If the server had refused a push
   *   or pull (`Unauthorized`), as after their session expired, the sync loop makes both again.
   * - **Upgrade** — {@link Identity.anonymous} → signed in: the warm replica
   *   survives, with its subscriptions and journal. The rows a public
   *   session synced are a subset of what the new identity may read, so
   *   discarding here would be a pointless cold start on the commonest
   *   first-sign-in path.
   * - **Reset** — every other change, sign-out included: confirmed rows, the
   *   pull cookie and every subscription this Client holds, those held for
   *   their idle time to live included, are dropped at once, and
   *   unpushed journal entries, with whatever `Paced` was still holding, and
   *   the rows of local collections are **quarantined** under the superseded
   *   fingerprint — never discarded (that is the user's data) and never
   *   inherited by the new session (that is a forged write). They become
   *   pushable again only if that identity signs back in; until then only
   *   {@link Client.discardQuarantine} can destroy them. The local rows come
   *   back with that identity too.
   *
   * A reset does not end live {@link Client.observe} streams that are already
   * open — it empties what they observe and releases their windows, so such a
   * stream keeps reading a replica that no longer syncs it. That is the
   * conservative reading of "a reset, not a rebase": the superseded identity's
   * windows are not silently re-registered for the new principal. An app
   * should tear down and re-open its reads across a sign-out, which is what
   * remounting the signed-in UI does anyway.
   *
   * Fails with a `StoreError` on a Client built with {@link connect}: the
   * durable replica belongs to the engine's host, so reset the host's Client.
   * Over several accounts ({@link MakeOptions.accounts}) it moves to another replica instead, which
   * `Accounts.switchTo` does with the choice it needs required.
   *
   * On a store failure the Client shuts until a later call succeeds: reads are
   * empty, mutations fail and nothing syncs, as whose data the store holds is
   * not known.
   */
  readonly reset: (
    identity: Identity.Fingerprint,
    options?: ClientEngine.ResetOptions
  ) => Effect.Effect<ClientEngine.ResetOutcome, ClientView.ClientViewError>;
  /**
   * How often this Client's replica has changed hands (`ClientEngine.identityEpoch`), which
   * `Undo` compares to forget the last user's history. Always the same over {@link connect}.
   */
  readonly identityEpoch: Effect.Effect<ClientEngine.IdentityEpoch>;
  /**
   * For the scope's life, run `check` before each push, pull and server read
   * (`ClientEngine.guardRequests`): the request waits for it, and fails with its error. Does
   * nothing over {@link connect}, whose host makes the requests.
   */
  readonly guardRequests: ClientEngine.ClientEngine["guardRequests"];
  /** The fingerprint this Client's replica is stamped with, if any. */
  readonly identity: Effect.Effect<Identity.Fingerprint | undefined, ClientView.ClientViewError>;
  /**
   * Fingerprints currently holding quarantined write intents, local rows or
   * both — what an app lists to offer "you have unsent changes from a previous
   * session".
   */
  readonly quarantines: Effect.Effect<
    ReadonlyArray<Identity.Fingerprint>,
    ClientView.ClientViewError
  >;
  /** The write intents quarantined under a fingerprint, in causal order. Local rows are not among them. */
  readonly quarantinedMutations: (
    identity: Identity.Fingerprint
  ) => Effect.Effect<ReadonlyArray<Mutation>, ClientView.ClientViewError>;
  /**
   * Destroy a quarantine. The only path that discards a superseded
   * identity's unpushed writes and local rows, and never a side effect of a reset or a boot
   * — an engine that silently threw away a user's unsynced work would be
   * trading one data-loss bug for another.
   */
  readonly discardQuarantine: (
    identity: Identity.Fingerprint
  ) => Effect.Effect<void, ClientView.ClientViewError>;
  /**
   * Join a presence channel's instance on row `id` for the scope's life (ADR-0043): `set` this
   * tab's state, `observe` the other peers'. Fails with `PresenceRejected` when the row is not
   * readable, and with `PresenceUnavailable` when the carrier has no presence (or this Client is a
   * mirror, whose host does not relay presence yet).
   */
  readonly presence: <C extends Presence.AnyChannel>(
    channel: C,
    id: string,
    options?: Presence.JoinOptions
  ) => Effect.Effect<
    Presence.Handle<Presence.StateOf<C>>,
    PresenceUnavailable | PresenceRejected,
    Scope.Scope
  >;
  /**
   * The underlying view — the escape hatch while the ADR-0022 program
   * lands (named-query registration, bindings plumbing).
   */
  readonly view: ClientView.ClientView;
}

/**
 * URL-keyed reads (ADR-0029 section 2): the bridge between a JSON:API URL
 * and a {@link Query.Read}, and the canonical URL that is a subscription's
 * identity. `@thomasfosterau/legation` does not know the URL grammar — effect-jsonapi
 * owns it, behind `@thomasfosterau/legation-jsonapi` (ADR-0006) — so a Client takes this
 * as an option: `JsonApiQuery.urlReads(nodes)` from `@thomasfosterau/legation-jsonapi`
 * builds it from the node graph. A Client built without it fails a URL
 * call with a `QueryError`, never a defect.
 */
export interface UrlReads {
  /** Parse a URL into a read; a `QueryError` names the offending parameter. */
  readonly parse: (url: string) => Effect.Effect<QueryModule.Read, QueryError>;
  /**
   * The canonical URL of a read — one string per plan, whatever spelling
   * the read used. Fails for a read with no URL form (a per-edge window,
   * an `Exists`): such a pin has no URL identity and is not listed by
   * {@link Client.subscriptions}.
   */
  readonly canonical: (read: QueryModule.Read) => Effect.Effect<string, QueryError>;
}

/** Options shared by every way of building a Client. */
export interface ViewOptions {
  /** URL-keyed reads; without them `subscribe(url)` fails with a `QueryError`. */
  readonly urls?: UrlReads;
  /**
   * How long a read's windows are held once nothing observes or pins them,
   * before they are unsubscribed and the next pull drops their rows (time to
   * live; Effect UI's `idleTimeToLive`). Observing or pinning the read again
   * inside this time keeps them, so moving away from a page and straight back
   * neither re-registers nor re-downloads its rows. Timed on the `Clock`.
   * With no read left at all, the last ones' rows stay, and stay up to date, until
   * another read replaces them. A read can override it ({@link ReadOptions}). Defaults to 5 minutes; zero
   * releases at once.
   */
  readonly idleTimeToLive?: Duration.Input;
  /**
   * The carrier and client group presence joins over (ADR-0043); {@link make} sets it. Absent,
   * `presence` fails with `PresenceUnavailable`.
   */
  readonly presence?: Presence.Connection;
}

/** The default {@link ViewOptions.idleTimeToLive}, as Effect UI's. */
const defaultIdleTimeToLive = Duration.minutes(5);

/** One ledger entry: who holds a registration, and what it covers (with its URL identity when known). */
interface Interest extends Coverage.Subscription {
  /** Live observers (a live read without `include`). */
  readonly observers: number;
  /** Explicit pins, counted so release is symmetric with subscribe. */
  readonly pins: number;
  /** When a released entry's idle timer fires, in epoch milliseconds. */
  readonly heldUntil?: number;
}

/** One entry of {@link Client.ledger}: a registered read, who holds it, and whether its rows are in. */
export interface LedgerEntry {
  /** The entry's key: the root window's hash, or its relational key with `include`. */
  readonly key: string;
  /** The root window. */
  readonly root: Subset.Subset;
  /** The edges registered beside it (`include`). */
  readonly edges: ReadonlyArray<Related.EdgeSelect>;
  /** The canonical URL of an explicit pin, when it has one. */
  readonly url: Option.Option<string>;
  /** Live observers holding it. */
  readonly observers: number;
  /** Explicit pins holding it. */
  readonly pins: number;
  /** Released and held: when its idle timer fires, in epoch milliseconds. */
  readonly heldUntil: Option.Option<number>;
  /** Each window it holds, and whether that window's rows are in the replica. */
  readonly windows: ReadonlyArray<Coverage.PulledWindow>;
  /** Its root window is pulled, so reads it covers are answered complete. */
  readonly isPulled: boolean;
  /** The key of the first pulled entry that covers it (itself when pulled), if any. */
  readonly coveredBy: Option.Option<string>;
}

/** What a subscribe or unsubscribe resolved its input to. */
interface Target {
  readonly registration: Coverage.Registration;
  readonly url: Option.Option<string>;
}

type Kind = "observer" | "explicit";

/** One more unit of `kind` on a count that tracks `tracked`. */
const oneMore = (count: number, kind: Kind, tracked: Kind): number =>
  count + (kind === tracked ? 1 : 0);

/** One unit of `kind` fewer on a count that tracks `tracked`, never below zero. */
const oneFewer = (count: number, kind: Kind, tracked: Kind): number =>
  Math.max(0, count - (kind === tracked ? 1 : 0));

/** Nobody holds the entry any more. */
const unheld = (interest: Interest): boolean => interest.observers === 0 && interest.pins === 0;

/**
 * An entry with one unit of `kind` fewer. The canonical URL is a pin's
 * identity, so it goes with the last pin even while observers keep the
 * entry: {@link Client.coverageOf} names only what {@link Client.subscriptions}
 * lists.
 */
const oneFewerOn = (current: Interest, kind: Kind): Interest => {
  const pins = oneFewer(current.pins, kind, "explicit");
  return {
    ...Struct.omit(current, ["url"]),
    observers: oneFewer(current.observers, kind, "observer"),
    pins,
    ...Defined.fields({ url: pins > 0 ? current.url : undefined }),
  };
};

/**
 * The ledger with one unit of `kind` fewer on a registration's entry, and
 * the entry's key when that was its last unit (the entry is gone).
 */
const oneFewerIn = (
  map: Map<string, Interest>,
  registration: Coverage.Registration,
  kind: Kind
): readonly [Option.Option<string>, Map<string, Interest>] => {
  const key = keyOf(registration);
  const current = map.get(key);
  if (current === undefined) return [Option.none(), map];
  const updated = oneFewerOn(current, kind);
  const next = new Map(map);
  if (unheld(updated)) {
    next.delete(key);
    return [Option.some(key), next];
  }
  next.set(key, updated);
  return [Option.none(), next];
};

/** A root-window count with one hold on `root` fewer, dropping the window at zero. */
const oneFewerRoot = (
  map: HashMap.HashMap<string, number>,
  root: Subset.Subset
): HashMap.HashMap<string, number> => {
  const key = Subset.hash(root);
  const count = Option.getOrElse(HashMap.get(map, key), () => 0);
  return count <= 1 ? HashMap.remove(map, key) : HashMap.set(map, key, count - 1);
};

/**
 * The ledger key of a registration: the root window's hash alone, or with
 * its edge selects — the same key the mirror protocol gives a relational
 * registration — so a read with `include` is its own entry beside the
 * plain root, and each entry is what coverage compares against.
 */
const keyOf = (registration: Coverage.Registration): string =>
  Array.isReadonlyArrayEmpty(registration.edges)
    ? Subset.hash(registration.root)
    : MirrorProtocol.relatedKey(
        registration.root.collection,
        registration.root,
        registration.edges
      );

// ─── Answers ──────────────────────────────────────────────────────────

/** An answer over the erased graph: the shape the Client builds before typing it. */
interface UntypedAnswer {
  readonly rows: ReadonlyArray<Related.RelatedRow>;
  readonly completeness: Completeness;
}

/** Rows a pulled subscription covered or the server answered: a complete answer. */
const complete = (rows: ReadonlyArray<Related.RelatedRow>): UntypedAnswer => ({
  rows,
  completeness: "complete",
});

/** Rows the replica answered an uncovered read with: a partial answer. */
const partial = (rows: ReadonlyArray<Related.RelatedRow>): UntypedAnswer => ({
  rows,
  completeness: "partial",
});

const noUrlReads = (url: string): QueryError =>
  new QueryError({
    message:
      "Client.subscribe(url): this Client has no URL reads; build it with `urls` " +
      "(`JsonApiQuery.urlReads(nodes)` from @thomasfosterau/legation-jsonapi) to subscribe by URL",
    query: url,
  });

const noBoundary = <A>(): Effect.Effect<A, StoreError> =>
  Effect.fail(
    new StoreError({
      message:
        "Client.reset: this Client is connected to an engine hosted elsewhere " +
        "(Client.connect), which owns the durable replica. Reset the Client that " +
        "owns the engine — in the service worker or other host — instead.",
    })
  );

/** A read class's options: the call's, else the class's own idle time to live. */
const classOptions = (
  query: QueryModule.AnyService,
  readOptions: ReadOptions | undefined
): ReadOptions | undefined =>
  readOptions ?? Defined.fields({ idleTimeToLive: query.idleTimeToLive });

/** An issued mutation, or the deprecated name and args, as the view's name and args. */
const mutationOf = (
  mutation: Mutator.AnyIssued | string,
  args: unknown
): readonly [string, unknown] =>
  Mutator.isIssued(mutation) ? [mutation.name, mutation.args] : [mutation, args];

/** The ledger as {@link Client.ledger} reports it, from its entries and their pulled summaries. */
const ledgerEntriesOf = (
  entries: ReadonlyArray<readonly [string, Interest, Coverage.Pulled]>
): ReadonlyArray<LedgerEntry> => {
  const scanned = entries.map(([key, interest, pulled]) => [key, { ...interest, pulled }] as const);
  return scanned.map(([key, entry]) => {
    const requested: Coverage.Requested = { root: entry.root, edges: entry.edges, windows: [] };
    return {
      key,
      root: entry.root,
      edges: entry.edges,
      url: Option.fromUndefinedOr(entry.url),
      observers: entry.observers,
      pins: entry.pins,
      heldUntil: Option.fromUndefinedOr(entry.heldUntil),
      windows: entry.pulled.windows,
      isPulled: Coverage.pulledFor(entry, requested),
      coveredBy: Option.map(
        Array.findFirst(
          scanned,
          ([, candidate]) =>
            Coverage.pulledFor(candidate, requested) &&
            Coverage.coversRegistration(candidate, requested)
        ),
        ([covering]) => covering
      ),
    };
  });
};

/** A ledger move, recorded to the current `ActivityLog` when one is enabled. */
const recordRead = (
  tag: "ReadRegistered" | "ReadReleased",
  key: string,
  registration: Coverage.Registration
): Effect.Effect<void> =>
  Effect.asVoid(
    ActivityLog.record(() => ({
      _tag: tag,
      key: ActivityLog.readKey(key),
      collection: registration.root.collection,
    }))
  );

/**
 * Build a Client over any view. The window ledger lives here, so however
 * many observers a window has — and however the view refcounts — the
 * Client speaks with one voice per window: subscribe on first interest,
 * and unsubscribe once the last observer has ended and no explicit pin has
 * remained for the idle time to live ({@link ViewOptions.idleTimeToLive}).
 * The idle timers run detached; {@link make} and {@link connect} cancel them
 * when their scope closes.
 */
export const fromView = <Graph extends Node.NodeRegistry>(
  nodes: Graph,
  view: ClientView.ClientView,
  options: ViewOptions = {}
): Client<Graph> => build(nodes, view, options).client;

/** A Client and the idle timers of its held windows. */
interface Built<Graph extends Node.NodeRegistry> {
  readonly client: Client<Graph>;
  readonly idle: Grace.Grace;
}

/**
 * {@link fromView} in a scope: the idle timers of the Client's held windows
 * are cancelled when the scope closes, so nothing releases through the view
 * after it. Use it over a view whose lifetime is that scope.
 */
export const fromViewScoped = <Graph extends Node.NodeRegistry>(
  nodes: Graph,
  view: ClientView.ClientView,
  options: ViewOptions = {}
): Effect.Effect<Client<Graph>, never, Scope.Scope> =>
  Effect.sync(() => build(nodes, view, options)).pipe(
    Effect.tap(({ idle }) => Effect.addFinalizer(() => idle.cancelAll)),
    Effect.map(({ client }) => client)
  );

const build = <Graph extends Node.NodeRegistry>(
  nodes: Graph,
  view: ClientView.ClientView,
  options: ViewOptions
): Built<Graph> => {
  const urls = options.urls;
  const defaultTtl =
    options.idleTimeToLive === undefined
      ? defaultIdleTimeToLive
      : Duration.fromInputUnsafe(options.idleTimeToLive);
  const ttlOf = (readOptions: ReadOptions | undefined): Duration.Duration =>
    readOptions?.idleTimeToLive === undefined
      ? defaultTtl
      : Duration.fromInputUnsafe(readOptions.idleTimeToLive);
  // The idle timer of each held ledger entry, by its key.
  const idle = Grace.make();
  // One ledger per Client: registrations keyed by `keyOf`, each holding one
  // unit on its root window, whose view registration is made once however
  // many registrations share it. Edge windows are held per registration in
  // a scope of their own.
  const ledger = Ref.makeUnsafe(new Map<string, Interest>());
  // Completed and replaced after every ledger update, so `ledger` readers
  // wait on the one current when they last looked.
  const moved = Ref.makeUnsafe(Deferred.makeUnsafe<void>());
  const signalMoved: Effect.Effect<void> = Effect.suspend(() =>
    Ref.getAndSet(moved, Deferred.makeUnsafe<void>())
  ).pipe(
    Effect.flatMap((done) => Deferred.succeed(done, undefined)),
    Effect.asVoid
  );
  const modifyLedger = <B>(
    transform: (map: Map<string, Interest>) => readonly [B, Map<string, Interest>]
  ): Effect.Effect<B> => Ref.modify(ledger, transform).pipe(Effect.tap(() => signalMoved));
  const roots = Ref.makeUnsafe(HashMap.empty<string, number>());
  const edgeScopes = MutableHashMap.empty<string, Scope.Closeable>();
  // The ledger update and the view registration it decides are one
  // critical section: an unsubscribe interleaved with an in-flight
  // subscribe of the same read would otherwise release before the
  // registration exists, leaking it.
  const lock = Semaphore.makeUnsafe(1);

  // ─── Root windows: one voice per window across every registration ────────

  // A failed registration hands its count back, so the next interest in
  // the window registers it afresh.
  const holdRoot = (root: Subset.Subset): Effect.Effect<void, ClientView.ClientViewError> =>
    Ref.modify(roots, (map) => {
      const key = Subset.hash(root);
      const count = Option.getOrElse(HashMap.get(map, key), () => 0);
      return [count === 0, HashMap.set(map, key, count + 1)] as const;
    }).pipe(
      Effect.flatMap((first) =>
        first
          ? view
              .subscribe(root)
              .pipe(Effect.tapError(() => Ref.update(roots, (map) => oneFewerRoot(map, root))))
          : Effect.void
      )
    );

  const dropRoot = (root: Subset.Subset): Effect.Effect<void> =>
    Ref.modify(roots, (map) => {
      const count = Option.getOrElse(HashMap.get(map, Subset.hash(root)), () => 0);
      return [count === 1, oneFewerRoot(map, root)] as const;
    }).pipe(
      Effect.flatMap((last) => (last ? view.unsubscribe(root).pipe(Effect.ignore) : Effect.void))
    );

  // ─── Edge windows: the relational registration, held open per entry ──────

  // The registration `observe`'s relational read makes (ADR-0029 section 2)
  // without its join — host-side over a connected engine, the reconcile
  // loop over an owned one — kept open in a scope of its own so the foreign
  // windows keep tracking the linkage until the entry is released.
  const openEdges = Effect.fnUntraced(function* (
    key: string,
    registration: Coverage.Registration
  ): Effect.fn.Return<void> {
    const scope = yield* Scope.make();
    const { root, edges } = registration;
    yield* view
      .pinEdges(nodes.collections, root.collection, root, edges)
      .pipe(Scope.provide(scope));
    MutableHashMap.set(edgeScopes, key, scope);
  });

  const closeEdges = (key: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const scope = MutableHashMap.get(edgeScopes, key);
      MutableHashMap.remove(edgeScopes, key);
      return Option.match(scope, {
        onNone: () => Effect.void,
        onSome: (open) => Scope.close(open, Exit.void),
      });
    });

  // ─── The ledger ──────────────────────────────────────────────────────────

  const register = (
    key: string,
    registration: Coverage.Registration
  ): Effect.Effect<void, ClientView.ClientViewError> =>
    holdRoot(registration.root).pipe(
      Effect.andThen(
        Array.isReadonlyArrayEmpty(registration.edges) ? Effect.void : openEdges(key, registration)
      )
    );

  const unregister = (key: string, registration: Coverage.Registration): Effect.Effect<void> =>
    closeEdges(key).pipe(Effect.andThen(dropRoot(registration.root)));

  /**
   * Add one unit of interest; registers with the view when it is the first.
   * A registration the view refuses leaves the ledger as it found it.
   */
  const acquire = (
    registration: Coverage.Registration,
    kind: Kind,
    url: Option.Option<string> = Option.none()
  ): Effect.Effect<void, ClientView.ClientViewError> =>
    Semaphore.withPermit(lock, acquireUnlocked(registration, kind, url));

  // An entry held for its idle time is taken back as it stands: its timer is
  // cancelled, and its registration is still in place.
  const acquireUnlocked = (
    registration: Coverage.Registration,
    kind: Kind,
    url: Option.Option<string>
  ): Effect.Effect<void, ClientView.ClientViewError> =>
    idle.cancel(keyOf(registration)).pipe(Effect.andThen(acquireEntry(registration, kind, url)));

  const acquireEntry = (
    registration: Coverage.Registration,
    kind: Kind,
    url: Option.Option<string>
  ): Effect.Effect<void, ClientView.ClientViewError> =>
    modifyLedger((map) => {
      const key = keyOf(registration);
      const current = map.get(key);
      const known = Option.getOrElse(url, () => current?.url);
      const next = new Map(map).set(key, {
        root: registration.root,
        edges: registration.edges,
        observers: oneMore(current?.observers ?? 0, kind, "observer"),
        pins: oneMore(current?.pins ?? 0, kind, "explicit"),
        ...Defined.fields({ url: known }),
      });
      return [current === undefined ? key : undefined, next] as const;
    }).pipe(
      Effect.flatMap((key) =>
        key === undefined
          ? Effect.void
          : register(key, registration).pipe(
              // The entry is this acquire's own (it was absent, and the lock
              // is held), so taking its one unit back removes it whole.
              Effect.tapError(() =>
                modifyLedger((map) => [undefined, oneFewerIn(map, registration, kind)[1]] as const)
              ),
              Effect.andThen(recordRead("ReadRegistered", key, registration))
            )
      )
    );

  /**
   * Drop one unit of interest. When it was the last, the entry stays in the
   * ledger, registered, for `ttl`, and is then released from the view unless
   * something took it back.
   */
  const release = (
    registration: Coverage.Registration,
    kind: Kind,
    ttl: Duration.Duration
  ): Effect.Effect<void> => Semaphore.withPermit(lock, releaseUnlocked(registration, kind, ttl));

  const releaseUnlocked = (
    registration: Coverage.Registration,
    kind: Kind,
    ttl: Duration.Duration
  ): Effect.Effect<void> =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        modifyLedger((map) => {
          const key = keyOf(registration);
          const current = map.get(key);
          if (current === undefined) return [Option.none<string>(), map] as const;
          const updated = oneFewerOn(current, kind);
          const released = unheld(updated) && !unheld(current);
          return [
            released ? Option.some(key) : Option.none<string>(),
            new Map(map).set(
              key,
              released ? { ...updated, heldUntil: now + Duration.toMillis(ttl) } : updated
            ),
          ] as const;
        })
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          // A zero ttl expires inline, under the lock this release holds; a
          // timer takes the lock when it fires.
          onSome: (key) =>
            Duration.isZero(ttl)
              ? expireUnlocked(key, registration)
              : ActivityLog.record(() => ({
                  _tag: "ReadHeld",
                  key: ActivityLog.readKey(key),
                  collection: registration.root.collection,
                  idleTimeToLive: Duration.toMillis(ttl),
                })).pipe(
                  Effect.andThen(
                    idle.hold(
                      key,
                      ttl,
                      Semaphore.withPermit(lock, expireUnlocked(key, registration))
                    )
                  )
                ),
        })
      )
    );

  /** Release a held entry from the view, unless it was taken back meanwhile. */
  const expireUnlocked = (key: string, registration: Coverage.Registration): Effect.Effect<void> =>
    modifyLedger((map) => {
      const current = map.get(key);
      if (current === undefined || !unheld(current)) return [false, map] as const;
      const next = new Map(map);
      next.delete(key);
      return [true, next] as const;
    }).pipe(
      Effect.flatMap((expired) =>
        expired
          ? unregister(key, registration).pipe(
              Effect.andThen(recordRead("ReadReleased", key, registration))
            )
          : Effect.void
      )
    );

  // ─── The identity boundary ───────────────────────────────────────────────

  /**
   * Drop every registration this Client holds, releasing each through the
   * view exactly as the last observer or pin would. A reset's subscriptions
   * are as much the superseded identity's as its rows: a ledger entry left
   * behind would keep `coverageOf` claiming the new principal's reads are
   * answerable locally, and would re-pull the old windows on the next sync.
   * Roots are deduped the way {@link dropRoot} counts them, so the view hears
   * one release per window however many entries shared it.
   */
  const clearLedger: Effect.Effect<void> = Semaphore.withPermit(
    lock,
    Effect.gen(function* () {
      // Held entries are in the ledger, so they are released below with the rest.
      yield* idle.cancelAll;
      const entries = yield* Ref.getAndSet(ledger, new Map<string, Interest>());
      yield* signalMoved;
      yield* Ref.set(roots, HashMap.empty<string, number>());
      const released = MutableHashSet.empty<string>();
      yield* Effect.forEach(
        entries,
        ([key, interest]) =>
          Effect.gen(function* () {
            yield* closeEdges(key);
            yield* recordRead("ReadReleased", key, interest);
            const root = Subset.hash(interest.root);
            if (MutableHashSet.has(released, root)) return;
            MutableHashSet.add(released, root);
            yield* view.unsubscribe(interest.root).pipe(Effect.ignore);
          }),
        { concurrency: 1, discard: true }
      );
    })
  );

  const boundary = view.identityBoundary;

  // The ledger goes before the engine's own registrations, and after what holds input has journaled
  // it (holds run in the order they were made), so those writes still have a read that covers
  // them. Releasing through the view keeps the counted
  // subscription facade's holds in step, where clearing the engine's
  // registrations underneath it would strand them.
  const reset: Client["reset"] = (identity, resetOptions) =>
    boundary === undefined
      ? noBoundary()
      : boundary
          .beforeReset(clearLedger)
          .pipe(Effect.andThen(boundary.reset(identity, resetOptions)), Effect.scoped);

  // ─── Reads by value or by URL ────────────────────────────────────────────

  const targetOfUrl = (url: string): Effect.Effect<Target, QueryError> =>
    urls === undefined
      ? Effect.fail(noUrlReads(url))
      : Effect.gen(function* () {
          const read = yield* urls.parse(url);
          const plan = yield* Query.tryPlan(nodes, read);

          return {
            registration: Coverage.ofPlan(plan),
            url: Option.some(yield* urls.canonical(read)),
          };
        });

  // A read given by value keeps its URL identity when it has one; a read
  // with no URL form is pinned all the same, without one.
  const targetOfRead = Effect.fnUntraced(function* (
    read: QueryModule.Read
  ): Effect.fn.Return<Target, QueryError> {
    const plan = yield* Query.tryPlan(nodes, read);
    const url =
      urls === undefined ? Option.none<string>() : yield* Effect.option(urls.canonical(read));

    return { registration: Coverage.ofPlan(plan), url };
  });

  const targetOf = (input: QueryModule.Read | string): Effect.Effect<Target, QueryError> =>
    Predicate.isString(input) ? targetOfUrl(input) : targetOfRead(input);

  // ─── The ledger, for devtools ────────────────────────────────────────────

  const ledgerNow: Effect.Effect<ReadonlyArray<LedgerEntry>> = Ref.get(ledger).pipe(
    Effect.flatMap((interests) =>
      Effect.forEach(
        interests,
        ([key, interest]) =>
          view.pulled(key).pipe(Effect.map((pulled) => [key, interest, pulled] as const)),
        { concurrency: 1 }
      )
    ),
    Effect.map(ledgerEntriesOf)
  );

  // A tick now, then one after each ledger update: each tick takes the
  // signal current before its snapshot, so no update after it is missed.
  const ledgerMoves: Stream.Stream<void> = Stream.unfold(
    Option.none<Deferred.Deferred<void>>(),
    (last) =>
      Option.match(last, { onNone: () => Effect.void, onSome: Deferred.await }).pipe(
        Effect.andThen(Ref.get(moved)),
        Effect.map((current) => [undefined, Option.some(current)] as const)
      )
  );

  const ledgerChanges: Stream.Stream<ReadonlyArray<LedgerEntry>> = Stream.merge(
    ledgerMoves,
    view.pulledChanges ?? Stream.empty
  ).pipe(Stream.mapEffect(() => ledgerNow));

  // ─── Coverage ────────────────────────────────────────────────────────────

  // The ledger's entries with their pulled summaries, the read's own
  // registration beside them when the ledger does not hold it (a live read
  // with `include` registers through the view's relational read).
  const entriesOf = (own?: Coverage.Registration): Effect.Effect<ReadonlyArray<Coverage.Entry>> =>
    Ref.get(ledger).pipe(
      Effect.flatMap((interests) =>
        Effect.forEach(
          own === undefined || interests.has(keyOf(own))
            ? [...interests.values()]
            : [...interests.values(), own],
          (interest) =>
            view
              .pulled(keyOf(interest))
              .pipe(Effect.map((pulled): Coverage.Entry => ({ ...interest, pulled }))),
          { concurrency: 1 }
        )
      )
    );

  // One rule, one scan: the first pulled ledger entry (in registration order)
  // that covers the read, under `Coverage`. The read's root rows are read from
  // the view, so the edge windows it links to are the ones judged. An
  // entry whose windows the read needs and the replica does not hold yet covers
  // nothing: the read goes to the server. A failed read of the rows is uncovered.
  const verdictOf = (
    plan: Query.Plan,
    rowsOf: Coverage.RowsOf<ClientView.ClientViewError> = view.query
  ): Effect.Effect<Coverage.Verdict> =>
    Coverage.requestedOf(nodes.collections, plan, rowsOf).pipe(
      Effect.zipWith(entriesOf(), (requested, entries) => Coverage.verdictOf(entries, requested)),
      Effect.catchTag(
        ["MutatorError", "StoreError", "TransportError", "SyncRejectedError", "QueryError"],
        () => Effect.succeed<Coverage.Verdict>({ _tag: "Uncovered" })
      )
    );

  // The replica's answer to a read when a pulled subscription covers it
  // (ADR-0029), which is complete; `None` when nothing covers it. The
  // marks are read first, then the rows: a pull marks its windows only after
  // its rows are in the replica, so rows read after a mark says pulled are at
  // least that pull's, and rows read before it are never called complete.
  // The verdict is judged over those earlier marks and the root rows just
  // read, which the answer is joined from, so a root row whose edge windows
  // were not pulled when the marks were read uncovers the read; edge
  // rows `answerOf` reads come after the marks too. The root is read once,
  // and a failed read of it, or of the edge rows, is uncovered.
  const coveredAnswer = <R extends ClientEngine.LocalRow>(
    compiled: Query.Plan,
    own: Option.Option<Coverage.Registration>,
    rowsNow: Effect.Effect<ReadonlyArray<R>, ClientView.ClientViewError>,
    answerOf: (
      rows: ReadonlyArray<R>
    ) => Effect.Effect<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError>
  ): Effect.Effect<Option.Option<ReadonlyArray<Related.RelatedRow>>> =>
    entriesOf(Option.getOrUndefined(own)).pipe(
      Effect.flatMap((entries) =>
        Effect.option(rowsNow).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeedNone,
              onSome: (rows) =>
                Coverage.requestedOf(
                  nodes.collections,
                  compiled,
                  Coverage.snapshotOf({ subset: compiled.root, rows }, view.query)
                ).pipe(
                  Effect.option,
                  Effect.flatMap((requested) =>
                    Option.exists(requested, (request) =>
                      Predicate.isTagged(Coverage.verdictOf(entries, request), "Covered")
                    )
                      ? Effect.option(answerOf(rows))
                      : Effect.succeedNone
                  )
                ),
            })
          )
        )
      )
    );

  // A live read's answers. An emitted array may predate the pull that
  // covers the read, and a pull's tick may arrive before its rows, so no
  // emitted array is called complete as it stands: on each emission and each
  // `pulledChanges` tick the read is answered again by `covered`, and while
  // that finds it uncovered the emitted rows go out as partial. A tick emits
  // only when the completeness moved: a fresh complete answer, or the last
  // complete answer's rows, out again as partial once they are uncovered.
  const answersOf = (
    sources: Stream.Stream<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError>,
    covered: Effect.Effect<Option.Option<ReadonlyArray<Related.RelatedRow>>>
  ): Stream.Stream<UntypedAnswer, ClientView.ClientViewError> =>
    Stream.merge(
      sources.pipe(Stream.map(Option.some)),
      (view.pulledChanges ?? Stream.empty).pipe(
        Stream.as(Option.none<ReadonlyArray<Related.RelatedRow>>())
      ),
      { haltStrategy: "left" }
    ).pipe(
      Stream.mapAccumEffect(
        (): Option.Option<UntypedAnswer> => Option.none(),
        (last, event) =>
          covered.pipe(
            Effect.map((fresh) => {
              const wasComplete = Option.exists(
                last,
                (answer) => answer.completeness === "complete"
              );
              const next = Option.match(fresh, {
                onSome: (rows) =>
                  Option.isSome(event) || !wasComplete
                    ? Option.some(complete(rows))
                    : Option.none(),
                onNone: () =>
                  Option.isSome(event)
                    ? Option.some(partial(event.value))
                    : wasComplete
                      ? Option.map(last, (answer) => partial(answer.rows))
                      : Option.none(),
              });
              return Option.match(next, {
                onNone: () => [last, []] as const,
                onSome: (answer) => [next, [answer]] as const,
              });
            })
          )
      )
    );

  // The three-tier read (ADR-0025): replica when a ledger subscription
  // covers the read (ADR-0029); server fallthrough otherwise
  // (`Query.runPlanVia` over the transport's read — the same plan and join
  // the derived REST handlers run server-side — with the plan compiled once,
  // for the coverage verdict and the run); local again when fallthrough is
  // unavailable or fails (offline-first — local is always an answer).
  // A covered answer is `coveredAnswer`'s: judged before, and over, the one
  // snapshot of the root rows it is joined from.
  const answerOnce = (
    read: QueryModule.Read
  ): Effect.Effect<UntypedAnswer, ClientView.ClientViewError> =>
    Effect.suspend(() => {
      const readThrough = view.read;
      const compiled = Query.plan(nodes, read);
      // Uncovered and answered from the replica: never wider than the policy,
      // but possibly short of what the server holds.
      const local = Query.run(view, nodes, read).pipe(Effect.map(partial));
      const uncovered =
        readThrough === undefined
          ? local
          : Query.runPlanVia(readThrough, nodes, compiled).pipe(
              Effect.map(complete),
              Effect.catch(() => local)
            );
      return coveredAnswer(compiled, Option.none(), view.query(compiled.root), (rows) =>
        Query.runRows(view, nodes, read, rows)
      ).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => uncovered,
            onSome: (rows) => Effect.succeed(complete(rows)),
          })
        )
      );
    });

  const queryOnce = (
    read: QueryModule.Read
  ): Effect.Effect<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError> =>
    answerOnce(read).pipe(Effect.map((answer) => answer.rows));

  // A live read: its windows registered for the stream's lifetime and its
  // rows streamed, which `finish` turns into what the caller observes, given
  // the read's covered answer now (`coveredAnswer` over the same rows).
  // A view that fails, or refuses the registration, ends the stream with
  // its `ClientViewError` (`ObserveOf`).
  const live = <A>(
    read: QueryModule.Read,
    readOptions: ReadOptions | undefined,
    finish: (
      rows: Stream.Stream<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError>,
      covered: Effect.Effect<Option.Option<ReadonlyArray<Related.RelatedRow>>>
    ) => Stream.Stream<A, ClientView.ClientViewError>
  ): Stream.Stream<A, ClientView.ClientViewError> =>
    Stream.suspend(() => liveOf(read, Query.plan(nodes, read), ttlOf(readOptions), finish));

  const liveOf = <A>(
    read: QueryModule.Read,
    compiled: Query.Plan,
    ttl: Duration.Duration,
    finish: (
      rows: Stream.Stream<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError>,
      covered: Effect.Effect<Option.Option<ReadonlyArray<Related.RelatedRow>>>
    ) => Stream.Stream<A, ClientView.ClientViewError>
  ): Stream.Stream<A, ClientView.ClientViewError> => {
    if (Array.isReadonlyArrayEmpty(compiled.edges)) {
      const registration = Coverage.ofPlan(compiled);
      return Stream.unwrap(
        Effect.acquireRelease(
          // A refused registration fails the stream, the ledger already
          // rolled back.
          acquire(registration, "observer"),
          () => release(registration, "observer", ttl)
        ).pipe(
          Effect.as(
            finish(
              view
                .observe(compiled.root)
                .pipe(Stream.map((rows) => rows.map((row) => ({ ...row, related: {} })))),
              coveredAnswer(
                compiled,
                Option.some(registration),
                view.query(compiled.root),
                (rows) => Query.runRows(view, nodes, read, rows)
              )
            )
          )
        )
      );
    }
    // The view's relational read auto-subscribes root + narrowed foreign
    // windows itself (host-side on a connected engine), scoped to the stream.
    // A fresh answer is the relational read's current rows, read where the
    // view holds them (a mirror's are the host's), or joined locally. The
    // ledger holds the same windows as an observer beside it, so they outlive
    // the stream for the idle time to live; with none, nothing is held.
    const edges = Query.edgeSelects(compiled);
    const relatedNow =
      view.queryRelated?.(nodes.collections, read.collection, compiled.root, edges) ??
      Related.query(view, nodes.collections, read.collection, compiled.root, edges);
    const registration = Coverage.ofPlan(compiled);
    const held = Duration.isZero(ttl)
      ? Effect.void
      : Effect.acquireRelease(acquire(registration, "observer"), () =>
          release(registration, "observer", ttl)
        );
    return Stream.unwrap(
      held.pipe(
        Effect.andThen(view.related(nodes.collections, read.collection, compiled.root, edges)),
        Effect.map((stream) =>
          finish(
            stream.pipe(Stream.map((rows) => Query.applyWindows(compiled, rows))),
            coveredAnswer(compiled, Option.some(registration), relatedNow, (rows) =>
              Effect.succeed(Query.applyWindows(compiled, rows))
            )
          )
        )
      )
    );
  };

  const observe = (
    read: QueryModule.Read,
    readOptions?: ReadOptions
  ): Stream.Stream<ReadonlyArray<Related.RelatedRow>, ClientView.ClientViewError> =>
    live(read, readOptions, (rows) => rows);

  const observeAnswers = (
    read: QueryModule.Read,
    readOptions?: ReadOptions
  ): Stream.Stream<UntypedAnswer, ClientView.ClientViewError> => live(read, readOptions, answersOf);

  // A read class runs its own statics over this Client, so its rows are
  // decoded as the class says wherever it is read.
  const own = <A, E>(effect: Effect.Effect<A, E, Client>): Effect.Effect<A, E> =>
    Effect.provideService(effect, ClientService, client);
  const ownStream = <A, E>(stream: Stream.Stream<A, E, Client>): Stream.Stream<A, E> =>
    Stream.provideService(stream, ClientService, client);
  // A read given as a class and its args, or as a read or URL.
  type ReadInput = QueryModule.Read | string | QueryModule.AnyService;

  const subscribe = (input: ReadInput, args?: unknown) =>
    targetOf(Query.isService(input) ? input.read(args) : input).pipe(
      Effect.flatMap(({ registration, url }) => acquire(registration, "explicit", url))
    );
  const unsubscribe = (input: ReadInput, argsOrOptions?: unknown, explicit?: ReadOptions) => {
    const [read, readOptions] = Query.isService(input)
      ? [input.read(argsOrOptions), classOptions(input, explicit)]
      : // SAFETY: without a class the second argument is the read's options.
        [input, argsOrOptions as ReadOptions | undefined];
    return targetOf(read).pipe(
      Effect.flatMap(({ registration }) => release(registration, "explicit", ttlOf(readOptions)))
    );
  };

  // Hold a mutation until the pull that covers it is applied, at most `budget`:
  // its acknowledgement, then a pull that starts after it (ADR-0008: a pull
  // reports what its `lastMutationIds` cover). A view that cannot hand back the
  // journal's handle waits for its next pull instead. A failed pull, a
  // rejection or a spent budget ends the wait; the mutation is journaled either way.
  const mutateAfterRefetch = (
    name: string,
    args: unknown,
    budget: Duration.Duration
  ): Effect.Effect<void, ClientView.ClientViewError> => {
    const refetched = Effect.ignore(view.pull ?? Effect.void);
    const nextPull =
      view.pulledChanges === undefined ? Effect.void : Stream.runHead(view.pulledChanges);
    const wait = (waiting: Effect.Effect<unknown>) =>
      Effect.asVoid(Effect.timeoutOption(waiting, budget));
    if (view.mutateWithHandle !== undefined) {
      return view
        .mutateWithHandle(name, args)
        .pipe(
          Effect.flatMap((handle) =>
            wait(
              handle.acknowledged.pipe(
                Effect.flatMap((outcome) =>
                  Predicate.isTagged(outcome, "applied") ? refetched : Effect.void
                )
              )
            )
          )
        );
    }
    return Effect.flatMap(view.mutate(name, args), () => wait(nextPull));
  };

  const mutate = (mutation: Mutator.AnyIssued | string, args?: unknown) => {
    const [name, value] = mutationOf(mutation, args);
    const budget = Mutator.isIssued(mutation) ? mutation.afterRefetch : undefined;
    return budget === undefined || Duration.isZero(budget)
      ? view.mutate(name, value)
      : mutateAfterRefetch(name, value, budget);
  };

  const client: Client<Graph> = {
    nodes,
    // SAFETY: the rows are typed by the graph the reads are planned against,
    // which is this Client's own `nodes`: the trust the engine's typed reads
    // place in rows that passed the row schema on write (ADR-0014). The read
    // itself is checked against the same graph at the call (`Query.Validate`).
    // A read class types its rows itself, and resolves them through its own
    // statics.
    query: ((input: QueryModule.Read | QueryModule.AnyService, args?: unknown) =>
      Query.isService(input) ? own(input.get(args)) : queryOnce(input)) as QueryOf<Graph>,
    // SAFETY: as `query`: the same plan over the same graph, streamed.
    observe: ((
      input: QueryModule.Read | QueryModule.AnyService,
      argsOrOptions?: unknown,
      readOptions?: ReadOptions
    ) =>
      Query.isService(input)
        ? ownStream(input["~rows"](argsOrOptions, classOptions(input, readOptions)))
        : // SAFETY: without a class the second argument is the read's options.
          observe(input, argsOrOptions as ReadOptions | undefined)) as ObserveOf<Graph>,
    // SAFETY: as `query`.
    answer: ((input: QueryModule.Read | QueryModule.AnyService, args?: unknown) =>
      Query.isService(input) ? own(input.answer(args)) : answerOnce(input)) as AnswerOf<Graph>,
    // SAFETY: as `observe`.
    observeAnswers: ((
      input: QueryModule.Read | QueryModule.AnyService,
      argsOrOptions?: unknown,
      readOptions?: ReadOptions
    ) =>
      Query.isService(input)
        ? ownStream(input["~answers"](argsOrOptions, classOptions(input, readOptions)))
        : // SAFETY: without a class the second argument is the read's options.
          observeAnswers(
            input,
            argsOrOptions as ReadOptions | undefined
          )) as ObserveAnswersOf<Graph>,
    // SAFETY: the overloads are this one function, told apart by their first argument.
    subscribe: subscribe as Subscribe,
    // SAFETY: as `subscribe`.
    unsubscribe: unsubscribe as Unsubscribe,
    subscriptions: Ref.get(ledger).pipe(
      Effect.map((interests) =>
        [...interests.values()].flatMap((entry) =>
          entry.pins > 0 && entry.url !== undefined ? [entry.url] : []
        )
      )
    ),
    ledger: ledgerChanges,
    coverageOf: (read, coverageOptions) =>
      Effect.suspend(() =>
        verdictOf(
          Query.plan(nodes, read),
          coverageOptions?.snapshot === undefined
            ? view.query
            : Coverage.snapshotOf(coverageOptions.snapshot, view.query)
        )
      ),
    totalOf: (subset) => view.totalOf?.(subset) ?? Effect.undefined,
    reset,
    identityEpoch: boundary?.epoch ?? Effect.succeed({ changes: 0, resets: 0 }),
    guardRequests: (check) => boundary?.guardRequests(check) ?? Effect.void,
    identity: boundary === undefined ? noBoundary() : boundary.current,
    quarantines: boundary === undefined ? noBoundary() : boundary.quarantines,
    quarantinedMutations: (identity) =>
      boundary === undefined ? noBoundary() : boundary.quarantinedMutations(identity),
    discardQuarantine: (identity) =>
      boundary === undefined ? noBoundary() : boundary.discardQuarantine(identity),
    // SAFETY: as `subscribe`.
    mutate: mutate as Mutate,
    // SAFETY: as `subscribe`.
    mutateWithAck: ((mutation: Mutator.AnyIssued | string, args?: unknown) =>
      view.mutateWithAck(...mutationOf(mutation, args))) as MutateWithAck,
    // SAFETY: as `subscribe`.
    beginFormMutation: ((
      form: ClientEngine.FormClient,
      mutation: Mutator.AnyIssued | string,
      args?: unknown
    ) =>
      view.beginFormMutation === undefined
        ? Effect.fail(
            new TransportError({
              message:
                "Client.beginFormMutation: this view carries no enhanced form submit (it has neither an engine nor a host to ask)",
            })
          )
        : view.beginFormMutation(form, ...mutationOf(mutation, args))) as BeginFormMutation,
    mutationStates: view.mutationStates,
    presence: (channel, id, joinOptions) => {
      const connection = options.presence;
      return connection === undefined
        ? Effect.fail(
            new PresenceUnavailable({
              channel: channel.name,
              message: `Presence channel "${channel.name}": this Client has no presence carrier`,
            })
          )
        : Presence.join(connection, channel, id, joinOptions);
    },
    view,
  };
  return { client, idle };
};

/**
 * The Client as a service — for runtimes and bindings that carry "the one
 * per-thread object" in context (ADR-0022).
 */
export const Client: Context.Service<Client, Client> = ClientService;

/**
 * The mutations a Client runs: a registry, or the {@link Mutation.Service}
 * classes, whose bodies the Client reads from context where it is made
 * (`Mutation.registryFrom`).
 */
export type Mutations = Mutator.MutatorRegistry | ReadonlyArray<Mutator.AnyService>;

/** The services {@link Mutations} require: each class's identifier, or none for a registry. */
export type MutationsContext<M extends Mutations> =
  M extends ReadonlyArray<infer S> ? Mutator.Identifier<S> : never;

/** The registry {@link Mutations} name, each class's body read from context. */
const registryOf = <M extends Mutations>(
  mutations: M
): Effect.Effect<Mutator.MutatorRegistry, never, MutationsContext<M>> =>
  // SAFETY: a registry needs nothing; classes need exactly their identifiers.
  (isRegistry(mutations)
    ? Effect.succeed(mutations)
    : Mutator.registryFrom(mutations)) as Effect.Effect<
    Mutator.MutatorRegistry,
    never,
    MutationsContext<M>
  >;

/** Whether {@link Mutations} are a registry rather than classes. */
const isRegistry = (mutations: Mutations): mutations is Mutator.MutatorRegistry =>
  Predicate.hasProperty(mutations, "mutators");

/** Options for a Client that owns its engine ({@link make}). */
export interface MakeOptions<
  Graph extends Node.NodeRegistry = Node.NodeRegistry,
  M extends Mutations = Mutator.MutatorRegistry,
> extends ViewOptions {
  readonly nodes: Graph;
  /**
   * The mutations this Client runs: a registry, or {@link Mutation.Service}
   * classes, whose layers are then required where the Client is made.
   */
  readonly mutations: M;
  /**
   * The sync-protocol client identity. Defaults to a random id — fine with
   * the default in-memory store; give a stable id alongside a persistent
   * store so the journal survives restarts.
   */
  readonly clientId?: string;
  /**
   * The client group (the server's CVR unit). Defaults to a random id —
   * same caveat as {@link MakeOptions.clientId}.
   */
  readonly clientGroupId?: ClientGroupId;
  /**
   * Row persistence. Resolution order: this option → a `ClientStore` in
   * context (layer-composed apps) → in-memory (the default; pair
   * `@thomasfosterau/legation-browser`'s IndexedDB store for durability).
   */
  readonly store?: ClientStore.ClientStore;
  /**
   * The server connection. `{ url }` builds the standard remote transport
   * (sync RPCs over WebSocket with HTTP fallback — `RpcTransport.
   * fromOrigin`); a full `ClientTransport` plugs in any carrier.
   * Resolution order: this option → a `ClientTransport` in context →
   * **offline** (no server: reads and optimistic writes work locally, the
   * journal retains every intent, and the sync loop is not started).
   */
  readonly transport?: Transport.ClientTransport | { readonly url: string };
  readonly queries?: QueryModule.QueryRegistry;
  /**
   * Sync-loop scheduling: push-on-mutate debounce, interval pull (see
   * {@link ClientEngine.SyncLoopOptions}). Both legs are opt-in — unset,
   * `runSync` still starts (see {@link MakeOptions.sync}) but a journaled
   * mutation is not pushed until a reconnect, a poke-driven pull, or an
   * explicit `push`.
   */
  readonly syncLoop?: ClientEngine.SyncLoopOptions;
  /**
   * Auto-discover indexable fields from registered subsets and index them,
   * in addition to any `indexes` a Node/Collection declares.
   * Defaults to `false`: zero-config behaviour is identical to no indexing.
   */
  readonly autoIndex?: boolean;
  /**
   * Whether each optimistic mutate runs its handler a second time to report
   * a handler that is not replayable (`HandlerNotReplayable`). Defaults to
   * `"always"`; `"never"` halves handler time for an app with heavy handlers.
   */
  readonly checkReplayable?: "always" | "never";
  /**
   * Start the sync loop automatically. Defaults to `true` with a
   * transport, `false` when the Client defaulted to offline. This alone
   * does not auto-push journaled mutations — see {@link MakeOptions.syncLoop}.
   */
  readonly sync?: boolean;
  /**
   * The identity this replica belongs to. Supplying it turns the
   * identity boundary on: the Client adopts the fingerprint at construction
   * — before the sync loop starts — exactly as {@link Client.reset} would, so
   * a replica left by a different principal is quarantined-and-cleared
   * before a single query can answer from it.
   *
   * This is the one place an app needs to name the fingerprint: setting it
   * here covers a store configured without one. Setting it in both places is
   * harmless (the second adoption is `Unchanged`). Unset leaves the boundary
   * off — today's behaviour.
   */
  readonly identity?: Identity.Fingerprint;
  /**
   * `false` where strangers share the browser: a sign-in then resets the signed-out replica, and
   * quarantines its unsent writes and files, rather than keeping both for whoever signs in
   * ({@link Identity.TransitionOptions}). Give the store the same value.
   */
  readonly keepAnonymous?: boolean;
  /**
   * Several accounts on the device, from `Accounts.open`, each with its own replica. `store`,
   * `transport`, `clientId`, `clientGroupId`, `identity` and `keepAnonymous` are then theirs, and
   * the ones here are not used.
   */
  readonly accounts?: Accounts.Accounts;
  /**
   * What else the app keeps on the device for one user (`ClientEngine.EngineOptions`), such as
   * `CacheApiHttpCache.identityScoped(cache)`. `attachments` need not be listed.
   */
  readonly identityScoped?:
    | ClientEngine.IdentityScoped
    | ReadonlyArray<ClientEngine.IdentityScoped>;
  /**
   * Offline attachments (ADR-0039): the queue (`Attachment.makeQueue`) whose files this
   * Client's rows and mutations name. The engine holds a mutation in the journal until the
   * files its args name have uploaded, and the Client runs `Attachment.round` every `interval`
   * (default 5 seconds) while it is open.
   */
  readonly attachments?: {
    readonly queue: Attachment.Queue;
    readonly interval?: Duration.Input;
  };
}

/** The view options of a larger option set, absent keys left absent. */
const viewOptions = (options: ViewOptions): ViewOptions =>
  Defined.fields({ urls: options.urls, idleTimeToLive: options.idleTimeToLive });

/** The engine's `localCollections` option: `nodes`' local-only collections (ADR-0038), if any. */
const localCollectionsOption = (nodes: Node.NodeRegistry) => {
  const names = localCollectionsOf(nodes);
  return Defined.fields({
    localCollections: Array.isReadonlyArrayNonEmpty(names) ? names : undefined,
  });
};

/** The names of `nodes`' local-only collections (ADR-0038). */
const localCollectionsOf = (nodes: Node.NodeRegistry): ReadonlyArray<string> =>
  Array.map(
    Array.filter(Array.fromIterable(nodes.collections), ([, collection]) =>
      Collection.isLocal(collection)
    ),
    ([name]) => name
  );

/** The `indexes` declared on each of `nodes`' collections, by collection name. */
const declaredIndexes = (nodes: Node.NodeRegistry) => {
  const indexes: Record<string, ReadonlyArray<string>> = {};
  Array.forEach(nodes.collections, ([name, collection]) => {
    if (collection.indexes !== undefined && Array.isReadonlyArrayNonEmpty(collection.indexes)) {
      indexes[name] = collection.indexes;
    }
  });
  return indexes;
};

/**
 * What {@link make} built: the Client, and the engine and store it owns
 * in this thread. An app reads and writes through `client`; `engine` and
 * `store` are there for the engine-level capabilities a Client does not
 * expose, such as attaching devtools (`Devtools.make(engine, store, …)`). A
 * Client joined to an engine hosted elsewhere ({@link connect}) owns neither,
 * so it has no such result.
 */
export interface Made<Graph extends Node.NodeRegistry = Node.NodeRegistry> {
  /** The Client: the app's one object for reads and writes. */
  readonly client: Client<Graph>;
  /** The engine the Client owns, its sync loop already running when `sync` is on. */
  readonly engine: ClientEngine.ClientEngine;
  /** The store the engine runs over: the one passed, the one in context, or the in-memory default. */
  readonly store: ClientStore.ClientStore;
}

/** `options`, with what a Client over several accounts takes from them. */
const overAccounts = Effect.fnUntraced(function* <
  Graph extends Node.NodeRegistry,
  M extends Mutations,
>(options: MakeOptions<Graph, M>): Effect.fn.Return<MakeOptions<Graph, M>> {
  const { accounts, identity: _identity, ...rest } = options;
  if (accounts === undefined) return options;
  return {
    ...rest,
    ...(yield* accounts.replicas.current),
    accounts,
    store: accounts.store,
    transport: accounts.transport,
    sync: options.sync ?? accounts.transport !== Transport.offline,
    keepAnonymous: accounts.keepAnonymous,
  };
});

/** The group of the active account, or the one a Client over one replica was given. */
const activeGroup = (clientGroupId: ClientGroupId, accounts?: Accounts.Accounts) =>
  accounts === undefined
    ? clientGroupId
    : Effect.map(accounts.replicas.current, (ids) => ids.clientGroupId);

/** Have the accounts move this Client: the engine's own reset leaves its subscriptions. */
const attach = (client: Client, accounts?: Accounts.Accounts) =>
  accounts === undefined ? Effect.void : accounts.replicas.resetWith(client.reset);

/** What changes hands with the replica: what the app names, and the attachment queue. */
const keptBeside = (
  options: Pick<
    MakeOptions<Node.NodeRegistry, Mutations>,
    "attachments" | "identityScoped" | "keepAnonymous"
  >
): ReadonlyArray<ClientEngine.IdentityScoped> => [
  ...Array.ensure(options.identityScoped ?? []),
  ...(options.attachments === undefined
    ? []
    : [
        Attachment.identityScoped(
          options.attachments.queue,
          Defined.fields({ keepAnonymous: options.keepAnonymous })
        ),
      ]),
];

/** `store`, listing the shared collections too: files that public rows name are kept as others are. */
const withPublicCollections = (
  store: ClientStore.ClientStore,
  shared: Accounts.Accounts["replicas"]["shared"]
): ClientStore.ClientStore =>
  Option.match(Option.fromUndefinedOr(shared), {
    onNone: () => store,
    onSome: ({ collections }) => ({
      ...store,
      listCollections: Effect.map(store.listCollections, Array.union(collections)),
    }),
  });

/**
 * A Client that owns the engine in this thread. Zero wiring works:
 * `Client.make({ nodes, mutations })` is a purely local Client over an
 * in-memory store. Add `transport: { url }` for the standard remote setup,
 * or pass/provide full `ClientStore`/`ClientTransport` implementations for
 * anything else — options win over context, context over defaults.
 *
 * Returns the Client with the engine and store it built ({@link Made}), so
 * an app that needs an engine-level capability (devtools) need not build the
 * engine by hand.
 */
export const make: <Graph extends Node.NodeRegistry, const M extends Mutations>(
  options: MakeOptions<Graph, M>
) => Effect.Effect<Made<Graph>, never, Scope.Scope | MutationsContext<M>> = Effect.fn(
  "legation/Client.make"
)(function* <Graph extends Node.NodeRegistry, const M extends Mutations>(
  given: MakeOptions<Graph, M>
) {
  const options = yield* overAccounts(given);
  const mutators = yield* registryOf(options.mutations);
  const store =
    options.store ??
    Option.getOrUndefined(yield* Effect.serviceOption(ClientStore.ClientStore)) ??
    (yield* ClientStore.makeMemory);

  const clientGroupId = options.clientGroupId ?? Ids.clientGroupId(`group-${crypto.randomUUID()}`);
  const configured =
    options.transport !== undefined && "url" in options.transport
      ? yield* RpcTransport.fromOrigin({ origin: options.transport.url, clientGroupId })
      : options.transport;
  const contextual = Option.getOrUndefined(yield* Effect.serviceOption(Transport.ClientTransport));
  const transport = configured ?? contextual ?? Transport.offline;
  // Defaulted offline: nothing to sync with, so the loop stays off
  // unless the caller insists.
  const sync = options.sync ?? (configured ?? contextual) !== undefined;

  const indexes = declaredIndexes(options.nodes);
  const engine = yield* ClientEngine.make({
    clientId: options.clientId ?? `client-${crypto.randomUUID()}`,
    clientGroupId,
    mutators,
    ...localCollectionsOption(options.nodes),
    ...Defined.fields({ queries: options.queries, syncLoop: options.syncLoop }),
    ...Defined.fields({ indexes: !Record.isEmptyReadonlyRecord(indexes) ? indexes : undefined }),
    ...Defined.fields({
      autoIndex: options.autoIndex,
      checkReplayable: options.checkReplayable,
      keepAnonymous: options.keepAnonymous,
      pushGate: options.attachments?.queue.gate,
      identityScoped: keptBeside(options),
      accounts: options.accounts?.replicas,
    }),
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport)
  );
  // Adopt the identity before the sync loop starts: a mismatched replica
  // must be quarantined and cleared before anything can read from it or
  // push out of it. A store error here is fatal to construction on purpose
  // — a Client that reported an identity it never actually scoped its
  // replica to is the bug this whole boundary exists to prevent.
  if (options.identity !== undefined) yield* engine.reset(options.identity).pipe(Effect.orDie);
  if (sync) yield* engine.runSync;
  if (options.attachments !== undefined) {
    const { queue } = options.attachments;
    const deps: Attachment.RoundDeps = {
      store: withPublicCollections(store, options.accounts?.replicas.shared),
      dropIfPending: engine.dropIfPending,
      push: sync ? Effect.ignore(engine.push) : Effect.void,
    };
    // A failed round is logged and retried on the next tick; the queue's records survive it.
    yield* Attachment.round(queue, deps).pipe(
      Effect.catchCause((cause) => Effect.logWarning("legation: attachment round failed", cause)),
      Effect.repeat(Schedule.spaced(options.attachments.interval ?? "5 seconds")),
      Effect.forkScoped
    );
  }
  const client = yield* fromViewScoped(options.nodes, ClientView.fromEngine(engine), {
    ...viewOptions(options),
    presence: { transport, clientGroupId: activeGroup(clientGroupId, options.accounts) },
  });
  yield* attach(client, options.accounts);

  return { client, engine, store };
});

/** Options for a Client connected to an engine hosted elsewhere. */
export interface ConnectOptions<
  Graph extends Node.NodeRegistry = Node.NodeRegistry,
  M extends Mutations = Mutator.MutatorRegistry,
> extends ViewOptions {
  readonly nodes: Graph;
  /** As {@link MakeOptions.mutations}. */
  readonly mutations: M;
  readonly channel: MirrorChannel;
}

/**
 * A Client over an engine hosted elsewhere (service worker, Electron main,
 * a daemon), joined over a `MirrorChannel`. Reads and writes cross the
 * channel; relational reads resolve host-side.
 */
export const connect: <Graph extends Node.NodeRegistry, const M extends Mutations>(
  options: ConnectOptions<Graph, M>
) => Effect.Effect<Client<Graph>, never, Scope.Scope | MutationsContext<M>> = Effect.fn(
  "legation/Client.connect"
)(function* <Graph extends Node.NodeRegistry, const M extends Mutations>(
  options: ConnectOptions<Graph, M>
) {
  const mutators = yield* registryOf(options.mutations);
  const mirror = yield* Mirror.make({ channel: options.channel, mutators });
  return yield* fromViewScoped(options.nodes, mirror, viewOptions(options));
});
