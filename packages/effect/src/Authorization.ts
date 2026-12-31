/**
 * Authorization
 *
 * Read authorization for collection-subset subscriptions: deny by default.
 * Every collection a server exposes must declare an auth filter — a
 * function from the request's SyncContext to a predicate that is AND-ed
 * into every client subscription before evaluation, so client predicates
 * can only narrow the authorized set. Write authorization is plain code
 * inside backend mutators.
 *
 * Before the auth filter is AND-ed in, a client-authored subset is checked
 * against its collection's **filterable set** (FilterPolicy.ts, ADR-0028
 * rule d): every field it filters or sorts by must be declared with
 * that operator and a literal of the declared kind, and `Exists` is refused
 * outright. The auth filter's own predicate and server-resolved named
 * queries are server-authored and exempt.
 *
 * Cross-cutting concerns (tenancy, cost control, telemetry) attach via
 * SyncMiddleware, which can rewrite or reject requests around the core
 * push/pull handling.
 */

import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as String from "effect/String";
import { AuthorizationError, LocalCollectionError } from "./Errors.js";
import { type Backend, forRequest, type SyncContext } from "./Backend.js";
import * as Collection from "./Collection.js";
import * as FilterPolicy from "./FilterPolicy.js";
import type { Predicate as RowPredicate } from "./Predicate.js";
import * as Predicates from "./Predicate.js";
import type { PullRequest, PushRequest, ReadRequest } from "./Protocol.js";
import type { Subset } from "./Subset.js";
import * as Subsets from "./Subset.js";
import { ClientGroupId } from "./Protocol.js";
import * as Hash from "./Hash.js";

/**
 * A named, session-resolved set an auth filter's predicate refers to by name
 * (`Predicate.inSet(field, name)`, ADR-0015 amendment): the viewer's
 * following ids, the tenants they belong to. The name, not the members, is
 * part of the predicate, so a subscription keeps its identity while the set
 * moves.
 */
export interface NamedSet {
  /**
   * The collection the set is computed from. A committed write to it marks the
   * set stale for every session that resolved it and pokes those sessions, so
   * their next pull resolves it again.
   */
  readonly source: string;
  /**
   * Resolve the set's members for the request's identity. A failure binds the
   * set to nothing: an unresolvable set narrows, never widens (rule 5).
   */
  readonly resolve: (
    context: SyncContext
  ) => Effect.Effect<ReadonlyArray<Predicates.Literal>, AuthorizationError>;
  /**
   * The safety net under droppable hints: a set resolved longer ago than this is
   * resolved again on the next pull, even with no write to its source.
   */
  readonly maxAge: Duration.Input;
}

/** Options for {@link namedSet}: where the members live and which rows they come from. */
export interface NamedSetOptions {
  /**
   * The collection the members are read from. A committed write to it marks
   * the set stale for every session that resolved it ({@link NamedSet.source}).
   */
  readonly source: string;
  /**
   * The rows of `source` whose `member` field is in the set, for the request's
   * identity. `None` is the empty set without a read: the viewer has no
   * members (an anonymous viewer, say).
   */
  readonly where: (context: SyncContext) => Option.Option<RowPredicate>;
  /**
   * The field of each matching row that is a member: text, a number or a
   * boolean. A row whose field is absent or `null` contributes nothing. A
   * value of any other type (a `bigint`, a date), or a field no row has, fails
   * the resolution, so a deny rule never works from part of its set: have the
   * read relation cast the column.
   */
  readonly member: string;
  /** How long a resolution is served before the set is resolved again ({@link NamedSet.maxAge}). */
  readonly maxAge: Duration.Input;
}

