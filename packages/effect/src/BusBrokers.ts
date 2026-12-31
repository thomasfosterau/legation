/**
 * BusBrokers
 *
 * Concrete {@link BusBroker} implementations for the distributed
 * invalidation bus (ADR-0009). A broker is one string pub/sub channel;
 * `InvalidationBus.makeSerialized` runs the whole bus over it. These add no
 * dependency footprint (Redis and the WebSocket `Socket` ship inside `effect`), so they live in core per ADR-0006.
 *
 * - `makeRedisBroker`: over Redis **Streams** (`XADD` / `XREAD BLOCK`) using
 *   `effect/persistence` Redis. Streams give durable, replayable
 *   fan-out; point every instance's subscriber at the same stream key.
 * - `makeWebSocketBroker`: over an Effect `Socket` to a relay that broadcasts
 *   every frame to all peers — the shape of a Cloudflare Durable Object
 *   relay (each Worker isolate holds a socket to the DO; the DO rebroadcasts).
 *   It re-dials a dropped relay and fails with a typed error when it gives up.
 */

import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Redis } from "effect/persistence";
import * as Socket from "effect/socket/Socket";
import * as Background from "./internal/Background.js";
import * as DroppingHub from "./internal/DroppingHub.js";
import * as Subscribe from "./internal/Subscribe.js";
import type { BusBroker, BusCapacityOptions } from "./InvalidationBus.js";
import * as Telemetry from "./Telemetry.js";

// ─── Redis Streams broker ────────────────────────────────────────────────────

/** Options for {@link makeRedisBroker}. */
export interface RedisBrokerOptions {
  /** Stream key all instances share. Defaults to `"legation:hints"`. */
  readonly stream?: string;
  /**
   * XREAD BLOCK timeout before re-issuing. Defaults to 5 seconds. A reader XREAD with no reply
   * within this plus a fixed 2-second margin is a failed step. `0` disables that hang detection:
   * the reader parks until an entry arrives, so a dead connection parks it silently, as before.
   */
  readonly block?: Duration.Input;
  /**
   * Where a new subscriber starts reading. `"$"` (default) delivers only
   * messages published after it connects — pub/sub semantics; `"0"` replays
   * what the stream still holds, at most about {@link RedisBrokerOptions.maxLen} entries.
   */
  readonly from?: "$" | "0";
  /**
   * Approximate cap on the stream's length, passed on every publish as
   * `XADD <stream> MAXLEN ~ <maxLen>`, so Redis trims old hints as it goes. A positive
   * integer; defaults to {@link DEFAULT_MAX_LEN}. The bus is best-effort (ADR-0011), so
   * a subscriber never needs entries older than its own start.
   */
  readonly maxLen?: number;
  /**
   * Bound on one XADD. A publish that exceeds it is logged and dropped: the bus publishes inside
   * the sync server's uninterruptible commit-and-publish region, so a hung Redis must not hold
   * that region open. Defaults to 5 seconds.
   */
  readonly timeout?: Duration.Input;
}

/** The default {@link RedisBrokerOptions.maxLen}: the stream keeps about this many hints. */
export const DEFAULT_MAX_LEN = 10_000;

/** The most entries one XREAD returns, so a backlog arrives in parts. */
const READ_COUNT = "100";

/**
 * How many payloads a subscription holds for a consumer that has fallen behind.
 * Past it they are dropped and counted: a lost hint only delays the next pull.
 */
const READER_BUFFER = 1024;

/** One stream entry: `[id, [field0, value0, ...]]`. */
type StreamEntry = readonly [string, ReadonlyArray<string>];
/** One stream's slice in an XREAD reply: `[streamKey, entries]`. */
type StreamReply = readonly [string, ReadonlyArray<StreamEntry>];
/** A full XREAD reply, or null on BLOCK timeout. */
type XReadReply = ReadonlyArray<StreamReply> | null;
/** An XREVRANGE reply: the entries in range, newest first. */
type XRevRangeReply = ReadonlyArray<StreamEntry>;

const PAYLOAD_FIELD = "p";

/** Pull the payload value out of an entry's flattened field/value pairs. */
const payloadOf = (fields: ReadonlyArray<string>): Option.Option<string> => {
  const at = Array.findFirstIndex(
    fields,
    (field, index) => index % 2 === 0 && index + 1 < fields.length && field === PAYLOAD_FIELD
  );
  return Option.flatMap(at, (index) => Array.get(fields, index + 1));
};

/**
 * The ID an XREAD continues from after the given XREVRANGE reply: the newest
 * entry's ID, or `0-0` for an empty stream (so the next XREAD delivers every entry).
 */
