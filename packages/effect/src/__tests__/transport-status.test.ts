/**
 * Transport status combinators: `withInferredStatus` derives real
 * connectivity from observed push/pull behaviour (the default RPC carrier
 * reports permanently "connected"), and `withFallback` layers a fallback
 * carrier under a primary with a sideline cooldown, pokes from one leg at a
 * time, and
 * inferred status. Version rejections propagate without touching either.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { TransportError, VersionNotSupportedError } from "../Errors.js";
import type {
  Poke,
  PullRequest,
  PullResponse,
  PushRequest,
  PushResponse,
  ReadRequest,
  ReadResponse,
} from "../Protocol.js";
import * as Transport from "../Transport.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const pullResponse: PullResponse = { cookie: "next", patch: [], lastMutationIds: {} };
const pushResponse: PushResponse = { lastMutationIds: {} };
const pullRequest: PullRequest = {
  clientGroupId: ClientGroupId.make("g"),
  subscriptions: [],
};
const pushRequest: PushRequest = { clientGroupId: ClientGroupId.make("g"), mutations: [] };
const readRequest: ReadRequest = { clientGroupId: ClientGroupId.make("g"), subsets: [] };
const readResponse = (from: string): ReadResponse => ({
  rows: [{ collection: "todos", id: RowId.make(from), version: 1, value: {} }],
});

interface Fake {
  readonly transport: Transport.ClientTransport;
  readonly failing: Ref.Ref<boolean>;
  readonly pulls: Ref.Ref<number>;
  readonly reads: Ref.Ref<number>;
}

/**
 * A fake carrier with a failure switch, pull and read counters, and given
 * pokes. Its fallthrough read answers one row named `name`.
 */
const makeFake = (
  pokes: Stream.Stream<{ readonly reason?: string }, TransportError> = Stream.empty,
  error: () => TransportError | VersionNotSupportedError = () =>
    new TransportError({ message: "carrier down" }),
  name = "fake"
): Effect.Effect<Fake> =>
  Effect.gen(function* () {
    const failing = yield* Ref.make(false);
    const pulls = yield* Ref.make(0);
    const reads = yield* Ref.make(0);

    const attempt = <A>(value: A): Effect.Effect<A, TransportError | VersionNotSupportedError> =>
      Effect.flatMap(Ref.get(failing), (down) =>
        down ? Effect.fail(error()) : Effect.succeed(value)
      );
    return {
      failing,
      pulls,
      reads,
      transport: {
        push: () => attempt(pushResponse),
        pull: () =>
          Ref.update(pulls, (count) => count + 1).pipe(Effect.andThen(attempt(pullResponse))),
        read: () =>
          Ref.update(reads, (count) => count + 1).pipe(Effect.andThen(attempt(readResponse(name)))),
        pokes,
        status: Effect.succeed("connected" as const),
        statusChanges: Stream.succeed("connected" as const),
      },
    };
  });

describe("Transport.withInferredStatus", () => {
  it.effect("starts connecting, then tracks observed successes and failures", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFake();
        const wrapped = yield* Transport.withInferredStatus(fake.transport);

        expect(yield* wrapped.status).toBe("connecting");
        const first = yield* Stream.runHead(Stream.take(wrapped.statusChanges, 1));
        expect(first).toMatchObject({ _tag: "Some", value: "connecting" });

        yield* wrapped.pull(pullRequest);
        expect(yield* wrapped.status).toBe("connected");

        yield* Ref.set(fake.failing, true);
        const failed = yield* Effect.flip(wrapped.pull(pullRequest));
        expect(failed._tag).toBe("TransportError");
        expect(yield* wrapped.status).toBe("disconnected");

        yield* Ref.set(fake.failing, false);
        yield* wrapped.push(pushRequest);
        expect(yield* wrapped.status).toBe("connected");
      })
    )
  );

  it.effect("forwards the fallthrough read and infers status from it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFake();
        const wrapped = yield* Transport.withInferredStatus(fake.transport);
        const read = defined(wrapped.read);

        expect(yield* read(readRequest)).toEqual(readResponse("fake"));
        expect(yield* Ref.get(fake.reads)).toBe(1);
        expect(yield* wrapped.status).toBe("connected");

        yield* Ref.set(fake.failing, true);
        const failed = yield* Effect.flip(read(readRequest));
        expect(failed._tag).toBe("TransportError");
        expect(yield* wrapped.status).toBe("disconnected");
      })
    )
  );

  it.effect("leaves read off when the wrapped carrier has none", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFake();
        const { read: _read, ...withoutRead } = fake.transport;
        const wrapped = yield* Transport.withInferredStatus(withoutRead);
        expect(wrapped.read).toBeUndefined();
      })
    )
  );
});

