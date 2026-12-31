/**
 * ActivityLog: a development hook the engine and the Client record their
 * sync activity to, shaped like Effect UI's `MessageLog`. It is off by
 * default: the default log's `enabled` is `false`, and nothing builds an entry
 * unless it is `true`. Production observability stays on Effect's tracer,
 * logger and metrics.
 */

import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import type { LazyArg } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Hash from "./Hash.js";
import * as Protocol from "./Protocol.js";

// ─── Entries ──────────────────────────────────────────────────────────

/** A mutation id in an entry, finite on the wire. */
const MutationId = Schema.Finite;

/** A row an entry names: its collection and id, never its value. */
const RowRef = Schema.Struct({ collection: Schema.String, id: Protocol.RowId });

/** What started a pull or push, as `Telemetry.Trigger` names it. */
const Trigger = Schema.String;

/** An error an entry names: its tag and message, never its fields. */
const ErrorRef = Schema.Struct({ _tag: Schema.String, message: Schema.String });

/** A mutation a server entry names: its client, id and mutator, never its args. */
const MutationRef = Schema.Struct({
  clientId: Schema.String,
  mutationId: MutationId,
  mutator: Schema.String,
});

/** What the server did with one pushed mutation. */
const Outcome = Schema.Struct({
  clientId: Schema.String,
  mutationId: MutationId,
  /** `skipped` when the watermark did not reach it: a gap, or a later mutation in a failed push. */
  outcome: Schema.Literals(["applied", "rejected", "skipped"]),
});

/** The fields every entry carries beside its own. */
const base = {
  /** The entry's number in its log: gap-free from 1, the same in every sink. */
  seq: Schema.Finite,
  /** When it was recorded, in epoch milliseconds from the `Clock`. */
  at: Schema.Finite,
  /** The `seq` of the entry that led to it: the push or pull it ran in, or the poke that started a pull. */
  cause: Schema.optionalKey(Schema.Finite),
};

const kind = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  tag: Tag,
  fields: Fields
) => Schema.TaggedStruct(tag, { ...base, ...fields });

/** Every kind of entry, each a tagged struct. */
const kinds = [
  kind("MutationJournaled", { clientId: Schema.String, mutationId: MutationId }),
  kind("MutationAcknowledged", { clientId: Schema.String, mutationId: MutationId }),
  kind("MutationRejected", {
    clientId: Schema.String,
    mutationId: MutationId,
    reason: Schema.String,
  }),
  kind("MutationDropped", { clientId: Schema.String, mutationId: MutationId }),
  kind("MutationRenumbered", {
    clientId: Schema.String,
    previousMutationId: MutationId,
    mutationId: MutationId,
  }),
  kind("EngineStarted", { clientGroupId: Schema.String, clientId: Schema.String }),
  kind("PushStarted", {
    trigger: Trigger,
    mutationIds: Schema.Array(MutationId),
    /** The client the mutations belong to, when they all belong to one. */
    clientId: Schema.optionalKey(Schema.String),
  }),
  kind("PushCompleted", { mutations: Schema.Finite }),
  kind("PullStarted", { trigger: Trigger }),
  kind("PullCompleted", {
    ops: Schema.Finite,
    collections: Schema.Array(Schema.String),
    rows: Schema.Array(RowRef),
    /** This client's pushed mutations the pull confirmed, taking them out of the overlay. */
    confirmed: Schema.optionalKey(Schema.Array(MutationId)),
  }),
  kind("PokeReceived", { reason: Schema.optionalKey(Schema.String) }),
  kind("ViewRebuilt", { collections: Schema.optionalKey(Schema.Array(Schema.String)) }),
  kind("UpdateNeeded", {
    schemaVersion: Schema.optionalKey(Schema.String),
    message: Schema.String,
  }),
  kind("RowsRevealed", {
    collections: Schema.optionalKey(Schema.Array(Schema.String)),
    rows: Schema.Array(RowRef),
  }),
  kind("SyncFailed", {
    operation: Schema.Literals(["push", "pull", "pokes"]),
    error: ErrorRef,
  }),
  kind("ProblemReported", { problem: ErrorRef }),
  // `key` is {@link readKey} of the read's ledger key, which holds its filter's literals.
  kind("ReadRegistered", { key: Schema.String, collection: Schema.String }),
  kind("ReadHeld", {
    key: Schema.String,
    collection: Schema.String,
    idleTimeToLive: Schema.Finite,
  }),
  kind("ReadReleased", { key: Schema.String, collection: Schema.String }),
  // The sync server's entries, each naming the client group it served.
  kind("ClientGroupCreated", { clientGroupId: Schema.String }),
  kind("ClientGroupEvicted", { clientGroupId: Schema.String }),
  kind("PushReceived", { clientGroupId: Schema.String, mutations: Schema.Array(MutationRef) }),
  kind("PushHandled", {
    clientGroupId: Schema.String,
    outcomes: Schema.Array(Outcome),
    lastMutationIds: Schema.Record(Schema.String, MutationId),
  }),
  kind("PullServed", {
    clientGroupId: Schema.String,
    /** The cookie the client presented, absent on its first pull. */
    cookieFrom: Schema.optionalKey(Schema.String),
    cookie: Schema.String,
    /** Whether the patch is a reset: the presented cookie named no CVR the server could diff against. */
    reset: Schema.Boolean,
    ops: Schema.Finite,
    rows: Schema.Array(RowRef),
    /** Rows the new CVR tracks, summed across collections. */
    cvrRows: Schema.Finite,
  }),
  kind("PokeSent", {
    clientGroupId: Schema.String,
    /** The poke carried a streamed patch: the pull the server ran for the group. */
    streamed: Schema.optionalKey(Schema.Boolean),
  }),
  kind("RequestFailed", {
    clientGroupId: Schema.String,
    operation: Schema.Literals(["push", "pull", "read"]),
    error: ErrorRef,
  }),
] as const;

