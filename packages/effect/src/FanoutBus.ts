/**
 * FanoutBus
 *
 * An {@link InvalidationBus} over a {@link FanoutBroker} — the piece that
 * makes ADR-0023's topic routing a drop-in: `Server.make({ bus })` accepts
 * it unchanged, and the room deployment gets topic-precise cross-room
 * fan-out instead of a flat channel.
 *
 * Publishing derives each hint's topics (coarse always; fine per derivable
 * field of the old and new values) and hands them to the broker. The
 * subscription side surfaces the broker's topic pokes as collection-level
 * hints — within a room the group count is small (typically one user), so
 * the sync server's existing matcher finishes the job.
 *
 * Registration: the room's current windows compile to topics
 * ({@link FanoutTopics.topicForSubset}) and are leased on a heartbeat —
 * registration is idempotent, so the heartbeat IS renewal, and a crashed
 * room simply ages out shard-side. {@link makeLeased} leaves the heartbeat to
 * the host (a Durable Object alarm), which calls its `renew`.
 */

import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { ChangeHint } from "./Backend.js";
import * as FanoutBroker from "./FanoutBroker.js";
import * as FanoutTopics from "./FanoutTopics.js";
import type { InvalidationBus } from "./InvalidationBus.js";
import type * as Node from "./Node.js";
import type * as Subset from "./Subset.js";

/**
 * Options for {@link make}: this room's id at the broker, the broker, and the node graph topics
 * are derived from.
 */
export interface MakeOptions {
  /** This room's identity at the broker (typically the user id). */
  readonly roomId: string;
  readonly broker: FanoutBroker.FanoutBroker;
  /** The node graph — the derivable sets both derivation sides agree on. */
  readonly nodes: Node.NodeRegistry;
  /**
   * The room's current windows (e.g. the authorized subsets of its client
   * groups, from the sync server's introspection). Re-evaluated on every
   * heartbeat, so new subscriptions register within one beat.
   */
  readonly subsets: Effect.Effect<ReadonlyArray<Subset.Subset>>;
  /**
   * Topics leased beside the subsets' own, re-evaluated on every renewal (e.g. the set a
   * host persisted before it was evicted, until its client groups pull again).
   */
  readonly extraTopics?: Effect.Effect<ReadonlyArray<FanoutTopics.Topic>>;
  /**
   * Called after a registration whose topic set differs from the last one registered, with
   * that set, so a host can persist what it leases. Not called for a renewal of the same set.
   */
  readonly onRegistered?: (topics: ReadonlySet<FanoutTopics.Topic>) => Effect.Effect<void>;
  /**
   * Lease heartbeat. Default 10 seconds. {@link make} renews on it; with {@link makeLeased} it
   * is the interval the host promises to call `renew` at, which sets the default TTL and the
   * freshness a publish's renewal checks against.
   */
  readonly heartbeat?: Duration.Input;
  /** Lease time-to-live. Default 3× the heartbeat. */
  readonly ttl?: Duration.Input;
  /**
   * Bound on each broker call the bus makes (a publish, a lease registration). A call that
   * exceeds it is logged and dropped, since a lost poke only delays the next pull (ADR-0009).
   * `publish` awaits only the broker publish; the lease renewal beside it runs in the bus's scope. `publish`
   * runs inside the sync server's uninterruptible commit-and-publish region, so these bounds are
   * what keep a hung broker from holding that region open indefinitely. With Durable Objects one
   * broker publish is many shard calls under its single bound, so a multi-topic publish can be cut
   * short and its unsent pokes dropped. That is acceptable per ADR-0009: a lost poke only delays
   * the next pull, which `syncLoop.pullInterval` bounds when it is configured. Default 5 seconds.
   */
  readonly timeout?: Duration.Input | undefined;
  /**
   * The most topics the bus leases. A client's filters choose the fine ones, and
   * each is a call to the broker at every renewal; past this many the bus leases
   * each collection's coarse topic instead, which every write to it publishes, so
   * the host is poked more often than it needs to be and misses nothing. Default 1,000.
   */
  readonly maxTopics?: number;
  /**
   * Carry a write's change hints (ids and values, never old values) in the pokes its publish
   * sends, so a receiving room matches them against its groups' predicates as it does its own
   * writes, instead of pulling for every group on a poked collection. Values stay server-side:
   * they cross the broker, never reach a client. A publish whose hints hold more than
   * `maxEntries` ids and values together carries none, and its rooms fall back to the
   * collection-level match. Off by default.
   */
  readonly carryHints?: boolean | { readonly maxEntries?: number };
}

/**
 * An inbound poke as hints: the carried ones on each poked collection, or a collection-level
 * hint for a collection the poke carries none on.
 */
const hintsOfPoke = (poke: FanoutBroker.Poke): ReadonlyArray<ChangeHint> =>
  Array.flatMap(
    Array.dedupe(poke.topics.map(FanoutTopics.collectionOf)),
    (collection): ReadonlyArray<ChangeHint> => {
      const on = (poke.hints ?? []).filter((hint) => hint.collection === collection);
      return Array.isReadonlyArrayNonEmpty(on) ? on : [{ collection, ids: [] }];
    }
  );

/** The default {@link MakeOptions.maxTopics}. */
const DEFAULT_MAX_TOPICS = 1000;

/** A topic set's identity, whatever its order. */
const keyOf = (topics: ReadonlySet<string>): string => [...topics].toSorted().join("\u0000");

