/**
 * FanoutBroker
 *
 * ADR-0023's shard seam: topic pub/sub with **leased** registrations.
 * Rooms register the topic set their windows compile to and renew on a
 * heartbeat; shards drop expired entries, so crashed rooms age out with no
 * distributed cleanup. `publish` routes a write's derived topics to every
 * room whose live lease intersects them — the fan-out layer never
 * evaluates a predicate.
 *
 * The in-process implementation is the single-process reference (and the
 * semantics a Durable Object or Redis shard must match). A poke here is a
 * batch of matched topics, with the publish's change hints on those topics'
 * collections when the publisher carried them; a dropped poke only delays the next interval
 * pull, never prevents convergence, and counts towards
 * `legation_fanout_pokes_dropped_total`.
 */

import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { ChangeHint } from "./Backend.js";
import { RowId } from "./Protocol.js";
import { collectionOf, type Topic } from "./FanoutTopics.js";
import * as Telemetry from "./Telemetry.js";

/**
 * Topic pub/sub with leased registrations: rooms lease the topics their windows compile to, and
 * `publish` pokes every room whose live lease intersects a write's topics.
 */
export interface FanoutBroker {
  /**
   * Lease (or replace) a room's topic registrations. The lease expires
   * after `ttl` unless re-registered — registration is idempotent, so the
   * heartbeat IS re-registration.
   */
  readonly register: (
    roomId: string,
    topics: ReadonlySet<Topic>,
    ttl: Duration.Input
  ) => Effect.Effect<void>;
  /**
   * Route derived topics to every room whose live lease intersects them. With `hints`, each
   * room's poke carries those on the matched topics' collections ({@link hintsFor}).
   */
  readonly publish: (
    topics: Iterable<Topic>,
    hints?: ReadonlyArray<ChangeHint>
  ) => Effect.Effect<void>;
  /**
   * A room's poke feed: each batch of matched topics, in order. Established once the effect
   * completes; the stream is single-use and ends when the scope closes.
   */
  readonly pokes: (roomId: string) => Effect.Effect<Stream.Stream<Poke>, never, Scope.Scope>;
}

/** One poke as a room receives it. */
export interface Poke {
  /** The topics of a publish that matched the room's lease. */
  readonly topics: ReadonlyArray<Topic>;
  /**
   * Every change hint of that publish on the matched topics' collections, when the publisher
   * carried them; absent, the room knows only that those collections changed.
   */
  readonly hints?: ReadonlyArray<ChangeHint>;
}

/**
 * A poke's carried hints as they cross a process boundary (a Durable Object RPC, a queue): ids
 * and values, never old values. A receiver checks them with {@link decodeHints}.
 */
export const Hints = Schema.Array(
  Schema.Struct({
    collection: Schema.String,
    ids: Schema.Array(RowId),
    values: Schema.optional(Schema.Array(Schema.Struct({ id: RowId, value: Schema.Unknown }))),
  })
);

/** A poke's carried hints, decoded ({@link Hints}). */
export type Hints = typeof Hints.Type;

const decodeHintsOption = Schema.decodeUnknownOption(Hints);

/**
 * Check hints received from another process, whose types its RPC cannot vouch for: `None` for
 * malformed ones. Correctness never depends on the bus (ADR-0009), so a receiver then falls back
 * to the collection-level match.
 */
export const decodeHints = (
  received: ReadonlyArray<ChangeHint>
): Option.Option<ReadonlyArray<ChangeHint>> => decodeHintsOption(received);

/** The default bound on the ids and values one publish carries ({@link carried}). */
export const MAX_CARRIED_ENTRIES = 256;

/**
 * The hints a publish carries: each without its old values (topic derivation has used them), or
 * none when they hold more than `maxEntries` ids and values together, so a bulk write's pokes stay
 * small and its rooms fall back to the collection-level match.
 */