describe("Transport.withFallback", () => {
  it.effect("serves through the fallback and sidelines the failed primary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primary = yield* makeFake();
        const fallback = yield* makeFake();
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport, {
          restoreAfter: "30 seconds",
        });

        yield* Ref.set(primary.failing, true);

        // First call probes the primary, falls back, still "connected".
        expect(yield* combined.pull(pullRequest)).toEqual(pullResponse);
        expect(yield* Ref.get(primary.pulls)).toBe(1);
        expect(yield* Ref.get(fallback.pulls)).toBe(1);
        expect(yield* combined.status).toBe("connected");

        // While sidelined, calls skip the primary entirely.
        yield* combined.pull(pullRequest);
        expect(yield* Ref.get(primary.pulls)).toBe(1);
        expect(yield* Ref.get(fallback.pulls)).toBe(2);

        // After the cooldown a call probes the (recovered) primary again.
        yield* TestClock.adjust("31 seconds");
        yield* Ref.set(primary.failing, false);
        expect(yield* combined.pull(pullRequest)).toEqual(pullResponse);
        expect(yield* Ref.get(primary.pulls)).toBe(2);
        expect(yield* Ref.get(fallback.pulls)).toBe(2);
      })
    )
  );

  it.effect("exhausting both carriers fails and reports disconnected", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primary = yield* makeFake();
        const fallback = yield* makeFake();
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport);
        yield* Ref.set(primary.failing, true);
        yield* Ref.set(fallback.failing, true);

        const failed = yield* Effect.flip(combined.pull(pullRequest));
        expect(failed._tag).toBe("TransportError");
        expect(yield* combined.status).toBe("disconnected");

        // Recovery through the fallback flips back to connected.
        yield* Ref.set(fallback.failing, false);
        yield* combined.pull(pullRequest);
        expect(yield* combined.status).toBe("connected");
      })
    )
  );

  it.effect("a version rejection propagates without falling back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primary = yield* makeFake(
          Stream.empty,
          () => new VersionNotSupportedError({ message: "update required" })
        );
        const fallback = yield* makeFake();
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport);
        yield* Ref.set(primary.failing, true);

        const failed = yield* Effect.flip(combined.pull(pullRequest));
        expect(failed._tag).toBe("VersionNotSupportedError");
        expect(yield* Ref.get(fallback.pulls)).toBe(0);
      })
    )
  );

  it.effect("a hanging primary is timed out, sidelined, and served by the fallback", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fallback = yield* makeFake();
        const hangs = yield* Ref.make(0);
        const hanging: Transport.ClientTransport = {
          push: () => Effect.never,
          pull: () => Ref.update(hangs, (count) => count + 1).pipe(Effect.andThen(Effect.never)),
          pokes: Stream.empty,
          status: Effect.succeed("connected" as const),
          statusChanges: Stream.succeed("connected" as const),
        };
        const combined = yield* Transport.withFallback(hanging, fallback.transport, {
          primaryTimeout: "5 seconds",
          restoreAfter: "30 seconds",
        });

        const fiber = yield* Effect.forkScoped(combined.pull(pullRequest));
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(fiber)).toEqual(pullResponse);
        expect(yield* Ref.get(hangs)).toBe(1);
        expect(yield* Ref.get(fallback.pulls)).toBe(1);
        expect(yield* combined.status).toBe("connected");

        // While sidelined, calls skip the hanging primary entirely — no
        // timeout wait on every call.
        yield* combined.pull(pullRequest);
        expect(yield* Ref.get(hangs)).toBe(1);
        expect(yield* Ref.get(fallback.pulls)).toBe(2);
      })
    )
  );

  it.effect("forwards read through the same sideline and fallback as pull", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primary = yield* makeFake(Stream.empty, undefined, "primary");
        const fallback = yield* makeFake(Stream.empty, undefined, "fallback");
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport, {
          restoreAfter: "30 seconds",
        });
        const read = defined(combined.read);

        expect(yield* read(readRequest)).toEqual(readResponse("primary"));

        yield* Ref.set(primary.failing, true);
        expect(yield* read(readRequest)).toEqual(readResponse("fallback"));
        expect(yield* Ref.get(primary.reads)).toBe(2);
        // Sidelined by the failed read: push, pull and read all skip it.
        yield* combined.pull(pullRequest);
        expect(yield* Ref.get(primary.pulls)).toBe(0);
        expect(yield* read(readRequest)).toEqual(readResponse("fallback"));
        expect(yield* Ref.get(primary.reads)).toBe(2);

        yield* Ref.set(fallback.failing, true);
        expect((yield* Effect.flip(read(readRequest)))._tag).toBe("TransportError");
        expect(yield* combined.status).toBe("disconnected");

        // After the cooldown the recovered primary serves the read again.
        yield* TestClock.adjust("31 seconds");
        yield* Ref.set(primary.failing, false);
        expect(yield* read(readRequest)).toEqual(readResponse("primary"));
        expect(yield* combined.status).toBe("connected");
      })
    )
  );

  it.effect("serves read from the one leg that has it, and offers none when neither does", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primary = yield* makeFake(Stream.empty, undefined, "primary");
        const fallback = yield* makeFake(Stream.empty, undefined, "fallback");
        const { read: _primaryRead, ...primaryOnlyPush } = primary.transport;
        const { read: _fallbackRead, ...fallbackOnlyPush } = fallback.transport;

        const fallbackReads = yield* Transport.withFallback(primaryOnlyPush, fallback.transport);
        expect(yield* defined(fallbackReads.read)(readRequest)).toEqual(readResponse("fallback"));

        const primaryReads = yield* Transport.withFallback(primary.transport, fallbackOnlyPush);
        expect(yield* defined(primaryReads.read)(readRequest)).toEqual(readResponse("primary"));

        const neither = yield* Transport.withFallback(primaryOnlyPush, fallbackOnlyPush);
        expect(neither.read).toBeUndefined();
      })
    )
  );

  it.effect("pokes come from the primary alone while it is healthy", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primaryPokes = yield* makePokeSource();
        const fallbackPokes = yield* makePokeSource();
        const primary = yield* makeFake(primaryPokes.stream);
        const fallback = yield* makeFake(fallbackPokes.stream);
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport, {
          pokeRetry: Schedule.spaced("1 second"),
        });
        const received = yield* collectPokes(combined.pokes);

        yield* eventually(Effect.map(Ref.get(primaryPokes.active), (count) => count === 1));
        yield* primaryPokes.poke("primary");
        yield* eventually(Effect.map(Ref.get(received), (all) => all.length === 1));
        expect(yield* Ref.get(received)).toEqual(["primary"]);
        expect(yield* Ref.get(fallbackPokes.subscriptions)).toBe(0);
      })
    )
  );

  it.effect("resubscribes a failed primary poke stream, with the fallback's only meanwhile", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primaryPokes = yield* makePokeSource();
        const fallbackPokes = yield* makePokeSource();
        const primary = yield* makeFake(primaryPokes.stream);
        const fallback = yield* makeFake(fallbackPokes.stream);
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport, {
          pokeRetry: Schedule.spaced("1 second"),
        });
        const received = yield* collectPokes(combined.pokes);
        yield* eventually(Effect.map(Ref.get(primaryPokes.active), (count) => count === 1));

        // The socket drops: the fallback takes over the pokes at once.
        yield* primaryPokes.fail;
        yield* eventually(Effect.map(Ref.get(fallbackPokes.active), (count) => count === 1));
        yield* fallbackPokes.poke("fallback");
        yield* eventually(Effect.map(Ref.get(received), (all) => all.length === 1));

        // After the retry delay the primary is subscribed again; the fallback
        // stays until the primary proves itself with a poke.
        yield* TestClock.adjust("1 second");
        yield* eventually(Effect.map(Ref.get(primaryPokes.subscriptions), (count) => count === 2));
        expect(yield* Ref.get(fallbackPokes.active)).toBe(1);
        yield* primaryPokes.poke("primary again");
        yield* eventually(Effect.map(Ref.get(fallbackPokes.active), (count) => count === 0));
        expect(yield* Ref.get(received)).toEqual(["fallback", "primary again"]);
      })
    )
  );

  it.effect("a failed primary call moves pokes to the fallback until a primary call succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primaryPokes = yield* makePokeSource();
        const fallbackPokes = yield* makePokeSource();
        const primary = yield* makeFake(primaryPokes.stream);
        const fallback = yield* makeFake(fallbackPokes.stream);
        const combined = yield* Transport.withFallback(primary.transport, fallback.transport, {
          restoreAfter: "30 seconds",
        });
        yield* collectPokes(combined.pokes);
        yield* eventually(Effect.map(Ref.get(primaryPokes.active), (count) => count === 1));

        yield* Ref.set(primary.failing, true);
        yield* combined.pull(pullRequest);
        yield* eventually(Effect.map(Ref.get(fallbackPokes.active), (count) => count === 1));

        yield* Ref.set(primary.failing, false);
        yield* TestClock.adjust("30 seconds");
        yield* combined.pull(pullRequest);
        yield* eventually(Effect.map(Ref.get(fallbackPokes.active), (count) => count === 0));
      })
    )
  );

  it.effect(
    "a primary without pokes leaves them to the fallback, and a failing fallback is retried",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fallbackPokes = yield* makePokeSource();
          const primary = yield* makeFake();
          const fallback = yield* makeFake(fallbackPokes.stream);
          const combined = yield* Transport.withFallback(primary.transport, fallback.transport, {
            pokeRetry: Schedule.spaced("1 second"),
          });
          const received = yield* collectPokes(combined.pokes);

          yield* eventually(Effect.map(Ref.get(fallbackPokes.active), (count) => count === 1));
          yield* fallbackPokes.fail;
          yield* TestClock.adjust("1 second");
          yield* eventually(
            Effect.map(Ref.get(fallbackPokes.subscriptions), (count) => count === 2)
          );
          yield* fallbackPokes.poke("fallback");
          yield* eventually(Effect.map(Ref.get(received), (all) => all.length === 1));
          expect(yield* Ref.get(received)).toEqual(["fallback"]);
        })
      )
  );
});

