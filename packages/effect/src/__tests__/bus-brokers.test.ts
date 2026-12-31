/**
 * Bus broker tests: the WebSocket (Durable Object relay) broker and the
 * Redis Streams broker each carry a ChangeHint between two serialized buses.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as MutableHashSet from "effect/MutableHashSet";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import { Redis } from "effect/persistence";
import * as TestClock from "effect/testing/TestClock";
import type { ChangeHint } from "../Backend.js";
import * as BusBrokers from "../BusBrokers.js";
import * as InvalidationBus from "../InvalidationBus.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";
import * as Json from "../internal/Json.js";
import { RowId } from "../Protocol.js";
import { takes } from "./takes.js";

const hint: ChangeHint = { collection: "todos", ids: [RowId.make("1")] };

// ─── WebSocket (Durable Object) broker ───────────────────────────────────────

type Listener = (event: Socket.WebSocketEvent) => void;

/**
 * A relay hub: every open socket receives every sent frame (incl. the sender's). While the hub is
 * up a dialled socket is open at once; while it is down it is born closed, so the dial fails.
 * `drop` closes every open socket abnormally; `failSends` makes `send` throw, as a socket that
 * closed under the writer does.
 */
const makeHub = () => {
  const sockets = MutableHashSet.empty<RelaySocket>();
  let up = true;
  let failSends = false;

  class RelaySocket implements Socket.WebSocketLike {
    readyState = up ? 1 : 3;
    private listeners: ReadonlyArray<readonly [string, Listener]> = [];
    addEventListener(type: string, listener: Listener) {
      this.listeners = [...this.listeners, [type, listener]];
    }
    removeEventListener(type: string, listener: Listener) {
      this.listeners = Array.filter(
        this.listeners,
        ([text, candidate]) => text !== type || candidate !== listener
      );
    }
    send(data: string | Uint8Array) {
      if (this.readyState !== 1 || failSends)
        throw new DOMException("The socket is not open", "InvalidStateError");
      Array.forEach(Array.fromIterable(sockets), (socket) => socket.emit("message", { data }));
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      MutableHashSet.remove(sockets, this);
      this.emit("close", { code });
    }
    emit(type: string, event: Socket.WebSocketEvent) {
      Array.forEach(this.listeners, ([text, listener]) => {
        if (text === type) listener(event);
      });
    }
  }

  const construct = (_url: string) => {
    const socket = new RelaySocket();
    if (socket.readyState === 1) MutableHashSet.add(sockets, socket);
    return socket;
  };
  /** Send a raw frame to every open socket, as another peer's publish would. */
  const broadcast = (data: string | Uint8Array) =>
    Array.forEach(Array.fromIterable(sockets), (socket) => socket.emit("message", { data }));
  return {
    broadcast,
    construct,
    /** How many sockets are open now. */
    open: () => MutableHashSet.size(sockets),
    drop: () => Array.forEach(Array.fromIterable(sockets), (socket) => socket.close(1006)),
    setUp: (value: boolean) => {
      up = value;
    },
    setFailSends: (value: boolean) => {
      failSends = value;
    },
  };
};

type Hub = ReturnType<typeof makeHub>;

/** A broker over its own `Socket.makeWebSocket` to the hub. */
const brokerOn = (hub: Hub, options?: BusBrokers.WebSocketBrokerOptions) =>
  BusBrokers.makeWebSocketBroker(options).pipe(
    Effect.provideServiceEffect(Socket.Socket, Socket.makeWebSocket("wss://relay.example.com/bus")),
    Effect.provideService(Socket.WebSocketConstructor, hub.construct)
  );

/** Let forked fibres run to their next suspension. */
const settle = Effect.repeat(Effect.yieldNow, { times: 20 });