export const carried = (
  hints: ReadonlyArray<ChangeHint>,
  maxEntries: number = MAX_CARRIED_ENTRIES
): Option.Option<ReadonlyArray<ChangeHint>> => {
  const entries = Array.reduce(
    hints,
    0,
    (total, hint) => total + hint.ids.length + (hint.values?.length ?? 0)
  );
  return entries > maxEntries
    ? Option.none()
    : Option.some(
        hints.map(({ collection, ids, values }) =>
          values === undefined ? { collection, ids } : { collection, ids, values }
        )
      );
};

/**
 * The hints a poke on `topics` carries: every one on a matched topic's collection, so a room
 * matches them as it would its own write's.
 */
export const hintsFor = (
  topics: ReadonlyArray<Topic>,
  hints: ReadonlyArray<ChangeHint>
): ReadonlyArray<ChangeHint> =>
  hints.filter((hint) => topics.some((topic) => collectionOf(topic) === hint.collection));

/** The poke a room receives for `topics`, with the hints on their collections when there are any. */
export const pokeOf = (
  topics: ReadonlyArray<Topic>,
  hints: Option.Option<ReadonlyArray<ChangeHint>>
): Poke =>
  Option.match(hints, {
    onNone: () => ({ topics }),
    onSome: (all) => ({ topics, hints: hintsFor(topics, all) }),
  });

/**
 * The {@link FanoutBroker} service tag, for apps that provide a broker by layer;
 * `FanoutBus.make` takes it as an option.
 */
export const FanoutBroker = Context.Service<FanoutBroker>("@thomasfosterau/legation/FanoutBroker");

interface Lease {
  readonly topics: ReadonlySet<Topic>;
  readonly expiresAt: number;
}

const POKE_CAPACITY = 256;

/** The in-process broker: leases in a Ref, one dropping hub per room. */
export const makeInProcess: Effect.Effect<FanoutBroker, never, Scope.Scope> = Effect.gen(
  function* () {
    const leases = yield* Ref.make(HashMap.empty<string, Lease>());
    const hubs = yield* Ref.make(HashMap.empty<string, PubSub.PubSub<Poke>>());
    const scope = yield* Effect.scope;

    const hubFor = Effect.fnUntraced(function* (roomId: string) {
      const existing = HashMap.get(yield* Ref.get(hubs), roomId);
      if (Option.isSome(existing)) return existing.value;
      const hub = yield* PubSub.dropping<Poke>({ capacity: POKE_CAPACITY });
      yield* Scope.addFinalizer(scope, PubSub.shutdown(hub));
      yield* Ref.update(hubs, HashMap.set(roomId, hub));

      return hub;
    });

    return FanoutBroker.of({
      register: Effect.fnUntraced(function* (roomId, topics, ttl) {
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(
          leases,
          HashMap.set(roomId, { topics, expiresAt: now + Duration.toMillis(ttl) })
        );
      }),
      publish: Effect.fnUntraced(function* (topics, hints) {
        const wanted = Array.dedupe(topics);
        const now = yield* Clock.currentTimeMillis;
        // Lazy lease sweep: expired rooms drop out as publishes pass by.
        const live = HashMap.filter(yield* Ref.get(leases), (lease) => lease.expiresAt > now);
        yield* Ref.set(leases, live);
        const hubMap = yield* Ref.get(hubs);
        yield* Effect.forEach(
          live,
          ([roomId, lease]) =>
            Effect.gen(function* () {
              const matched = wanted.filter((topic) => lease.topics.has(topic));
              if (Array.isReadonlyArrayEmpty(matched)) return;
              const hub = HashMap.get(hubMap, roomId);
              if (Option.isNone(hub)) return;
              const published = yield* PubSub.publish(
                hub.value,
                pokeOf(matched, Option.fromUndefinedOr(hints))
              );
              if (!published) yield* Metric.update(Telemetry.fanoutPokesDroppedTotal, 1);
            }),
          { concurrency: 1, discard: true }
        );
      }),
      pokes: Effect.fnUntraced(function* (roomId) {
        const hub = yield* hubFor(roomId);

        return Stream.fromSubscription(yield* PubSub.subscribe(hub));
      }),
    });
  }
).pipe(Effect.withSpan("legation/FanoutBroker.makeInProcess"));