/**
 * One entry of the log, as a Schema. Entries name ids, subsets and
 * collections, never row values, mutation args or credentials, so a recorded
 * log carries nothing an app's Schemas would redact. A client engine's log
 * starts with `EngineStarted`; the sync server's entries name the client group
 * they served.
 */
export const Entry: Schema.Codec<EntryType, EntryEncoded> = Schema.Union(kinds);

type EntryType = (typeof kinds)[number]["Type"];
type EntryEncoded = (typeof kinds)[number]["Encoded"];

/** One entry of the log: see {@link Entry}. */
export type Entry = EntryType;

/**
 * How an entry names a read: a digest of its `Client.LedgerEntry` key. The key itself is the read's
 * window as JSON, and its filter and cursor may hold values an app's Schemas would redact.
 */
export const readKey = (ledgerKey: string): string => Hash.contentHash(ledgerKey);

/** Distributes `Omit` over a union. */
type OmitEach<A, K extends PropertyKey> = A extends unknown ? Omit<A, K> : never;

/** An entry as a recorder builds it: the log numbers it and stamps its time and cause. */
export type Input = OmitEach<Entry, "seq" | "at" | "cause">;

/** The version of the {@link Wire}, sent in every {@link Hello}; a reader refuses another. */
export const WIRE_VERSION = 2;

/** Where a log comes from, as {@link Hello} reports it, as Effect UI's `WireHost`. */
export const Host = Schema.Literals(["browser", "native", "server", "terminal", "test"]);

/** The type {@link Host} decodes to. */
export type Host = typeof Host.Type;

/** The first frame of each connection to a devtools process: the wire's version and the session it carries. */
export const Hello = Schema.TaggedStruct("Hello", {
  version: Schema.Literal(WIRE_VERSION),
  /** The session's id, the same on every reconnection. */
  session: Schema.String,
  host: Host,
});

/** The type {@link Hello} decodes to. */
export type Hello = typeof Hello.Type;

/** One entry of a session on the wire to a devtools process. */
export const Frame = Schema.TaggedStruct("Frame", { session: Schema.String, entry: Entry });

/** The type {@link Frame} decodes to. */
export type Frame = typeof Frame.Type;

