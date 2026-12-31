/**
 * SyncServer
 *
 * The library-owned server orchestration (ADR-0009): authorizes
 * subscriptions (deny-by-default auth filters + middleware), delegates
 * mutator execution and subset evaluation to the app's Backend, performs
 * CVR bookkeeping and patch computation, and fans out pokes over the
 * InvalidationBus. Carriers (RpcTransport, HTTP routes, in-memory) bind the
 * resulting ServerHandler.
 *
 * Fan-out matching is predicate-aware: a change hint pokes a client group
 * only when some hinted change plausibly affects one of its subscriptions.
 * A value-carrying PUT matches against the subset predicate, a delete against
 * the group's last-synced CVR; value-less hints and `Exists` predicates fall
 * back to the collection-level match. Soundness first — over-matching is safe
 * (a redundant poke costs an empty pull), under-matching would delay
 * convergence, so anything a single row can't decide matches (ADR-0009).
 */

import * as ActivityLog from "./ActivityLog.js";
import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import * as Cache from "effect/Cache";
import * as Order from "effect/Order";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import type { LazyArg } from "effect/Function";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import {
  Backend,
  type ChangeHint,
  type ChangeLog,
  evaluateAll,
  evaluateCountedAll,
  forRequest,
  ledgerOf,
  type SubsetEntry,
  type SyncContext,
  totalsOf,
} from "./Backend.js";
import {
  AuthPolicy,
  IdentityResolver,
  noCredentials,
  type SetBinder,
  SyncMiddleware,
  authorize,
  checkFilterable,
  passthroughMiddleware,
  resolveContext,
  differsFromPublic,
  publicScopes,
} from "./Authorization.js";
import * as Cvr from "./Cvr.js";
import * as Hash from "./Hash.js";
import { InvalidationBus } from "./InvalidationBus.js";
import {
  AuthorizationError,
  BackendError,
  QueryError,
  StoreError,
  SyncRejectedError,
  type SyncRejectedReason,
  VersionNotSupportedError,
} from "./Errors.js";
import type { RowId, RowVersion } from "./Collection.js";
import {
  ClientGroupId,
  type PatchOp,
  type PresenceRequest,
  type PullRequest,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type ReadRequest,
  type ReadResponse,
  type SharedPullRequest,
  type SharedPullResponse,
  type StreamedPatch,
} from "./Protocol.js";
import * as RowPredicate from "./Predicate.js";
import * as Problems from "./Problems.js";
import * as Query from "./Query.js";
import * as RequestLimits from "./RequestLimits.js";
import * as Telemetry from "./Telemetry.js";
import * as Background from "./internal/Background.js";
import * as SharedConversations from "./internal/SharedConversations.js";
import * as ClientOwner from "./ClientOwner.js";
import * as InvalidArgs from "./InvalidArgs.js";
import * as PokeHub from "./PokeHub.js";
import type * as Presence from "./Presence.js";
import * as PresenceHub from "./internal/PresenceHub.js";
import * as UnknownMutator from "./UnknownMutator.js";
import { type HandleOptions, type PokeOptions, ServerHandler } from "./Transport.js";
import type { Subset } from "./Subset.js";
import * as Subsets from "./Subset.js";

/** A refusal for `reason`, keeping `error` as its server-side cause. */
const refused =
  (reason: SyncRejectedReason) =>
  (error: { readonly message: string }): SyncRejectedError =>
    new SyncRejectedError({ reason, message: error.message, cause: error });

/**
 * A request's failure as the sync server answers it: an auth filter's or
 * middleware's denial is `Forbidden`, a refused query `Invalid`, a push no
 * retry can fix (an unknown mutator, args that fail their schema) `Invalid`,
 * any other backend or CVR store failure `Unavailable`. A refusal already classed where it arose (an identity
 * the resolver refused, a filter the collection does not declare) keeps its
 * reason.
 */
const asRejection = (
  error: AuthorizationError | QueryError | BackendError | StoreError | SyncRejectedError
): SyncRejectedError =>
  Match.valueTags(error, {
    AuthorizationError: refused("Forbidden"),
    QueryError: refused("Invalid"),
    BackendError: (backendError) =>
      refused(
        ClientOwner.isError(backendError)
          ? "Forbidden"
          : UnknownMutator.isError(backendError) || InvalidArgs.isError(backendError)
            ? "Invalid"
            : "Unavailable"
      )(backendError),
    StoreError: refused("Unavailable"),
    SyncRejectedError: (rejection) => rejection,
  });

/** Refuse a request over a limit ({@link SyncServerOptions.limits}). */
const withinLimits = (excess: RequestLimits.Excess): Effect.Effect<void, SyncRejectedError> =>
  Option.match(excess, {
    onNone: () => Effect.void,
    onSome: (message) => Effect.fail(new SyncRejectedError({ reason: "Invalid", message })),
  });

/** Who a presence request comes from, with the context its row read runs under. */
interface PresenceSession extends PresenceHub.Session {
  readonly context: SyncContext;
}

/**
 * The handler's presence members (ADR-0043) over an in-memory hub of `channels`, or none when
 * there are no channels. `read` reads the row a join names under the session's auth filter; the
 * join is admitted when the row comes back, refused when the filter hides it. `sessionOf` resolves
 * who sends each request, or listens: a client group is only a name anyone may use.
 */
const presenceMembers = (
  channels: ReadonlyArray<Presence.AnyChannel>,
  sessionOf: (
    clientGroupId: ClientGroupId,
    options?: HandleOptions
  ) => Effect.Effect<PresenceSession, SyncRejectedError>,
  limitsOf: (request: PresenceRequest) => RequestLimits.Excess,
  read: (
    session: PresenceSession,
    request: PresenceRequest,
    channel: Presence.AnyChannel
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: string }>,
    AuthorizationError | QueryError | BackendError | StoreError | SyncRejectedError
  >
): Effect.Effect<Pick<ServerHandler, "handlePresence" | "presenceFrames">, never, Scope.Scope> =>
  Array.isReadonlyArrayNonEmpty(channels)
    ? Effect.map(PresenceHub.make(channels), (hub) => ({
        handlePresence: (request, options) =>
          withinLimits(limitsOf(request)).pipe(
            Effect.andThen(sessionOf(request.clientGroupId, options)),
            Effect.flatMap((session) =>
              hub.handle(
                request,
                session,
                Option.match(
                  Array.findFirst(channels, (candidate) => candidate.name === request.channel),
                  {
                    onNone: () => Effect.succeed(false),
                    onSome: (channel) =>
                      read(session, request, channel).pipe(
                        Effect.map(Array.some((row) => row.id === request.id)),
                        Effect.catchTag("AuthorizationError", () => Effect.succeed(false)),
                        Effect.mapError(asRejection)
                      ),
                  }
                )
              )
            ),
            Effect.withSpan("legation/SyncServer.handlePresence")
          ),
        presenceFrames: (clientGroupId, options) =>
          hub
            .frames(
              Effect.tapError(sessionOf(clientGroupId, options), (error) =>
                Effect.logWarning(
                  "SyncServer: a presence listener's identity did not resolve",
                  error
                )
              )
            )
            // No such listener could have joined, so it is given nothing.
            .pipe(Stream.catchCause(() => Stream.empty)),
      }))
    : Effect.succeed({});

// Whether two `lastMutationIds` watermarks name the same ids at the same values.
const sameWatermark = (
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>
): boolean =>
  Record.keys(left).length === Record.keys(right).length &&
  Record.keys(left).every((key) => left[key] === right[key]);

/** One row a read returns: its collection beside the backend's `(id, version, value)`. */
export type ReadRow = ReadResponse["rows"][number];

/** What ADR-0025's read needs beside the request: the backend, the policy, and the middleware seam. */
export interface ReadDeps {
  readonly backend: Backend;
  readonly authPolicy: AuthPolicy;
  /** The interception seam; absent means passthrough. */
  readonly middleware?: SyncMiddleware;
}

/** A row's key across collections, for the read's row lookup. */
const rowKey = (collection: string, id: RowId): string => Hash.canonicalJson([collection, id]);

/**
 * Evaluate already-authorized subsets to their current rows: one
 * `Backend.evaluateAll` for the `(id, version)` sets, in subset order (a
 * bounded number of statements on a backend with `evaluateMany`), then one
 * `getRows` per collection over the union of its ids, as a pull's patch
 * assembly fetches. Each subset's rows come back in its **evaluated order**:
 * `getRows` promises nothing about order (a SQL `IN` returns whatever the engine
 * likes), and the order is the window's identity (ADR-0026). A row two subsets
 * share is returned once for each, as before.
 */
const evaluateRows = Effect.fnUntraced(function* (
  backend: Backend,
  context: SyncContext,
  subsets: ReadonlyArray<Subset>
): Effect.fn.Return<ReadonlyArray<ReadRow>, BackendError> {
  const { rows } = yield* settledRows(
    evaluateAll(backend, context, subsets),
    (evaluated) => evaluated,
    (evaluated) => rowsOf(backend, context, subsets, evaluated)
  );

  return rows;
});

/** How many times a read evaluates while the rows it fetches keep moving under it. */
const READ_ATTEMPTS = 3;

/**
 * Evaluate, then fetch the rows, again while a row changed in between: the
 * evaluation admitted the version it saw, and the new one may be hidden from this
 * reader. When it never settles, the rows that moved are left out.
 */
const settledRows = <A, E>(
  evaluate: Effect.Effect<A, E>,
  entriesOf: (evaluated: A) => ReadonlyArray<ReadonlyArray<SubsetEntry>>,
  fetchRows: (
    entries: ReadonlyArray<ReadonlyArray<SubsetEntry>>
  ) => Effect.Effect<FetchedRows, BackendError>,
  attempt = 1
): Effect.Effect<
  { readonly evaluated: A; readonly rows: ReadonlyArray<ReadRow> },
  E | BackendError
> =>
  Effect.flatMap(evaluate, (evaluated) =>
    Effect.flatMap(fetchRows(entriesOf(evaluated)), ({ rows, moved }) =>
      moved && attempt < READ_ATTEMPTS
        ? settledRows(evaluate, entriesOf, fetchRows, attempt + 1)
        : Effect.succeed({ evaluated, rows })
    )
  );

/** Fetched rows, and whether any was left out for having changed since it was evaluated. */
interface FetchedRows {
  readonly rows: ReadonlyArray<ReadRow>;
  readonly moved: boolean;
}

/**
 * The rows of evaluated subsets at their evaluated versions: one `getRows` per
 * collection, each subset's in its evaluated order.
 */
const rowsOf = Effect.fnUntraced(function* (
  backend: Backend,
  context: SyncContext,
  subsets: ReadonlyArray<Subset>,
  evaluated: ReadonlyArray<ReadonlyArray<SubsetEntry>>
): Effect.fn.Return<FetchedRows, BackendError> {
  const idsOf = (index: number): ReadonlyArray<RowId> =>
    (evaluated[index] ?? []).map((entry) => entry.id);
  const collections = Array.dedupe(subsets.map((subset) => subset.collection));
  const fetched = yield* Effect.forEach(
    collections,
    (collection) =>
      backend
        .getRows(
          context,
          collection,
          Array.dedupe(
            subsets.flatMap((subset, index) =>
              subset.collection === collection ? idsOf(index) : []
            )
          )
        )
        .pipe(Effect.map((rows) => [collection, rows] as const)),
    { concurrency: 1 }
  );

  const byKey = HashMap.fromIterable(
    fetched.flatMap(([collection, rows]) =>
      rows.map((row): readonly [string, ReadRow] => [
        rowKey(collection, row.id),
        { collection, ...row },
      ])
    )
  );
  const found = subsets.flatMap((subset, index) =>
    (evaluated[index] ?? []).flatMap((entry) =>
      Option.toArray(HashMap.get(byKey, rowKey(subset.collection, entry.id))).map((row) => ({
        row,
        current: row.version === entry.version,
      }))
    )
  );
  return {
    rows: found.flatMap(({ row, current }) => (current ? [row] : [])),
    moved: found.some(({ current }) => !current),
  };
});

/** Every collection a predicate reads: those its `Exists` nodes name, however nested. */
const existsCollections = (predicate: RowPredicate.Predicate): ReadonlyArray<string> =>
  Match.value(predicate).pipe(
    Match.tag("Exists", (node) => [node.collection, ...existsCollections(node.where)]),
    Match.tag("And", "Or", (node) => Array.flatMap(node.predicates, existsCollections)),
    Match.tag("Not", (node) => existsCollections(node.predicate)),
    Match.orElse(() => [])
  );

/**
 * Whether a subset's answer may have moved when `written` collections were
 * written: it reads its own collection and every collection its `where` joins.
 */
const touchedBy = (subset: Subset, written: HashSet.HashSet<string>): boolean =>
  HashSet.has(written, subset.collection) ||
  Array.some(existsCollections(subset.where), (collection) => HashSet.has(written, collection));

/** What a backend's change log answered for a position. */
interface WrittenSince {
  readonly position: string;
  readonly written: Option.Option<HashSet.HashSet<string>>;
}

const writtenSince = (
  log: ChangeLog,
  context: SyncContext,
  position: string
): Effect.Effect<WrittenSince, BackendError> =>
  Effect.map(log.changedSince(context, position), (written) => ({ position, written }));

/**
 * The subsets of a pull whose stored answers still hold (ADR-0040): when the
 * backend keeps a change log and the presented CVR recorded a position, those
 * whose answer it holds and that read no collection written since. Empty when
 * either is missing, so every subset is evaluated. `asked` is what the pull
 * already asked the log, used again when it was for the same position.
 */