describe("makeWebSocketBroker (Durable Object relay pattern)", () => {
  it.effect("carries a hint from one instance's bus to another's", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const busA = InvalidationBus.makeSerialized(yield* brokerOn(hub));
      const busB = InvalidationBus.makeSerialized(yield* brokerOn(hub));

      const subscription = yield* takes(busB.subscribe);
      yield* busA.publish([hint]);
      expect(yield* subscription.take).toEqual([hint]);
    }).pipe(Effect.scoped)
  );

  it.effect("malformed and binary frames are skipped, not delivered as hints", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const busB = InvalidationBus.makeSerialized(yield* brokerOn(hub));
      const subscription = yield* takes(busB.subscribe);

      hub.broadcast("not json at all");
      hub.broadcast(new Uint8Array([1, 2, 3]));
      hub.broadcast(Json.stringify({ not: "an array of hints" }));
      hub.broadcast(Json.stringify([hint]));
      expect(yield* subscription.take).toEqual([hint]);
    }).pipe(Effect.scoped)
  );

  it.effect("delivers frames sent after subscribe completes but before the stream runs", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const frames = yield* (yield* brokerOn(hub)).subscribe;

      hub.broadcast("first");
      hub.broadcast("second");
      expect(yield* Stream.runCollect(Stream.take(frames, 2))).toEqual(["first", "second"]);
    }).pipe(Effect.scoped)
  );

  it.effect("keeps no more frames than its capacity for a stalled subscriber", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const frames = yield* (yield* brokerOn(hub, { capacity: 2 })).subscribe;
      yield* settle;
      Array.forEach(Array.range(1, 20), (count) => hub.broadcast(`frame-${count}`));
      expect(yield* Stream.runCollect(Stream.take(frames, 2))).toEqual(["frame-1", "frame-2"]);
      // The other eighteen were dropped, not queued behind the stalled reader.
      hub.broadcast("late");
      expect(yield* Stream.runCollect(Stream.take(frames, 1))).toEqual(["late"]);
    }).pipe(Effect.scoped)
  );

  it.effect("re-dials a dropped relay with back-off and keeps delivering", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const broker = yield* brokerOn(hub);
      const subscription = yield* takes(Effect.map(broker.subscribe, Stream.orDie));
      hub.broadcast("before");
      expect(yield* subscription.take).toBe("before");

      hub.drop();
      hub.setUp(false);
      yield* settle;
      expect(hub.open()).toBe(0);
      // The drop waits the first delay (200 ms); that dial fails, and the next waits 400 ms.
      yield* TestClock.adjust(Duration.millis(200));
      yield* settle;
      expect(hub.open()).toBe(0);
      hub.setUp(true);
      yield* TestClock.adjust(Duration.millis(399));
      yield* settle;
      expect(hub.open()).toBe(0);
      yield* TestClock.adjust(Duration.millis(1));
      yield* settle;
      expect(hub.open()).toBe(1);

      hub.broadcast("after");
      expect(yield* subscription.take).toBe("after");
      yield* broker.publish("mine");
      expect(yield* subscription.take).toBe("mine");
    }).pipe(Effect.scoped)
  );

  it.effect("a later outage starts the schedule over", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const broker = yield* brokerOn(hub, {
        retry: Schedule.recurs(1).pipe(Schedule.addDelay(() => Effect.succeed("100 millis"))),
      });
      const frames = yield* broker.subscribe;
      // Two outages, each within the one retry the schedule allows.
      const outage = Effect.andThen(
        Effect.sync(() => hub.drop()),
        Effect.andThen(Effect.andThen(settle, TestClock.adjust(Duration.millis(100))), settle)
      );
      yield* outage;
      expect(hub.open()).toBe(1);
      yield* outage;
      expect(hub.open()).toBe(1);
      hub.broadcast("still here");
      expect(yield* Stream.runCollect(Stream.take(frames, 1))).toEqual(["still here"]);
    }).pipe(Effect.scoped)
  );

  it.effect("fails every subscription and publish with a typed error once the schedule ends", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const broker = yield* brokerOn(hub, {
        retry: Schedule.recurs(2).pipe(Schedule.addDelay(() => Effect.succeed("100 millis"))),
      });
      const frames = yield* broker.subscribe;
      const collected = yield* Effect.forkChild(Stream.runCollect(frames));
      hub.setUp(false);
      hub.drop();
      yield* settle;
      const step = Effect.andThen(TestClock.adjust(Duration.millis(100)), settle);
      yield* step;
      yield* step;

      expect(yield* Effect.flip(Fiber.join(collected))).toBeInstanceOf(
        BusBrokers.WebSocketBrokerError
      );
      const published = yield* Effect.flip(broker.publish("late"));
      expect(published).toBeInstanceOf(BusBrokers.WebSocketBrokerError);
      const late = yield* Effect.flip(Stream.runCollect(yield* broker.subscribe));
      expect(late).toBeInstanceOf(BusBrokers.WebSocketBrokerError);
    }).pipe(Effect.scoped)
  );

  it.effect("a publish while the relay is down fails with a typed error after its timeout", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const broker = yield* brokerOn(hub, { timeout: "1 second" });
      hub.setUp(false);
      hub.drop();
      yield* settle;
      const publish = yield* Effect.forkChild(Effect.flip(broker.publish("lost")));
      yield* settle;
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(publish);
      expect(error).toBeInstanceOf(BusBrokers.WebSocketBrokerError);
      expect(error.message).toBe("The relay connection did not open in time");
    }).pipe(Effect.scoped)
  );

  it.effect("a send that throws fails the publish with a typed error, and the bus drops it", () =>
    Effect.gen(function* () {
      const hub = makeHub();
      const broker = yield* brokerOn(hub);
      yield* settle;
      hub.setFailSends(true);
      const error = yield* Effect.flip(broker.publish("refused"));
      expect(error).toBeInstanceOf(BusBrokers.WebSocketBrokerError);
      expect(error.message).toBe("The relay send failed");
      // The serialized bus has no error channel: it logs the failure and moves on.
      yield* InvalidationBus.makeSerialized(broker).publish([hint]);
    }).pipe(Effect.scoped)
  );
});

