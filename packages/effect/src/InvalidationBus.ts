/**
 * InvalidationBus
 *
 * The pluggable channel carrying committed-write hints from the backend to
 * sync sessions, possibly across instances (ADR-0009). Fan-out is
 * poke-then-pull over this bus: instances match hints against their
 * sessions' subscriptions and poke affected client groups. Correctness
 * never depends on the bus — a missed hint only delays the next pull.
 *
 * The in-process PubSub implementation is the default. For multi-instance
 * deployments, `makeSerialized` runs the bus over a {@link BusBroker} — a
 * single string pub/sub channel — so a Durable Object broadcast, Redis
 * pub/sub, or Postgres LISTEN/NOTIFY becomes a distributed bus by
 * implementing one tiny interface.
 */

import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { ChangeHint } from "./Backend.js";
import * as Json from "./internal/Json.js";
import { RowId } from "./Protocol.js";
import * as Telemetry from "./Telemetry.js";

/**
 * Default capacity for the bounded in-process bus and memory broker. Hints are
 * small "pull soon" batches; 1024 buffered batches is ample headroom before a
 * slow consumer sheds load, and correctness never depends on the bus.
 */
const DEFAULT_CAPACITY = 1024;

/** Bounding options shared by the in-process bus and the memory broker. */
export interface BusCapacityOptions {
  /** PubSub capacity before publishes are dropped. Defaults to 1024. */
  readonly capacity?: number;
}

/**
 * Count a dropped publish: a bounded bus PubSub returns `false` when a publish
 * overflows (dropping strategy at capacity). A dropped hint only delays the
 * next pull (ADR-0009), so we tally it and move on.
 */
const countIfDropped = (published: boolean): Effect.Effect<void> =>
  published ? Effect.void : Metric.update(Telemetry.hintsDroppedTotal, 1);

/** Subscribe to a PubSub now and stream what it receives (shared by the bus and broker). */
const subscribed = <A>(
  pubsub: PubSub.PubSub<A>
): Effect.Effect<Stream.Stream<A>, never, Scope.Scope> =>
  Effect.map(PubSub.subscribe(pubsub), Stream.fromSubscription);

/**
 * Allocate a bounded, dropping PubSub (shut down with the scope) plus a
 * `publish` that tallies overflows — the backpressure primitive shared by the
 * in-process bus and the memory broker.
 */
const droppingHub = Effect.fnUntraced(function* <A>(
  capacity?: number
): Effect.fn.Return<
  { readonly pubsub: PubSub.PubSub<A>; readonly publish: (value: A) => Effect.Effect<void> },
  never,
  Scope.Scope
> {
  const pubsub = yield* Effect.acquireRelease(
    PubSub.dropping<A>({ capacity: capacity ?? DEFAULT_CAPACITY }),
    (hub) => PubSub.shutdown(hub)
  );
  return {
    pubsub,
    publish: (value) => PubSub.publish(pubsub, value).pipe(Effect.flatMap(countIfDropped)),
  };
});

/**
 * The channel carrying committed-write hints from the backend to sync sessions; a missed hint
 * only delays the next pull.
 */
export interface InvalidationBus {
  readonly publish: (hints: ReadonlyArray<ChangeHint>) => Effect.Effect<void>;
  /**
   * Subscribe to hint batches. The subscription is established once the
   * effect completes, so a consumer can subscribe first and run the returned
   * stream later. The stream is single-use and ends when the scope closes.
   * Hints published afterwards are never missed, with one exception: the
   * Redis Streams broker may miss a publish that races `subscribe` while
   * Redis is unreachable.
   */
  readonly subscribe: Effect.Effect<Stream.Stream<ReadonlyArray<ChangeHint>>, never, Scope.Scope>;
}

/** The {@link InvalidationBus} service the sync server and hint sources use. */
export const InvalidationBus = Context.Service<InvalidationBus>(
  "@thomasfosterau/legation/InvalidationBus"
);

