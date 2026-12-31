/**
 * The devtools tools for agents, one toolkit served over MCP by the node
 * server and registered over WebMCP by the page. Reads of the log come from
 * a {@link Backend}'s sessions; reads of live state and the actions go to
 * the session's page.
 */
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { ActivityLog } from "@thomasfosterau/legation";
import { withinBudget, toJson } from "./json.js";
import type * as Sessions from "../Sessions.js";
import type * as Live from "./live.js";

/** A session as {@link Backend.sessions} lists it. */
export type SessionInfo = Sessions.SessionInfo;

/** Sends a request to a session's live page. */
export type Ask = (request: Live.Request) => Effect.Effect<Schema.Json, string>;

/** Where the tools read sessions, their entries and their pages. */
export interface Backend {
  /** Whether the action tools are served. */
  readonly actions: boolean;
  /** The sessions held, newest first. */
  readonly sessions: Effect.Effect<ReadonlyArray<SessionInfo>>;
  /** A session's entries, oldest first. */
  readonly entries: (session: string) => Effect.Effect<ReadonlyArray<ActivityLog.Entry>>;
  /**
   * The entries of other sessions an entry is linked to: the server's
   * handling of a client's push, or the client push a server entry handled.
   */
  readonly linked: (session: string, seq: number) => Effect.Effect<ReadonlyArray<Sessions.Located>>;
  /** The session's live page, when one is connected. */
  readonly page: (session: string) => Effect.Effect<Option.Option<Ask>>;
  /** A number that grows on every change to the sessions, their entries or their pages. */
  readonly revision: Effect.Effect<number>;
  /** Waits until {@link revision} is above `after`. */
  readonly changedSince: (after: number) => Effect.Effect<void>;
}

/** A tool's failure: a message for the agent. */
class ToolError extends Schema.TaggedError<ToolError, { readonly brand: unique symbol }>()(
  "ToolError",
  { message: Schema.String }
) {}

const fail = (message: string) => Effect.fail(new ToolError({ message }));

const ToolResult = Schema.Struct({ result: Schema.Unknown });

const SessionParam = Schema.optionalKey(Schema.String).annotate({
  description: "A session id from list_sessions. Defaults to the newest connected session.",
});

const Path = Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Int]))).annotate({
  description:
    'Keys from the root to a subtree, such as ["rows", 0, "value"]. Use it when a result is an outline.',
});

const Limit = Schema.optionalKey(
  Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 500 }))
).annotate({ description: "At most this many, 50 by default, 500 at most." });

const hints =
  (readonly: boolean, destructive: boolean, idempotent: boolean) =>
  <T extends Tool.Any>(tool: T): T =>
    // SAFETY: `annotate` returns the same tool with an annotation added; only its static type widens.
    tool
      .annotate(Tool.Readonly, readonly)
      .annotate(Tool.Destructive, destructive)
      .annotate(Tool.Idempotent, idempotent)
      .annotate(Tool.OpenWorld, false) as T;

const read = hints(true, false, true);
const action = hints(false, false, false);
const write = hints(false, true, false);

const ListSessions = read(
  Tool.make("list_sessions", {
    description:
      "Lists the sessions the devtools hold, newest first. A session is one activity log: a page load, a " +
      "headless client or a sync server. Shows its host, whether it is connected, whether its page can " +
      "answer live reads (list_mutations, list_reads, get_rows) and actions, its client group and client, " +
      "and how many entries it holds.",
    success: ToolResult,
    failure: ToolError,
  })
);

const ListEntries = read(
  Tool.make("list_entries", {
    description:
      "Lists activity log entries, oldest first. Without after, returns the newest limit entries. Entries " +
      "name mutation ids, collections and row ids, never row values or mutation args. cause is the seq of " +
      "the entry that led to one: the push or pull it ran in, or the poke that started a pull. Read one " +
      "with get_entry, its causal chain with get_chain.",
    parameters: Schema.Struct({
      session: SessionParam,
      kind: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description: 'Entry _tags to keep, such as ["PullCompleted", "MutationRejected"].',
      }),
      collection: Schema.optionalKey(Schema.String).annotate({
        description: "Only entries that name this collection.",
      }),
      mutation: Schema.optionalKey(Schema.Finite).annotate({
        description: "Only entries that name this mutation id.",
      }),
      after: Schema.optionalKey(Schema.Finite).annotate({
        description: "Only entries with a seq above this.",
      }),
      limit: Limit,
    }),
    success: ToolResult,
    failure: ToolError,
  })
);