const reusableAnswers = Effect.fnUntraced(function* (
  backend: Backend,
  context: SyncContext,
  subsets: ReadonlyArray<Subset>,
  previous: Option.Option<Cvr.Cvr>,
  asked: Option.Option<WrittenSince>
): Effect.fn.Return<HashMap.HashMap<number, Cvr.SubsetAnswer>, BackendError> {
  const log = backend.changeLog;
  const stored = Option.flatMap(previous, (cvr) =>
    cvr.position === undefined || cvr.subsets === undefined
      ? Option.none()
      : Option.some({ position: cvr.position, answers: cvr.subsets })
  );
  if (log === undefined || Option.isNone(stored)) return HashMap.empty();
  const { position } = stored.value;
  const { written } =
    Option.isSome(asked) && asked.value.position === position
      ? asked.value
      : yield* writtenSince(log, context, position);

  if (Option.isNone(written)) return HashMap.empty();
  return HashMap.fromIterable(
    Array.flatMap(subsets, (subset, index) =>
      touchedBy(subset, written.value)
        ? []
        : Array.map(
            Array.fromOption(HashMap.get(stored.value.answers, Subsets.hash(subset))),
            (answer) => [index, answer] as const
          )
    )
  );
});

// Evaluate the desired next view: (collection → id → version) per subset.
// A subset whose stored answer still holds (`reused`, by index) keeps it;
// the rest go to the backend together (`Backend.evaluateAll`), so a backend
// with `evaluateMany` answers the pull in a bounded number of round trips;
// one without it is asked per subset.
// Each subset's total rides beside it: `undefined` when the backend
// cannot count (`Backend.evaluateCounted` absent).
const evaluateView = Effect.fnUntraced(function* (
  backend: Backend,
  context: SyncContext,
  subsets: ReadonlyArray<Subset>,
  reused: HashMap.HashMap<number, Cvr.SubsetAnswer> = HashMap.empty()
) {
  const pending = Array.filter(subsets, (_, index) => !HashMap.has(reused, index));
  const evaluated = yield* evaluateCountedAll(backend, context, pending);

  // Stitch the evaluated answers back between the reused ones, in subset order.
  const [, answers] = Array.mapAccum(subsets, 0, (next, _, index) =>
    Option.match(HashMap.get(reused, index), {
      onSome: (answer): readonly [number, Cvr.SubsetAnswer] => [next, answer],
      onNone: (): readonly [number, Cvr.SubsetAnswer] => {
        const fresh = evaluated[next];
        return [
          next + 1,
          {
            entries: Array.map(fresh?.entries ?? [], (entry) => [entry.id, entry.version] as const),
            ...Defined.fields({ total: fresh?.total }),
          },
        ];
      },
    })
  );
  const rows = new Map<string, Map<RowId, RowVersion>>();
  Array.forEach(Array.zip(subsets, answers), ([subset, answer]) => {
    const collection = rows.get(subset.collection) ?? new Map<RowId, RowVersion>();
    Array.forEach(answer.entries, ([id, version]) => {
      collection.set(id, version);
    });
    rows.set(subset.collection, collection);
  });
  const view: Cvr.NextView = { rows };
  return {
    view,
    totals: answers.map((answer) => answer.total),
    answers: HashMap.fromIterable(
      Array.zipWith(subsets, answers, (subset, answer) => [Subsets.hash(subset), answer] as const)
    ),
  };
});

/** A row a pull evaluated whose value had changed by the time it was fetched. */
interface MovedRow {
  readonly collection: string;
  readonly id: RowId;
}

/**
 * A view without the changes to `moved` rows: each at the version the client holds, or
 * absent when it holds none. The next pull then finds them changed, or gone.
 */
const withoutMoved = (
  view: Cvr.NextView,
  previous: Cvr.NextView,
  moved: ReadonlyArray<MovedRow>
): Cvr.NextView => {
  if (Array.isReadonlyArrayEmpty(moved)) return view;
  const rows = new Map(
    [...view.rows].map(([collection, versions]) => [collection, new Map(versions)] as const)
  );
  Array.forEach(moved, ({ collection, id }) => {
    const held = previous.rows.get(collection)?.get(id);
    if (held === undefined) rows.get(collection)?.delete(id);
    else rows.get(collection)?.set(id, held);
  });
  return { rows };
};

// Assemble the patch from a CVR diff: a reset clear, then puts (rows fetched
// per collection) then deletes. A row fetched at another version than the one
// evaluated is left out and reported in `moved`: only the evaluated version was
// checked against what this reader may see.
const assemblePatch = Effect.fnUntraced(function* (
  backend: Backend,
  context: SyncContext,
  view: Cvr.NextView,
  difference: Cvr.CvrDiff,
  isReset: boolean
) {
  const patch: Array<PatchOp> = isReset ? [{ _tag: "Clear" }] : [];
  const moved: Array<MovedRow> = [];
  const putsByCollection = new Map<string, Map<RowId, RowVersion>>();
  Array.forEach(difference.puts, (put) => {
    const versions = putsByCollection.get(put.collection) ?? new Map<RowId, RowVersion>();
    const version = view.rows.get(put.collection)?.get(put.id);
    if (version !== undefined) versions.set(put.id, version);
    putsByCollection.set(put.collection, versions);
  });
  yield* Effect.forEach(
    putsByCollection,
    ([collection, versions]) =>
      Effect.gen(function* () {
        Array.forEach(yield* backend.getRows(context, collection, [...versions.keys()]), (row) => {
          if (row.version !== versions.get(row.id)) {
            moved.push({ collection, id: row.id });
            return;
          }
          patch.push({
            _tag: "Put",
            collection,
            id: row.id,
            version: row.version,
            value: row.value,
          });
        });
      }),
    { concurrency: 1, discard: true }
  );

  Array.forEach(difference.dels, (del) => {
    patch.push({ _tag: "Del", collection: del.collection, id: del.id });
  });
  return { patch, moved };
});

/**
 * ADR-0025's read without its carrier: pull's front half, then
 * `Backend.evaluate` + `getRows`, and nothing else. The subsets are checked
 * against the filterable set as the client's own text, handed to
 * `SyncMiddleware.onRead`, narrowed by the deny-by-default auth filters —
 * every subset before any is evaluated, so a denied subset anywhere in the
 * batch means no backend call at all — then each is evaluated to its
 * current rows in subset order, the evaluation batched through
 * `Backend.evaluateAll` and the values through one `getRows` per collection.
 * No cookie, no CVR read or write, no
 * `lastMutationIds`. `handleRead` is this behind the protocol's identity
 * resolution; a derived REST handler is this behind an HTTP request's —
 * one read path, two carriers.
 */
export const readSubsets: (
  deps: ReadDeps,
  context: SyncContext,
  request: ReadRequest
) => Effect.Effect<ReadonlyArray<ReadRow>, AuthorizationError | BackendError> = Effect.fnUntraced(
  function* (deps, context, request) {
    const authorized = yield* authorizeRead(deps, context, request);
    // One acquisition for the read's statements: a per-request backend opens it here.
    return yield* Effect.scoped(
      Effect.flatMap(forRequest(deps.backend), (backend) =>
        evaluateRows(backend, context, authorized)
      )
    );
  }
);

/** A read's subsets as the middleware leaves them: `onRead`'s, else `onPull`'s for the same ones. */
const throughMiddleware = (
  middleware: SyncMiddleware | undefined,
  context: SyncContext,
  request: ReadRequest
): Effect.Effect<ReadonlyArray<Subset>, AuthorizationError> => {
  if (middleware === undefined) return Effect.succeed(request.subsets);
  if (middleware.onRead !== undefined) {
    return Effect.map(middleware.onRead(context, request), ({ subsets }) => subsets);
  }
  return Effect.map(
    middleware.onPull(context, {
      clientGroupId: request.clientGroupId,
      subscriptions: request.subsets,
    }),
    ({ subscriptions }) => subscriptions
  );
};

/**
 * A read's front half, shared by {@link readSubsets}, {@link readSubsetsCounted}
 * and {@link readTotal}: the filterable check on the request as it arrived,
 * `onRead` middleware, then the deny-by-default auth filters.
 */
const authorizeRead = Effect.fnUntraced(function* (
  deps: ReadDeps,
  context: SyncContext,
  request: ReadRequest
): Effect.fn.Return<ReadonlyArray<Subset>, AuthorizationError | BackendError> {
  yield* Effect.forEach(request.subsets, (subset) => checkFilterable(deps.authPolicy, subset), {
    concurrency: 1,
    discard: true,
  });
  const subsets = yield* throughMiddleware(deps.middleware, context, request);
  return yield* Effect.forEach(
    subsets,
    (subset) => authorize(deps.authPolicy, context, subset, "server"),
    { concurrency: 1 }
  );
});

/**
 * {@link readSubsets} with the request's **total** beside its rows: the
 * number of rows the subsets' `where`s match under the request's identity,
 * whatever their windows, summed over the subsets the middleware returned (as
 * {@link readTotal} sums them). One pass through the front half and, on a
 * backend with `evaluateCounted`, one evaluation for rows and total both, so a
 * listing's page and its `meta.total` come from the same statements.
 */
export const readSubsetsCounted: (
  deps: ReadDeps,
  context: SyncContext,
  request: ReadRequest
) => Effect.Effect<
  { readonly rows: ReadonlyArray<ReadRow>; readonly total: number },
  AuthorizationError | BackendError
> = Effect.fnUntraced(function* (deps, context, request) {
  const authorized = yield* authorizeRead(deps, context, request);
  return yield* Effect.scoped(
    Effect.flatMap(forRequest(deps.backend), (backend) =>
      Effect.gen(function* () {
        const { evaluated: counted, rows } = yield* settledRows(
          evaluateCountedAll(backend, context, authorized),
          Array.map((answer) => answer.entries),
          (entries) => rowsOf(backend, context, authorized, entries)
        );
        const totals = counted.every((answer) => answer.total !== undefined)
          ? counted.map((answer) => answer.total ?? 0)
          : yield* totalsOf(backend, context, authorized);

        return { rows, total: totals.reduce((sum, total) => sum + total, 0) };
      })
    )
  );
});

/**
 * The **total** of a read's root subset: how many rows its `where`
 * matches under the request's identity, whatever its window. The same front
 * half as {@link readSubsets} (the filterable check, `onRead` middleware,
 * deny-by-default auth filters), then `Backend.totalsOf` in place of the
 * evaluation. A read middleware that rewrites the one subset into several
 * gets their totals summed, as {@link readSubsets} concatenates their rows.
 * This is what the derived REST handler writes as `meta.total`, so it matches
 * the total a pull reports for the same subscription.
 */
export const readTotal: (
  deps: ReadDeps,
  context: SyncContext,
  subset: Subset
) => Effect.Effect<number, AuthorizationError | BackendError> = Effect.fnUntraced(
  function* (deps, context, subset) {
    const authorized = yield* authorizeRead(deps, context, {
      clientGroupId: context.clientGroupId,
      subsets: [subset],
    });
    const totals = yield* Effect.scoped(
      Effect.flatMap(forRequest(deps.backend), (backend) => totalsOf(backend, context, authorized))
    );

    return totals.reduce((sum, total) => sum + total, 0);
  }
);

/**
 * Server construction options. Both default to today's behaviour: an
 * absent `acceptSchemaVersion` accepts every version, and an absent
 * `cookieNamespace` mints bare cookies.
 */
export interface SyncServerOptions {
  /**
   * Schema-version acceptor: decide whether a request's declared
   * `schemaVersion` (possibly `undefined` for an old client) is one this build
   * serves. Returning `false` makes `handlePush`/`handlePull` fail up front with
   * a {@link VersionNotSupportedError} — before applying mutations or computing a
   * patch — so an obsolete build is told to update and the journal is not
   * poisoned. Default: accept everything.
   */
  readonly acceptSchemaVersion?: (version: string | undefined) => boolean;
  /**
   * Fleet cookie-reset namespace. Every cookie this server mints is
   * tagged with this namespace; a presented cookie carrying a *different*
   * namespace is treated as unknown, so its next pull degrades to a reset patch
   * (`Clear` + full puts, exactly as an unrecognised cookie does). Bumping this
   * value on deploy therefore forces every previously-issued cookie to reset in
   * one place — the runtime side of ADR-0014's schema-epoch bump. Default: `""`
   * (bare cookies, today's format).
   */
  readonly cookieNamespace?: string;
  /**
   * Stream patches (ADR-0008, #925): when a write's fan-out would poke a client
   * group that is listening on `ServerHandler.pokes`, run the group's pull for
   * it and send the response on the poke (`Poke.streamed`), so the client skips
   * the round trip. The pull is the one the group last asked for, from the
   * newest cookie minted for it, under the credentials that pull presented, so
   * the `IdentityResolver` checks them again each time. A client applies it only
   * when it still holds that cookie; otherwise it pulls, as for a poke.
   *
   * Pokes stay the fallback: a group with no listener, no pull served by this
   * server yet, a patch over `maxOps`, or a pull that fails gets a contentless
   * poke. Turn it on where the carrier streams (a WebSocket); a poke carried by
   * HTTP or Web Push gains nothing from it. The server keeps each group's last
   * pull request and its credentials in memory while it is on. Default: off.
   */
  readonly streamPatches?: boolean | StreamPatchesOptions;
  /**
   * How long a poke stream goes on trusting the identity its credentials last
   * resolved to. A streamed patch due after that resolves them again, and is
   * sent without its rows when they no longer give the same identity, so a
   * revoked session sees no more than this much of the user's changes. `0`
   * asks before every patch. Default 30 seconds.
   */
  readonly pokeIdentityTtl?: Duration.Input;
  /**
   * How long a client group may go without a pull, while nothing listens for
   * its pokes, before the server forgets it: its subscriptions, last-synced
   * view, streamed-pull session and cached named sets are dropped, and it
   * stops leasing its topics. Its next pull registers it again, as a first
   * pull does. Set it well above the clients' `pullInterval`. Default 15
   * minutes.
   */
  readonly groupIdleTtl?: Duration.Input;
  /**
   * The most client groups the server keeps while nothing listens for their
   * pokes. Past it the ones that pulled longest ago are forgotten, as after
   * `groupIdleTtl`. A client chooses its group's id, so this bounds what one
   * caller can make the server remember. Default 10,000.
   */
  readonly maxIdleGroups?: number;
  /**
   * How much one request may ask for: how many mutations, subscriptions, filter
   * conditions and rows. A request over a limit is refused as `Invalid` before
   * anything else is done with it. Each limit left out keeps its default
   * (`RequestLimits.defaults`), and `Infinity` turns one off.
   */
  readonly limits?: Partial<RequestLimits.RequestLimits>;
  /**
   * Shared anonymous pulls (ADR-0032), which `handleSharedPull` serves.
   * Absent, they still answer, with the defaults below.
   */
  readonly shared?: SharedPullOptions;
  /**
   * Presence channels (ADR-0043) this server answers, through `handlePresence` and
   * `presenceFrames`. A join is admitted when the session may read the row, checked again at each
   * renewal after half the channel's `ttl`. Peers live in this server's memory only. Absent or
   * empty, the handler offers no presence and clients report `PresenceUnavailable`.
   */
  readonly presence?: ReadonlyArray<Presence.AnyChannel>;
}

