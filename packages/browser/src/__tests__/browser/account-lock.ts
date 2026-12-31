/** How long locking and unlocking an account takes over IndexedDB, for `account-lock.bench.ts`. */
import { Accounts, Client, Identity, Mutation, Node, Unlock } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as IndexedDbClientStore from "../../IndexedDbClientStore.js";
import { withLayer } from "../with-layer.js";

const nodes = Node.registry([Node.make("items", { attributes: { name: Schema.String } })]);
const mutations = Mutation.registry([]);
const ALICE = "alice";

const seedRow = (count: number): Protocol.PatchOp => ({
  _tag: "Put",
  collection: "items",
  id: Protocol.RowId.make(`item-${String(count).padStart(6, "0")}`),
  version: "1",
  value: { name: `Item ${count}`, note: "x".repeat(200), updatedAt: 1_700_000_000_000 + count },
});

const now = Effect.sync(() => performance.now());

/** How long `self` took, and the longest the page went without running anything else, in ms. */
const timed = Effect.fnUntraced(function* <A, E, R>(self: Effect.Effect<A, E, R>) {
  const longest = yield* Ref.make(0);
  const tick = Effect.gen(function* () {
    const before = yield* now;
    yield* Effect.sleep("1 millis");
    const after = yield* now;
    yield* Ref.update(longest, (held) => Math.max(held, after - before));
  });
  const ticking = yield* Effect.forkChild(Effect.forever(tick));
  const [duration] = yield* Effect.timed(self);
  yield* Fiber.interrupt(ticking);

  return {
    took: Math.round(Duration.toMillis(duration)),
    longest: Math.round(yield* Ref.get(longest)),
  };
});

const measureOne = (rows: number, lockedKeeps: "unsent" | "everything") =>
  Effect.gen(function* () {
    const accounts = yield* Accounts.open({
      identity: ALICE,
      unlockWith: [Unlock.recoveryCode],
      lockedKeeps,
    });
    yield* Client.make({ nodes, mutations, accounts, sync: false });
    yield* Effect.forEach(
      Array.chunksOf(Array.makeBy(rows, seedRow), 10_000),
      (patch) => accounts.store.applyRowOps(patch),
      { concurrency: 1 }
    );
    yield* accounts.store.setCookie("c1");
    const code = yield* Unlock.generateRecoveryCode;
    yield* accounts.addMethod(Unlock.recoveryCode, code);
    const lock = yield* timed(accounts.switchTo(Identity.anonymous, { last: "lock" }));
    yield* accounts.switchTo(ALICE, { last: "lock" });
    const unlock = yield* timed(accounts.unlock(Unlock.recoveryCode, code));

    return {
      keeps: lockedKeeps,
      rows,
      "rows back": (yield* accounts.store.listRows("items")).length,
      "lock ms": lock.took,
      "lock, longest pause ms": lock.longest,
      "unlock ms": unlock.took,
      "unlock, longest pause ms": unlock.longest,
    };
  }).pipe(
    Effect.scoped,
    withLayer(IndexedDbClientStore.layerKeyValueWindow({ database: `lock-${lockedKeeps}-${rows}` }))
  );

/** Both choices, over `rows` rows. */
export const measureLock = (rows: number) =>
  Effect.forEach(["unsent", "everything"] as const, (keeps) => measureOne(rows, keeps), {
    concurrency: 1,
  });