/**
 * In-process bus over a bounded, dropping PubSub.
 *
 * Delivery guarantee: the hub is bounded (`dropping` at `capacity`) so a bus
 * consumer that falls behind cannot make the publisher grow the queue without
 * limit. On overflow the newest hint batch is dropped and
 * `legation_hints_dropped_total` is incremented. Dropping a hint only delays
 * convergence — the next pull recovers the missed change (ADR-0009), so
 * correctness never depends on the bus. Capacity is configurable; the default
 * is generous ({@link DEFAULT_CAPACITY}).
 */
export const makeInProcessWith: (
  options?: BusCapacityOptions
) => Effect.Effect<InvalidationBus, never, Scope.Scope> = Effect.fn(
  "legation/InvalidationBus.makeInProcessWith"
)(function* (options) {
  const hub = yield* droppingHub<ReadonlyArray<ChangeHint>>(options?.capacity);
  return InvalidationBus.of({
    publish: (hints) => (Arr.isReadonlyArrayEmpty(hints) ? Effect.void : hub.publish(hints)),
    subscribe: subscribed(hub.pubsub),
  });
});

/** In-process bus with the default capacity. */
export const makeInProcess: Effect.Effect<InvalidationBus, never, Scope.Scope> =
  makeInProcessWith();

/** A layer providing the in-process bus with the default capacity ({@link makeInProcess}). */
export const layerInProcess: Layer.Layer<InvalidationBus> =
  Layer.effect(InvalidationBus)(makeInProcess);

/** In-process bus layer with a configurable capacity. */
export const layerInProcessWith = (options?: BusCapacityOptions): Layer.Layer<InvalidationBus> =>
  Layer.effect(InvalidationBus)(makeInProcessWith(options));

// ─── Distributed adapters ────────────────────────────────────────────────────

/**
 * A string pub/sub channel — the one primitive a distributed bus needs.
 * Every subscriber on the channel (across instances) sees every published
 * payload; the publisher's own subscriptions see it too, which is correct:
 * each instance fans the hint out to *its* local sessions.
 *
 * Concrete brokers (runtime packages or app code) implement this over a
 * Cloudflare Durable Object broadcast, Redis pub/sub, Postgres
 * LISTEN/NOTIFY, NATS, etc. — that is the entire distributed surface.
 */
export interface BusBroker<E = never> {
  /**
   * Publish one payload. A broker that can tell a lost publish apart fails with `E`;
   * {@link makeSerialized} logs and drops it, since a lost hint only delays the next pull.
   */
  readonly publish: (payload: string) => Effect.Effect<void, E>;
  /**
   * Subscribe to the channel; established when the effect completes, and the
   * single-use stream emits each payload received from then on, in order,
   * ending when the scope closes. A listener-backed broker builds it with
   * `Stream.fromEventListener` and `MirrorChannel.subscribeNow`. While the
   * transport is unreachable, a publish that races this call may be missed (the
   * Redis Streams broker may miss one while Redis is unreachable). The stream
   * fails with `E` when the broker gives up on its transport (the WebSocket
   * relay broker, once its re-dial schedule ends).
   */
  readonly subscribe: Effect.Effect<Stream.Stream<string, E>, never, Scope.Scope>;
}

/**
 * Wire form of a change-hint batch: a JSON array of `{ collection, ids }`,
 * plus an optional `values` carrying the current row values of the PUTs (for
 * predicate-level fan-out matching). The field is optional for wire
 * compatibility: an old hint with no `values` decodes and behaves exactly as
 * before (a collection-level match).
 */
const HintsFromJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      collection: Schema.String,
      ids: Schema.Array(RowId),
      values: Schema.optional(Schema.Array(Schema.Struct({ id: RowId, value: Schema.Unknown }))),
    })
  )
);

/**
 * Decode a channel payload to a hint batch. Correctness never depends on the
 * bus (ADR-0009), so malformed traffic fails the decode and the consumer
 * skips it (the next pull repairs any missed poke) rather than propagating.
 */
const decodeHints = Schema.decodeUnknownEffect(HintsFromJson);

/** Options for {@link makeSerialized}. */
export interface SerializedBusOptions {
  /**
   * Bound on the broker's `publish`. A publish that exceeds it is logged and dropped, since a
   * lost poke only delays the next pull (ADR-0009). `publish` runs inside the sync server's
   * uninterruptible commit-and-publish region, so this bound is what keeps a hung broker from
   * holding that region open. Default 5 seconds.
   */
  readonly timeout?: Duration.Input | undefined;
  /**
   * The most characters one published batch takes on the channel. A longer one is
   * sent without its row values, and past that without its ids, so subscribers
   * match it by collection and poke more groups than they need to: a client's
   * write chooses how large its rows are. Default 65,536.
   */
  readonly maxPayload?: number;
}