/**
 * A poke stream under test control: counts its subscriptions (all and live),
 * and pokes or fails the live one.
 */
const makePokeSource = Effect.fn("makePokeSource")(function* () {
  const subscriptions = yield* Ref.make(0);
  const active = yield* Ref.make(0);
  const current = yield* Ref.make<Queue.Queue<{ readonly reason?: string }, TransportError>>(
    yield* Queue.unbounded<{ readonly reason?: string }, TransportError>()
  );

  const stream: Stream.Stream<{ readonly reason?: string }, TransportError> = Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<{ readonly reason?: string }, TransportError>();
      yield* Ref.set(current, queue);
      yield* Ref.update(subscriptions, (count) => count + 1);
      yield* Ref.update(active, (count) => count + 1);

      return Stream.fromQueue(queue).pipe(
        Stream.ensuring(Ref.update(active, (count) => count - 1))
      );
    })
  );
  return {
    subscriptions,
    active,
    stream,
    poke: (reason: string) =>
      Effect.flatMap(Ref.get(current), (queue) => Queue.offer(queue, { reason })),
    fail: Effect.flatMap(Ref.get(current), (queue) =>
      Queue.fail(queue, new TransportError({ message: "socket died" }))
    ),
  };
});

/** Consume `pokes` in the background, recording each reason. */
const collectPokes = (pokes: Stream.Stream<Poke, TransportError>) =>
  Effect.gen(function* () {
    const received = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Stream.runForEach(pokes, (poke) =>
      Ref.update(received, (all) => [...all, poke.reason ?? ""])
    ).pipe(Effect.forkScoped);

    return received;
  });