/** Tuning for shared anonymous pulls ({@link SyncServerOptions.shared}). */
export interface SharedPullOptions {
  /**
   * The identity the `IdentityResolver` gives an anonymous request: a shared
   * pull is served only to a request that resolves to it, and a collection is
   * shareable when its auth filter, for it, is a constant. Default `undefined`,
   * what a request resolves to with no resolver.
   */
  readonly anonymousIdentity?: unknown;
  /**
   * How long one generation answers without the backend being asked again,
   * when no write this server hears of touched it: the staleness bound for
   * writes the invalidation bus does not carry. Default 1 second.
   */
  readonly maxAge?: Duration.Input;
}

/** The default {@link SharedPullOptions.maxAge}. */
const DEFAULT_SHARED_MAX_AGE = Duration.seconds(1);

/** The client group a shared pull's context names: a shareable filter never reads it. */
const SHARED_CLIENT_GROUP = ClientGroupId.make("legation/shared");

/** Tuning for {@link SyncServerOptions.streamPatches}. */
export interface StreamPatchesOptions {
  /**
   * The most patch operations one streamed patch carries; a bigger patch is
   * sent as a contentless poke, and the client pulls it. Default 1000.
   */
  readonly maxOps?: number;
}

/** The default {@link SyncServerOptions.groupIdleTtl}. */
const DEFAULT_GROUP_IDLE_TTL = Duration.minutes(15);

/** The default {@link SyncServerOptions.maxIdleGroups}. */
const DEFAULT_MAX_IDLE_GROUPS = 10_000;

/** The default {@link StreamPatchesOptions.maxOps}. */
const DEFAULT_STREAMED_MAX_OPS = 1000;

/** How many identities' keys a server remembers. */
const VIEWER_CACHE_CAPACITY = 1000;

/**
 * A stream's viewer, and the viewer its credentials resolve to now, asked again
 * once the last answer is older than `pokeIdentityTtl`: a session that ends
 * stops seeing streamed patches, though its stream stays open.
 */
const watchViewer = Effect.fnUntraced(function* (
  ask: Effect.Effect<PokeHub.Viewer>,
  options: Pick<SyncServerOptions, "pokeIdentityTtl"> | undefined
) {
  const ttl = Duration.toMillis(Duration.fromInputUnsafe(options?.pokeIdentityTtl ?? "30 seconds"));
  const resolve = Effect.gen(function* () {
    const viewer = yield* ask;

    return { viewer, at: yield* Clock.currentTimeMillis };
  });
  const first = yield* resolve;
  const latest = yield* Ref.make(first);

  const current = Effect.gen(function* () {
    const last = yield* Ref.get(latest);
    if ((yield* Clock.currentTimeMillis) - last.at < ttl) return last.viewer;
    const next = yield* resolve;
    yield* Ref.set(latest, next);

    return next.viewer;
  });
  return { viewer: first.viewer, current };
});

/**
 * How many cookies a client group may hold unconfirmed: a streamed patch
 * mints one the client may or may not have applied, and they are dropped
 * when the client next pulls. Past this many, the server pokes instead, so the
 * client pulls and the list collapses.
 */
const MAX_HELD_COOKIES = 16;

/**
 * How many identities a group's subscriptions and streamed-pull sessions are kept
 * for. A browser's group has one or two at a time; past it the one that pulled
 * longest ago is forgotten, which costs it pokes until its next pull.
 */
const MAX_GROUP_IDENTITIES = 8;

/** The newest {@link MAX_GROUP_IDENTITIES} entries of a group, by when each last pulled. */
const keepNewest = <A>(
  entries: HashMap.HashMap<string, A>,
  pulledAt: (entry: A) => number
): HashMap.HashMap<string, A> =>
  HashMap.size(entries) <= MAX_GROUP_IDENTITIES
    ? entries
    : HashMap.fromIterable(
        HashMap.toEntries(entries)
          .toSorted(([, first], [, second]) => pulledAt(second) - pulledAt(first))
          .slice(0, MAX_GROUP_IDENTITIES)
      );

/** What one identity reads as a client group, for fan-out. */
interface Reader {
  /** The authorized windows, and the collections its shared pulls and named sets read. */
  readonly subsets: ReadonlyArray<Subset>;
  /**
   * The collections it reads through shared pulls. Its session CVR holds none of
   * their rows, so the fan-out pokes it on any write to one instead of matching
   * the write against what it holds.
   */
  readonly sharedReads: ReadonlyArray<string>;
  /** Its last-synced view, for matching a delete against the rows it holds. */
  readonly view: Option.Option<Cvr.Cvr>;
  /** What an idle pull needs of the CVR that `view` was stored as. */
  readonly known: Option.Option<KnownCvr>;
  readonly pulledAt: number;
}

/**
 * What a server remembers of the last CVR it stored or read for a reader. Its
 * rows are the reader's `view`, so a pull that finds nothing written since
 * `position` answers without reading the CVR.
 */
interface KnownCvr {
  readonly cookie: string;
  /** The change-log position the view is right at. */
  readonly position: string;
  /** Each subscription's total, by `Subset.hash`. */
  readonly totals: HashMap.HashMap<string, number | undefined>;
  /** When the CVR store last read or wrote it. */
  readonly touchedAt: number;
}

/** A reader's view and what is known of its CVR, for a pull that presents that CVR's cookie. */
interface IdleView {
  readonly view: Cvr.Cvr;
  readonly known: KnownCvr;
}

/**
 * How long idle pulls may go without reading the CVR. A store that drops what is
 * used least, or that expires what nobody reads, then still sees it in use.
 */
const CVR_UNREAD_MILLIS = 5 * 60_000;

/**
 * The view a pull may answer from when nothing it reads was written since: the
 * reader's last one, when the pull presents its cookie, under the same scope
 * epoch, for exactly the same subsets.
 */
const idleViewOf = (
  reader: Option.Option<Reader>,
  pull: {
    readonly cookie: Option.Option<string>;
    readonly epoch: string;
    readonly subsets: ReadonlyArray<Subset>;
    readonly now: number;
  }
): Option.Option<IdleView> =>
  Option.filter(
    Option.flatMap(reader, ({ view, known }) => Option.all({ view, known })),
    ({ known }) => {
      const hashes = HashSet.fromIterable(Array.map(pull.subsets, Subsets.hash));
      return (
        Option.contains(pull.cookie, known.cookie) &&
        cookieEpochOf(known.cookie) === pull.epoch &&
        pull.now - known.touchedAt < CVR_UNREAD_MILLIS &&
        HashSet.size(hashes) === HashMap.size(known.totals) &&
        HashSet.every(hashes, (hash) => HashMap.has(known.totals, hash))
      );
    }
  );

/**
 * A client group's pull as the streaming fan-out replays it: the request it
 * last sent, the credentials it presented, the newest cookie minted for it, and
 * every cookie minted for it that it may still hold (the one it presented,
 * then each since), which its next pull drops but for the one it presents.
 */
interface PullSession {
  readonly request: PullRequest;
  readonly options: Option.Option<HandleOptions>;
  readonly cookie: string;
  readonly held: ReadonlyArray<string>;
  /**
   * What the group was last sent beside its rows: the watermark, the
   * rejections and the totals, as {@link sentOf} keys them. A streamed pull
   * that changes no row and none of these sends nothing.
   */
  readonly sent: string;
  /** The key of the identity the pull resolved to: the only listener its streamed patches reach. */
  readonly viewer: string;
  readonly pulledAt: number;
}

/** What the options let one caller ask for and leave behind. */
const boundsOf = (options: SyncServerOptions | undefined) => ({
  limits: { ...RequestLimits.defaults, ...options?.limits } satisfies RequestLimits.RequestLimits,
  maxIdleGroups: options?.maxIdleGroups ?? DEFAULT_MAX_IDLE_GROUPS,
});

/**
 * How many lineages of one identity a group keeps: its replica's, and those of
 * the server renders and tabs that pulled beside it without a cookie.
 */
const MAX_LINEAGES = 8;
/** How many lineages a group tracks over every identity; past it the oldest are only forgotten. */
const MAX_TRACKED_LINEAGES = 64;

/** One run of pulls, each from the last one's cookie: whose it is, and the cookies it holds. */
interface Lineage {
  /** The identity they were minted for, canonically serialised. */
  readonly identity: string;
  readonly cookies: ReadonlyArray<string>;
}

/** A pull's answer, and the key of the identity it was answered for (while streaming is on). */
interface ServedPull {
  readonly response: PullResponse;
  readonly viewer: PokeHub.Viewer;
  /** The cookie the patch starts from, when the server knew the one presented. */
  readonly presented: string | undefined;
}

/** A pull response's non-row content, as one comparable key. */
const sentOf = (response: PullResponse): string =>
  Hash.canonicalJson([response.lastMutationIds, response.rejected ?? [], response.totals ?? []]);

/** Separator between a cookie's fleet namespace and its random body. */
const COOKIE_NAMESPACE_SEP = "::";

/** The fleet namespace a cookie was minted under (`""` for a bare cookie). */
const cookieNamespaceOf = (cookie: string): string => {
  const index = cookie.indexOf(COOKIE_NAMESPACE_SEP);
  return index === -1 ? "" : cookie.slice(0, index);
};

/** Separator between a cookie's body and its scope epoch. */
const COOKIE_EPOCH_SEP = "~e";

/** The scope epoch a cookie was minted under (`""` for one that carries none). */
const cookieEpochOf = (cookie: string): string => {
  const index = cookie.lastIndexOf(COOKIE_EPOCH_SEP);
  return index === -1 ? "" : cookie.slice(index + COOKIE_EPOCH_SEP.length);
};

/**
 * A pull's scope epoch (ADR-0015 amendment): a hash of the named sets it
 * bound, by name, with their members, so servers sharing a CVR store agree on
 * it, and it moves exactly when a bound set's members do. `""` when the pull
 * bound no set: such a cookie carries no epoch. It records which scope a
 * cookie's CVR was computed under; a pull diffs across epochs all the same.
 */
const scopeEpochOf = (bound: HashMap.HashMap<string, BoundSet>): string =>
  HashMap.isEmpty(bound)
    ? ""
    : Hash.contentHash(
        Array.sortWith(HashMap.toEntries(bound), ([name]) => name, Order.String).map(
          ([name, values]) => [
            name,
            Option.match(values, {
              onNone: () => null,
              onSome: (members) =>
                [...members].map((member) => Hash.canonicalJson(member)).toSorted(),
            }),
          ]
        )
      );

/** A bound named set's members: `None` when its resolution failed (it narrows). */
type BoundSet = Option.Option<ReadonlyArray<RowPredicate.Literal>>;

/** One session's cached named sets, by {@link setKey}. */
type SessionSets = HashMap.HashMap<string, CachedSet>;

/** A cached named set's key: the collection whose scope declares it, and its name. */
const setKey = (collection: string, name: string): string => Hash.canonicalJson([collection, name]);

/**
 * One session's cached resolution of a named set: the members (`None`
 * when the resolver failed), when they were resolved, the collection a write to
 * which makes them stale, and whether one has.
 */
interface CachedSet {
  /** The identity the set was resolved for, canonically serialised. */
  readonly identity: string;
  readonly values: Option.Option<ReadonlyArray<RowPredicate.Literal>>;
  readonly resolvedAt: number;
  readonly maxAgeMillis: number;
  readonly source: string;
  readonly stale: boolean;
}

// ─── Fan-out matching ────────────────────────────────────────────────────────
//
// Correctness invariant (ADR-0009): over-matching is safe — a redundant poke
// costs an empty pull — but under-matching would delay convergence (the next
// interval pull still recovers it). So every rule below matches when a single
// row can't decide the question.

/** Whether a group's subsets touch any of the hinted collections (today's match). */
const collectionMatch = (touched: ReadonlySet<string>, subsets: ReadonlyArray<Subset>): boolean =>
  subsets.some((subset) => touched.has(subset.collection));

