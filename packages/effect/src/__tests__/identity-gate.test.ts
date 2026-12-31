/** Who may write to the replica while its identity changes hands. */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as IdentityGate from "../internal/IdentityGate.js";

const settled = Effect.repeat(Effect.yieldNow, { times: 20 });

describe("IdentityGate", () => {
  it.effect("work that enters just ahead of a reset never writes what it read before it", () =>
    Effect.gen(function* () {
      const gate = yield* IdentityGate.make;
      const cookie = yield* Ref.make("alice");
      const written = yield* Ref.make<ReadonlyArray<string>>([]);
      const release = yield* Deferred.make<void>();
      // A write under way holds the lock, so the work and then the reset wait behind it.
      const writing = yield* Effect.forkChild(gate.exclusively(Deferred.await(release)));
      yield* settled;
      const work = yield* Effect.forkChild(
        IdentityGate.restarting(
          Effect.gen(function* () {
            const session = yield* gate.enter;
            const read = yield* Ref.get(cookie);
            yield* gate.during(session, Effect.yieldNow);
            yield* gate.settle(session, Ref.update(written, Array.append(read)));
          })
        )
      );
      yield* settled;
      const reset = yield* Effect.forkChild(gate.supersede(Ref.set(cookie, "bob")));
      yield* settled;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.joinAll([writing, work, reset]);
      expect(yield* Ref.get(written)).toEqual(["bob"]);
    })
  );

  it.effect(
    "a reset waits for an answer being written, and a failed one keeps the gate shut until one succeeds",
    () =>
      Effect.gen(function* () {
        const gate = yield* IdentityGate.make;
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const release = yield* Deferred.make<void>();
        const session = yield* gate.enter;
        const settling = yield* Effect.forkChild(
          gate.settle(
            session,
            Effect.andThen(Deferred.await(release), Ref.update(log, Array.append("written")))
          )
        );
        yield* settled;
        const reset = yield* Effect.forkChild(
          gate.supersede(
            Effect.andThen(Ref.update(log, Array.append("reset")), Effect.fail("no storage"))
          )
        );
        yield* settled;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(settling);
        expect(Exit.isFailure(yield* Fiber.await(reset))).toBe(true);
        expect(yield* Ref.get(log)).toEqual(["written", "reset"]);
        const waiting = yield* Effect.forkChild(
          Effect.flatMap(gate.enter, (next) => gate.during(next, Effect.succeed("on")))
        );
        const write = yield* Effect.exit(gate.writing(Effect.succeed("written")));
        expect(Exit.isFailure(write)).toBe(true);
        yield* settled;
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* gate.supersede(Effect.void);
        expect(yield* Fiber.join(waiting)).toBe("on");
      })
  );
});