/** A bus whose lease renewal the host drives, from {@link makeLeased}. */
export interface Leased {
  readonly bus: InvalidationBus;
  /**
   * Register the room's current topics now, bounded like every broker call. A host calls it
   * once per heartbeat; registration is idempotent, so each call is a renewal.
   */
  readonly renew: Effect.Effect<void>;
}

/**
 * Build the bus without a heartbeat: it registers the room's topics once, and again beside a
 * write whose topics are new or whose lease is half a beat old, and otherwise only when the
 * host calls `renew`. For a host that must not hold a timer, such as a Durable Object that
 * hibernates and renews from an alarm.
 */
export const makeLeased: (options: MakeOptions) => Effect.Effect<Leased, never, Scope.Scope> =
  Effect.fn("legation/FanoutBus.makeLeased")(function* (options) {
    const derivable = FanoutTopics.derivableSets(options.nodes);
    const heartbeat = options.heartbeat ?? "10 seconds";
    const ttl = options.ttl ?? Duration.times(Duration.fromInputUnsafe(heartbeat), 3);
    const timeout = options.timeout ?? "5 seconds";
    // Every broker call is bounded, so a hung broker drops its call instead of
    // stalling the publish that awaits it (ADR-0009: correctness never depends on the bus).
    const bounded = (what: string, call: Effect.Effect<void>): Effect.Effect<void> =>
      call.pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.logWarning(
              `FanoutBus: ${what} timed out; dropped (the next heartbeat or pull recovers it)`
            ),
        })
      );

    const halfBeat = Duration.toMillis(Duration.fromInputUnsafe(heartbeat)) / 2;
    const extraTopics = options.extraTopics ?? Effect.succeed([]);
    const maxTopics = options.maxTopics ?? DEFAULT_MAX_TOPICS;
    const leasedTopics = Effect.map(
      Effect.all([options.subsets, extraTopics], { concurrency: 1 }),
      ([subsets, extra]) => {
        const topics = new Set([
          ...subsets.flatMap((subset) =>
            Array.fromOption(FanoutTopics.topicForSubset(subset, derivable.get(subset.collection)))
          ),
          ...extra,
        ]);
        return topics.size <= maxTopics
          ? topics
          : new Set(
              [...topics].map((topic) => FanoutTopics.coarse(FanoutTopics.collectionOf(topic)))
            );
      }
    );
    // The topic set last registered and when, so a publish renews only what
    // the heartbeat has not: a new topic, or a lease older than half a beat.
    const lastRegistered = yield* Ref.make(
      Option.none<{ readonly key: string; readonly at: number }>()
    );
    const onRegistered = options.onRegistered;
    const register = (topics: ReadonlySet<string>) =>
      bounded(
        "lease registration",
        Effect.gen(function* () {
          yield* options.broker.register(options.roomId, topics, ttl);
          const at = yield* Clock.currentTimeMillis;
          const key = keyOf(topics);
          const previous = yield* Ref.getAndSet(lastRegistered, Option.some({ key, at }));
          const changed = !Option.exists(previous, (last) => last.key === key);
          if (changed && onRegistered !== undefined) yield* onRegistered(topics);
        })
      );
    const registerNow = Effect.flatMap(leasedTopics, register);
    yield* registerNow;
    const scope = yield* Effect.scope;
    // Freshen the lease beside a write, off the publish's path: a busy room's
    // new windows register before the next beat, and its lease never lapses
    // (the TTL is three beats).
    const renew = Effect.fnUntraced(function* () {
      const topics = yield* leasedTopics;
      const now = yield* Clock.currentTimeMillis;
      const last = yield* Ref.get(lastRegistered);
      const fresh = Option.exists(
        last,
        (registered) => registered.key === keyOf(topics) && now - registered.at < halfBeat
      );
      if (!fresh) yield* Effect.forkIn(register(topics), scope);
    });

    const maxEntries =
      options.carryHints === undefined || options.carryHints === false
        ? Option.none<number>()
        : Option.some(
            options.carryHints === true
              ? FanoutBroker.MAX_CARRIED_ENTRIES
              : (options.carryHints.maxEntries ?? FanoutBroker.MAX_CARRIED_ENTRIES)
          );
    const bus: InvalidationBus = {
      publish: (hints) => {
        const topics = FanoutTopics.topicsForHints(hints, derivable);
        const send = Option.match(
          Option.flatMap(maxEntries, (max) => FanoutBroker.carried(hints, max)),
          {
            onNone: () => options.broker.publish(topics),
            onSome: (carry) => options.broker.publish(topics, carry),
          }
        );
        return bounded("publish", send).pipe(Effect.andThen(renew()));
      },
      subscribe: Effect.map(options.broker.pokes(options.roomId), Stream.map(hintsOfPoke)),
    };
    return { bus, renew: registerNow };
  });

/** Build the bus; the lease heartbeat runs until the scope closes. */
export const make: (options: MakeOptions) => Effect.Effect<InvalidationBus, never, Scope.Scope> =
  Effect.fn("legation/FanoutBus.make")(function* (options) {
    const { bus, renew } = yield* makeLeased(options);
    yield* Effect.forkScoped(
      Effect.forever(Effect.sleep(options.heartbeat ?? "10 seconds").pipe(Effect.andThen(renew)))
    );

    return bus;
  });