/** The `field` of every row as set members, or why they are not the whole set. */
const membersOf = (
  field: string,
  rows: ReadonlyArray<{ readonly value: unknown }>
): Result.Result<ReadonlyArray<Predicates.Literal>, string> => {
  const present = rows.flatMap(({ value }) =>
    Predicate.hasProperty(value, field) ? [value[field]] : []
  );
  if (Array.isReadonlyArrayEmpty(present) && Array.isReadonlyArrayNonEmpty(rows)) {
    return Result.fail(`no row has the member field "${field}"`);
  }
  const members = present.filter(Predicate.isNotNullish);
  return members.every(Predicates.isLiteral)
    ? Result.succeed(Array.dedupe(members.filter(Predicates.isLiteral)))
    : Result.fail(
        `its member field "${field}" holds a value that is not text, a number or a boolean`
      );
};

/**
 * A {@link NamedSet} whose members are read through the backend: the distinct
 * `member` values of the `source` rows `where` selects for the request (the
 * relationship-scoped set of ADR-0015 amendment: the users a viewer
 * follows, the tenants they belong to). The read is server-authored, so no
 * auth filter applies to it.
 *
 * `where` returning `None` binds the empty set without touching the backend.
 * A `BackendError` becomes an `AuthorizationError` naming `source` and
 * carrying the backend's error as its `cause`, which binds the set to nothing: an unresolvable set narrows, never widens.
 */
export const namedSet = (backend: Backend, options: NamedSetOptions): NamedSet => {
  const { source } = options;
  const unreadable = (why: string, cause?: unknown) =>
    new AuthorizationError({
      message: `named set over "${source}" could not be read${why}`,
      collection: source,
      ...Defined.fields({ cause }),
    });
  return {
    source,
    maxAge: options.maxAge,
    resolve: (context) =>
      Option.match(options.where(context), {
        onNone: () => Effect.succeed([]),
        onSome: (where) =>
          // One acquisition for the read's two calls, as a pull's.
          Effect.scoped(
            Effect.flatMap(forRequest(backend), (acquired) =>
              acquired.evaluate(context, Subsets.make({ collection: source, where })).pipe(
                Effect.flatMap((entries) =>
                  acquired.getRows(
                    context,
                    source,
                    Array.map(entries, (entry) => entry.id)
                  )
                )
              )
            )
          ).pipe(
            Effect.mapError((error) => unreadable("", error)),
            Effect.flatMap((rows) =>
              Effect.fromResult(membersOf(options.member, rows)).pipe(
                Effect.mapError((why) => unreadable(`: ${why}`))
              )
            )
          ),
      }),
  };
};

/**
 * What an auth filter decides for a request (ADR-0015 amendment, the
 * same shape as effect-auth's compiled read scope): every row of the collection
 * (`AllowAll`, the role short-circuit), none of them (`Deny`), or the rows a
 * predicate admits (`Filter`), which may refer to named sets by name.
 */
export type ReadScope =
  | { readonly _tag: "AllowAll" }
  | { readonly _tag: "Deny" }
  | {
      readonly _tag: "Filter";
      readonly predicate: RowPredicate;
      readonly sets: Readonly<Record<string, NamedSet>>;
    };

/** The {@link ReadScope} that admits every row. */
export const AllowAll: ReadScope = { _tag: "AllowAll" };

/** The {@link ReadScope} that admits no row. */
export const Deny: ReadScope = { _tag: "Deny" };

/**
 * The {@link ReadScope} admitting the rows `predicate` matches, with the named
 * sets its `inSet` nodes refer to. A name the predicate uses that `sets` does
 * not declare binds to nothing.
 */
export const filter = (
  predicate: RowPredicate,
  sets: Readonly<Record<string, NamedSet>> = {}
): ReadScope => ({ _tag: "Filter", predicate, sets });

/**
 * Produce a collection's read scope, per request. A bare `Predicate` is a
 * `Filter` without named sets (still accepted).
 */
export type AuthFilter = (
  context: SyncContext
) => Effect.Effect<ReadScope | RowPredicate, AuthorizationError>;

/**
 * Allow every row (public collection): a filter that returns `AllowAll`. It
 * must be declared for the collection; an undeclared collection stays denied.
 */
export const allowAll: AuthFilter = () => Effect.succeed(AllowAll);

