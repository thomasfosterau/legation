/**
 * ActivityLog: a development hook the engine and the Client record their
 * sync activity to, shaped like Effect UI's `MessageLog`. It is off by
 * default: the default log's `enabled` is `false`, and nothing builds an entry
 * unless it is `true`. Production observability stays on Effect's tracer,
 * logger and metrics.
 */

import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { LazyArg } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Protocol from "./Protocol.js";

// ─── Entries ──────────────────────────────────────────────────────────

/** A mutation id in an entry, finite on the wire. */
const MutationId = Schema.Finite;

/** A row an entry names: its collection and id, never its value. */
const RowRef = Schema.Struct({ collection: Schema.String, id: Protocol.RowId });

/** What started a pull or push, as `Telemetry.Trigger` names it. */
const Trigger = Schema.String;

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
  kind("PushStarted", { trigger: Trigger, mutationIds: Schema.Array(MutationId) }),
  kind("PushCompleted", { mutations: Schema.Finite }),
  kind("PullStarted", { trigger: Trigger }),
  kind("PullCompleted", {
    ops: Schema.Finite,
    collections: Schema.Array(Schema.String),
    rows: Schema.Array(RowRef),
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
    error: Schema.Struct({ _tag: Schema.String, message: Schema.String }),
  }),
  kind("ProblemReported", {
    problem: Schema.Struct({ _tag: Schema.String, message: Schema.String }),
  }),
  kind("ReadRegistered", { key: Schema.String, collection: Schema.String }),
  kind("ReadHeld", {
    key: Schema.String,
    collection: Schema.String,
    idleTimeToLive: Schema.Finite,
  }),
  kind("ReadReleased", { key: Schema.String, collection: Schema.String }),
] as const;

/**
 * One entry of the log, as a Schema. Entries name ids, subsets and
 * collections, never row values or mutation args, so a recorded log carries
 * nothing an app's Schemas would redact.
 */
export const Entry: Schema.Codec<EntryType, EntryEncoded> = Schema.Union(kinds);

type EntryType = (typeof kinds)[number]["Type"];
type EntryEncoded = (typeof kinds)[number]["Encoded"];

/** One entry of the log: see {@link Entry}. */
export type Entry = EntryType;

/** Distributes `Omit` over a union. */
type OmitEach<A, K extends PropertyKey> = A extends unknown ? Omit<A, K> : never;

/** An entry as a recorder builds it: the log numbers it and stamps its time and cause. */
export type Input = OmitEach<Entry, "seq" | "at" | "cause">;

/** The version of {@link Frame}; a reader refuses another. */
export const WIRE_VERSION = 1;

/** One entry on the wire to a devtools process, with the wire's version. */
export const Frame = Schema.Struct({ version: Schema.Literal(WIRE_VERSION), entry: Entry });

/** The type {@link Frame} decodes to. */
export type Frame = typeof Frame.Type;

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
      Arr.forEach(sinks, (sink) => Result.try(() => sink.record(numbered)));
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
          const after = Option.match(Arr.last(before), {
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