/** Yields to the scheduler until `condition` holds, dying after `maxTurns`. */
const eventually = (condition: Effect.Effect<boolean>, maxTurns = 1_000) => {
  const loop = (turn: number): Effect.Effect<void> =>
    Effect.flatMap(condition, (done) =>
      done
        ? Effect.void
        : turn >= maxTurns
          ? Effect.die(new TestFailure({ message: "condition never held" }))
          : Effect.flatMap(Effect.yieldNow, () => loop(turn + 1))
    );
  return loop(0);
};

/**
 * Yields to the scheduler until a collector has recorded `count` statuses.
 * The bound is a number of scheduler turns, not a wall-clock budget, so
 * machine load cannot exhaust it; a missing change dies with a clear message
 * instead of hanging the test.
 */
const awaitSeen = (
  seen: Ref.Ref<ReadonlyArray<Transport.ConnectionStatus>>,
  count: number,
  maxTurns = 1_000
) => {
  const turn = (taken: number): Effect.Effect<undefined> =>
    Effect.gen(function* () {
      const all = yield* Ref.get(seen);
      if (all.length >= count) return undefined;
      if (taken === maxTurns) {
        return yield* Effect.die(
          new TestFailure({
            message: `awaitSeen: ${count} statuses never arrived in ${maxTurns} turns; saw ${all.join()}`,
          })
        );
      }
      yield* Effect.yieldNow;
      return yield* turn(taken + 1);
    });
  return turn(0);
};