/** The scope a filter's output stands for: a bare predicate is a `Filter` without sets. */
export const scopeOf = (output: ReadScope | RowPredicate): ReadScope =>
  isReadScope(output) ? output : filter(output);

/** Whether a filter's output is a {@link ReadScope} rather than a bare predicate. */
const isReadScope = (output: ReadScope | RowPredicate): output is ReadScope =>
  Predicate.isTagged(output, "AllowAll") ||
  Predicate.isTagged(output, "Deny") ||
  Predicate.isTagged(output, "Filter");

/**
 * How {@link authorize} binds a named set for one request: the members, or
 * `Option.none()` when the set cannot be resolved, which narrows. The sync
 * server passes one that caches per session and records what it bound, for the
 * scope epoch; the default resolves each set afresh.
 */
export type SetBinder = (
  context: SyncContext,
  collection: string,
  name: string,
  set: NamedSet
) => Effect.Effect<Option.Option<ReadonlyArray<Predicates.Literal>>>;

/** Resolve a set afresh, binding nothing when its resolver fails. */
export const resolveSet: SetBinder = (context, _collection, _name, set) =>
  set.resolve(context).pipe(Effect.option);

/** Per-collection auth filters. Subscribing to an unlisted collection fails. */
export interface AuthPolicy {
  readonly filters: ReadonlyMap<string, AuthFilter>;
  /**
   * The filterable set per collection, from the collection registry
   * the policy was built with. Every client-authored subset is checked
   * against its collection's declaration: a collection the registry does not
   * know, or any collection of a policy built without `collections`, gets
   * {@link FilterPolicy.bare} (`id` by `eq` / `in`, sortable by `id`).
   * {@link filtersUnchecked} turns the check off, but for an `Exists`, which
   * reads another collection and is never a client's to write.
   */
  readonly declarations?:
    | ReadonlyMap<string, FilterPolicy.FilterDeclaration>
    | typeof filtersUnchecked;
}

/**
 * The opt-out from the filterable set: a client may filter and sort by any
 * field of a collection it can read, **columns its rows never show included**.
 * For a server whose clients are trusted with every column, such as one that
 * runs in the client itself.
 */
export const filtersUnchecked: unique symbol = Symbol.for(
  "@thomasfosterau/legation/filtersUnchecked"
);

/** The {@link AuthPolicy} service the sync server authorizes every request against. */
export const AuthPolicy = Context.Service<AuthPolicy>("@thomasfosterau/legation/AuthPolicy");

/** Options for {@link policy}. */
export interface PolicyOptions {
  /**
   * The collection registry (`Node.registry(...).collections`) whose
   * `filterable` / `sortable` declarations `authorize` enforces. Without it a
   * client may filter and sort by `id` alone. {@link filtersUnchecked} lets it
   * use any field.
   */
  readonly collections?: Collection.CollectionRegistry | typeof filtersUnchecked;
}

/**
 * Build an {@link AuthPolicy} from per-collection filters; unlisted collections are denied.
 * Pass `options.collections` so the collections' filterable sets are enforced too.
 */
export const policy = (
  filters: Readonly<Record<string, AuthFilter>>,
  options?: PolicyOptions
): AuthPolicy => {
  const collections = options?.collections;
  const built = { filters: new Map(Record.toEntries(filters)) };
  if (collections === undefined) return built;
  if (collections === filtersUnchecked) return { ...built, declarations: filtersUnchecked };
  return declaring(built, collections);
};

/**
 * `authPolicy` with the filterable sets of `collections`, unless it already
 * says what clients may filter by. For a host that knows the node graph the
 * policy was written for.
 */
export const declaring = (
  authPolicy: AuthPolicy,
  collections: Collection.CollectionRegistry
): AuthPolicy => {
  if (authPolicy.declarations !== undefined) return authPolicy;
  refuseLocal(authPolicy.filters, collections);
  return {
    ...authPolicy,
    declarations: new Map(
      Array.map(
        Array.filter([...collections.values()], (collection) => !Collection.isLocal(collection)),
        (collection) => [collection.name, Collection.filterDeclarationOf(collection)] as const
      )
    ),
  };
};