/** Does any hinted PUT value satisfy some subset's predicate? */
const someValueMatches = (
  values: ReadonlyArray<{ readonly value: unknown }>,
  subsets: ReadonlyArray<Subset>
): boolean =>
  values.some(({ value }) => subsets.some((subset) => RowPredicate.test(subset.where, value)));

/** Does the group's last-synced view hold a row this hint deletes? */
const someDeleteHeld = (
  hint: ChangeHint,
  putIds: ReadonlySet<string>,
  groupCvr: Option.Option<Cvr.Cvr>
): boolean => {
  const held = Option.flatMapNullishOr(groupCvr, (cvr) => cvr.rows.get(hint.collection));
  return Option.exists(held, (ids) => hint.ids.some((id) => !putIds.has(id) && ids.has(id)));
};

/**
 * Whether one hint plausibly affects some of a group's subsets on the hint's
 * collection. An `Exists` node is relational (a single row can't decide it) and
 * a value-less hint carries no row to test, so both fall back to a match; a
 * value-carrying PUT matches by predicate, a delete by the group's CVR.
 */
const hintAffects = (
  hint: ChangeHint,
  subsets: ReadonlyArray<Subset>,
  groupCvr: Option.Option<Cvr.Cvr>
): boolean => {
  if (subsets.some((subset) => RowPredicate.hasExists(subset.where))) return true;
  if (hint.values === undefined) return true;
  const putIds = new Set(hint.values.map((value) => value.id));
  return someValueMatches(hint.values, subsets) || someDeleteHeld(hint, putIds, groupCvr);
};

/**
 * Predicate-level match for a group: some hint on a collection the group
 * subscribes plausibly affects one of its subsets there.
 */
const predicateMatch = (
  hints: ReadonlyArray<ChangeHint>,
  subsets: ReadonlyArray<Subset>,
  groupCvr: Option.Option<Cvr.Cvr>
): boolean =>
  hints.some((hint) => {
    const onCollection = subsets.filter((subset) => subset.collection === hint.collection);
    return Array.isReadonlyArrayNonEmpty(onCollection) && hintAffects(hint, onCollection, groupCvr);
  });

// ─── Activity entries ─────────────────────────────────────────────────────────

/** The rows a patch names, without their values. */
const rowRefs = (patch: ReadonlyArray<PatchOp>): Array<{ collection: string; id: RowId }> =>
  Array.flatMap(patch, (op) =>
    Match.valueTags(op, {
      Put: ({ collection, id }) => [{ collection, id }],
      Del: ({ collection, id }) => [{ collection, id }],
      Clear: () => [],
    })
  );

/** What the server did with each mutation of a push, read off its response. */
const pushHandled = (request: PushRequest, response: PushResponse): ActivityLog.Input => ({
  _tag: "PushHandled",
  clientGroupId: request.clientGroupId,
  outcomes: Array.map(request.mutations, ({ clientId, mutationId }) => ({
    clientId,
    mutationId,
    outcome: Array.some(
      response.rejected ?? [],
      (entry) => entry.clientId === clientId && entry.mutationId === mutationId
    )
      ? "rejected"
      : mutationId <= (response.lastMutationIds[clientId] ?? 0)
        ? "applied"
        : "skipped",
  })),
  lastMutationIds: response.lastMutationIds,
});

// ─── Server introspection ─────────────────────────────────────────────────────

/** One active client group as the server sees it: its authorised subsets and CVR size. */
export interface ServerGroup {
  readonly clientGroupId: ClientGroupId;
  /** The subsets authorised on the group's most recent pull. */
  readonly subsets: ReadonlyArray<Subset>;
  /** Rows tracked in the group's last-synced CVR, summed across collections. */
  readonly cvrSize: number;
}

/**
 * A read-only view of the sync server's live fan-out state: the active
 * client groups with their authorised subsets and CVR sizes, plus poke
 * counters. Reads the handler's internal `activeSubsets`/`activeCvrs` Refs and
 * the `legation_*` poke metrics; does not change fan-out behaviour.
 */
export interface ServerIntrospection {
  /** Active client groups with their authorised subsets and CVR sizes. */
  readonly groups: Effect.Effect<ReadonlyArray<ServerGroup>>;
  /** Total pokes published by fan-out (cumulative counter snapshot). */
  readonly pokesPublished: Effect.Effect<number>;
  /** Total pokes suppressed by predicate matching (cumulative counter snapshot). */
  readonly pokesSuppressed: Effect.Effect<number>;
}

/**
 * The client's subscriptions' totals, in its order. `totals` starts with the direct
 * subscriptions, one per entry of the request the middleware returned (`checked`); when that is
 * not the client's own count, none can be placed against the client's list, and none is sent.
 */
const placedTotals = (
  totals: ReadonlyArray<number | undefined>,
  checked: PullRequest,
  request: PullRequest
): Option.Option<ReadonlyArray<number>> => {
  const direct = totals.slice(0, checked.subscriptions.length);
  return checked.subscriptions.length === request.subscriptions.length &&
    Array.isReadonlyArrayNonEmpty(direct) &&
    direct.every(Predicate.isNumber)
    ? Option.some(direct)
    : Option.none();
};

/** Rows a CVR holds, summed across its collections. */
const cvrSize = (cvr: Cvr.Cvr): number => {
  let total = 0;
  Array.forEach(cvr.rows.values(), (rows) => {
    total += rows.size;
  });
  return total;
};

/** The handler paired with its introspection view. */
export interface ServerHandlerWithIntrospection {
  readonly handler: ServerHandler;
  readonly introspection: ServerIntrospection;
}

/** Build the ServerHandler together with its introspection view (with options). */
export const makeWithIntrospectionWith: (
  options?: SyncServerOptions
) => Effect.Effect<
  ServerHandlerWithIntrospection,
  never,
  Backend | AuthPolicy | Cvr.CvrStore | InvalidationBus | Scope.Scope