// ─── Redis Streams broker ────────────────────────────────────────────────────

/**
 * An in-memory fake of the Redis commands the Streams broker uses. XADD
 * appends an entry; XREVRANGE returns the last entry; XREAD BLOCK resolves its
 * start ID when it is called (`$` is the stream's end at that moment, a
 * concrete ID is the entries after it) and then parks until an entry arrives
 * or the block times out. The block bound is a TestClock sleep, so it fires
 * only when a test advances virtual time.
 *
 * `events` logs the reader's steps in order, so a test can sequence against
 * them: "refused" when a command fails because `setDown(true)` is in effect,
 * "hung" when a command is held by `setHung(true)` (or an XREAD by
 * `setXreadHung(true)`), "abandoned" when a held XREAD is interrupted by the
 * reader, "parked" once an XREAD blocks (its bound is armed), "timedOut" when
 * a BLOCK returns null, "delivered" when an XREAD returns entries. A timed-out
 * reply is held until `releaseTimeoutReply` completes, which lets a test
 * publish after the BLOCK times out, before the re-issue. A BLOCK of 0 has no
 * timer: it parks until an entry arrives, as Redis does.
 */
// Entry IDs are `<seq>-0`, so the sequence number orders them.
const seqOf = (id: string) => Number(id.split("-")[0]);

// `Redis.make` requires pub/sub too; the Streams broker only ever sends
// commands, so a subscribe here is a test bug, not a code path.
const subscribe = () =>
  Effect.die(new TestFailure({ message: "the Streams broker never subscribes" }));