const cursorAfter = (reply: XRevRangeReply): string => {
  const [newest] = reply;
  return newest === undefined ? "0-0" : newest[0];
};

/**
 * How long `subscribe` waits for its one start-position lookup. Past it, the
 * subscription is returned anyway and the reader resolves the position itself.
 */
const START_LOOKUP_BOUND = Duration.millis(500);

/** The reader's start-position lookup did not answer within {@link START_LOOKUP_BOUND}. */
class StartLookupTimeout extends Schema.TaggedError<
  StartLookupTimeout,
  { readonly brand: unique symbol }
>()("StartLookupTimeout", {}) {}

/**
 * The margin added to the XREAD BLOCK time to bound one reader XREAD. Redis ends a healthy idle
 * block at BLOCK, so a reply still missing at BLOCK plus this margin is a dead read (a half-open
 * connection, say), not a quiet stream.
 */
const XREAD_MARGIN_MS = 2_000;

/** A reader XREAD got no reply within its bound (see {@link XREAD_MARGIN_MS}). */
class XReadTimeout extends Schema.TaggedError<XReadTimeout, { readonly brand: unique symbol }>()(
  "XReadTimeout",
  {}
) {}

/** The reader's first back-off after a failed step; it doubles on each consecutive failure. */
const RETRY_BASE = Duration.millis(200);

/** The cap on the reader's back-off. */
const RETRY_CAP = Duration.seconds(5);

/**
 * Exponential back-off from {@link RETRY_BASE}, capped at {@link RETRY_CAP}, forever. The first
 * failure of an outage logs `first` at warning and each further one logs `again` at debug.
 */
const loggedBackOff = <I>(first: string, again: string): Schedule.Schedule<Duration.Duration, I> =>
  Schedule.exponential(RETRY_BASE).pipe(
    Schedule.setInputType<I>(),
    Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, RETRY_CAP))),
    Schedule.tap(({ attempt, duration, input }) =>
      attempt === 1
        ? Effect.logWarning(first, input)
        : Effect.logDebug(`${again}; retrying in ${Duration.toMillis(duration)} millis`, input)
    )
  );

/**
 * The reader's retry policy for one step ({@link loggedBackOff}). A step builds a fresh schedule
 * each run, so the next outage starts over.
 */
const readerRetry = loggedBackOff<unknown>(
  "Redis broker: reader step failed; retrying with back-off",
  "Redis broker: reader step failed again"
);

/**
 * Logs the reader's recovery at info, on the first Redis reply after one or more failed steps.
 * Inside `Effect.retry`, `Schedule.CurrentMetadata.attempt` is the number of failures so far.
 */
const answered = Effect.flatMap(Schedule.CurrentMetadata, ({ attempt }) =>
  attempt === 0
    ? Effect.void
    : Effect.logInfo(`Redis broker: reader recovered after ${attempt} failed step(s)`)
);

/**
 * A BusBroker over Redis Streams. Captures the `Redis` service; each
 * `subscribe` forks a scoped reader looping `XREAD BLOCK`.
 *
 * `subscribe` makes one attempt at the start position (`XREVRANGE`, or `0-0`
 * for an empty stream), waiting at most 500 ms, and returns either way. If the
 * attempt answers in time, a hint published once `subscribe` returns is never
 * missed. If it fails or times out, the forked reader resolves the start
 * position on its first step and retries with back-off (200 ms, doubling,
 * capped at 5 s) until Redis answers. While Redis is unreachable, a publish that
 * races the start can be missed: it lands after `subscribe` returns but before
 * the reader resolves its start position. Delivery is best-effort (ADR-0009).
 * Each reader XREAD is bounded at its `block` time plus the margin described on
 * `block`. A call with no reply by then is a failed step: it is logged, backed off
 * and retried from the last ID seen, as a failed start lookup is, so no entry is
 * skipped. A reply of null (a normal BLOCK timeout) is a success.
 *
 * The `Redis` service's `send` must meet two properties that this bound relies on.
 * It must be interruptible: the bound interrupts a read that never replies. And
 * after an aborted `send`, it must keep replies in order on its connection, so a
 * late reply to an abandoned XREAD is never read as the answer to the next command.
 *
 * Known limit: after a `DEL` and recreate of the stream, or a Redis clock
 * stepping backwards, new IDs can fall at or below the sticky cursor and be
 * skipped until the subscriber resubscribes.
 */