const DEFAULT_MAX_PAYLOAD = 65_536;

/** A batch as the channel carries it, with less beside each hint where it would be too long. */
const payloadWithin = (hints: ReadonlyArray<ChangeHint>, max: number): string => {
  const whole = Json.stringify(hints);
  if (whole.length <= max) return whole;
  const idsOnly = Json.stringify(hints.map(({ collection, ids }) => ({ collection, ids })));
  if (idsOnly.length <= max) return idsOnly;
  return Json.stringify(
    Arr.dedupe(hints.map((hint) => hint.collection)).map((collection) => ({ collection, ids: [] }))
  );
};

/**
 * An InvalidationBus over a {@link BusBroker}: hints are JSON-serialized
 * onto the channel and decoded back on the other side. Correctness still
 * never depends on the bus (ADR-0009), so malformed payloads are skipped
 * rather than failed — the next pull repairs any missed poke, and a publish
 * that the broker fails or does not finish within its `timeout` is logged and
 * dropped. A broker subscription that fails is logged at `Error` and ends the
 * bus's stream: sessions are no longer poked, and fall back to pulling.
 */
export const makeSerialized = <E>(
  broker: BusBroker<E>,
  options?: SerializedBusOptions
): InvalidationBus => {
  const timeout = options?.timeout ?? "5 seconds";
  const maxPayload = options?.maxPayload ?? DEFAULT_MAX_PAYLOAD;
  return InvalidationBus.of({
    publish: (hints) =>
      Arr.isReadonlyArrayEmpty(hints)
        ? Effect.void
        : broker.publish(payloadWithin(hints, maxPayload)).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "InvalidationBus: broker publish failed; dropped (the next pull recovers it)",
                error
              )
            ),
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.logWarning(
                  "InvalidationBus: broker publish timed out; dropped (the next pull recovers it)"
                ),
            })
          ),
    subscribe: Effect.map(broker.subscribe, (payloads) =>
      payloads.pipe(
        Stream.filterMapEffect((payload: string) => Effect.result(decodeHints(payload))),
        // The bus's subscribers have no error channel: a broker that gave up ends the stream,
        // reported at Error, and sessions fall back to pulling.
        Stream.catch((error) =>
          Stream.fromEffect(
            Effect.logError("InvalidationBus: broker subscription failed; no more hints", error)
          ).pipe(Stream.drain)
        )
      )
    ),
  });
};

/** Layer for a serialized bus over an in-context broker ({@link makeSerialized}). */
export const layerSerialized = <E>(
  broker: BusBroker<E>,
  options?: SerializedBusOptions
): Layer.Layer<InvalidationBus> => Layer.succeed(InvalidationBus)(makeSerialized(broker, options));

/**
 * An in-memory broker over a shared, bounded PubSub: every bus built on the
 * same broker exchanges hints, modelling several instances on one process. The
 * reference broker for tests and the executable shape a real broker mimics.
 *
 * Delivery guarantee: bounded with a `dropping` strategy, matching the
 * in-process bus — a lagging subscriber cannot make a publisher grow the queue
 * without limit. An overflowing publish is dropped and counted in
 * `legation_hints_dropped_total`; the next pull repairs any missed hint
 * (ADR-0009). Capacity is configurable, defaulting to {@link DEFAULT_CAPACITY}.
 */
export const makeMemoryBrokerWith: (
  options?: BusCapacityOptions
) => Effect.Effect<BusBroker, never, Scope.Scope> = Effect.fn(
  "legation/InvalidationBus.makeMemoryBrokerWith"
)(function* (options) {
  const hub = yield* droppingHub<string>(options?.capacity);
  return { publish: hub.publish, subscribe: subscribed(hub.pubsub) };
});

/** In-memory broker with the default capacity. */
export const makeMemoryBroker: Effect.Effect<BusBroker, never, Scope.Scope> =
  makeMemoryBrokerWith();