const makeFakeRedis = Effect.fn("makeFakeRedis")(function* () {
  const entries = yield* Ref.make<Array<{ readonly id: string; readonly payload: string }>>([]);
  const signal = yield* PubSub.unbounded<void>();
  const events = yield* Queue.unbounded<string>();
  const readerParked = yield* Deferred.make<void>();
  const releaseTimeoutReply = yield* Deferred.make<void>();
  const refusedAt = yield* Ref.make<ReadonlyArray<number>>([]);
  let seq = 0;
  let down = false;
  let hung = false;
  let xreadHung = false;
  // Every XADD's arguments, in order.
  const xaddArgs: Array<ReadonlyArray<string>> = [];

  // XADD <stream> [MAXLEN ~ <n>] * p <payload>
  const xadd = (payload: string): Effect.Effect<unknown> => {
    seq += 1;
    const id = `${seq}-0`;
    return Ref.update(entries, (es) => [...es, { id, payload }]).pipe(
      Effect.andThen(PubSub.publish(signal, undefined)),
      Effect.as(id)
    );
  };

  // XREVRANGE <stream> + - COUNT 1
  const xrevrange = (): Effect.Effect<unknown> =>
    Ref.get(entries).pipe(
      Effect.map((es) => {
        const last = es.at(-1);
        return last === undefined ? [] : [[last.id, ["p", last.payload]]];
      })
    );

  // XREAD COUNT <n> BLOCK <ms> STREAMS <stream> <lastId>
  const xread = (
    stream: string,
    blockMs: number,
    lastId: string,
    count: number
  ): Effect.Effect<unknown> =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(signal);
        // "$" resolves at call time: only entries added after this call are read.
        const after = lastId === "$" ? seq : seqOf(lastId);
        // The bound is armed before "parked" is announced, so a test that
        // advances the clock after "parked" always fires it.
        const deadline = yield* Effect.forkScoped(
          blockMs > 0 ? Effect.sleep(Duration.millis(blockMs)) : Effect.never,
          { startImmediately: true }
        );
        const loop = (): Effect.Effect<unknown> =>
          Effect.gen(function* () {
            const slice = (yield* Ref.get(entries))
              .filter((entry) => seqOf(entry.id) > after)
              .slice(0, count);
            if (Array.isReadonlyArrayNonEmpty(slice)) {
              yield* Queue.offer(events, "delivered");
              return [[stream, slice.map((entry) => [entry.id, ["p", entry.payload]])]];
            }
            yield* Deferred.succeed(readerParked, undefined);
            yield* Queue.offer(events, "parked");
            const woke = yield* Effect.race(
              PubSub.take(subscription).pipe(Effect.as(true)),
              Fiber.join(deadline).pipe(Effect.as(false))
            );
            if (woke) return yield* loop();
            yield* Queue.offer(events, "timedOut");
            yield* Deferred.await(releaseTimeoutReply);

            return null;
          });
        return yield* loop();
      })
    );

  // Refusal is decided inside `Effect.suspend`, so each run of a command sees the
  // current `down` state, not the state when the command was built. Each refusal
  // is also timestamped on the TestClock.
  // SAFETY: a fake of the generic `send`; each command it answers replies in the
  // shape real Redis gives, which is the `A` the broker asks for.
  const send = (<A>(
    command: string,
    ...args: ReadonlyArray<string>
  ): Effect.Effect<A, Redis.RedisError> =>
    Effect.suspend((): Effect.Effect<unknown, Redis.RedisError> => {
      if (hung) return Queue.offer(events, "hung").pipe(Effect.andThen(Effect.never));
      if (xreadHung && command === "XREAD") {
        return Queue.offer(events, "hung").pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Queue.offer(events, "abandoned"))
        );
      }
      if (down) {
        return Clock.currentTimeMillis.pipe(
          Effect.tap((now) => Ref.update(refusedAt, (times) => [...times, now])),
          Effect.andThen(Queue.offer(events, "refused")),
          Effect.andThen(
            Effect.fail(
              new Redis.RedisError({ cause: new TestFailure({ message: "connection refused" }) })
            )
          )
        );
      }
      if (command === "XADD") xaddArgs.push(args);
      return command === "XADD"
        ? xadd(defined(args.at(-1)))
        : command === "XREVRANGE"
          ? xrevrange()
          : command === "XREAD"
            ? xread(defined(args[5]), Number(args[3]), defined(args[6]), Number(args[1]))
            : Effect.die(new TestFailure({ message: `fake Redis: unhandled ${command}` }));
    }) as Effect.Effect<A, Redis.RedisError>) as Redis.Redis["Service"]["send"];

  // Makes every command fail (until `setDown(false)`), as if Redis were unreachable.
  const setDown = (value: boolean) => Effect.sync(() => void (down = value));

  // Makes every command hang (until `setHung(false)`), as if Redis never answered.
  const setHung = (value: boolean) => Effect.sync(() => void (hung = value));

  // Makes every XREAD hang (until `setXreadHung(false)`), as if a connection
  // accepted the read and never replied. Other commands still answer.
  const setXreadHung = (value: boolean) => Effect.sync(() => void (xreadHung = value));

  // Nor does it reserve a dedicated connection (`connect`, Effect 4.1).
  const connect = Effect.die(
    new TestFailure({ message: "the Streams broker never reserves a connection" })
  );

  return {
    redis: yield* Redis.make({ send, subscribe, connect }),
    events,
    readerParked,
    releaseTimeoutReply,
    refusedAt,
    setDown,
    setHung,
    setXreadHung,
    xaddArgs,
  };
});