/** What a log sends a devtools process: a {@link Hello}, then its {@link Frame}s. */
export const Wire = Schema.Union([Hello, Frame]);

/** The type {@link Wire} decodes to. */
export type Wire = typeof Wire.Type;

const WireJson = Schema.fromJsonString(Wire);

const decodeWireJson = Schema.decodeUnknownOption(WireJson);
const encodeWireJson = Schema.encodeSync(WireJson);

/** Decode one text frame, or `None` when it is not this version's {@link Wire}. */
export const decodeWire = (text: string): Option.Option<Wire> => decodeWireJson(text);

/** Encode one {@link Wire} frame as the text a socket sends. */
export const encodeWire = (wire: Wire): string => encodeWireJson(wire);

// ─── Chains ───────────────────────────────────────────────────────────

/** The mutation ids an entry names: its own, a push's, or those a pull confirmed. */
const mutationIdsOf = (entry: Entry): ReadonlyArray<number> => {
  if ("previousMutationId" in entry) return [entry.previousMutationId, entry.mutationId];
  if ("mutationId" in entry) return [entry.mutationId];
  if ("mutationIds" in entry) return entry.mutationIds;
  if ("confirmed" in entry) return entry.confirmed ?? [];
  return [];
};

/** The ids a renumbering links to `ids`, added until nothing more joins. */
const withRenumbered = (
  entries: ReadonlyArray<Entry>,
  ids: HashSet.HashSet<number>
): HashSet.HashSet<number> => {
  const joined = Array.reduce(entries, ids, (acc, entry) =>
    "previousMutationId" in entry &&
    (HashSet.has(acc, entry.previousMutationId) || HashSet.has(acc, entry.mutationId))
      ? HashSet.add(HashSet.add(acc, entry.previousMutationId), entry.mutationId)
      : acc
  );
  return HashSet.size(joined) === HashSet.size(ids) ? ids : withRenumbered(entries, joined);
};

/**
 * The chain an entry belongs to, oldest first: what caused it, back to the
 * start; what it and those caused, onwards; and the mutations it is about,
 * each with its entries, the push that sent it and the pull that confirmed it,
 * and what each of those caused. The mutations it is about are those it or
 * what it caused names, or else those the push or pull it ran in names; other
 * mutations' entries are left out. Empty when `entries` holds no entry `seq`.
 */
export const chain = (entries: ReadonlyArray<Entry>, seq: number): ReadonlyArray<Entry> => {
  const bySeq = Record.fromIterableBy(entries, (entry) => String(entry.seq));
  const caused = Array.groupBy(
    Array.filter(entries, (entry) => entry.cause !== undefined),
    (entry) => String(entry.cause)
  );
  const children = (entry: Entry): ReadonlyArray<Entry> =>
    Option.getOrElse(Record.get(caused, String(entry.seq)), () => []);
  const everything = (entry: Entry): ReadonlyArray<Entry> =>
    Array.flatMap(children(entry), (child) => [child, ...everything(child)]);
  const ancestors = (entry: Entry): ReadonlyArray<Entry> =>
    entry.cause === undefined
      ? []
      : Option.match(Record.get(bySeq, String(entry.cause)), {
          onNone: () => [],
          onSome: (parent) => [parent, ...ancestors(parent)],
        });
  return Option.match(Record.get(bySeq, String(seq)), {
    onNone: () => [],
    onSome: (start) => {
      const focus = [start, ...ancestors(start)];
      // The mutations the entry names, or else the ones the run it is part of names.
      const own = Array.flatMap([start, ...everything(start)], mutationIdsOf);
      const ids = withRenumbered(
        entries,
        HashSet.fromIterable(
          Array.isReadonlyArrayNonEmpty(own)
            ? own
            : Array.flatMap(focus, (entry) => [
                ...mutationIdsOf(entry),
                ...Array.flatMap(everything(entry), mutationIdsOf),
              ])
        )
      );
      const named = Array.filter(entries, (entry) =>
        Array.some(mutationIdsOf(entry), (id) => HashSet.has(ids, id))
      );
      const anchors = [...focus, ...named, ...Array.flatMap(named, ancestors)];
      // Another mutation's entry, which a chain about `ids` leaves out with what it caused.
      const unrelated = (entry: Entry): boolean =>
        HashSet.size(ids) > 0 && "mutationId" in entry && !HashSet.has(ids, entry.mutationId);
      const descendants = (entry: Entry): ReadonlyArray<Entry> =>
        Array.flatMap(children(entry), (child) =>
          unrelated(child) ? [] : [child, ...descendants(child)]
        );
      const all = [...anchors, ...Array.flatMap(anchors, descendants)];
      return Array.sort(
        Array.dedupeWith(all, (left, right) => left.seq === right.seq),
        Order.mapInput(Order.Number, (entry: Entry) => entry.seq)
      );
    },
  });
};