const GetEntry = read(
  Tool.make("get_entry", {
    description: "Returns one activity log entry by its seq.",
    parameters: Schema.Struct({ session: SessionParam, seq: Schema.Finite, path: Path }),
    success: ToolResult,
    failure: ToolError,
  })
);

const GetChain = read(
  Tool.make("get_chain", {
    description:
      "Returns the causal chain of an entry: the entries that led to it (by cause), everything its root " +
      "caused, the entries that name the same mutations (journaled, pushed, acknowledged, rejected), and " +
      "in otherSessions the sync server's handling of a client push, or the client push a server entry handled.",
    parameters: Schema.Struct({ session: SessionParam, seq: Schema.Finite }),
    success: ToolResult,
    failure: ToolError,
  })
);

const ListMutations = read(
  Tool.make("list_mutations", {
    description:
      "Lists the page's tracked mutations with their phase (pending, acknowledged, rejected, dropped), " +
      "rejection reason and times, oldest first. Args are decoded through the mutator's Schema, with " +
      'redacted values shown as { "~redacted": true }, and left out when the page was not given its ' +
      "mutators. Needs a connected page.",
    parameters: Schema.Struct({
      session: SessionParam,
      phase: Schema.optionalKey(
        Schema.Literals(["pending", "acknowledged", "rejected", "dropped"])
      ),
      path: Path,
    }),
    success: ToolResult,
    failure: ToolError,
  })
);

const ListReads = read(
  Tool.make("list_reads", {
    description:
      "Lists what the page's replica holds: its pinned subsets (collection, predicate, order, window), " +
      "the pull cookie, and each collection with its confirmed row count. Needs a connected page.",
    parameters: Schema.Struct({ session: SessionParam, path: Path }),
    success: ToolResult,
    failure: ToolError,
  })
);

const GetRows = read(
  Tool.make("get_rows", {
    description:
      "Returns a collection's confirmed rows from the page's replica, decoded through the collection's " +
      'Schema, with redacted values shown as { "~redacted": true }. Needs a connected page that was ' +
      "given the app's collections.",
    parameters: Schema.Struct({
      session: SessionParam,
      collection: Schema.String,
      ids: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description: "Only these row ids.",
      }),
      limit: Limit,
      path: Path,
    }),
    success: ToolResult,
    failure: ToolError,
  })
);

const ListProblems = read(
  Tool.make("list_problems", {
    description:
      "Lists what went wrong, newest last: reported Problems (misconfigurations the engine detected), " +
      "sync failures after retries, rejected mutations and update-needed notices.",
    parameters: Schema.Struct({ session: SessionParam, limit: Limit }),
    success: ToolResult,
    failure: ToolError,
  })
);

const Wait = read(
  Tool.make("wait", {
    description:
      'Waits until "settled" (no mutation is pending in the journal) or "pull" (a pull completed after ' +
      "since), or the timeout passes. Returns the seq it saw, or the pending mutation ids on timeout.",
    parameters: Schema.Struct({
      session: SessionParam,
      until: Schema.Literals(["settled", "pull"]),
      since: Schema.optionalKey(Schema.Finite).annotate({
        description: "For pull: a pull completed after this seq. Defaults to the newest seq now.",
      }),
      timeout: Schema.optionalKey(
        Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 60_000 }))
      ).annotate({ description: "Milliseconds, 5000 by default." }),
    }),
    success: ToolResult,
    failure: ToolError,
  })
);

const ForcePull = action(
  Tool.make("force_pull", {
    description:
      "Pulls now on the page's engine and rebases. Use wait with until pull to see it land.",
    parameters: Schema.Struct({ session: SessionParam }),
    success: ToolResult,
    failure: ToolError,
  })
);

const ForcePush = action(
  Tool.make("force_push", {
    description:
      "Pushes the page's journal now. Use wait with until settled to see it acknowledged.",
    parameters: Schema.Struct({ session: SessionParam }),
    success: ToolResult,
    failure: ToolError,
  })
);

const SetOffline = action(
  Tool.make("set_offline", {
    description:
      "Simulates the page going offline or back online, when the app wired an offline control.",
    parameters: Schema.Struct({ session: SessionParam, isOffline: Schema.Boolean }),
    success: ToolResult,
    failure: ToolError,
  })
);

const Mutate = write(
  Tool.make("mutate", {
    description:
      "Runs a mutator on the page's engine as the app would: optimistically, then journaled for push. " +
      "args are the mutator's encoded (JSON) form and are decoded with its Schema first. Use wait with " +
      "until settled to see the server's verdict, then list_mutations or list_problems.",
    parameters: Schema.Struct({
      session: SessionParam,
      mutator: Schema.String,
      args: Schema.Json,
    }),
    success: ToolResult,
    failure: ToolError,
  })
);