export const makeRedisBroker: (
  options?: RedisBrokerOptions
) => Effect.Effect<BusBroker, never, Redis.Redis> = Effect.fn(
  "legation/BusBrokers.makeRedisBroker"
)(function* (options) {
  const redis = yield* Redis.Redis;
  const stream = options?.stream ?? "legation:hints";
  const blockMillis = Math.trunc(Duration.toMillis(options?.block ?? "5 seconds"));
  const blockMs = String(blockMillis);
  const from = options?.from ?? "$";
  const timeout = options?.timeout ?? "5 seconds";
  const maxLen = String(options?.maxLen ?? DEFAULT_MAX_LEN);

  // Bounds one reader XREAD (see XREAD_MARGIN_MS). BLOCK 0 parks until an entry
  // arrives, so no bound can tell a dead read from a quiet stream and none applies.
  const boundRead = <A>(
    read: Effect.Effect<A, Redis.RedisError>
  ): Effect.Effect<A, Redis.RedisError | XReadTimeout> =>
    blockMillis > 0
      ? read.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(blockMillis + XREAD_MARGIN_MS),
            orElse: () => Effect.fail(new XReadTimeout()),
          })
        )
      : read;

  // The start position of a subscription, read before the first XREAD. XREAD's
  // "$" re-resolves on each call, so a BLOCK timeout followed by a publish would
  // move the cursor past that entry and the subscriber would never read it; the
  // ID read here does not move. A failure is raised to the caller: `subscribe`
  // treats it as "not yet", and the reader asks again. The reader bounds this
  // lookup itself (START_LOOKUP_BOUND), so a hung Redis is a failed step too.
  const lastId = redis
    .send<XRevRangeReply>("XREVRANGE", stream, "+", "-", "COUNT", "1")
    .pipe(Effect.map(cursorAfter));

  return {
    // Best-effort: a failed or timed-out publish only delays the next pull
    // (ADR-0009), and BusBroker.publish has no error channel.
    publish: (payload) =>
      redis.send("XADD", stream, "MAXLEN", "~", maxLen, "*", PAYLOAD_FIELD, payload).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => Effect.logWarning("Redis broker: XADD timed out; publish dropped"),
        }),
        Effect.ignore
      ),
    subscribe: Effect.gen(function* () {
      // The ID the next XREAD continues from. `from: "0"` needs no lookup. Any
      // other start gets one bounded attempt here, so a publish made right after
      // `subscribe` returns is not missed while Redis answers in time. If the
      // attempt fails or times out, the reader's first step resolves it.
      let cursor: Option.Option<string> = from === "0" ? Option.some("0") : Option.none();
      if (Option.isNone(cursor)) {
        cursor = yield* lastId.pipe(
          Effect.timeoutOption(START_LOOKUP_BOUND),
          Effect.orElseSucceed(() => Option.none<string>())
        );
      }
      // A transient Redis error, a read with no reply (XReadTimeout), or an
      // unresolved start position must not kill the subscription: each step is
      // retried on `readerRetry` from the last ID seen, so no entry is skipped.
      // The start lookup is its own step, so its reply ends an outage too.
      const resolveStart = lastId.pipe(
        Effect.timeoutOrElse({
          duration: START_LOOKUP_BOUND,
          orElse: () => Effect.fail(new StartLookupTimeout()),
        }),
        Effect.tap(() => answered),
        Effect.retry(readerRetry)
      );
      const readFrom = (queue: Queue.Enqueue<string>, position: string) =>
        Effect.gen(function* () {
          const reply = yield* boundRead(
            redis.send<XReadReply>(
              "XREAD",
              "COUNT",
              READ_COUNT,
              "BLOCK",
              blockMs,
              "STREAMS",
              stream,
              position
            )
          ).pipe(Effect.tap(() => answered));
          if (reply === null) return;
          yield* Effect.forEach(
            reply,
            ([, entries]) =>
              Effect.forEach(
                entries,
                ([id, fields]) =>
                  Effect.gen(function* () {
                    cursor = Option.some(id);
                    const payload = payloadOf(fields);
                    if (Option.isNone(payload)) return;
                    if (!(yield* Queue.offer(queue, payload.value))) {
                      yield* Metric.update(Telemetry.hintsDroppedTotal, 1);
                    }
                  }),
                { concurrency: 1, discard: true }
              ),
            { concurrency: 1, discard: true }
          );
        }).pipe(Effect.retry(readerRetry));
      const readOnce = (queue: Queue.Enqueue<string>) =>
        Effect.gen(function* () {
          const position = Option.isSome(cursor) ? cursor.value : yield* resolveStart;
          cursor = Option.some(position);
          yield* readFrom(queue, position);
        });
      // The reader starts here, not when the stream is first run, so it reads
      // from the cursor fixed above whenever the consumer starts.
      // `orDie`: every step retries on the unbounded `readerRetry`, so no failure reaches here.
      return yield* Subscribe.subscribeNow(
        Stream.callback<string>((queue) => Effect.orDie(Effect.forever(readOnce(queue))), {
          bufferSize: READER_BUFFER,
          strategy: "dropping",
        })
      );
    }),
  };
});

