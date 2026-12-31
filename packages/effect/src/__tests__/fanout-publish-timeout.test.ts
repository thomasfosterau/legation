/**
 * A hung broker cannot hold the publish open. `SyncServer.handlePush`
 * runs `bus.publish` inside an uninterruptible region, so the bus bounds each broker
 * call itself: a publish that never returns is dropped at its timeout. The lease
 * renewal beside a publish runs off its path. Time is the TestClock, so the bound is crossed by
 * advancing virtual time, not by waiting.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { Node, Predicate } from "../index.js";
import { FanoutBroker, FanoutBus, FanoutTopics, Subset } from "../internal.js";
import { TestFailure } from "./test-failure.js";
import { RowId } from "../Protocol.js";

const Product = Node.make("products", { attributes: { name: Schema.String } });
const nodes = Node.registry([Product]);

describe("FanoutBus broker timeouts", () => {
  it.effect(
    "a hung broker publish is dropped at its bound, inside the uninterruptible region",
    () =>
      Effect.gen(function* () {
        const registrations = yield* Ref.make(0);
        const broker: FanoutBroker.FanoutBroker = {
          register: () => Ref.update(registrations, (count) => count + 1),
          // Never returns: only the bound can finish this publish.
          publish: () => Effect.never,
          pokes: () => Effect.die(new TestFailure({ message: "unused" })),
        };
        const bus = yield* FanoutBus.make({
          roomId: "room-a",
          broker,
          nodes,
          subsets: Effect.succeed([]),
          timeout: "2 seconds",
        });
        // The region as the sync server holds it while it publishes.
        const publishing = yield* Effect.forkScoped(
          Effect.uninterruptible(
            bus.publish([{ collection: "products", ids: [RowId.make("p-1")] }])
          ),
          { startImmediately: true }
        );
        yield* TestClock.adjust("2 seconds");
        const exit = yield* Fiber.await(publishing);
        expect(Exit.isSuccess(exit)).toBe(true);
        // The lease registered at make is under half a beat old, for the same
        // topics, so the publish renews nothing.
        expect(yield* Ref.get(registrations)).toBe(1);
      }).pipe(Effect.scoped)
  );

  it.effect(
    "a publish renews the lease off its path, once it is half a beat old or the topics move",
    () =>
      Effect.gen(function* () {
        const registered = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
        const subsets = yield* Ref.make<ReadonlyArray<Subset.Subset>>([]);
        const broker: FanoutBroker.FanoutBroker = {
          // A slow registration: a publish that awaited it would not return.
          register: (_room, topics) =>
            Effect.sleep("1 second").pipe(
              Effect.andThen(Ref.update(registered, (all) => [...all, [...topics]]))
            ),
          publish: () => Effect.void,
          pokes: () => Effect.die(new TestFailure({ message: "unused" })),
        };
        const bus = yield* FanoutBus.make({
          roomId: "room-a",
          broker,
          nodes,
          subsets: Ref.get(subsets),
          heartbeat: "10 seconds",
        }).pipe(
          Effect.forkScoped,
          Effect.tap(() => TestClock.adjust("1 second")),
          Effect.flatMap(Fiber.join)
        );
        const hint = [{ collection: "products", ids: [RowId.make("p-1")] }];
        expect(yield* Ref.get(registered)).toHaveLength(1);
        // Fresh and unchanged: nothing to renew.
        yield* bus.publish(hint);
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(registered)).toHaveLength(1);
        // A new window registers beside the write, and the publish does not wait for it.
        yield* Ref.set(subsets, [Subset.make({ collection: "products" })]);
        const started = yield* Clock.currentTimeMillis;
        yield* bus.publish(hint);
        expect(yield* Clock.currentTimeMillis).toBe(started);
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(registered)).toHaveLength(2);
        // Past half a beat, the same topics renew too.
        yield* TestClock.adjust("5 seconds");
        yield* bus.publish(hint);
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(registered)).toHaveLength(3);
      }).pipe(Effect.scoped)
  );

  it.effect("the publish bound defaults to 5 seconds when no timeout is passed", () =>
    Effect.gen(function* () {
      const broker: FanoutBroker.FanoutBroker = {
        register: () => Effect.void,
        publish: () => Effect.never,
        pokes: () => Effect.die(new TestFailure({ message: "unused" })),
      };
      const bus = yield* FanoutBus.make({
        roomId: "room-a",
        broker,
        nodes,
        subsets: Effect.succeed([]),
      });
      const returned = yield* Ref.make(false);
      yield* Effect.forkScoped(
        Effect.uninterruptible(
          bus
            .publish([{ collection: "products", ids: [RowId.make("p-1")] }])
            .pipe(Effect.andThen(Ref.set(returned, true)))
        ),
        { startImmediately: true }
      );
      yield* TestClock.adjust("4 seconds");
      expect(yield* Ref.get(returned)).toBe(false);
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(returned)).toBe(true);
    }).pipe(Effect.scoped)
  );

  // The lease registration at make is bounded too: a hung broker.register must not
  // keep FanoutBus.make (and so the room's construction) from completing.
  it.effect("a hung lease registration at make is dropped at its bound, so make completes", () =>
    Effect.gen(function* () {
      const broker: FanoutBroker.FanoutBroker = {
        register: () => Effect.never,
        publish: () => Effect.void,
        pokes: () => Effect.die(new TestFailure({ message: "unused" })),
      };
      const made = yield* Ref.make(false);
      yield* Effect.forkScoped(
        FanoutBus.make({
          roomId: "room-a",
          broker,
          nodes,
          subsets: Effect.succeed([]),
          timeout: "2 seconds",
        }).pipe(Effect.andThen(Ref.set(made, true))),
        { startImmediately: true }
      );
      yield* TestClock.adjust("2 seconds");
      expect(yield* Ref.get(made)).toBe(true);
    }).pipe(Effect.scoped)
  );

  // A heartbeat's hung registration is dropped at its bound too, so the heartbeat
  // keeps renewing: the third registration starts one heartbeat after the second is dropped.
  it.effect(
    "a hung heartbeat registration is dropped at its bound, and the heartbeat goes on",
    () =>
      Effect.gen(function* () {
        const registrations = yield* Ref.make(0);
        const broker: FanoutBroker.FanoutBroker = {
          register: () =>
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(registrations, (count) => count + 1);
              // The registration at make succeeds; every heartbeat after it hangs.
              if (attempt > 1) return yield* Effect.never;

              return undefined;
            }),
          publish: () => Effect.void,
          pokes: () => Effect.die(new TestFailure({ message: "unused" })),
        };
        yield* FanoutBus.make({
          roomId: "room-a",
          broker,
          nodes,
          subsets: Effect.succeed([]),
          heartbeat: "10 seconds",
          timeout: "5 seconds",
        });
        // t=10: the first heartbeat registers and hangs; t=15: its bound drops it;
        // t=25: the next heartbeat starts.
        yield* TestClock.adjust("10 seconds");
        expect(yield* Ref.get(registrations)).toBe(2);
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("10 seconds");
        expect(yield* Ref.get(registrations)).toBe(3);
      }).pipe(Effect.scoped)
  );
});

const Review = Node.make("reviews", {
  attributes: { productId: Schema.String },
  hintKeys: ["productId"],
});

describe("FanoutBus topic bound", () => {
  it.effect("leases the coarse topics once a client's filters name too many fine ones", () =>
    Effect.gen(function* () {
      const registered = yield* Ref.make<ReadonlyArray<string>>([]);
      const broker: FanoutBroker.FanoutBroker = {
        register: (_room, topics) => Ref.set(registered, [...topics]),
        publish: () => Effect.void,
        pokes: () => Effect.die(new TestFailure({ message: "unused" })),
      };
      const leasedFor = (ids: ReadonlyArray<string>) =>
        FanoutBus.make({
          roomId: "room-a",
          broker,
          nodes: Node.registry([Review]),
          subsets: Effect.succeed(
            ids.map((id) =>
              Subset.make({ collection: "reviews", where: Predicate.eq("productId", id) })
            )
          ),
          maxTopics: 3,
        }).pipe(Effect.andThen(Ref.get(registered)));
      expect(yield* leasedFor(["p-1", "p-2"])).toEqual([
        FanoutTopics.fine("reviews", "productId", "p-1"),
        FanoutTopics.fine("reviews", "productId", "p-2"),
      ]);
      expect(yield* leasedFor(["p-1", "p-2", "p-3", "p-4"])).toEqual([
        FanoutTopics.coarse("reviews"),
      ]);
    }).pipe(Effect.scoped)
  );
});