describe("makeRedisBroker (Redis Streams)", () => {
  it.effect("carries a hint between two buses over a shared stream", () =>
    Effect.gen(function* () {
      const { redis, readerParked } = yield* makeFakeRedis();
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      // Subscribe first ("$" = only future). Publish only once the reader has
      // resolved its start position, so the hint is past it.
      const subscription = yield* takes(busB.subscribe);
      yield* Deferred.await(readerParked);
      yield* busA.publish([hint]);
      expect(yield* subscription.take).toEqual([hint]);
    }).pipe(Effect.scoped)
  );

  it.effect("every publish trims the stream to about maxLen entries", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      const make = (options: BusBrokers.RedisBrokerOptions) =>
        BusBrokers.makeRedisBroker(options).pipe(Effect.provideService(Redis.Redis, fake.redis));
      yield* (yield* make({ stream: "test:hints" })).publish("a");
      yield* (yield* make({ stream: "test:hints", maxLen: 50 })).publish("b");
      expect(fake.xaddArgs).toEqual([
        ["test:hints", "MAXLEN", "~", String(BusBrokers.DEFAULT_MAX_LEN), "*", "p", "a"],
        ["test:hints", "MAXLEN", "~", "50", "*", "p", "b"],
      ]);
    }).pipe(Effect.scoped)
  );

  // With Redis answering, the start position is resolved before `subscribe`
  // returns, so a publish made right after it is never missed.
  it.effect("subscribe then publish at once is delivered", () =>
    Effect.gen(function* () {
      const { redis } = yield* makeFakeRedis();
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      const subscription = yield* takes(busB.subscribe);
      yield* busA.publish([hint]);
      expect(yield* subscription.take).toEqual([hint]);
    }).pipe(Effect.scoped)
  );

  // The reader must resolve its start position once. Re-resolving "$" on every
  // XREAD makes an entry published between a BLOCK timeout and the re-issued
  // XREAD fall before the new "$", so this subscriber never reads it.
  it.effect("a publish between a BLOCK timeout and the re-issued XREAD is delivered", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      const subscription = yield* takes(busB.subscribe);
      expect(yield* Queue.take(fake.events)).toBe("parked");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("timedOut");

      // The reader holds its null reply, so this publish lands after the BLOCK
      // times out, before the re-issue.
      yield* busA.publish([hint]);
      yield* Deferred.succeed(fake.releaseTimeoutReply, undefined);

      expect(yield* Queue.take(fake.events)).toBe("delivered");
      expect(yield* subscription.take).toEqual([hint]);
    }).pipe(Effect.scoped)
  );

  // `subscribe` must not wait on Redis: its one start-position attempt is refused
  // at once, so the subscriber returns, and the reader resolves the position itself.
  // Once Redis recovers, the reader catches up and a publish reaches it.
  it.effect("subscribe returns while Redis is down, and delivers once Redis recovers", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      yield* fake.setDown(true);
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      const subscription = yield* takes(busB.subscribe);
      // Refused: subscribe's bounded attempt, then the reader's first step, which backs off on the TestClock.
      expect(yield* Queue.take(fake.events)).toBe("refused");
      expect(yield* Queue.take(fake.events)).toBe("refused");
      yield* fake.setDown(false);
      yield* TestClock.adjust("200 millis");
      // The reader has resolved its start position and parked, so the publish is past it.
      expect(yield* Queue.take(fake.events)).toBe("parked");
      yield* busA.publish([hint]);
      expect(yield* Queue.take(fake.events)).toBe("delivered");
      expect(yield* subscription.take).toEqual([hint]);
    }).pipe(Effect.scoped)
  );

  // A start-position lookup that never answers is abandoned at its bound, so
  // `subscribe` returns after 500 ms rather than waiting on Redis.
  it.effect("subscribe returns at its bound while Redis hangs", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      yield* fake.setHung(true);
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      const busB = InvalidationBus.makeSerialized(yield* make);
      const subscribing = yield* Effect.forkScoped(busB.subscribe, { startImmediately: true });
      yield* TestClock.adjust("500 millis");
      expect(Exit.isSuccess(yield* Fiber.await(subscribing))).toBe(true);
    }).pipe(Effect.scoped)
  );

  // The reader's back-off doubles from 200 ms and stops at the 5 s cap. Each
  // refusal is timestamped on the TestClock, so the gaps are exact.
  it.effect("reader back-off doubles from 200 ms to a 5 s cap", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      yield* fake.setDown(true);
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      yield* Effect.asVoid(InvalidationBus.makeSerialized(yield* make).subscribe);
      // subscribe's bounded attempt, then the reader's first step.
      expect(yield* Queue.take(fake.events)).toBe("refused");
      expect(yield* Queue.take(fake.events)).toBe("refused");
      yield* Effect.forEach(
        [200, 400, 800, 1600, 3200, 5000, 5000],
        (gap) =>
          Effect.gen(function* () {
            yield* TestClock.adjust(`${gap} millis`);
            expect(yield* Queue.take(fake.events)).toBe("refused");
          }),
        { concurrency: 1, discard: true }
      );
      const times = yield* Ref.get(fake.refusedAt);
      const origin = defined(times[0]);
      // subscribe's attempt at 0, the reader's first step at 0, then each retry after its back-off.
      expect(times.map((time) => time - origin)).toEqual([
        0, 0, 200, 600, 1400, 3000, 6200, 11200, 16200,
      ]);
    }).pipe(Effect.scoped)
  );

  // One warning for the outage, a debug line per further retry, and one info line
  // when Redis answers again.
  it.effect("warns once per outage, logs each retry at debug, and logs recovery at info", () => {
    const lines: Array<{ readonly level: string; readonly message: string }> = [];
    const collector = Logger.make((options) => {
      lines.push({ level: options.logLevel, message: String(options.message) });
    });
    return Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      yield* fake.setDown(true);
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      yield* Effect.asVoid(InvalidationBus.makeSerialized(yield* make).subscribe);
      expect(yield* Queue.take(fake.events)).toBe("refused");
      expect(yield* Queue.take(fake.events)).toBe("refused");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("refused");
      yield* TestClock.adjust("400 millis");
      expect(yield* Queue.take(fake.events)).toBe("refused");
      yield* fake.setDown(false);
      yield* TestClock.adjust("800 millis");
      expect(yield* Queue.take(fake.events)).toBe("parked");

      const of = (level: string, text: string) =>
        lines.filter((line) => line.level === level && line.message.includes(text)).length;
      expect(of("Warn", "reader step failed; retrying with back-off")).toBe(1);
      expect(of("Debug", "reader step failed again; retrying in 400 millis")).toBe(1);
      expect(of("Debug", "reader step failed again; retrying in 800 millis")).toBe(1);
      expect(of("Info", "reader recovered after 3 failed step(s)")).toBe(1);
      expect(lines.filter((line) => line.level === "Warn")).toHaveLength(1);
    }).pipe(
      Effect.scoped,
      Effect.withLogger(collector),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    );
  });

  // A second outage, after the reader has recovered, is a new outage: it warns
  // again, its back-off restarts at 200 ms, and its recovery logs once more.
  it.effect("an outage after recovery warns again and restarts its back-off at 200 ms", () => {
    const lines: Array<{ readonly level: string; readonly message: string }> = [];
    const collector = Logger.make((options) => {
      lines.push({ level: options.logLevel, message: String(options.message) });
    });
    return Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      yield* fake.setDown(true);
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      // Outage 1 (t=0): subscribe's attempt and the reader's first two steps are refused.
      const subscription = yield* takes(busB.subscribe);
      expect(yield* Queue.take(fake.events)).toBe("refused");
      expect(yield* Queue.take(fake.events)).toBe("refused");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("refused");
      yield* fake.setDown(false);
      yield* TestClock.adjust("400 millis");
      // Recovered at t=600 after two failed steps: the start lookup answers, and the XREAD parks.
      expect(yield* Queue.take(fake.events)).toBe("parked");

      // Outage 2 (t=600): the parked BLOCK times out at t=800, and its re-issue is refused.
      yield* fake.setDown(true);
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("timedOut");
      yield* Deferred.succeed(fake.releaseTimeoutReply, undefined);
      expect(yield* Queue.take(fake.events)).toBe("refused"); // t=800: warns, back-off 200 ms
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("refused"); // t=1000: back-off 400 ms
      yield* TestClock.adjust("400 millis");
      expect(yield* Queue.take(fake.events)).toBe("refused"); // t=1400: back-off 800 ms
      yield* fake.setDown(false);
      yield* TestClock.adjust("800 millis");
      // t=2200: the XREAD parks. Recovery is logged when its BLOCK returns, at t=2400.
      expect(yield* Queue.take(fake.events)).toBe("parked");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("timedOut");
      expect(yield* Queue.take(fake.events)).toBe("parked");

      yield* busA.publish([hint]);
      expect(yield* Queue.take(fake.events)).toBe("delivered");
      expect(yield* subscription.take).toEqual([hint]);

      const broker = lines.filter((line) => line.message.includes("Redis broker"));
      expect(broker.filter((line) => line.level === "Warn")).toHaveLength(2);
      expect(
        broker.filter(
          (line) =>
            line.level === "Info" &&
            line.message.includes("reader recovered after 2 failed step(s)")
        )
      ).toHaveLength(1);
      expect(
        broker.filter(
          (line) =>
            line.level === "Info" &&
            line.message.includes("reader recovered after 3 failed step(s)")
        )
      ).toHaveLength(1);
      expect(broker.filter((line) => line.level === "Info")).toHaveLength(2);
      // Every refusal, on the TestClock: subscribe's attempt and outage 1's first step at 0,
      // outage 1's second at 200; outage 2's first at 800, then 200 and 400 ms back-offs.
      const times = yield* Ref.get(fake.refusedAt);
      const origin = defined(times[0]);
      expect(times.map((time) => time - origin)).toEqual([0, 0, 200, 800, 1000, 1400]);
    }).pipe(
      Effect.scoped,
      Effect.withLogger(collector),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    );
  });

  // The reader's own start lookup is bounded too. A lookup that hangs is a failed
  // step: it is abandoned at its bound, logged, backed off, and retried.
  it.effect(
    "a reader start lookup that hangs is abandoned at its bound, logged, and retried",
    () => {
      const lines: Array<{ readonly level: string; readonly message: string }> = [];
      const collector = Logger.make((options) => {
        lines.push({ level: options.logLevel, message: String(options.message) });
      });
      return Effect.gen(function* () {
        const fake = yield* makeFakeRedis();
        yield* fake.setHung(true);
        const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
          Effect.provideService(Redis.Redis, fake.redis)
        );
        const busB = InvalidationBus.makeSerialized(yield* make);
        // subscribe's own attempt hangs and is abandoned at 500 ms; the reader then starts,
        // and its first lookup hangs too.
        const subscribing = yield* Effect.forkScoped(busB.subscribe, { startImmediately: true });
        expect(yield* Queue.take(fake.events)).toBe("hung");
        yield* TestClock.adjust("500 millis");
        expect(Exit.isSuccess(yield* Fiber.await(subscribing))).toBe(true);
        expect(yield* Queue.take(fake.events)).toBe("hung");
        // The reader's lookup is abandoned at t=1000 (its bound is 500 ms from t=500).
        yield* TestClock.adjust("500 millis");
        yield* fake.setHung(false);
        // The back-off ends at t=1200, and the retry's lookup answers.
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.take(fake.events)).toBe("parked");

        const broker = lines.filter((line) => line.message.includes("Redis broker"));
        expect(broker.filter((line) => line.level === "Warn")).toHaveLength(1);
        expect(
          broker.filter(
            (line) =>
              line.level === "Info" &&
              line.message.includes("reader recovered after 1 failed step(s)")
          )
        ).toHaveLength(1);
      }).pipe(
        Effect.scoped,
        Effect.withLogger(collector),
        Effect.provideService(References.MinimumLogLevel, "Debug")
      );
    }
  );

  // The reader's XREAD is bounded at its BLOCK time plus a 2 s margin (200 ms + 2 s
  // here). A read that never replies is abandoned at that bound, logged as one
  // outage, backed off, and retried from the last ID seen, so a publish after the
  // recovery is delivered.
  it.effect("an XREAD that never replies is abandoned at its bound, logged, and retried", () => {
    const lines: Array<{ readonly level: string; readonly message: string }> = [];
    const collector = Logger.make((options) => {
      lines.push({ level: options.logLevel, message: String(options.message) });
    });
    return Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      yield* fake.setXreadHung(true);
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      // The start lookup answers; the reader's first XREAD is the one that hangs.
      const subscription = yield* takes(busB.subscribe);
      expect(yield* Queue.take(fake.events)).toBe("hung");
      yield* fake.setXreadHung(false);
      yield* TestClock.adjust("2200 millis");
      expect(yield* Queue.take(fake.events)).toBe("abandoned");
      // The first failed step backs off for 200 ms, then the XREAD is re-issued and parks.
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("parked");

      yield* busA.publish([hint]);
      expect(yield* Queue.take(fake.events)).toBe("delivered");
      expect(yield* subscription.take).toEqual([hint]);

      const broker = lines.filter((line) => line.message.includes("Redis broker"));
      expect(
        broker.filter(
          (line) =>
            line.level === "Warn" &&
            line.message.includes("reader step failed; retrying with back-off")
        )
      ).toHaveLength(1);
      expect(
        broker.filter(
          (line) =>
            line.level === "Info" &&
            line.message.includes("reader recovered after 1 failed step(s)")
        )
      ).toHaveLength(1);
    }).pipe(
      Effect.scoped,
      Effect.withLogger(collector),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    );
  });

  // A publish that lands while the reader's XREAD is hung must survive the
  // abandonment: the retry resumes from the last ID seen, so the entry is read.
  // Re-resolving the start position on failure would move the cursor past it.
  it.effect(
    "a publish during a hung XREAD is delivered once the read is abandoned and retried",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeRedis();
        yield* fake.setXreadHung(true);
        const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
          Effect.provideService(Redis.Redis, fake.redis)
        );
        const busA = InvalidationBus.makeSerialized(yield* make);
        const busB = InvalidationBus.makeSerialized(yield* make);

        const subscription = yield* takes(busB.subscribe);
        expect(yield* Queue.take(fake.events)).toBe("hung");
        yield* busA.publish([hint]);
        yield* fake.setXreadHung(false);
        yield* TestClock.adjust("2200 millis");
        expect(yield* Queue.take(fake.events)).toBe("abandoned");
        // The first failed step backs off for 200 ms, then the XREAD is re-issued.
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.take(fake.events)).toBe("delivered");
        expect(yield* subscription.take).toEqual([hint]);
      }).pipe(Effect.scoped)
  );

  // A BLOCK that ends with Redis's null reply is a normal idle timeout: it is a
  // success, so it neither warns nor logs a recovery.
  it.effect("a normal BLOCK timeout (null reply) does not count as an outage", () => {
    const lines: Array<{ readonly level: string; readonly message: string }> = [];
    const collector = Logger.make((options) => {
      lines.push({ level: options.logLevel, message: String(options.message) });
    });
    return Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: "200 millis" }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      const subscription = yield* takes(busB.subscribe);
      expect(yield* Queue.take(fake.events)).toBe("parked");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(fake.events)).toBe("timedOut");
      yield* Deferred.succeed(fake.releaseTimeoutReply, undefined);
      expect(yield* Queue.take(fake.events)).toBe("parked");

      yield* busA.publish([hint]);
      expect(yield* Queue.take(fake.events)).toBe("delivered");
      expect(yield* subscription.take).toEqual([hint]);

      const broker = lines.filter((line) => line.message.includes("Redis broker"));
      expect(broker).toHaveLength(0);
    }).pipe(
      Effect.scoped,
      Effect.withLogger(collector),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    );
  });

  // BLOCK 0 makes Redis park until an entry arrives, so no bound applies: an idle
  // reader past the 2 s margin is not abandoned.
  it.effect("a BLOCK of 0 is never abandoned while idle", () => {
    const lines: Array<{ readonly level: string; readonly message: string }> = [];
    const collector = Logger.make((options) => {
      lines.push({ level: options.logLevel, message: String(options.message) });
    });
    return Effect.gen(function* () {
      const fake = yield* makeFakeRedis();
      const make = BusBrokers.makeRedisBroker({ stream: "test:hints", block: 0 }).pipe(
        Effect.provideService(Redis.Redis, fake.redis)
      );
      const busA = InvalidationBus.makeSerialized(yield* make);
      const busB = InvalidationBus.makeSerialized(yield* make);

      const subscription = yield* takes(busB.subscribe);
      expect(yield* Queue.take(fake.events)).toBe("parked");
      yield* TestClock.adjust("1 hour");

      yield* busA.publish([hint]);
      expect(yield* Queue.take(fake.events)).toBe("delivered");
      expect(yield* subscription.take).toEqual([hint]);
      expect(lines.filter((line) => line.message.includes("Redis broker"))).toHaveLength(0);
    }).pipe(
      Effect.scoped,
      Effect.withLogger(collector),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    );
  });

  // The publish runs inside the sync server's uninterruptible region, so a hung
  // XADD must be dropped at its bound. TestClock moves the bound, not wall time.
  it.effect("a hung XADD is dropped at its timeout, so the publish returns", () =>
    Effect.gen(function* () {
      const redis = yield* Redis.make({
        send: () => Effect.never,
        subscribe: () =>
          Effect.die(new TestFailure({ message: "the Streams broker never subscribes" })),
        connect: Effect.die(
          new TestFailure({ message: "the Streams broker never reserves a connection" })
        ),
      });
      const broker = yield* BusBrokers.makeRedisBroker({ timeout: "2 seconds" }).pipe(
        Effect.provideService(Redis.Redis, redis)
      );
      const publishing = yield* Effect.forkScoped(
        Effect.uninterruptible(broker.publish("payload")),
        { startImmediately: true }
      );
      yield* TestClock.adjust("2 seconds");
      expect(Exit.isSuccess(yield* Fiber.await(publishing))).toBe(true);
    }).pipe(Effect.scoped)
  );
});