// ─── WebSocket / Durable Object broker ───────────────────────────────────────

/** The WebSocket relay broker could not carry a hint: a publish was not sent, or the relay is gone. */
export class WebSocketBrokerError extends Schema.TaggedError<
  WebSocketBrokerError,
  { readonly brand: unique symbol }
>()("WebSocketBrokerError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Options for {@link makeWebSocketBroker}. */
export interface WebSocketBrokerOptions extends BusCapacityOptions {
  /**
   * When to re-dial the relay after a connection fails to open or drops. A drop counts as the first
   * failure of an outage, and each outage starts the schedule over. Defaults to exponential back-off
   * from 200 ms, capped at 5 s, forever. When the schedule ends, the broker gives up: every
   * subscription fails with a {@link WebSocketBrokerError}, and so does every later publish.
   */
  readonly retry?: Schedule.Schedule<unknown, Socket.SocketError>;
  /**
   * How long a publish waits for the relay connection to be open and the frame to be sent before it
   * fails with a {@link WebSocketBrokerError}. Defaults to 5 seconds.
   */
  readonly timeout?: Duration.Input;
}

/** The default {@link WebSocketBrokerOptions.retry} ({@link loggedBackOff}). */
const relayRetry = loggedBackOff<Socket.SocketError>(
  "WebSocket broker: relay connection lost; re-dialling with back-off",
  "WebSocket broker: re-dial failed"
);

/** How long the WebSocket broker's `subscribe` waits for the relay connection to open. */
const RELAY_OPEN_BOUND = Duration.millis(500);

/**
 * A BusBroker over a relay whose far end rebroadcasts every frame to all connected peers: the
 * Durable Object relay pattern (ADR-0011), where each Worker isolate holds a socket to the DO.
 *
 * The broker owns the reader of the `Socket` in context (build it with `Socket.makeWebSocket`,
 * which dials on each reader acquisition and takes the runtime's `WebSocketConstructor` from
 * context). It holds one connection for the life of its scope and fans the string frames it
 * receives out to every subscription; binary frames are ignored. A connection that fails to open
 * or drops is re-dialled on {@link WebSocketBrokerOptions.retry}; when that schedule ends, every
 * subscription fails with a {@link WebSocketBrokerError}. Frames the relay sends while the
 * connection is down are lost: delivery is best-effort (ADR-0009) and the next pull repairs it.
 *
 * `subscribe` waits at most 500 ms for the connection to open and returns either way. `publish`
 * sends through the socket's writer once the connection is open, and fails with a
 * {@link WebSocketBrokerError} when it is not sent within {@link WebSocketBrokerOptions.timeout},
 * when the send throws, or once the broker has given up.
 */
export const makeWebSocketBroker: (
  options?: WebSocketBrokerOptions
) => Effect.Effect<BusBroker<WebSocketBrokerError>, never, Socket.Socket | Scope.Scope> = Effect.fn(
  "legation/BusBrokers.makeWebSocketBroker"
)(function* (options) {
  const socket = yield* Socket.Socket;
  const retry = options?.retry ?? relayRetry;
  const timeout = options?.timeout ?? "5 seconds";
  // Bounded: a consumer slower than the relay drops hints instead of growing without limit.
  const hub = yield* DroppingHub.make<string>(options?.capacity);
  // Open while a connection is up; publishes wait on it.
  const connected = yield* Latch.make(false);
  // Fails once the retry schedule ends; subscriptions and publishes see it.
  const gaveUp = yield* Deferred.make<never, WebSocketBrokerError>();
  const writer = yield* socket.writer;

  // One dial, in a child scope of the connection's, closed at once if the dial fails so a long
  // outage does not pile up the finalizers of dead sockets.
  const dial = Effect.fnUntraced(function* (parent: Scope.Scope) {
    const attempt = yield* Scope.fork(parent);
    return yield* Scope.provide(socket.reader, attempt).pipe(
      Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause)))
    );
  });
  // Dial until a connection opens, on a fresh run of the schedule. A drop that ended the last
  // connection is the outage's first failure, so the first re-dial waits the first delay.
  const redial = (parent: Scope.Scope, dropped: Option.Option<Socket.SocketError>) => {
    let pending = dropped;
    return Effect.suspend(() => {
      if (Option.isNone(pending)) return dial(parent);
      const error = pending.value;
      pending = Option.none();
      return Effect.fail(error);
    }).pipe(Effect.retry(retry));
  };
  // Publish each string frame of every batch until the connection fails; returns that failure.
  const readUntilDropped = (reader: Socket.Reader) =>
    reader.pull.pipe(
      Effect.flatMap((frames) =>
        Effect.forEach(Array.filter(frames, Predicate.isString), hub.publish, {
          concurrency: 1,
          discard: true,
        })
      ),
      Effect.forever,
      Effect.flip
    );
  // One connection: (re-)dial, read until it drops, and return the drop.
  const connection = (dropped: Option.Option<Socket.SocketError>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* redial(yield* Effect.scope, dropped);
        if (Option.isSome(dropped)) yield* Effect.logInfo("WebSocket broker: relay reconnected");
        yield* connected.open;
        return yield* readUntilDropped(reader).pipe(Effect.ensuring(connected.close));
      })
    );
  // Connection after connection, each told how the last one dropped, until a re-dial gives up.
  const connectionsFrom = (
    dropped: Option.Option<Socket.SocketError>
  ): Effect.Effect<never, Socket.SocketError> =>
    Effect.flatMap(connection(dropped), (drop) => connectionsFrom(Option.some(drop)));
  const run = connectionsFrom(Option.none()).pipe(
    Effect.catch((cause) =>
      Effect.logError("WebSocket broker: gave up re-dialling the relay", cause).pipe(
        Effect.andThen(
          Deferred.fail(
            gaveUp,
            new WebSocketBrokerError({ message: "The relay connection was lost", cause })
          )
        )
      )
    )
  );
  yield* Effect.forkScoped(Background.reported("WebSocket broker relay reader")(run));

  const send = (payload: string) =>
    connected.await.pipe(
      Effect.andThen(writer.write(payload)),
      Effect.mapError(
        (cause) => new WebSocketBrokerError({ message: "The relay send failed", cause })
      ),
      Effect.raceFirst(Deferred.await(gaveUp)),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new WebSocketBrokerError({ message: "The relay connection did not open in time" })
          ),
      })
    );
  return {
    publish: send,
    subscribe: Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(hub.pubsub);
      // Wait for the connection, but not past the bound, nor once the broker has given up.
      yield* Effect.raceFirst(connected.await, Effect.ignore(Deferred.await(gaveUp))).pipe(
        Effect.timeoutOption(RELAY_OPEN_BOUND)
      );

      return Stream.fromSubscription(subscription).pipe(
        Stream.interruptWhen(Deferred.await(gaveUp))
      );
    }),
  };
});