describe("Transport.simulateOffline", () => {
  it.effect("passes calls through while online, fails them while toggled offline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFake();
        const { transport, setOffline } = yield* Transport.simulateOffline(fake.transport);

        expect(yield* transport.pull(pullRequest)).toEqual(pullResponse);

        yield* setOffline(true);
        const failed = yield* Effect.flip(transport.pull(pullRequest));
        expect(failed._tag).toBe("TransportError");
        // The underlying carrier is never even called while the gate is closed.
        expect(yield* Ref.get(fake.pulls)).toBe(1);

        yield* setOffline(false);
        expect(yield* transport.pull(pullRequest)).toEqual(pullResponse);
        expect(yield* Ref.get(fake.pulls)).toBe(2);
      })
    )
  );

  // The collector runs on a background fiber. Waiting for it to record the
  // current status proves it is subscribed: `SubscriptionRef.changes` replays
  // the current value only to a live subscriber, so by then both streams
  // `statusChanges` combines are subscribed and no toggle below can be missed.
  // Each step then waits for the collector to record the change. No sleep and
  // no clock, so a loaded machine cannot reorder a step, and every wait
  // is bounded in scheduler turns, so a missing status fails instead of
  // hanging.
  it.effect(
    "status/statusChanges report disconnected while offline, else the wrapped transport's",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFake();
          const { transport, setOffline, isOffline } = yield* Transport.simulateOffline(
            fake.transport
          );

          expect(yield* isOffline).toBe(false);
          expect(yield* transport.status).toBe("connected");

          const seen = yield* Ref.make<ReadonlyArray<Transport.ConnectionStatus>>([]);
          yield* Effect.forkScoped(
            Stream.runForEach(transport.statusChanges, (status) =>
              Ref.update(seen, (all) => [...all, status])
            )
          );
          yield* awaitSeen(seen, 1);
          expect(yield* Ref.get(seen)).toEqual(["connected"]);

          yield* setOffline(true);
          expect(yield* transport.status).toBe("disconnected");
          yield* awaitSeen(seen, 2);
          expect(yield* Ref.get(seen)).toEqual(["connected", "disconnected"]);

          yield* setOffline(false);
          expect(yield* transport.status).toBe("connected");
          yield* awaitSeen(seen, 3);
          expect(yield* Ref.get(seen)).toEqual(["connected", "disconnected", "connected"]);
        })
      )
  );

  // The wrapped transport's own status keeps changing while the gate is
  // closed, and each change reaches the combiner, which maps it to
  // "disconnected" again. `statusChanges` must not repeat it. `delivered`
  // records each wrapped status as the combiner pulls it. Each change waits
  // for the previous one to be pulled, so each arrives in its own pull; the
  // wrapped stream runs on one fiber, so once it has pulled the second change,
  // the first has been combined and passed on, ahead of the toggle back
  // online. Without the dedupe, that first change repeats "disconnected".
  it.effect(
    "statusChanges does not repeat disconnected while the wrapped status changes offline",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFake();
          const real = yield* SubscriptionRef.make<Transport.ConnectionStatus>("connected");
          const delivered = yield* Ref.make<ReadonlyArray<Transport.ConnectionStatus>>([]);
          const { transport, setOffline } = yield* Transport.simulateOffline({
            ...fake.transport,
            status: SubscriptionRef.get(real),
            statusChanges: SubscriptionRef.changes(real).pipe(
              Stream.tap((status) => Ref.update(delivered, (all) => [...all, status]))
            ),
          });

          const seen = yield* Ref.make<ReadonlyArray<Transport.ConnectionStatus>>([]);
          yield* Effect.forkScoped(
            Stream.runForEach(transport.statusChanges, (status) =>
              Ref.update(seen, (all) => [...all, status])
            )
          );
          yield* awaitSeen(seen, 1);
          expect(yield* Ref.get(seen)).toEqual(["connected"]);

          yield* setOffline(true);
          yield* awaitSeen(seen, 2);
          expect(yield* Ref.get(seen)).toEqual(["connected", "disconnected"]);

          yield* SubscriptionRef.set(real, "disconnected");
          yield* awaitSeen(delivered, 2);
          yield* SubscriptionRef.set(real, "connected");
          yield* awaitSeen(delivered, 3);
          expect(yield* Ref.get(delivered)).toEqual(["connected", "disconnected", "connected"]);
          expect(yield* transport.status).toBe("disconnected");

          yield* setOffline(false);
          yield* awaitSeen(seen, 3);
          expect(yield* Ref.get(seen)).toEqual(["connected", "disconnected", "connected"]);
        })
      )
  );
});