/** The read tools, always served. */
export const ReadTools = Toolkit.make(
  ListSessions,
  ListEntries,
  GetEntry,
  GetChain,
  ListMutations,
  ListReads,
  GetRows,
  ListProblems,
  Wait
);

/** The action tools, served only when actions are on. */
const ActionTools = Toolkit.make(ForcePull, ForcePush, SetOffline, Mutate);

/** Every tool. */
export const Tools = Toolkit.merge(ReadTools, ActionTools);

/** The names of the action tools. */
export const actionNames: ReadonlyArray<string> = Record.keys(ActionTools.tools);

/** The server's instructions to an agent. */
export const instructions =
  "Inspects a running Legation app in development: its sync engine's activity log and its replica. " +
  "Start with list_sessions. list_entries, get_entry and get_chain explain what the engine did and why; " +
  "list_problems shows what went wrong. list_mutations, list_reads and get_rows read the page's live " +
  "state. When actions are on, force_pull, force_push, set_offline and mutate drive the engine, and wait " +
  "lets the journal settle or a pull land.";

// ─── Reading entries ──────────────────────────────────────────────────

/** The mutation ids an entry names. */
const mutationIdsOf = (entry: ActivityLog.Entry): ReadonlyArray<number> => [
  ...("mutationId" in entry ? [entry.mutationId] : []),
  ...("previousMutationId" in entry ? [entry.previousMutationId] : []),
  ...("mutationIds" in entry ? entry.mutationIds : []),
];

/** Whether an entry names `collection`: as its collection, among its collections or rows. */
const namesCollection = (entry: ActivityLog.Entry, collection: string): boolean =>
  ("collection" in entry && entry.collection === collection) ||
  ("collections" in entry &&
    entry.collections !== undefined &&
    entry.collections.includes(collection)) ||
  ("rows" in entry && Array.some(entry.rows, (row) => row.collection === collection));

const problemTags = HashSet.make<ReadonlyArray<ActivityLog.Entry["_tag"]>>(
  "ProblemReported",
  "SyncFailed",
  "MutationRejected",
  "UpdateNeeded"
);

const newest = <A>(items: ReadonlyArray<A>, limit: Option.Option<number>): ReadonlyArray<A> =>
  Array.takeRight(
    items,
    Option.getOrElse(limit, () => 50)
  );

/** How many entries {@link chainOf} returns of a chain, and of the entries naming its mutations. */
const chainLimit = 200;
const relatedLimit = 100;

/** The entries `target`'s causes lead back through, its root last. */
const ancestorsOf = (
  bySeq: HashMap.HashMap<number, ActivityLog.Entry>,
  target: ActivityLog.Entry
): ReadonlyArray<ActivityLog.Entry> => {
  const step = (
    at: ActivityLog.Entry,
    found: ReadonlyArray<ActivityLog.Entry>
  ): ReadonlyArray<ActivityLog.Entry> =>
    Option.match(
      Option.flatMap(Option.fromNullishOr(at.cause), (cause) => HashMap.get(bySeq, cause)),
      {
        onNone: () => found,
        // A cause always has a lower seq, so the walk ends.
        onSome: (parent) => (parent.seq < at.seq ? step(parent, [...found, parent]) : found),
      }
    );
  return step(target, []);
};

/** The causal chain of `target` among `entries`: its root's tree by cause, and the entries naming the same mutations. */
const chainOf = (entries: ReadonlyArray<ActivityLog.Entry>, target: ActivityLog.Entry) => {
  const bySeq = HashMap.fromIterable(Array.map(entries, (entry) => [entry.seq, entry] as const));
  const root = Option.getOrElse(Array.last(ancestorsOf(bySeq, target)), () => target);
  // Entries come in seq order and a cause precedes what it caused, so one pass finds the tree.
  const inTree = Array.reduce(entries, HashSet.make(root.seq), (tree, entry) =>
    entry.cause !== undefined && HashSet.has(tree, entry.cause)
      ? HashSet.add(tree, entry.seq)
      : tree
  );
  const tree = Array.filter(entries, (entry) => HashSet.has(inTree, entry.seq));
  const mutations = HashSet.fromIterable(Array.flatMap(tree, mutationIdsOf));
  const related = Array.filter(
    entries,
    (entry) =>
      !HashSet.has(inTree, entry.seq) &&
      Array.some(mutationIdsOf(entry), (id) => HashSet.has(mutations, id))
  );
  return Record.getSomes({
    root: Option.some(root.seq),
    missingCause: Option.filter(
      Option.fromNullishOr(root.cause),
      (cause) => !HashMap.has(bySeq, cause)
    ),
    chain: Option.some(toJson(Array.take(tree, chainLimit))),
    truncated: Option.liftPredicate(tree.length - chainLimit, (over) => over > 0),
    sameMutations: Option.some(toJson(Array.take(related, relatedLimit))),
  });
};