/**
 * A server never serves a local collection (ADR-0038 §1): a filter for one
 * is a definition bug, thrown when the policy is built.
 */
const refuseLocal = (
  filters: AuthPolicy["filters"],
  collections: Collection.CollectionRegistry
): void => {
  filters.forEach((_filter, name) => {
    const collection = collections.get(name);
    if (collection !== undefined && Collection.isLocal(collection)) {
      throw new LocalCollectionError({ collection: name, refusedBy: "the server's auth policy" });
    }
  });
};

/**
 * The collections whose subscriptions anonymous readers may share
 * (ADR-0032, decision 1): those whose auth filter, for the anonymous identity,
 * is a constant. That is `AllowAll`, or a `Filter` that names no named set and
 * comes out the same for two different client groups. A filter that fails,
 * denies, resolves a set or reads the client group is not shareable. The
 * sync server runs this once, when it is built, never per request.
 */
export const shareableCollections = (
  authPolicy: AuthPolicy,
  anonymous: { readonly identity: SyncContext["identity"] }
): Effect.Effect<HashSet.HashSet<string>> =>
  Effect.map(publicScopes(authPolicy, anonymous), (scopes) =>
    HashSet.fromIterable(HashMap.keys(scopes))
  );

/** What {@link differsFromPublic} compares with: each shareable collection's scope, as a key. */
export const publicScopes = (
  authPolicy: AuthPolicy,
  anonymous: { readonly identity: SyncContext["identity"] }
): Effect.Effect<HashMap.HashMap<string, string>> =>
  Effect.forEach(
    authPolicy.filters,
    ([collection, authFilter]) =>
      Effect.all(
        Array.map(SHAREABILITY_PROBES, (clientGroupId) =>
          authFilter({ clientGroupId, identity: anonymous.identity }).pipe(Effect.map(scopeOf))
        ),
        { concurrency: 1 }
      ).pipe(
        Effect.map((scopes) =>
          Option.map(constantScope(scopes), (scope) => [collection, scope] as const)
        ),
        Effect.orElseSucceed(() => Option.none<readonly [string, string]>())
      ),
    { concurrency: 1 }
  ).pipe(Effect.map((shareable) => HashMap.fromIterable(Array.getSomes(shareable))));

/**
 * Those of `collections` whose public rows are not what `context`'s user may read: the auth filter
 * gives them another scope than the public one, fails, or the collection is not shareable at all.
 */