// ─── The log ──────────────────────────────────────────────────────────

/**
 * The log the engine and the Client record to. `record` is synchronous, never
 * throws, and returns the `seq` it gave the entry. Callers check `enabled`
 * before building an entry.
 */
export interface ActivityLog {
  readonly enabled: boolean;
  readonly record: (entry: Input, at: number, cause: Option.Option<number>) => number;
}

/** Where a log's numbered entries go: called synchronously, and must not throw. */
export interface Sink {
  readonly record: (entry: Entry) => void;
}

/** The no-op log: `enabled` is `false` and nothing is recorded. */
export const noop: ActivityLog = { enabled: false, record: () => 0 };

/**
 * The log the engine and the Client record to; {@link noop} by default. The
 * engine reads it when it is built, so provide it where the engine is made.
 */
export const ActivityLog: Context.Reference<ActivityLog> = Context.Reference<ActivityLog>(
  "@thomasfosterau/legation/ActivityLog",
  { defaultValue: () => noop }
);

/**
 * A log that numbers each entry from 1 and passes it to every sink, so every
 * sink numbers alike. A sink that throws is skipped for that entry.
 */
export const make = (...sinks: ReadonlyArray<Sink>): ActivityLog => {
  let seq = 0;
  return {
    enabled: true,
    record: (input, at, cause) => {
      seq += 1;
      // SAFETY: `input` is an `Entry` without the three fields added here, and `Input` omits them from each member.
      const numbered = Option.match(cause, {
        onNone: () => ({ ...input, seq, at }),
        onSome: (by) => ({ ...input, seq, at, cause: by }),
      }) as Entry;
      // A sink is a development tool; its failure must not reach the engine.
      Array.forEach(sinks, (sink) => Result.try(() => sink.record(numbered)));
      return seq;
    },
  };
};

/** A layer that records to a log over `sinks`. */
export const layer = (...sinks: ReadonlyArray<Sink>): Layer.Layer<never> =>
  Layer.succeed(ActivityLog, make(...sinks));

/** The cause entries recorded in the current fiber get: see {@link causedBy}. */
export const CurrentCause: Context.Reference<Option.Option<number>> = Context.Reference<
  Option.Option<number>
>("@thomasfosterau/legation/ActivityLog/CurrentCause", { defaultValue: () => Option.none() });