/** The mutation ids still pending according to the log. */
const pendingFromLog = (entries: ReadonlyArray<ActivityLog.Entry>): ReadonlyArray<number> =>
  Array.fromIterable(
    Array.reduce(entries, HashSet.empty<number>(), (pending, entry) =>
      Match.value(entry).pipe(
        Match.tag("MutationJournaled", ({ mutationId }) => HashSet.add(pending, mutationId)),
        Match.tag("MutationAcknowledged", "MutationRejected", "MutationDropped", ({ mutationId }) =>
          HashSet.remove(pending, mutationId)
        ),
        Match.tag("MutationRenumbered", ({ previousMutationId, mutationId }) =>
          HashSet.has(pending, previousMutationId)
            ? HashSet.add(HashSet.remove(pending, previousMutationId), mutationId)
            : pending
        ),
        Match.orElse(() => pending)
      )
    )
  );

const PendingAnswer = Schema.Struct({ pending: Schema.Array(Schema.Finite) });

const ok = (result: unknown) => ({ result });

const fitted = (value: Schema.Json, path: ReadonlyArray<string | number> | undefined) =>
  Result.match(withinBudget(value, path), {
    onFailure: fail,
    onSuccess: (result) => Effect.succeed(ok(result)),
  });

/** The handlers of {@link Tools} over a {@link Backend}. */
export const handlers = (backend: Backend) => {
  const sessionOf = Effect.fnUntraced(function* (id: string | undefined) {
    const sessions = yield* backend.sessions;
    if (id !== undefined) {
      const found = Array.findFirst(sessions, (info) => info.session === id);
      if (Option.isNone(found)) return yield* fail(`No session ${id}. Call list_sessions.`);
      return found.value;
    }
    const pick = Array.findFirst(sessions, (info) => info.connected).pipe(
      Option.orElse(() => Array.head(sessions))
    );
    if (Option.isNone(pick)) {
      return yield* fail(
        "No session has connected yet. Open the app in development with the devtools agent connected."
      );
    }

    return pick.value;
  });

  const ask = Effect.fnUntraced(function* (info: SessionInfo, request: Live.Request) {
    const page = yield* backend.page(info.session);
    if (Option.isNone(page)) {
      return yield* fail(
        `Session ${info.session} has no live page: it is a server or headless session, or its tab was closed or reloaded.`
      );
    }
    return yield* Effect.mapError(page.value(request), (message) => new ToolError({ message }));
  });

  const entryAt = Effect.fnUntraced(function* (info: SessionInfo, seq: number) {
    const entries = yield* backend.entries(info.session);
    const entry = Array.findFirst(entries, (candidate) => candidate.seq === seq);
    if (Option.isNone(entry)) {
      return yield* fail(
        `Entry #${seq} is not among the ${entries.length} entries held for ${info.session}.`
      );
    }

    return { entries, entry: entry.value };
  });

  /** The pending mutation ids: the page's journal when it answers, else the log's account. */
  const pendingOf = Effect.fnUntraced(function* (info: SessionInfo) {
    const page = yield* backend.page(info.session);
    const answered = yield* Option.match(page, {
      onNone: () => Effect.succeedNone,
      onSome: (answer) =>
        answer({ _tag: "Pending" }).pipe(
          Effect.map(Schema.decodeUnknownOption(PendingAnswer)),
          Effect.orElseSucceed(() => Option.none())
        ),
    });
    return yield* Option.match(answered, {
      onSome: ({ pending }) => Effect.succeed(pending),
      onNone: () => Effect.map(backend.entries(info.session), pendingFromLog),
    });
  });

  /** What `wait` waits for, once: `Some` with its result when it has happened. */
  const waited = Effect.fnUntraced(function* (
    info: SessionInfo,
    until: "settled" | "pull",
    since: number
  ) {
    if (until === "pull") {
      const entries = yield* backend.entries(info.session);
      return Option.map(
        Array.findFirst(
          entries,
          (entry) => Predicate.isTagged(entry, "PullCompleted") && entry.seq > since
        ),
        (entry): Schema.Json => ({ done: true, seq: entry.seq })
      );
    }
    const pending = yield* pendingOf(info);

    return Array.isReadonlyArrayEmpty(pending)
      ? Option.some<Schema.Json>({ done: true })
      : Option.none();
  });

  /** Check {@link waited} after each change until it has happened. */
  const waitFor = Effect.fnUntraced(function* (
    info: SessionInfo,
    until: "settled" | "pull",
    since: number
  ): Effect.fn.Return<Schema.Json> {
    const revision = yield* backend.revision;
    const found = yield* waited(info, until, since);
    if (Option.isSome(found)) return found.value;
    yield* backend.changedSince(revision);
    return yield* waitFor(info, until, since);
  });

  const timedOut = Effect.fnUntraced(function* (info: SessionInfo, until: "settled" | "pull") {
    if (until === "pull") return { done: false, timedOut: true };
    return { done: false, timedOut: true, pending: yield* pendingOf(info) };
  });

  const act = (session: string | undefined, request: Live.Request) =>
    Effect.flatMap(sessionOf(session), (info) => Effect.map(ask(info, request), ok));

  return Tools.toLayer({
    list_sessions: () =>
      Effect.gen(function* () {
        const sessions = yield* backend.sessions;
        const rows = yield* Effect.forEach(
          sessions,
          (info) =>
            Effect.map(backend.page(info.session), (page) =>
              toJson({ ...info, controllable: Option.isSome(page) })
            ),
          { concurrency: 1 }
        );

        return ok({ sessions: rows, actions: backend.actions });
      }),
    list_entries: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const entries = Array.filter(
          yield* backend.entries(info.session),
          (entry) =>
            (params.after === undefined || entry.seq > params.after) &&
            (params.kind === undefined || params.kind.includes(entry._tag)) &&
            (params.collection === undefined || namesCollection(entry, params.collection)) &&
            (params.mutation === undefined || mutationIdsOf(entry).includes(params.mutation))
        );

        const limit = Option.fromNullishOr(params.limit);
        const shown =
          params.after === undefined
            ? newest(entries, limit)
            : Array.take(
                entries,
                Option.getOrElse(limit, () => 50)
              );
        return ok({ session: info.session, total: entries.length, entries: toJson(shown) });
      }),
    get_entry: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const { entry } = yield* entryAt(info, params.seq);
        return yield* fitted(toJson(entry), params.path);
      }),
    get_chain: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const { entries, entry } = yield* entryAt(info, params.seq);
        const linked = yield* backend.linked(info.session, params.seq);

        return ok({
          ...chainOf(entries, entry),
          otherSessions: toJson(linked),
        });
      }),
    list_mutations: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const request: Live.Request =
          params.phase === undefined
            ? { _tag: "Mutations" }
            : { _tag: "Mutations", phase: params.phase };
        const mutations = yield* ask(info, request);
        return yield* fitted({ session: info.session, mutations }, params.path);
      }),
    list_reads: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const reads = yield* ask(info, { _tag: "Reads" });
        return yield* fitted(reads, params.path);
      }),
    get_rows: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const limit = params.limit ?? 50;
        const request: Live.Request =
          params.ids === undefined
            ? { _tag: "Rows", collection: params.collection, limit }
            : { _tag: "Rows", collection: params.collection, limit, ids: params.ids };
        const rows = yield* ask(info, request);
        return yield* fitted(rows, params.path);
      }),
    list_problems: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const problems = Array.filter(yield* backend.entries(info.session), (entry) =>
          HashSet.has(problemTags, entry._tag)
        );

        return ok({
          session: info.session,
          total: problems.length,
          problems: toJson(newest(problems, Option.fromNullishOr(params.limit))),
        });
      }),
    wait: (params) =>
      Effect.gen(function* () {
        const info = yield* sessionOf(params.session);
        const since = params.since ?? info.newestSeq;
        const result = yield* waitFor(info, params.until, since).pipe(
          Effect.timeoutOption(Duration.millis(params.timeout ?? 5000))
        );

        return ok(
          yield* Option.match(result, {
            onSome: Effect.succeed,
            onNone: () => timedOut(info, params.until),
          })
        );
      }),
    force_pull: (params) => act(params.session, { _tag: "ForcePull" }),
    force_push: (params) => act(params.session, { _tag: "ForcePush" }),
    set_offline: (params) =>
      act(params.session, { _tag: "SetOffline", isOffline: params.isOffline }),
    mutate: (params) =>
      act(params.session, { _tag: "Mutate", mutator: params.mutator, args: params.args }),
  });
};