> = Effect.fn("legation/SyncServer.makeWithIntrospectionWith")(function* (options) {
  const acceptSchemaVersion = options?.acceptSchemaVersion ?? (() => true);
  const cookieNamespace = options?.cookieNamespace ?? "";
  const streaming = options?.streamPatches;
  const streamedMaxOps =
    streaming === undefined || streaming === false
      ? Option.none<number>()
      : Option.some(
          (streaming === true ? undefined : streaming.maxOps) ?? DEFAULT_STREAMED_MAX_OPS
        );
  // Reject an unsupported schema version up front, before any mutation is
  // applied or patch computed, so the journal is never poisoned.
  const checkVersion = (version?: string): Effect.Effect<void, VersionNotSupportedError> =>
    acceptSchemaVersion(version)
      ? Effect.void
      : Effect.fail(
          new VersionNotSupportedError({
            schemaVersion: version,
            message: `Schema version ${version ?? "(unset)"} is not supported by this server`,
          })
        );
  const { limits, maxIdleGroups } = boundsOf(options);
  // The configured backend. Each push, pull and read runs against `forRequest`'s
  // acquisition of it, one per request; everything else here is per server.
  const configured = yield* Backend;
  // Read once, as the client engine reads it: off unless the app provides one.
  const activity = yield* ActivityLog.ActivityLog;
  const authPolicy = yield* AuthPolicy;
  const cvrStore = yield* Cvr.CvrStore;
  const bus = yield* InvalidationBus;
  const middleware = (yield* Effect.serviceOption(SyncMiddleware)).pipe((option) =>
    Option.isSome(option) ? option.value : passthroughMiddleware
  );
  // Optional: resolve named-query subscriptions to subsets (Query.ts).
  const resolverOption = yield* Effect.serviceOption(Query.QueryResolver);
  // Optional: resolve the request's identity onto SyncContext.identity.
  const identityOption = yield* Effect.serviceOption(IdentityResolver);

  // The request's credentials go to the resolver and nowhere else (ADR-0035):
  // the SyncContext built here carries the group and the resolved identity only.
  const contextOf = (
    clientGroupId: ClientGroupId,
    handleOptions?: HandleOptions
  ): Effect.Effect<SyncContext, SyncRejectedError> =>
    resolveContext(identityOption, {
      clientGroupId,
      credentials: Option.getOrElse(
        handleOptions?.credentials ?? Option.none(),
        () => noCredentials
      ),
    }).pipe(Effect.mapError(refused("Unauthorized")));

  // An identity object with no `principal` leaves its clients' ids unprotected
  // (`ClientOwner`); said once, since every push would say it.
  const warned = yield* Ref.make(false);
  const warnUnbound = (context: SyncContext): Effect.Effect<void> =>
    Predicate.isObjectOrArray(context.identity) &&
    Option.exists(identityOption, (resolver) => resolver.principal === undefined)
      ? Effect.flatMap(Ref.getAndSet(warned, true), (already) =>
          already
            ? Effect.void
            : Effect.logWarning(
                "SyncServer: the IdentityResolver has no `principal`, so client ids are not bound to who pushes with them. Return the user's id from it."
              )
        )
      : Effect.void;

  // The key of a request's identity, which a streamed patch and its listener must
  // share. A digest, so a carrier can keep it without keeping the identity; cached,
  // since every pull and poke stream asks for its own.
  const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest);
  const viewers = yield* Cache.make({
    capacity: VIEWER_CACHE_CAPACITY,
    lookup: (identity: string) =>
      digest.digestHex(Digest.sha256, new TextEncoder().encode(identity)),
  });
  const identityKey = (context: SyncContext): Effect.Effect<string> =>
    Cache.get(viewers, Hash.canonicalJson(context.identity ?? null));
  const viewerOf = (context: SyncContext): Effect.Effect<PokeHub.Viewer> =>
    Option.isNone(streamedMaxOps) ? Effect.succeedNone : Effect.asSome(identityKey(context));
  // Every server without a resolver, and every signed-out reader, asks for this one.
  yield* identityKey({ clientGroupId: ClientGroupId.make("anonymous") });

  // Shared anonymous pulls (ADR-0032): which collections may share, and the
  // conversations.
  const anonymousIdentity = options?.shared?.anonymousIdentity;
  const anonymousKey = Hash.canonicalJson(anonymousIdentity ?? null);
  // Probed once, on the first shared pull, so a server that serves none never
  // runs its filters outside a request.
  const shareable = yield* Effect.cached(publicScopes(authPolicy, { identity: anonymousIdentity }));
  // Whether the resolver named nobody. An identity object with no `principal` to ask is somebody.
  const isNobody = ({ identity, principal }: SyncContext, resolver: IdentityResolver): boolean =>
    Predicate.isNullish(identity) ||
    identity === "" ||
    (resolver.principal !== undefined && principal === undefined) ||
    (anonymousIdentity !== undefined && Hash.canonicalJson(identity) === anonymousKey);

  // The context of a push, pull or read. A signed-in user's request that resolves to nobody is
  // refused: answered as a signed-out reader's, it would empty their replica. With no resolver
  // there is nobody to tell apart.
  const contextFor = Effect.fnUntraced(function* (
    request: Pick<PullRequest, "clientGroupId" | "signedIn">,
    handleOptions?: HandleOptions
  ): Effect.fn.Return<SyncContext, SyncRejectedError> {
    const context = yield* contextOf(request.clientGroupId, handleOptions);
    const isRefused =
      request.signedIn === true &&
      Option.exists(identityOption, (resolver) => isNobody(context, resolver));
    if (!isRefused) return context;
    return yield* new SyncRejectedError({
      reason: "Unauthorized",
      message: "The request is a signed-in user's, but its credentials name nobody: sign in again",
    });
  });

  const sharedOptions: SharedConversations.SharedOptions = {
    namespace: cookieNamespace,
    maxAge: Duration.fromInputUnsafe(options?.shared?.maxAge ?? DEFAULT_SHARED_MAX_AGE),
    idleTtl: Duration.fromInputUnsafe(options?.groupIdleTtl ?? DEFAULT_GROUP_IDLE_TTL),
  };
  const shared: SharedConversations.SharedConversations = yield* SharedConversations.make(
    cvrStore,
    sharedOptions
  );

  // When each group last pulled, for idle eviction: the groups this server serves.
  const lastPulled = yield* Ref.make(HashMap.empty<ClientGroupId, number>());
  const pokeHub = yield* PokeHub.make((clientGroupId) =>
    Effect.map(Ref.get(lastPulled), HashMap.has(clientGroupId))
  );
  // A request's entries go to the server's own log, caused only by the server's
  // own entries: an in-process transport runs the handler in the client's fiber,
  // whose log and cause are the client's.
  const asServer =
    (cause: Option.Option<number>) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      effect.pipe(
        Effect.provideService(ActivityLog.CurrentCause, cause),
        Effect.provideService(ActivityLog.ActivityLog, activity)
      );
  const note = (entry: LazyArg<ActivityLog.Input>) => ActivityLog.recordTo(activity, entry);
  // Record a request's failure, then fail with it.
  const failedWith =
    (clientGroupId: ClientGroupId, operation: "push" | "pull" | "read") =>
    (error: SyncRejectedError | VersionNotSupportedError) =>
      note(() => ({
        _tag: "RequestFailed",
        clientGroupId,
        operation,
        error: { _tag: error._tag, message: error.message },
      }));
  const poke = (clientGroupId: ClientGroupId) =>
    pokeHub
      .publish(clientGroupId, { reason: undefined })
      .pipe(
        Effect.andThen(Metric.update(Telemetry.pokesTotal, 1)),
        Effect.andThen(note(() => ({ _tag: "PokeSent", clientGroupId })))
      );
  // Each session's named-set resolutions, by client group, then by the
  // set's key: the collection whose scope declares it and its name, so two
  // collections that declare different sets under one name never share an
  // entry.
  const setCache = yield* Ref.make(HashMap.empty<ClientGroupId, SessionSets>());
  const sessionSetsOf = (
    all: HashMap.HashMap<ClientGroupId, SessionSets>,
    clientGroupId: ClientGroupId
  ) => Option.getOrElse(HashMap.get(all, clientGroupId), () => HashMap.empty<string, CachedSet>());
  // How many writes each source collection has seen. A resolution that
  // overlaps a write to its source is cached as stale, so the write's hint,
  // which found no entry to mark while the resolution was in flight, is not
  // lost until the set's maxAge passes.
  const sourceWrites = yield* Ref.make(HashMap.empty<string, number>());
  const writesTo = (source: string) =>
    Effect.map(Ref.get(sourceWrites), (counts) =>
      Option.getOrElse(HashMap.get(counts, source), () => 0)
    );

  // Bind a named set for a pull, from the session's cache while it is fresh:
  // not marked stale by a write to its source, and younger than its maxAge.
  // Otherwise the set is resolved again and cached; a failed resolution binds
  // nothing (it narrows). Every set bound is recorded in `bound`, which the
  // pull's scope epoch is computed from.
  const cachedBinder =
    (bound: Ref.Ref<HashMap.HashMap<string, BoundSet>>): SetBinder =>
    (context, collection, name, set) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const key = setKey(collection, name);
        // A session's cache holds one identity's resolutions. When the identity
        // behind the client group changes (a sign-out, another user), every
        // entry resolved for the previous one is dropped, never served.
        const identity = Hash.canonicalJson(context.identity ?? null);
        const sessionSets = sessionSetsOf(yield* Ref.get(setCache), context.clientGroupId);
        const sameIdentity = HashMap.every(sessionSets, (entry) => entry.identity === identity);
        const cached = sameIdentity
          ? Option.getOrUndefined(HashMap.get(sessionSets, key))
          : undefined;
        const fresh =
          cached !== undefined &&
          !cached.stale &&
          cached.source === set.source &&
          now - cached.resolvedAt < cached.maxAgeMillis;
        const writesBefore = yield* writesTo(set.source);
        const values = fresh ? cached.values : yield* set.resolve(context).pipe(Effect.option);
        if (!fresh) {
          // A write to the source landed while the set resolved: the members may
          // predate it. Cache them as stale, so the next pull resolves again,
          // and poke the session, whose windows do not yet lease the source.
          const overlapped = (yield* writesTo(set.source)) !== writesBefore;
          const entry: CachedSet = {
            identity,
            values,
            resolvedAt: now,
            maxAgeMillis: Duration.toMillis(set.maxAge),
            source: set.source,
            stale: overlapped,
          };
          yield* Ref.update(setCache, (all) => {
            const current = sessionSetsOf(all, context.clientGroupId);
            const kept = HashMap.every(current, (other) => other.identity === identity)
              ? current
              : HashMap.empty<string, CachedSet>();
            return HashMap.set(all, context.clientGroupId, HashMap.set(kept, key, entry));
          });
          if (overlapped) yield* poke(context.clientGroupId);
        }
        yield* Ref.update(bound, HashMap.set(key, values));

        return values;
      });

  // Mark every cached set whose source a hint touched stale, and return the
  // client groups that held one, so they are poked: their next pull
  // resolves the set again, and resets if its members moved.
  const staleSets = (touched: HashSet.HashSet<string>) =>
    Ref.modify(
      setCache,
      (
        all
      ): readonly [HashSet.HashSet<ClientGroupId>, HashMap.HashMap<ClientGroupId, SessionSets>] => {
        const groups = HashSet.fromIterable(
          HashMap.keys(
            HashMap.filter(all, (sets) =>
              HashMap.some(sets, (cached) => HashSet.has(touched, cached.source))
            )
          )
        );
        const next = HashMap.map(all, (sets) =>
          HashMap.map(sets, (cached) =>
            HashSet.has(touched, cached.source) ? { ...cached, stale: true } : cached
          )
        );
        return [groups, HashSet.isEmpty(groups) ? all : next];
      }
    );
  // Record writes to these collections: count them, so a named set
  // whose resolution overlapped a write is cached as stale, and mark every
  // cached set over one of them stale. Returns the client groups that held
  // one, which the fan-out pokes. A push records its own writes before it
  // answers, so a pull it races can never bind a set's members from before
  // the write; the fan-out records them again from the hints (idempotent),
  // which is how another server's writes reach this one.
  const recordWrites = (sources: HashSet.HashSet<string>) =>
    Ref.update(sourceWrites, (counts) =>
      HashSet.reduce(sources, counts, (next, collection) =>
        HashMap.set(next, collection, Option.getOrElse(HashMap.get(next, collection), () => 0) + 1)
      )
    ).pipe(Effect.andThen(shared.touched(sources)), Effect.andThen(staleSets(sources)));
  // What each identity that pulls as a client group reads, for fan-out. Kept apart
  // by identity: anyone may name a group, and must not end another reader's pokes.
  const readers = yield* Ref.make(HashMap.empty<ClientGroupId, HashMap.HashMap<string, Reader>>());
  const readersOf = (
    all: HashMap.HashMap<ClientGroupId, HashMap.HashMap<string, Reader>>,
    clientGroupId: ClientGroupId
  ) => Option.getOrElse(HashMap.get(all, clientGroupId), () => HashMap.empty<string, Reader>());
  const sharedLeasesOf = (request: PullRequest) => {
    const named = Array.dedupe(request.sharedCollections ?? []);
    return Array.isReadonlyArrayNonEmpty(named)
      ? Effect.map(shareable, (collections) =>
          Array.filter(named, (collection) => HashMap.has(collections, collection))
        )
      : Effect.succeed(Array.empty<string>());
  };
  // Which of the shared collections a pull names its user may not read the public rows of.
  const notSharedWith = (context: SyncContext, { sharedCollections = [] }: PullRequest) =>
    Array.isReadonlyArrayEmpty(sharedCollections)
      ? Effect.undefined
      : Effect.flatMap(shareable, (scopes) =>
          differsFromPublic(authPolicy, context, Array.dedupe(sharedCollections), scopes)
        );
  // Record what a pull reads, for fan-out. The shareable collections the group
  // reads through shared pulls (ADR-0032) are leased like a window, so a room's
  // fan-out registration leases their topics, and any write to one pokes the group.
  const recordActive = Effect.fnUntraced(function* (
    request: PullRequest,
    identity: string,
    subsets: ReadonlyArray<Subset>
  ) {
    const sharedReads = yield* sharedLeasesOf(request);
    const pulledAt = yield* Clock.currentTimeMillis;
    yield* Ref.update(readers, (all) => {
      const current = readersOf(all, request.clientGroupId);
      const reader: Reader = {
        subsets: [
          ...subsets,
          ...Array.map(sharedReads, (collection) => Subsets.make({ collection })),
        ],
        sharedReads,
        view: Option.flatMap(HashMap.get(current, identity), (before) => before.view),
        known: Option.flatMap(HashMap.get(current, identity), (before) => before.known),
        pulledAt,
      };
      return HashMap.set(
        all,
        request.clientGroupId,
        keepNewest(HashMap.set(current, identity, reader), (entry) => entry.pulledAt)
      );
    });
  });
  const recordView = (
    clientGroupId: ClientGroupId,
    identity: string,
    view: Cvr.Cvr,
    known: Option.Option<KnownCvr>
  ) =>
    Ref.update(
      readers,
      HashMap.modify(clientGroupId, (current: HashMap.HashMap<string, Reader>) =>
        HashMap.modify(current, identity, (reader) => ({
          ...reader,
          view: Option.some(view),
          known,
        }))
      )
    );
  // A cookie names what its holder has read, so it is random: no other client
  // can guess one and learn the row ids in its CVR.
  const freshCookie = Effect.sync(() => {
    const body = `cvr-${crypto.randomUUID()}`;
    // Tag the cookie with the fleet namespace so a later namespace bump makes
    // every pre-bump cookie unknown → a reset patch on its next pull.
    return cookieNamespace === "" ? body : `${cookieNamespace}${COOKIE_NAMESPACE_SEP}${body}`;
  });

  // Fan-out loop: hints → poke each group some hinted change plausibly
  // affects. A group the collection-level match would poke but predicate
  // matching rules out is suppressed (counted, never dropped for
  // correctness). Poke-then-pull, or a streamed patch (`streamPatches`);
  // correctness never depends on either.
  // Subscribing before `make` returns guarantees the loop sees every hint
  // published after construction, even ones racing the forked fiber's start.
  // The exception is a Redis Streams broker while Redis is unreachable, which
  // may miss a publish that races `subscribe`; a hint so missed only delays the
  // next pull.
  const hintStream = yield* bus.subscribe;
  const serverScope = yield* Effect.scope;
  const handlePush = (
    request: PushRequest,
    handleOptions?: HandleOptions
  ): Effect.Effect<PushResponse, SyncRejectedError | VersionNotSupportedError> =>
    Effect.flatMap(
      note(() => ({
        _tag: "PushReceived",
        clientGroupId: request.clientGroupId,
        mutations: Array.map(request.mutations, ({ clientId, mutationId, mutator }) => ({
          clientId,
          mutationId,
          mutator,
        })),
      })),
      (received) =>
        applyPush(request, handleOptions).pipe(
          Effect.tap((response) => note(() => pushHandled(request, response))),
          Effect.tapError(failedWith(request.clientGroupId, "push")),
          asServer(received)
        )
    ).pipe(asServer(Option.none()), Effect.withSpan(Telemetry.span.serverPush));

  const applyPush = (
    request: PushRequest,
    handleOptions?: HandleOptions
  ): Effect.Effect<PushResponse, SyncRejectedError | VersionNotSupportedError> =>
    checkVersion(request.schemaVersion).pipe(
      Effect.andThen(withinLimits(RequestLimits.push(limits, request))),
      Effect.andThen(
        Effect.gen(function* () {
          const context = yield* contextFor(request, handleOptions);
          yield* warnUnbound(context);
          const checked = yield* middleware.onPush(context, request);
          // The push's one acquisition, opened after the middleware so a
          // refused push opens none: `applyMutations` is one transaction, so its
          // mutation-id claims and the handlers' writes share its connection.
          const backend = yield* forRequest(configured);
          // The commit and the fan-out of its hints are one uninterruptible
          // region: an interrupt landing after the backend commits must
          // not skip the publish, because a replayed retry carries no hints and
          // would never repair the loss. The Backend contract cannot tell
          // "committed" from "not yet", so the whole applyMutations call is
          // protected. Trade-off: a slow applyMutations cannot be cancelled
          // mid-push; an interrupt waits for the commit and its publish. The
          // publish's broker I/O is uninterruptible too, but every broker call is
          // bounded, so a hung broker drops its poke instead of holding the region
          // open: the FanoutBus (its publish and lease registration), the Durable
          // Object shard calls (DurableFanoutBroker), the Redis broker's XADD, and
          // the publish of a custom BusBroker under makeSerialized each take a
          // `timeout` (default 5 seconds). Middleware
          // above stays interruptible, since nothing has been committed there.
          // The publish itself is forked into the server's scope from inside
          // the region: an interrupt of the push cannot skip it, and the
          // response does not wait for the fan-out (ADR-0009: correctness never
          // depends on the poke).
          const result = yield* Effect.uninterruptible(
            backend
              .applyMutations(context, checked.mutations)
              .pipe(
                Effect.tap((applied) =>
                  recordWrites(
                    HashSet.fromIterable(applied.hints.map((hint) => hint.collection))
                  ).pipe(
                    Effect.andThen(
                      bus
                        .publish(applied.hints)
                        .pipe(
                          Background.reported("SyncServer: a push's publish"),
                          Effect.forkIn(serverScope)
                        )
                    )
                  )
                )
              )
          );

          return {
            lastMutationIds: result.lastMutationIds,
            ...Defined.fields({
              rejected:
                result.rejected !== undefined && Array.isReadonlyArrayNonEmpty(result.rejected)
                  ? result.rejected
                  : undefined,
            }),
          };
        }).pipe(Effect.scoped, Effect.mapError(asRejection))
      )
    );

  // Resolve a named subscription to a subset, or fail if no resolver is set.
  const resolveNamed = (
    context: SyncContext,
    named: { readonly name: string; readonly args: unknown }
  ) =>
    Option.isNone(resolverOption)
      ? new SyncRejectedError({
          reason: "Internal",
          message: `No QueryResolver registered for named subscription "${named.name}"`,
        })
      : resolverOption.value.resolve(named.name, named.args, context);

  // The filterable set is checked against the client's OWN text —
  // the request as it arrived, before middleware may rewrite it — so what
  // a tenancy middleware ANDs in (a scoping key, an `Exists`) stays
  // server-authored, like the auth filter and a named query's resolution.
  const checkClientSubsets = (
    subsets: ReadonlyArray<Subset>
  ): Effect.Effect<void, SyncRejectedError> =>
    Effect.forEach(subsets, (subset) => checkFilterable(authPolicy, subset), {
      concurrency: 1,
      discard: true,
    }).pipe(Effect.mapError(refused("Invalid")));

  // Authorize middleware-checked subsets and server-resolved named queries
  // alike: AND each with its collection's mandatory filter. Both are
  // server-authored by now (the client's text was checked above), so
  // `authorize` narrows without re-checking.
  const authorizeAll = Effect.fnUntraced(function* (
    context: SyncContext,
    request: PullRequest,
    bindSet: SetBinder
  ): Effect.fn.Return<ReadonlyArray<Subset>, AuthorizationError | SyncRejectedError | QueryError> {
    const direct = yield* Effect.forEach(
      request.subscriptions,
      (subset) => authorize(authPolicy, context, subset, "server", bindSet),
      { concurrency: 1 }
    );
    const named = yield* Effect.forEach(
      request.namedSubscriptions ?? [],
      (entry) =>
        Effect.gen(function* () {
          return yield* authorize(
            authPolicy,
            context,
            yield* resolveNamed(context, entry),
            "server",
            bindSet
          );
        }),
      { concurrency: 1 }
    );

    return [...direct, ...named];
  });

  // Resolve the CVR the presented cookie names. A cookie minted under a
  // different fleet namespace (a bumped deploy) is treated as unknown, so the
  // pull degrades to a reset patch exactly as an unrecognised cookie does.
  // A cookie minted under another scope epoch is not: its CVR records exactly
  // the row versions the client holds, whatever scope they were evaluated
  // under, so the diff against it deletes every row the new scope no longer
  // admits and puts only the rows it newly admits (ADR-0015, decision 4).
  // A cookie minted for another client group is unknown too, as is one whose CVR
  // names no group (stored before CVRs did, when cookies could be guessed).
  const resolvePrevious = (
    clientGroupId: ClientGroupId,
    cookie: Option.Option<string>
  ): Effect.Effect<Option.Option<Cvr.Cvr>, StoreError> => {
    if (Option.isNone(cookie)) return Effect.succeedNone;
    if (cookieNamespaceOf(cookie.value) !== cookieNamespace) return Effect.succeedNone;
    return cvrStore
      .get(cookie.value)
      .pipe(
        Effect.map((stored) =>
          Option.filter(
            Option.fromUndefinedOr(stored),
            (cvr) => cvr.clientGroupId === clientGroupId
          )
        )
      );
  };

  // How many passes a pull makes over its view before it stops retrying a
  // moving watermark. A pass only repeats when a push committed during
  // it, so a bound of 3 is ample under normal load.
  const PULL_VIEW_ATTEMPTS = 3;

  // One pass over a pull's view: the watermark, the evaluated rows and the
  // patch, then the watermark again. `consistent` is true when the two
  // watermarks agree. Writes nothing: the CVR is recorded once, by the caller,
  // for the view it returns.
  // Removes the CVR two steps behind a pull's new one (the presented CVR's own
  // predecessor). Best-effort: a CVR left behind costs storage, never
  // correctness, so a failed removal is logged and the pull carries on.
  const dropSuperseded = (previous: Option.Option<Cvr.Cvr>): Effect.Effect<void> => {
    const stale = Option.flatMapNullishOr(previous, (cvr) => cvr.previous);
    return Option.isNone(stale)
      ? Effect.void
      : cvrStore
          .remove(stale.value)
          .pipe(
            Effect.catchTag("StoreError", (error) =>
              Effect.logWarning("SyncServer: failed to remove a superseded CVR", error)
            )
          );
  };

  const readPullOnce = Effect.fn("legation/SyncServer.readPullOnce")(function* (
    backend: Backend,
    context: SyncContext,
    authorized: ReadonlyArray<Subset>,
    cookie: Option.Option<string>,
    idle: Option.Option<IdleView>
  ) {
    const before = yield* backend.lastMutationIds(context);
    // The change-log position before evaluation: a write after it is
    // reported to the next pull, whether or not this one saw it (ADR-0040).
    const log = backend.changeLog;
    const position =
      log === undefined ? Option.none<string>() : Option.some(yield* log.position(context));
    const asked =
      log === undefined || Option.isNone(idle)
        ? Option.none<WrittenSince>()
        : Option.some(yield* writtenSince(log, context, idle.value.known.position));
    const untouched = Option.exists(
      Option.flatMap(asked, ({ written }) => written),
      (written) => !authorized.some((subset) => touchedBy(subset, written))
    );
    if (Option.isSome(idle) && untouched) {
      const { view, known } = idle.value;
      const { lastMutationIds: after, rejections } = yield* ledgerOf(backend, context);
      return {
        next: view,
        totals: Array.map(authorized, (subset) =>
          Option.getOrUndefined(HashMap.get(known.totals, Subsets.hash(subset)))
        ),
        position,
        answers: HashMap.empty<string, Cvr.SubsetAnswer>(),
        patch: Array.empty<PatchOp>(),
        lastMutationIds: after,
        rejections,
        previous: Option.some(view),
        unchanged: true,
        idle: true,
        consistent: sameWatermark(before, after),
        settled: true,
      };
    }
    const previous = yield* resolvePrevious(context.clientGroupId, cookie);
    const reused = yield* reusableAnswers(backend, context, authorized, previous, asked);
    const {
      view: next,
      totals,
      answers,
    } = yield* evaluateView(backend, context, authorized, reused);
    const isReset = Option.isSome(cookie) && Option.isNone(previous);
    const held = Option.getOrElse(previous, () => Cvr.empty);
    const difference = Cvr.diff(held, next);
    const { patch, moved } = yield* assemblePatch(backend, context, next, difference, isReset);
    // The watermark after the rows and the rejections it covers, in one read
    // where the backend offers it.
    const { lastMutationIds: after, rejections } = yield* ledgerOf(backend, context);

    const settled = Array.isReadonlyArrayEmpty(moved);
    return {
      next: withoutMoved(next, held, moved),
      totals,
      // Without a position the answers are not reused, so a moved row is evaluated again.
      position: settled ? position : Option.none<string>(),
      answers,
      patch,
      lastMutationIds: after,
      rejections,
      previous,
      // The presented CVR holds exactly `next`, row for row and version for version.
      unchanged:
        Option.isSome(previous) &&
        Array.isReadonlyArrayEmpty(difference.puts) &&
        Array.isReadonlyArrayEmpty(difference.dels),
      idle: false,
      consistent: sameWatermark(before, after),
      settled,
    };
  });

  // The pull's view as one snapshot, for a backend that meets Backend
  // guarantee 1: a client's `lastMutationId` bumped in the same commit as its
  // effects. Then a watermark that reads the same before and after the rows
  // means no push committed in between: every push the watermark covers is in
  // the rows, and no push is in the rows without being covered. That is the
  // invariant the client's overlay relies on to release an acknowledged
  // mutation without a revert or a double application. A backend that exposes
  // effects before the bump (MemoryBackend today; SqlBackend on D1)
  // can still hand a pull an effect its watermark does not cover; this check
  // cannot see that window.
  //
  // A push that lands mid-read moves the watermark, so the view is read again,
  // up to PULL_VIEW_ATTEMPTS passes. Each pass costs a full evaluation (for
  // JsonApiBackend, an HTTP list per subset, plus its `getRows` cache refresh,
  // which is harmless because a pass evaluates before it fetches). If every
  // pass is disturbed, the last pass's watermark is returned, read after its
  // patch. It may then cover a push whose effects the patch lacks, which is a
  // transient revert until the next pull; it never covers less than the patch
  // carries, so it cannot double-apply.
  const readPullView = Effect.fnUntraced(function* (
    backend: Backend,
    context: SyncContext,
    authorized: ReadonlyArray<Subset>,
    cookie: Option.Option<string>,
    idle: Option.Option<IdleView>
  ) {
    // Read again while a push commits or a row changes mid-read, up to PULL_VIEW_ATTEMPTS reads.
    const read = (
      attempt: number
    ): Effect.Effect<
      Effect.Success<ReturnType<typeof readPullOnce>>,
      Effect.Error<ReturnType<typeof readPullOnce>>
    > =>
      Effect.filterOrElse(
        readPullOnce(backend, context, authorized, cookie, idle),
        (view) => (view.consistent && view.settled) || attempt >= PULL_VIEW_ATTEMPTS,
        () => read(attempt + 1)
      );
    const view = yield* read(1);
    if (!view.consistent) {
      yield* Problems.report(
        new Problems.PullViewUnsettled({
          attempts: PULL_VIEW_ATTEMPTS,
          clientGroupId: context.clientGroupId,
        })
      );
    }

    return view;
  });

  const handlePull = (
    request: PullRequest,
    handleOptions?: HandleOptions
  ): Effect.Effect<PullResponse, SyncRejectedError | VersionNotSupportedError> =>
    servePull(request, false, handleOptions).pipe(
      Effect.tap((served) => recordSession(request, Option.fromUndefinedOr(handleOptions), served)),
      Effect.map((served) => served.response),
      Effect.tap(() => evictIdle()),
      Effect.tap(() => evictExcess()),
      Effect.tapError(failedWith(request.clientGroupId, "pull")),
      asServer(Option.none()),
      Effect.withSpan(Telemetry.span.serverPull)
    );

  // A group this server does not serve is never evicted, so a refused pull
  // leaves none of the sets it bound.
  const forgetUnservedSets = (clientGroupId: ClientGroupId): Effect.Effect<void> =>
    Effect.flatMap(Ref.get(lastPulled), (groups) =>
      HashMap.has(groups, clientGroupId)
        ? Effect.void
        : Ref.update(setCache, HashMap.remove(clientGroupId))
    );

  // `streamed` is a pull the fan-out runs for a session: it leaves the presented
  // CVR's predecessor in place, since the client may not apply the patch, and
  // the session's next client pull drops what it no longer holds.
  const servePull = (
    request: PullRequest,
    streamed: boolean,
    handleOptions?: HandleOptions
  ): Effect.Effect<ServedPull, SyncRejectedError | VersionNotSupportedError> =>
    checkVersion(request.schemaVersion).pipe(
      Effect.andThen(withinLimits(RequestLimits.pull(limits, request))),
      Effect.andThen(
        Effect.gen(function* () {
          const context = yield* contextFor(request, handleOptions);
          yield* checkClientSubsets(request.subscriptions);
          const checked = yield* middleware.onPull(context, request);

          // The named sets this pull binds, for its scope epoch.
          const binding = yield* Ref.make(HashMap.empty<string, BoundSet>());
          const authorized = yield* authorizeAll(context, checked, cachedBinder(binding)).pipe(
            Effect.onError(() => forgetUnservedSets(request.clientGroupId))
          );
          const bound = yield* Ref.get(binding);
          const epoch = scopeEpochOf(bound);
          // The session holds a lease on each bound set's source as it does on
          // a window (ADR-0015 amendment): the source's collection rides
          // with the group's windows, so a room's fan-out registration (from
          // introspection) leases its topic too.
          const sources = HashMap.toValues(
            HashMap.filter(
              sessionSetsOf(yield* Ref.get(setCache), request.clientGroupId),
              (_, key) => HashMap.has(bound, key)
            )
          ).map((cached) => cached.source);
          const leased = Array.dedupe(sources).map((collection) => Subsets.make({ collection }));
          const isServed = HashMap.has(yield* Ref.get(readers), request.clientGroupId);
          const identity = Hash.canonicalJson(context.identity ?? null);
          yield* recordActive(request, identity, [...authorized, ...leased]);
          yield* Ref.update(
            lastPulled,
            HashMap.set(request.clientGroupId, yield* Clock.currentTimeMillis)
          );
          if (!isServed) {
            yield* note(() => ({
              _tag: "ClientGroupCreated",
              clientGroupId: request.clientGroupId,
            }));
          }

          // The pull's one acquisition: every pass over its view, ledger
          // reads included, goes through it.
          const backend = yield* forRequest(configured);
          const presentedCookie = Option.fromUndefinedOr(checked.cookie);
          const now = yield* Clock.currentTimeMillis;
          const idleView = idleViewOf(
            HashMap.get(readersOf(yield* Ref.get(readers), request.clientGroupId), identity),
            { cookie: presentedCookie, epoch, subsets: authorized, now }
          );
          const {
            next,
            totals,
            position,
            answers,
            patch,
            lastMutationIds,
            rejections,
            previous,
            unchanged,
            idle,
          } = yield* readPullView(backend, context, authorized, presentedCookie, idleView);

          // The permanent rejections this pull's watermark covers. A
          // rejected id is bumped into the watermark, so the client must learn
          // its outcome here, or it would settle the mutation as applied. Each
          // rejection is committed with its id's bump, so it is covered once the
          // watermark reaches the id; the filter keeps the response to that view,
          // even when the backend reads the two apart and a push commits between.
          const rejected = rejections.filter(
            (entry) => entry.mutationId <= (lastMutationIds[entry.clientId] ?? 0)
          );

          // A view equal to the presented CVR under the same scope epoch keeps
          // its cookie: the CVR stored under it is already `next`, so nothing
          // is written and nothing superseded.
          const kept = Option.filter(
            presentedCookie,
            (presented) => unchanged && cookieEpochOf(presented) === epoch
          );
          // The cookie this pull diffed against, unless the server no longer knows it.
          const presented = Option.isSome(previous) ? checked.cookie : undefined;
          let cookie: string;
          if (Option.isSome(kept)) {
            cookie = kept.value;
          } else {
            const minted = yield* freshCookie;
            cookie = epoch === "" ? minted : `${minted}${COOKIE_EPOCH_SEP}${epoch}`;
            // The new CVR names the cookie this pull diffed against, so the next pull
            // can drop that one's own predecessor: each lineage keeps its two newest
            // CVRs, the presented one surviving for a client whose response is lost.
            yield* cvrStore.set(cookie, {
              rows: next.rows,
              clientGroupId: request.clientGroupId,
              ...Defined.fields({ previous: presented }),
              // The answers ride only with a position, which is what makes them reusable.
              ...Defined.fields({
                position: Option.getOrUndefined(position),
                subsets: Option.isSome(position) ? answers : undefined,
              }),
            });
            if (!streamed) yield* dropSuperseded(previous);
          }
          if (!streamed) {
            yield* trackLineage(context, cookie, presented);
          }
          // Track this group's latest view so fan-out can match a delete against
          // the rows the group actually holds (CVR-precise deletes).
          const known = idle
            ? Option.map(idleView, (held) => held.known)
            : Option.map(position, (at): KnownCvr => ({
                cookie,
                position: at,
                totals: HashMap.map(answers, (answer) => answer.total),
                touchedAt: now,
              }));
          yield* recordView(request.clientGroupId, identity, { rows: next.rows }, known);
          yield* Metric.update(Telemetry.patchOps, patch.length);
          yield* Metric.update(Telemetry.serverPullsTotal, 1);
          yield* note(() => ({
            _tag: "PullServed",
            clientGroupId: request.clientGroupId,
            ...Defined.fields({ cookieFrom: checked.cookie }),
            cookie,
            reset: checked.cookie !== undefined && Option.isNone(previous),
            ops: patch.length,
            rows: rowRefs(patch),
            cvrRows: cvrSize({ rows: next.rows }),
          }));
          const placed = placedTotals(totals, checked, request);
          const response: PullResponse = {
            cookie,
            patch,
            lastMutationIds,
            ...Defined.fields({
              rejected: Array.isReadonlyArrayNonEmpty(rejected) ? rejected : undefined,
              notShared: yield* notSharedWith(context, request),
            }),
          };

          return {
            response: { ...response, ...Defined.fields({ totals: Option.getOrUndefined(placed) }) },
            viewer: yield* viewerOf(context),
            presented,
          };
        }).pipe(Effect.scoped, Effect.mapError(asRejection))
      )
    );

  // ─── Streamed patches (`streamPatches`) ───────────────────────────────────
  // Each group's pulls as the fan-out replays them, one per identity, while streaming is on.
  const sessions = yield* Ref.make(
    HashMap.empty<ClientGroupId, HashMap.HashMap<string, PullSession>>()
  );
  const sessionsOf = (
    all: HashMap.HashMap<ClientGroupId, HashMap.HashMap<string, PullSession>>,
    clientGroupId: ClientGroupId
  ) =>
    Option.getOrElse(HashMap.get(all, clientGroupId), () => HashMap.empty<string, PullSession>());
  // The groups with a streamed pull running, each with whether a fan-out asked
  // for another while it ran, so one more runs after it (one in flight per group).
  const streamingNow = yield* Ref.make(HashMap.empty<ClientGroupId, boolean>());

  // Remove CVRs the client can no longer present. Best-effort, as dropSuperseded.
  const removeCvrs = (cookies: ReadonlyArray<string>): Effect.Effect<void> =>
    Effect.forEach(
      cookies,
      (cookie) =>
        cvrStore
          .remove(cookie)
          .pipe(
            Effect.catchTag("StoreError", (error) =>
              Effect.logWarning("SyncServer: failed to remove an unheld CVR", error)
            )
          ),
      { concurrency: 1, discard: true }
    );

  // The lineages of each group, newest first. A pull with no cookie, or an
  // unknown one, starts a lineage beside the others, since the group's replica may
  // still hold the last one's cookie (a server render pulls without one on every
  // page load). Past `MAX_LINEAGES` the one used longest ago is removed, and only
  // the pulling identity's own: anyone may name a group, and must not be able to
  // reset another reader's.
  const lineages = yield* Ref.make(HashMap.empty<ClientGroupId, ReadonlyArray<Lineage>>());
  const trackLineage = (
    context: SyncContext,
    cookie: string,
    presented: string | undefined
  ): Effect.Effect<void> =>
    Ref.modify(lineages, (all) => {
      const identity = Hash.canonicalJson(context.identity ?? null);
      const cookies =
        presented === undefined || presented === cookie ? [cookie] : [presented, cookie];
      const others = Option.getOrElse(HashMap.get(all, context.clientGroupId), () => []).filter(
        (lineage) =>
          lineage.identity !== identity || !lineage.cookies.some((held) => cookies.includes(held))
      );
      const abandoned = others
        .filter((lineage) => lineage.identity === identity)
        .slice(MAX_LINEAGES - 1);
      const kept = [
        { identity, cookies },
        ...others.filter((lineage) => !abandoned.includes(lineage)),
      ].slice(0, MAX_TRACKED_LINEAGES);
      return [
        abandoned.flatMap((lineage) => lineage.cookies),
        HashMap.set(all, context.clientGroupId, kept),
      ] as const;
    }).pipe(Effect.flatMap(removeCvrs));

  // A client's own pull resets its identity's session: the request and credentials
  // it sent, the cookie minted for it, and of the cookies it may have held, only the
  // one it presented; the others are removed. A cookie this server did not know is
  // the caller's own text, and is never held.
  const recordSession = (
    request: PullRequest,
    handleOptions: Option.Option<HandleOptions>,
    { response, viewer, presented: known }: ServedPull
  ): Effect.Effect<void> =>
    Option.isNone(viewer)
      ? Effect.void
      : Effect.flatMap(Clock.currentTimeMillis, (pulledAt) =>
          Ref.modify(sessions, (all) => {
            const { cookie } = response;
            const presented = Option.fromUndefinedOr(known);
            const current = sessionsOf(all, request.clientGroupId);
            const before = Option.match(HashMap.get(current, viewer.value), {
              onNone: () => [],
              onSome: (session) => session.held,
            });
            const unheld = before.filter(
              (held) => held !== cookie && !Option.contains(presented, held)
            );
            const session: PullSession = {
              request,
              options: handleOptions,
              cookie,
              held: Option.match(
                Option.filter(presented, (kept) => kept !== cookie),
                {
                  onNone: () => [cookie],
                  onSome: (kept) => [kept, cookie],
                }
              ),
              sent: sentOf(response),
              viewer: viewer.value,
              pulledAt,
            };
            return [
              unheld,
              HashMap.set(
                all,
                request.clientGroupId,
                keepNewest(HashMap.set(current, viewer.value, session), (entry) => entry.pulledAt)
              ),
            ] as const;
          })
        ).pipe(Effect.flatMap(removeCvrs));

  const pokeStreamed = (
    clientGroupId: ClientGroupId,
    streamed: StreamedPatch,
    viewer: PokeHub.Viewer
  ) =>
    pokeHub
      .publish(clientGroupId, { reason: undefined, streamed }, viewer)
      .pipe(
        Effect.andThen(Metric.update(Telemetry.pokesTotal, 1)),
        Effect.andThen(Metric.update(Telemetry.streamedPatchesTotal, 1)),
        Effect.andThen(note(() => ({ _tag: "PokeSent", clientGroupId, streamed: true })))
      );

  // Move a session on from `baseCookie` to the streamed pull's cookie. Only from
  // `baseCookie`: a client pull that landed meanwhile wins, and the streamed
  // one is discarded.
  const advanceSession = (
    clientGroupId: ClientGroupId,
    { viewer, cookie: baseCookie }: PullSession,
    response: PullResponse
  ) =>
    Ref.modify(sessions, (all) => {
      const group = sessionsOf(all, clientGroupId);
      return Option.match(
        Option.filter(HashMap.get(group, viewer), (current) => current.cookie === baseCookie),
        {
          onNone: () => [false, all] as const,
          onSome: (current) =>
            [
              true,
              HashMap.set(
                all,
                clientGroupId,
                HashMap.set(group, viewer, {
                  ...current,
                  cookie: response.cookie,
                  held:
                    response.cookie === baseCookie
                      ? current.held
                      : [...current.held, response.cookie],
                  sent: sentOf(response),
                })
              ),
            ] as const,
        }
      );
    });

  // Forget one identity's session, unless a client pull has replaced it.
  const dropSession = (clientGroupId: ClientGroupId, { viewer, cookie }: PullSession) =>
    Ref.update(
      sessions,
      HashMap.modify(clientGroupId, (group: HashMap.HashMap<string, PullSession>) =>
        Option.exists(HashMap.get(group, viewer), (current) => current.cookie === cookie)
          ? HashMap.remove(group, viewer)
          : group
      )
    );

  // One session's streamed pull: whether it left the group needing a contentless
  // poke, because the pull failed, its patch is over `maxOps`, a client pull
  // overtook it, or it resolved to someone else.
  const streamSession = Effect.fnUntraced(function* (
    clientGroupId: ClientGroupId,
    maxOps: number,
    session: PullSession
  ): Effect.fn.Return<"sent" | "nothing new" | "poke"> {
    const baseCookie = session.cookie;
    const outcome = yield* Effect.result(
      servePull(
        { ...session.request, cookie: baseCookie },
        true,
        Option.getOrUndefined(session.options)
      ).pipe(asServer(Option.none()), Effect.withSpan(Telemetry.span.serverPull))
    );
    if (Result.isFailure(outcome)) {
      yield* Effect.logDebug("SyncServer: a streamed pull failed; poking instead", outcome.failure);
      return "poke";
    }
    // The identity this pull resolved to: the stored credentials may have been revoked since,
    // and then the patch names rows of the session's identity to someone else.
    const { response, viewer } = outcome.success;
    const own = Option.contains(viewer, session.viewer);
    if (!own) yield* dropSession(clientGroupId, session);
    // A kept cookie with nothing new beside it: the client would apply nothing.
    if (own && response.cookie === baseCookie && sentOf(response) === session.sent) {
      return "nothing new";
    }
    const advanced =
      own &&
      response.patch.length <= maxOps &&
      (yield* advanceSession(clientGroupId, session, response));
    if (!advanced) {
      // A kept cookie is the session's own CVR: never remove it.
      if (response.cookie !== baseCookie) yield* removeCvrs([response.cookie]);
      return "poke";
    }
    yield* pokeStreamed(clientGroupId, { baseCookie, response }, viewer);

    return "sent";
  });

  // A group's streamed pulls, one per identity that both pulled and listens, or a
  // contentless poke when there is none (or each has too many unconfirmed cookies)
  // or one of them could not be streamed.
  const streamOnce = (clientGroupId: ClientGroupId, maxOps: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const group = sessionsOf(yield* Ref.get(sessions), clientGroupId);
      const ready = yield* Effect.filter(
        Array.fromIterable(HashMap.values(group)),
        (session) =>
          session.held.length < MAX_HELD_COOKIES
            ? pokeHub.listening(clientGroupId, Option.some(session.viewer))
            : Effect.succeed(false),
        { concurrency: 1 }
      );
      const outcomes = yield* Effect.forEach(
        ready,
        (session) => streamSession(clientGroupId, maxOps, session),
        { concurrency: 1 }
      );
      // A streamed poke reaches every listener, those it is not for without its patch.
      if (outcomes.includes("sent") && !outcomes.includes("poke")) return undefined;
      // Someone else reads as this group, and their rows may be the ones that moved.
      const others = HashMap.size(readersOf(yield* Ref.get(readers), clientGroupId)) > ready.length;
      if (Array.isReadonlyArrayEmpty(outcomes) || outcomes.includes("poke") || others) {
        return yield* poke(clientGroupId);
      }
      return yield* Metric.update(Telemetry.pokesSuppressedTotal, 1);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("SyncServer: a streamed pull died; poking instead", cause).pipe(
          Effect.andThen(poke(clientGroupId))
        )
      )
    );

  // Run a group's streamed pulls one at a time: a fan-out that lands while one
  // runs queues one more, however many land.
  const streamLoop = (clientGroupId: ClientGroupId, maxOps: number): Effect.Effect<void> =>
    streamOnce(clientGroupId, maxOps).pipe(
      Effect.andThen(
        Ref.modify(streamingNow, (all) =>
          Option.getOrElse(HashMap.get(all, clientGroupId), () => false)
            ? ([true, HashMap.set(all, clientGroupId, false)] as const)
            : ([false, HashMap.remove(all, clientGroupId)] as const)
        )
      ),
      Effect.flatMap((again) => (again ? streamLoop(clientGroupId, maxOps) : Effect.void))
    );

  // What the fan-out sends a matched group: a streamed pull when streaming is
  // on, run in the server's scope so one group's pull never holds up another's;
  // otherwise a contentless poke.
  const nudge = (clientGroupId: ClientGroupId): Effect.Effect<void> =>
    Option.match(streamedMaxOps, {
      onNone: () => poke(clientGroupId),
      onSome: (maxOps) =>
        Ref.modify(streamingNow, (all) =>
          HashMap.has(all, clientGroupId)
            ? ([false, HashMap.set(all, clientGroupId, true)] as const)
            : ([true, HashMap.set(all, clientGroupId, false)] as const)
        ).pipe(
          Effect.flatMap((start) =>
            start
              ? streamLoop(clientGroupId, maxOps).pipe(
                  Background.reported("SyncServer: a streamed pull loop"),
                  Effect.forkIn(serverScope),
                  Effect.asVoid
                )
              : Effect.void
          )
        ),
    });

  // ─── Idle eviction (`groupIdleTtl`) ───────────────────────────────────────
  // A group nobody listens for and that has not pulled for the TTL is
  // forgotten. Runs after pulls and fan-outs, at most once per half TTL, so it
  // needs no timer of its own (a timer would keep a Durable Object resident).
  // Its next pull registers it again; its poke stream, if it reconnects first,
  // gets a fresh hub that starts with a poke, so the client pulls.
  const idleTtlMillis = Duration.toMillis(
    Duration.fromInputUnsafe(options?.groupIdleTtl ?? DEFAULT_GROUP_IDLE_TTL)
  );
  const lastSweep = yield* Ref.make(Number.NEGATIVE_INFINITY);
  const forget = (clientGroupId: ClientGroupId) =>
    Effect.all(
      [
        Ref.update(readers, HashMap.remove(clientGroupId)),
        Ref.update(lastPulled, HashMap.remove(clientGroupId)),
        Ref.update(sessions, HashMap.remove(clientGroupId)),
        Ref.update(lineages, HashMap.remove(clientGroupId)),
        Ref.update(setCache, HashMap.remove(clientGroupId)),
        pokeHub.evict(clientGroupId),
      ],
      { concurrency: 1, discard: true }
    );
  const evictIdle = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    const due = yield* Ref.modify(lastSweep, (last) =>
      now - last >= idleTtlMillis / 2 ? ([true, now] as const) : ([false, last] as const)
    );
    if (!due) return;
    const running = yield* Ref.get(streamingNow);
    const idle = HashMap.keys(
      HashMap.filter(
        yield* Ref.get(lastPulled),
        (pulledAt, clientGroupId) =>
          now - pulledAt >= idleTtlMillis && !HashMap.has(running, clientGroupId)
      )
    );
    yield* Effect.forEach(
      idle,
      (clientGroupId) =>
        Effect.flatMap(pokeHub.subscribed(clientGroupId), (listening) =>
          listening
            ? Effect.void
            : forget(clientGroupId).pipe(
                Effect.andThen(note(() => ({ _tag: "ClientGroupEvicted", clientGroupId })))
              )
        ),
      { concurrency: 1, discard: true }
    );
  });

  // Past `maxIdleGroups`, forget the groups that pulled longest ago and that
  // nobody listens for, down to nine tenths of it, so the sort is paid once per
  // many pulls. When listeners hold the count up, the next sweep waits until it
  // has grown by another tenth.
  const sweepAbove = yield* Ref.make(maxIdleGroups);
  const evictExcess = Effect.fnUntraced(function* () {
    const groups = yield* Ref.get(lastPulled);
    if (HashMap.size(groups) <= (yield* Ref.get(sweepAbove))) return;
    const running = yield* Ref.get(streamingNow);
    const oldest = HashMap.toEntries(groups).toSorted(([, first], [, second]) => first - second);
    const idle = yield* Effect.filter(
      oldest,
      ([clientGroupId]) =>
        Effect.map(
          pokeHub.subscribed(clientGroupId),
          (listening) => !listening && !HashMap.has(running, clientGroupId)
        ),
      { concurrency: 1 }
    );
    const excess = idle.slice(0, Math.max(0, idle.length - Math.floor(maxIdleGroups * 0.9)));
    yield* Effect.forEach(
      excess,
      ([clientGroupId]) =>
        forget(clientGroupId).pipe(
          Effect.andThen(note(() => ({ _tag: "ClientGroupEvicted", clientGroupId })))
        ),
      { concurrency: 1, discard: true }
    );
    const left = HashMap.size(groups) - excess.length;
    yield* Ref.set(sweepAbove, Math.max(maxIdleGroups, Math.ceil(left * 1.1)));
  });

  // The fallthrough read (ADR-0025): identity, then `readSubsets` — pull's
  // front half (filterable check, middleware, deny-by-default auth), then
  // evaluate + fetch. No cookie, no CVR read or write, no lastMutationIds:
  // a read never perturbs sync state, so the worst it can be is stale
  // (pull stays the correctness path).
  const handleRead = (
    request: ReadRequest,
    handleOptions?: HandleOptions
  ): Effect.Effect<ReadResponse, SyncRejectedError | VersionNotSupportedError> =>
    checkVersion(request.schemaVersion).pipe(
      Effect.andThen(withinLimits(RequestLimits.read(limits, request))),
      Effect.andThen(
        Effect.gen(function* () {
          const context = yield* contextFor(request, handleOptions);
          // `authorizeRead` checks again; checking first classes a refusal as `Invalid`.
          yield* checkClientSubsets(request.subsets);
          const deps: ReadDeps = { backend: configured, authPolicy, middleware };
          const authorized = yield* authorizeRead(deps, context, request);
          const backend = yield* forRequest(configured);
          const evaluate = evaluateAll(backend, context, authorized).pipe(
            // Counted before a value is read: subsets that overlap return a row each.
            Effect.tap((evaluated) =>
              withinLimits(
                RequestLimits.over(
                  "rows to return",
                  Array.reduce(evaluated, 0, (sum, entries) => sum + entries.length),
                  limits.readRows
                )
              )
            )
          );
          const { rows } = yield* settledRows(
            evaluate,
            (evaluated) => evaluated,
            (evaluated) => rowsOf(backend, context, authorized, evaluated)
          );

          return { rows };
        }).pipe(Effect.scoped, Effect.mapError(asRejection))
      ),
      Effect.tapError(failedWith(request.clientGroupId, "read")),
      asServer(Option.none()),
      Effect.withSpan(Telemetry.span.serverRead)
    );

  // A shared pull (ADR-0032): only for the anonymous identity and a shareable
  // collection, refused as `Forbidden` otherwise, so the client falls back to
  // its per-session pull. The subscription runs through the client checks and
  // middleware as one per-session pull's would, then the anonymous auth filter.
  const handleSharedPull = (
    request: SharedPullRequest,
    handleOptions?: HandleOptions
  ): Effect.Effect<SharedPullResponse, SyncRejectedError | VersionNotSupportedError> =>
    checkVersion(request.schemaVersion).pipe(
      Effect.andThen(withinLimits(RequestLimits.sharedPull(limits, request))),
      Effect.andThen(
        Effect.gen(function* () {
          const context = yield* contextOf(SHARED_CLIENT_GROUP, handleOptions);
          if (Hash.canonicalJson(context.identity ?? null) !== anonymousKey) {
            return yield* new SyncRejectedError({
              reason: "Forbidden",
              message: "Shared pulls are for anonymous readers: pull this subscription per session",
            });
          }
          yield* checkClientSubsets([request.subscription]);
          const checked = yield* middleware.onPull(context, {
            clientGroupId: SHARED_CLIENT_GROUP,
            subscriptions: [request.subscription],
            ...Defined.fields({ schemaVersion: request.schemaVersion }),
          });
          const [subscription] = checked.subscriptions;
          if (
            subscription === undefined ||
            checked.subscriptions.length !== 1 ||
            Array.isReadonlyArrayNonEmpty(checked.namedSubscriptions ?? []) ||
            !HashMap.has(yield* shareable, subscription.collection)
          ) {
            return yield* new SyncRejectedError({
              reason: "Forbidden",
              message: `Collection "${request.subscription.collection}" is not shareable: pull it per session`,
            });
          }
          const authorized = yield* authorize(authPolicy, context, subscription, "server");
          const backend = yield* forRequest(configured);
          const answer: SharedConversations.SharedAnswer = yield* shared.pull(
            backend,
            context,
            authorized,
            Option.fromUndefinedOr(request.cookie)
          );
          yield* Metric.update(Telemetry.patchOps, answer.patch.length);

          return {
            cookie: answer.cookie,
            patch: answer.patch,
            ...Defined.fields({ total: Option.getOrUndefined(answer.total) }),
          };
        }).pipe(Effect.scoped, Effect.mapError(asRejection))
      ),
      asServer(Option.none()),
      Effect.withSpan(Telemetry.span.serverPull)
    );

  // The fan-out loop, forked once everything it calls is defined.
  yield* Effect.forkScoped(
    Stream.runForEach(hintStream, (hints) =>
      Effect.gen(function* () {
        const start = yield* Clock.currentTimeMillis;
        const touched = new Set(hints.map((hint) => hint.collection));
        const groups = yield* Ref.get(readers);
        // A write to a named set's source may move the set: those
        // sessions are poked whatever their windows hold.
        const scoped = yield* recordWrites(HashSet.fromIterable(touched));
        yield* Effect.forEach(
          groups,
          ([clientGroupId, group]) =>
            Effect.gen(function* () {
              const reading = Array.fromIterable(HashMap.values(group));
              const near = reading.filter(({ subsets }) => collectionMatch(touched, subsets));
              if (
                HashSet.has(scoped, clientGroupId) ||
                reading.some(({ sharedReads }) => sharedReads.some((name) => touched.has(name))) ||
                near.some(({ subsets, view }) => predicateMatch(hints, subsets, view))
              ) {
                yield* nudge(clientGroupId);
              } else if (Array.isReadonlyArrayNonEmpty(near)) {
                yield* Metric.update(Telemetry.pokesSuppressedTotal, 1);
              }
            }),
          { concurrency: 1, discard: true }
        );
        yield* Metric.update(Telemetry.fanoutLatencyMs, (yield* Clock.currentTimeMillis) - start);
        yield* evictIdle();
      })
    )
  );

  // Presence (ADR-0043): the join is a read of the row under the session's auth filter.
  const presence = yield* presenceMembers(
    options?.presence ?? [],
    (clientGroupId, handleOptions) =>
      Effect.gen(function* () {
        yield* withinLimits(RequestLimits.group(limits, clientGroupId));
        const context = yield* contextOf(clientGroupId, handleOptions);
        const viewer = yield* identityKey(context);

        return { clientGroupId, viewer, context };
      }),
    (request) => RequestLimits.presence(limits, request),
    ({ context }, request, channel) =>
      readSubsets({ backend: configured, authPolicy, middleware }, context, {
        clientGroupId: request.clientGroupId,
        subsets: [
          Subsets.make({
            collection: channel.collection,
            where: RowPredicate.eq(channel.idField, request.id),
            limit: 1,
          }),
        ],
      })
  );

  // Who a request is, for its poke stream: a streamed patch is one identity's
  // rows, so the stream resolves an identity as a pull does (ADR-0035 amendment).
  // Off, no poke carries data and no resolver runs. A failing resolver leaves the
  // listener unknown: it still gets contentless pokes.
  const pokeViewer = (
    clientGroupId: ClientGroupId,
    handleOptions?: HandleOptions
  ): Effect.Effect<PokeHub.Viewer> =>
    Option.isNone(streamedMaxOps)
      ? Effect.succeedNone
      : contextOf(clientGroupId, handleOptions).pipe(
          Effect.flatMap(viewerOf),
          Effect.catchCause((cause) =>
            Effect.as(
              Effect.logWarning("SyncServer: a poke stream's identity did not resolve", cause),
              Option.none()
            )
          )
        );
  // A group no pull or push could name gets no stream.
  const pokes = (clientGroupId: ClientGroupId, pokeOptions?: PokeOptions) =>
    Option.isSome(RequestLimits.group(limits, clientGroupId))
      ? Stream.empty
      : pokeOptions?.viewer === undefined
        ? Stream.unwrap(
            Effect.map(
              watchViewer(pokeViewer(clientGroupId, pokeOptions), options),
              ({ viewer, current }) => pokeHub.subscribe(clientGroupId, viewer, current)
            )
          )
        : pokeHub.subscribe(clientGroupId, pokeOptions.viewer);

  const handler = ServerHandler.of({
    handlePush,
    handlePull,
    handleRead,
    handleSharedPull,
    ...presence,
    pokes,
    pokeViewer,
  });

  const introspection: ServerIntrospection = {
    groups: Effect.gen(function* () {
      const result: Array<ServerGroup> = [];
      HashMap.forEach(yield* Ref.get(readers), (group, clientGroupId) => {
        const reading = Array.fromIterable(HashMap.values(group));
        result.push({
          clientGroupId,
          subsets: Array.dedupeWith(
            reading.flatMap(({ subsets }) => subsets),
            (left, right) => Subsets.hash(left) === Subsets.hash(right)
          ),
          cvrSize: Array.reduce(reading, 0, (most, { view }) =>
            Math.max(most, Option.match(view, { onNone: () => 0, onSome: cvrSize }))
          ),
        });
      });

      return result;
    }),
    pokesPublished: Metric.value(Telemetry.pokesTotal).pipe(Effect.map((state) => state.count)),
    pokesSuppressed: Metric.value(Telemetry.pokesSuppressedTotal).pipe(
      Effect.map((state) => state.count)
    ),
  };

  return { handler, introspection };
});