/** Run `effect` with the entries it records caused by `seq`; unchanged when `seq` is `None`. */
export const causedBy =
  (seq: Option.Option<number>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Option.isNone(seq) ? effect : Effect.provideService(effect, CurrentCause, seq);

/**
 * Record an entry to `log`, built only when the log is enabled, stamped with
 * the `Clock`'s time and the current {@link CurrentCause}. Succeeds with its
 * `seq`, or `None` when the log is off.
 */
export const recordTo = (
  log: ActivityLog,
  entry: LazyArg<Input>
): Effect.Effect<Option.Option<number>> =>
  log.enabled
    ? Effect.zipWith(Clock.currentTimeMillis, Effect.service(CurrentCause), (at, cause) =>
        Option.some(log.record(entry(), at, cause))
      )
    : Effect.succeedNone;

/** {@link recordTo} the current fiber's {@link ActivityLog}. */
export const record = (entry: LazyArg<Input>): Effect.Effect<Option.Option<number>> =>
  Effect.flatMap(Effect.service(ActivityLog), (log) => recordTo(log, entry));

// ─── The memory sink ──────────────────────────────────────────────────

/** A ring buffer of the newest entries, made by {@link memory}. */
export interface Memory extends Sink {
  /** The entries held, oldest first. */
  readonly entries: Effect.Effect<ReadonlyArray<Entry>>;
  /** The entries held, then every entry recorded after, with none missed or repeated. */
  readonly history: Stream.Stream<Entry>;
  /** Forget the entries held; later entries keep their numbers. */
  readonly clear: Effect.Effect<void>;
}

/** The default number of entries {@link memory} keeps, as Effect UI's overlay. */
export const DEFAULT_SIZE = 1000;

/** A {@link Memory} keeping the newest `size` entries (1,000 by default), for the scope's lifetime. */
export const memory = (options?: {
  readonly size?: number;
}): Effect.Effect<Memory, never, Scope.Scope> =>
  Effect.gen(function* () {
    const size = Math.max(1, options?.size ?? DEFAULT_SIZE);
    const hub = yield* Effect.acquireRelease(PubSub.unbounded<Entry>(), PubSub.shutdown);

    let held: Array<Entry> = [];
    const snapshot = Effect.sync((): ReadonlyArray<Entry> => held.slice());
    return {
      record: (entry) => {
        held.push(entry);
        if (held.length > size) held = held.slice(-size);
        PubSub.publishUnsafe(hub, entry);
      },
      entries: snapshot,
      // Subscribe before reading the buffer, and skip what the buffer already gave.
      history: Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(hub);
          const before = yield* snapshot;

          const after = Option.match(Array.last(before), {
            onNone: () => 0,
            onSome: (last) => last.seq,
          });
          return Stream.concat(
            Stream.fromIterable(before),
            Stream.fromSubscription(subscription).pipe(Stream.filter((entry) => entry.seq > after))
          );
        })
      ),
      clear: Effect.sync(() => {
        held = [];
      }),
    } satisfies Memory;
  });

/** The {@link Memory} sink {@link layerMemory} records to, for a devtools panel to read. */
export class MemoryLog extends Context.Service<MemoryLog, Memory>()(
  "@thomasfosterau/legation/ActivityLog/MemoryLog"
) {}

/**
 * A layer that records to a {@link memory} sink (and any other `sinks`) and
 * provides that sink as {@link MemoryLog}. Provide it where the engine is made.
 */
export const layerMemory = (
  options?: { readonly size?: number },
  ...sinks: ReadonlyArray<Sink>
): Layer.Layer<MemoryLog> =>
  Layer.effectContext(
    Effect.map(memory(options), (buffer) =>
      Context.make(MemoryLog, buffer).pipe(Context.add(ActivityLog, make(buffer, ...sinks)))
    )
  );

// ─── The socket sink ──────────────────────────────────────────────────

/** The port a devtools server listens on by default: one past Effect UI's 4774, so both can run. */
export const DEFAULT_PORT = 4775;

/** The devtools server a {@link socket} sink connects to by default. */
export const DEFAULT_SERVER = `http://127.0.0.1:${DEFAULT_PORT}`;

/** Options for {@link socket}. */
export interface SocketOptions {
  /** The devtools server, as an `http(s)` or `ws(s)` URL; frames go to its `/log`. {@link DEFAULT_SERVER} by default. */
  readonly server?: string;
  /** Where the log comes from; `"browser"` by default. */
  readonly host?: Host;
  /** The session's id; a random UUID by default. */
  readonly session?: string;
  /** How many of the newest frames each new connection replays; 1,000 by default. */
  readonly size?: number;
}

/** The WebSocket URL of a devtools server's `/log`. */
const logUrl = (server: string): string => {
  const url = new URL("/log", server);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  return url.toString();
};