export const differsFromPublic = (
  authPolicy: AuthPolicy,
  context: SyncContext,
  collections: ReadonlyArray<string>,
  shareable: HashMap.HashMap<string, string>
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.filter(
    collections,
    (collection) =>
      Effect.fromNullishOr(authPolicy.filters.get(collection)).pipe(
        Effect.flatMap((authFilter) => authFilter(context)),
        Effect.map(
          (output) =>
            !Option.exists(
              Option.zipWith(
                scopeKey(scopeOf(output)),
                HashMap.get(shareable, collection),
                (own, everyone) => own === everyone
              ),
              (same) => same
            )
        ),
        Effect.orElseSucceed(() => true)
      ),
    { concurrency: 1 }
  );

/** Two client groups no real client uses, to see whether a filter reads the group. */
const SHAREABILITY_PROBES = [
  ClientGroupId.make("legation/shareability-probe-a"),
  ClientGroupId.make("legation/shareability-probe-b"),
];

/** A scope as a key equal scopes share: `AllowAll`, or a `Filter` that names no set. */
const scopeKey = (scope: ReadScope): Option.Option<string> =>
  Match.valueTags(scope, {
    AllowAll: () => Option.some("AllowAll"),
    Deny: () => Option.none<string>(),
    Filter: (narrowed) =>
      Array.isReadonlyArrayEmpty(Predicates.setNames(narrowed.predicate))
        ? Option.some(Hash.canonicalJson(narrowed.predicate))
        : Option.none(),
  });

/** The key of the one constant every probe's scope is, if it is one. */
const constantScope = (scopes: ReadonlyArray<ReadScope>): Option.Option<string> =>
  Option.flatMap(Option.all(Array.map(scopes, scopeKey)), (keys) =>
    Option.filter(Array.head(keys), (first) => Array.every(keys, (key) => key === first))
  );

/**
 * Who authored a subset. A `"client"` subset came off the wire and is
 * checked against the filterable set; a `"server"` subset (a named-query
 * resolver's output) is trusted and only narrowed by the auth filter.
 */
export type SubsetOrigin = "client" | "server";

/**
 * Admit a client subset's `where` / `orderBy` against its collection's
 * filterable set, or fail naming the collection, field and operator.
 * Without declarations that set is the row id alone.
 */
export const checkFilterable = (
  authPolicy: AuthPolicy,
  subset: Subset
): Effect.Effect<void, AuthorizationError> => {
  const { declarations } = authPolicy;
  const failure =
    declarations === filtersUnchecked
      ? FilterPolicy.checkReach(subset.collection, subset.where)
      : FilterPolicy.check(
          subset.collection,
          declarations?.get(subset.collection) ?? FilterPolicy.bare,
          subset
        );
  if (failure === undefined) return Effect.void;
  return Effect.fail(
    declarations === undefined
      ? new AuthorizationError({
          collection: subset.collection,
          message: `${failure.message}; the policy was built without \`collections\``,
        })
      : failure
  );
};

/**
 * Narrow a subset with its collection's auth filter (deny by default). A
 * `"client"` subset is first checked against the filterable set —
 * before the filter runs, so nothing undeclared reaches `Backend.evaluate`.
 */
export const authorize = (
  authPolicy: AuthPolicy,
  context: SyncContext,
  subset: Subset,
  origin: SubsetOrigin = "client",
  bindSet: SetBinder = resolveSet
): Effect.Effect<Subset, AuthorizationError> => {
  const declared = authPolicy.filters.get(subset.collection);
  if (declared === undefined) {
    return Effect.fail(
      new AuthorizationError({
        message: `No auth filter declared for collection "${subset.collection}" (deny by default)`,
        collection: subset.collection,
      })
    );
  }
  const admitted = origin === "client" ? checkFilterable(authPolicy, subset) : Effect.void;
  return admitted.pipe(
    Effect.andThen(declared(context)),
    Effect.flatMap((output) => {
      return Match.valueTags(scopeOf(output), {
        AllowAll: () => Effect.succeed(subset),
        Deny: () => Effect.succeed({ ...subset, where: Predicates.isIn("id", []) }),
        Filter: (scope) =>
          bindScope(scope, context, subset.collection, bindSet).pipe(
            Effect.map((mandatory) => ({
              ...subset,
              where: Predicates.and(mandatory, subset.where),
            }))
          ),
      });
    })
  );
};

/**
 * A `Filter` scope's predicate with every named set bound to its members. A
 * set the predicate names that the scope does not declare, or that the binder
 * cannot resolve, is left unbound, and `Predicate.bindSets` makes an unbound
 * set narrow: its branch admits no row (rule 5).
 */
const bindScope = (
  scope: Extract<ReadScope, { readonly _tag: "Filter" }>,
  context: SyncContext,
  collection: string,
  bindSet: SetBinder
): Effect.Effect<RowPredicate> =>
  Effect.forEach(
    Predicates.setNames(scope.predicate),
    (name) => {
      const set = scope.sets[name];
      return set === undefined
        ? Effect.succeed([name, Option.none()] as const)
        : bindSet(context, collection, name, set).pipe(
            Effect.map((values) => [name, values] as const)
          );
    },
    { concurrency: 1 }
  ).pipe(
    Effect.map((entries) =>
      Predicates.bindSets(
        scope.predicate,
        HashMap.fromIterable(
          entries.flatMap(([name, values]) =>
            Option.toArray(values).map((value) => [name, value] as const)
          )
        )
      )
    )
  );

/** Interception seam around push/pull/read handling. */
export interface SyncMiddleware {
  readonly onPush: (
    context: SyncContext,
    request: PushRequest
  ) => Effect.Effect<PushRequest, AuthorizationError>;
  readonly onPull: (
    context: SyncContext,
    request: PullRequest
  ) => Effect.Effect<PullRequest, AuthorizationError>;
  /**
   * Around fallthrough reads (ADR-0025). Absent, a read goes through
   * {@link SyncMiddleware.onPull} as a pull of the same subsets, so a rule
   * written there holds for both.
   */
  readonly onRead?: (
    context: SyncContext,
    request: ReadRequest
  ) => Effect.Effect<ReadRequest, AuthorizationError>;
}

/** The {@link SyncMiddleware} service; absent means {@link passthroughMiddleware}. */
export const SyncMiddleware = Context.Service<SyncMiddleware>(
  "@thomasfosterau/legation/SyncMiddleware"
);

/**
 * The identity middleware (no interception). It has no `onRead`, so an `onPull`
 * laid over it covers reads too.
 */
export const passthroughMiddleware: SyncMiddleware = {
  onPush: (_context, request) => Effect.succeed(request),
  onPull: (_context, request) => Effect.succeed(request),
};

/**
 * An opaque, read-only view of the credential-bearing headers of the transport
 * request a push, pull or read arrived on (ADR-0035): what an
 * {@link IdentityResolver} verifies a session cookie or an API key from.
 *
 * Only the resolver sees it. It never reaches `SyncContext`, middleware, auth
 * filters, logs, spans or errors, and it offers no way to list its headers: a
 * resolver asks for the header it verifies by name. Its values live in a
 * closure, so serialising or inspecting it shows none of them.
 */
export interface RequestCredentials {
  /**
   * The value of the named request header, or `None` when the request did not
   * carry it. The lookup is case-insensitive; a header the request repeated is
   * one value, its parts joined as HTTP joins them (`; ` for `cookie`, `, `
   * otherwise).
   */
  readonly header: (name: string) => Option.Option<string>;
}

/**
 * The header shapes {@link credentialsFromHeaders} accepts: a WHATWG `Headers`
 * (or any iterable of `[name, value]` pairs) and a plain record of names to
 * values, such as `effect/http`'s `Headers`.
 */
export type CredentialHeaders =
  | Iterable<readonly [string, string]>
  | Readonly<Record<string, string>>;

/** How a repeated header's parts are joined: cookies by `; `, everything else by `, `. */
const joinerOf = (name: string): string => (name === "cookie" ? "; " : ", ");

/** What a {@link RequestCredentials} prints as, wherever it is logged or serialised by mistake. */
const redacted = (): string => "RequestCredentials(<redacted>)";

/** A {@link RequestCredentials} over an already lowercased header map. */
const credentialsOf = (headers: HashMap.HashMap<string, string>): RequestCredentials => {
  const header = (name: string): Option.Option<string> =>
    HashMap.get(headers, String.toLowerCase(name));
  const credentials = { header, toJSON: redacted, toString: redacted };
  return credentials;
};

/**
 * Build {@link RequestCredentials} from a transport request's headers. Names are
 * lowercased once, here; a name given more than once (two pairs, or two record
 * keys that differ only in case) keeps every part, joined as HTTP joins a
 * repeated field. The headers are copied, so later changes to `headers` are not
 * seen.
 */
export const credentialsFromHeaders = (headers: CredentialHeaders): RequestCredentials =>
  credentialsOf(
    Array.reduce(
      Predicate.isIterable(headers) ? Array.fromIterable(headers) : Record.toEntries(headers),
      HashMap.empty<string, string>(),
      (collected, [rawName, value]) => {
        const name = String.toLowerCase(rawName);
        return HashMap.set(
          collected,
          name,
          Option.match(HashMap.get(collected, name), {
            onNone: () => value,
            onSome: (existing) => `${existing}${joinerOf(name)}${value}`,
          })
        );
      }
    )
  );

/**
 * The {@link RequestCredentials} of a request that carried none: every header is
 * absent. A carrier with no transport request (the in-memory loopback, an SSR
 * render in the same process, a test) passes it.
 */
export const noCredentials: RequestCredentials = credentialsOf(HashMap.empty());

/**
 * What an {@link IdentityResolver} resolves an identity from: the client group
 * the request names and the {@link RequestCredentials} its transport request
 * carried.
 */
export interface IdentityRequest {
  /** The client group the push, pull or read names. It is client-chosen: never an identity on its own. */
  readonly clientGroupId: ClientGroupId;
  /** The transport request's credential-bearing headers; {@link noCredentials} when it had none. */
  readonly credentials: RequestCredentials;
}

/**
 * Resolve a request's identity — the decoded, never-client-forgeable principal
 * the auth filters and middleware see on `SyncContext.identity` — from the
 * request's credentials and client group (ADR-0015's identity seam, widened by
 * ADR-0035).
 *
 * The sync server calls it once per push, pull and read. A carrier that has a
 * transport request passes its headers (`Transport.HandleOptions.credentials`);
 * one with no request (the in-memory loopback, tests) passes
 * {@link noCredentials}. The resolver alone sees the credentials: `SyncContext`
 * carries only the identity it returns, so verify them here (a signed session
 * cookie, an API key) and return nothing derived from their raw value.
 *
 * A failing `resolve` fails the request with its `AuthorizationError`, which
 * reaches the client: never put a credential in its message. A resolver that
 * wants to fail closed to anonymous returns its anonymous identity (for
 * example `undefined`) instead of failing. The server then refuses a request
 * whose sender says it is a signed-in user's (`PullRequest.signedIn`), so an
 * expired session does not empty that user's replica. Optional: absent ⇒
 * `identity` stays `undefined` (public/deny-by-default), and nothing is refused.
 */
export interface IdentityResolver {
  readonly resolve: (request: IdentityRequest) => Effect.Effect<unknown, AuthorizationError>;
  /**
   * Who a resolved identity is: an id that stays the same while their roles or
   * session change, or `None` for an anonymous one. The first principal to push
   * under a client id owns it, and nobody else can push under it. Defaults to
   * the identity itself when it is a non-empty string or a number. Give it for an identity
   * of any other shape: without it such an identity is no principal, and its
   * client ids are not protected.
   */
  readonly principal?: (identity: unknown) => Option.Option<string>;
}

/** An identity that names its principal by itself. */
const defaultPrincipal = (identity: unknown): Option.Option<string> =>
  Predicate.isNumber(identity) || (Predicate.isString(identity) && identity !== "")
    ? Option.some(globalThis.String(identity))
    : Option.none();

/** The {@link IdentityResolver} service; absent leaves `SyncContext.identity` undefined. */
export const IdentityResolver = Context.Service<IdentityResolver>(
  "@thomasfosterau/legation/IdentityResolver"
);

/**
 * The `SyncContext` a request runs under: the client group it names and the
 * identity `resolver` resolves from its credentials (ADR-0035). With no
 * resolver the identity stays `undefined` (anonymous). The credentials go to
 * the resolver and nowhere else: the context carries the group and the
 * resolved identity only. A failing resolver fails with its
 * `AuthorizationError`.
 *
 * Every carrier builds its context this way: the sync server for each push,
 * pull and read, and an HTTP handler outside the sync protocol (the JSON:API
 * tier's `RestHandlers`) from its own request's headers.
 */
export const resolveContext = (
  resolver: Option.Option<IdentityResolver>,
  request: IdentityRequest
): Effect.Effect<SyncContext, AuthorizationError> =>
  Option.match(resolver, {
    onNone: () => Effect.succeed({ clientGroupId: request.clientGroupId }),
    onSome: (identityResolver) =>
      identityResolver.resolve(request).pipe(
        Effect.map((identity) => ({
          clientGroupId: request.clientGroupId,
          identity,
          principal: Option.getOrUndefined(
            (identityResolver.principal ?? defaultPrincipal)(identity)
          ),
        }))
      ),
  });