/** Build the ServerHandler together with its introspection view (default options). */
export const makeWithIntrospection: Effect.Effect<
  ServerHandlerWithIntrospection,
  never,
  Backend | AuthPolicy | Cvr.CvrStore | InvalidationBus | Scope.Scope
> = makeWithIntrospectionWith();

/** Build the ServerHandler with options (schema-version acceptor, fleet cookie namespace). */
export const makeWith = (
  options?: SyncServerOptions
): Effect.Effect<
  ServerHandler,
  never,
  Backend | AuthPolicy | Cvr.CvrStore | InvalidationBus | Scope.Scope
> => makeWithIntrospectionWith(options).pipe(Effect.map((built) => built.handler));

/** Build the ServerHandler. */
export const make: Effect.Effect<
  ServerHandler,
  never,
  Backend | AuthPolicy | Cvr.CvrStore | InvalidationBus | Scope.Scope
> = makeWith();

/** Layer providing the ServerHandler from Backend + policy + CVR + bus (with options). */
export const layerWith = (
  options?: SyncServerOptions
): Layer.Layer<ServerHandler, never, Backend | AuthPolicy | Cvr.CvrStore | InvalidationBus> =>
  Layer.effect(ServerHandler)(makeWith(options));

/** Layer providing the ServerHandler from Backend + policy + CVR + bus. */
export const layer: Layer.Layer<
  ServerHandler,
  never,
  Backend | AuthPolicy | Cvr.CvrStore | InvalidationBus
> = layerWith();