// ─── BroadcastChannel broker ─────────────────────────────────────────────────

/** The minimal `BroadcastChannel` surface this broker uses. */
export interface BroadcastChannelLike {
  readonly postMessage: (data: string) => void;
  readonly addEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void
  ) => void;
  readonly removeEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void
  ) => void;
}

/**
 * A BusBroker over a `BroadcastChannel` — cross-context fan-out on one machine
 * (browser tabs, Node worker threads). A `BroadcastChannel` delivers to every
 * *other* channel of the same name but not the sender, so `publish` also offers
 * to this broker's own subscribers, honoring the contract's self-delivery (each
 * instance fans the hint out to its local sessions). Point every context's
 * broker at the same channel name.
 */
export const makeBroadcastChannelBroker: (
  channel: BroadcastChannelLike,
  options?: BusCapacityOptions
) => Effect.Effect<BusBroker, never, Scope.Scope> = Effect.fn(
  "legation/BusBrokers.makeBroadcastChannelBroker"
)(function* (channel, options) {
  // This broker's subscribers, fed by both the channel and its own publishes.
  const hub = yield* DroppingHub.make<string>(options?.capacity);
  const listener = (event: { readonly data: unknown }) => {
    if (Predicate.isString(event.data)) hub.publishUnsafe(event.data);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => channel.addEventListener("message", listener)),
    () => Effect.sync(() => channel.removeEventListener("message", listener))
  );

  return {
    // This context's own subscribers, then the others'.
    publish: (payload) =>
      Effect.andThen(
        hub.publish(payload),
        Effect.sync(() => channel.postMessage(payload))
      ),
    subscribe: Effect.map(PubSub.subscribe(hub.pubsub), Stream.fromSubscription),
  };
});