/**
 * A sink that streams entries to a devtools server as {@link Wire} frames, as
 * Effect UI's `MessageLog.socket`. Each connection gets a {@link Hello}, the
 * session's `EngineStarted` entries, then the newest `size` frames, so the
 * server can start after the app; a lost connection is retried with backoff
 * for the scope's lifetime, and one warning is logged.
 */
export const socket: (
  options?: SocketOptions
) => Effect.Effect<Sink, never, Scope.Scope | Socket.WebSocketConstructor> = Effect.fn(
  "legation/ActivityLog.socket"
)(function* (options?: SocketOptions) {
  const url = logUrl(options?.server ?? DEFAULT_SERVER);
  const size = Math.max(1, options?.size ?? DEFAULT_SIZE);
  const session = options?.session ?? crypto.randomUUID();
  const hello = encodeWire({
    _tag: "Hello",
    version: WIRE_VERSION,
    session,
    host: options?.host ?? "browser",
  });
  // A session's starts outlive the replay buffer, so a late server still learns its client group.
  const started: Array<string> = [];
  let replay: Array<string> = [];
  let outbox: Queue.Queue<string> | undefined;

  const connection = Effect.gen(function* () {
    const ws = yield* Socket.makeWebSocket(url);
    const writer = yield* ws.writer;
    const reader = yield* ws.reader;
    const queue = yield* Queue.unbounded<string>();
    // Attach the queue and snapshot the replay without yielding between, so no frame is missed or sent twice.
    outbox = queue;
    const backlog = [
      hello,
      ...Array.filter(started, (frame) => !Array.contains(replay, frame)),
      ...replay,
    ];
    yield* Effect.forEach(backlog, (frame) => writer.write(frame), {
      concurrency: 1,
      discard: true,
    });
    return yield* Effect.raceFirst(
      Effect.forever(Effect.flatMap(Queue.take(queue), (frame) => writer.write(frame))),
      Effect.forever(reader.pull)
    );
  }).pipe(
    Effect.scoped,
    Effect.ensuring(
      Effect.sync(() => {
        outbox = undefined;
      })
    )
  );

  let warned = false;
  yield* connection.pipe(
    Effect.tapCause((cause) => {
      if (warned || Cause.hasDies(cause) || !Cause.hasFails(cause)) return Effect.void;
      warned = true;
      return Effect.logWarning(`ActivityLog: lost the connection to ${url}, retrying`, cause);
    }),
    Effect.retry(Schedule.min([Schedule.exponential("200 millis"), Schedule.spaced("10 seconds")])),
    Effect.forever,
    Effect.catchDefect((defect) =>
      Effect.logWarning(`ActivityLog: the connection to ${url} failed, not retrying`, defect)
    ),
    Effect.forkScoped
  );

  return {
    record: (entry) => {
      const frame = encodeWire({ _tag: "Frame", session, entry });
      if (Predicate.isTagged(entry, "EngineStarted")) started.push(frame);
      replay.push(frame);
      if (replay.length > size) replay = replay.slice(-size);
      if (outbox !== undefined) Queue.offerUnsafe(outbox, frame);
    },
  } satisfies Sink;
});

/**
 * A layer that records to a {@link socket} sink (and any other `sinks`), over
 * the `WebSocketConstructor` provided. Provide it where the engine or the sync
 * server is made.
 */
export const layerSocket = (
  options?: SocketOptions,
  ...sinks: ReadonlyArray<Sink>
): Layer.Layer<never, never, Socket.WebSocketConstructor> =>
  Layer.effect(ActivityLog)(Effect.map(socket(options), (sink) => make(sink, ...sinks)));

/**
 * {@link layerSocket} over the global `WebSocket`, with the host `"terminal"`
 * by default: a client or server with no DOM (Node, a test, a worker) sends
 * its session to a devtools server, as Effect UI's `DevToolsHeadless.layer`.
 */
export const layerHeadless = (
  options?: SocketOptions,
  ...sinks: ReadonlyArray<Sink>
): Layer.Layer<never> =>
  layerSocket({ host: "terminal", ...options }, ...sinks).pipe(
    Layer.provide(Socket.layerWebSocketConstructorGlobal)
  );
