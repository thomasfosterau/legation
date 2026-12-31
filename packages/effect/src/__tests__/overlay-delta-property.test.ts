/**
 * Delta-maintained optimistic overlay property test: the view an
 * observer sees — confirmed rows plus the overlay deltas `mutate`/push/pull
 * publish — must equal one materialized from scratch (confirmed rows with
 * the acknowledged-but-unpulled tail, then the pending journal, replayed on
 * top), for every interleaving of mutate/push (ack or permanent
 * rejection)/pull. `engine.query` reads the
 * same cache `mutate` now patches in place (rather than invalidates), so
 * comparing it against an independently-reimplemented "from scratch"
 * materialization exercises the cache-patch path directly; a live `observe`
 * stream additionally exercises the `LiveView`-folding-from-`Patch`-ops path.
 *
 * A seeded PRNG (not `fast-check`, not a project dependency) drives
 * reproducible randomized interleavings across many seeds.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import { MutationRejected } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import type { Mutation } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { defined } from "./defined.js";
import { idOf } from "./shapes.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const PutArgs = Schema.Struct({ id: Schema.String, value: Schema.Finite });
type PutArgs = typeof PutArgs.Type;
interface IdArgs {
  readonly id: string;
}

const MoveArgs = Schema.Struct({ from: Schema.String, to: Schema.String });
type MoveArgs = typeof MoveArgs.Type;

const asPut = Schema.decodeUnknownSync(PutArgs);
const asMove = Schema.decodeUnknownSync(MoveArgs);

const moveLocal = (args: MoveArgs, writer: Mutator.LocalWriter) =>
  writer
    .get("todos", RowId.make(args.from))
    .pipe(
      Effect.flatMap((current) =>
        current === undefined
          ? Effect.void
          : writer
              .del("todos", RowId.make(args.from))
              .pipe(Effect.andThen(writer.put("todos", RowId.make(args.to), current)))
      )
    );
/** A row's current value: the number a put or bump wrote, absent before the first. */
const asStored = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Finite));

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/put", Schema.Unknown),
    local: (args: PutArgs, writer) => writer.put("todos", RowId.make(args.id), args.value),
  },
  {
    mutator: Mutator.make("todo/del", Schema.Unknown),
    local: (args: IdArgs, writer) => writer.del("todos", RowId.make(args.id)),
  },
  {
    // Read-modify-write: exercises `writer.get` through the tracked-write path.
    mutator: Mutator.make("todo/bump", Schema.Unknown),
    local: (args: IdArgs, writer) =>
      writer
        .get("todos", RowId.make(args.id))
        .pipe(
          Effect.flatMap((current) =>
            writer.put("todos", RowId.make(args.id), (asStored(current) ?? 0) + 1)
          )
        ),
  },
  {
    // Writes depend on a read of another row: moves `from`'s value to `to`
    // when `from` exists. Over different confirmed rows it writes different
    // rows, which a pull's rebase must patch on both sides.
    mutator: Mutator.make("todo/move", Schema.Unknown),
    local: (args: MoveArgs, writer) => moveLocal(args, writer),
  },
  {
    // Applies optimistically like `todo/put`, but the backend always
    // permanently rejects it — exercises the reject/drop-the-overlay path.
    mutator: Mutator.make("todo/reject", Schema.Unknown),
    local: (args: PutArgs, writer) => writer.put("todos", RowId.make(args.id), args.value),
  },
]);

const backendHandlers = {
  "todo/put": (args, writer) =>
    Effect.asVoid(writer.put("todos", RowId.make(asPut(args).id), asPut(args).value)),
  "todo/del": (args, writer) => Effect.asVoid(writer.del("todos", RowId.make(idOf(args)))),
  "todo/bump": (args, writer) =>
    writer
      .get("todos", RowId.make(idOf(args)))
      .pipe(
        Effect.flatMap((current) =>
          writer.put("todos", RowId.make(idOf(args)), (asStored(current) ?? 0) + 1)
        )
      ),
  "todo/move": (args, writer) =>
    writer
      .get("todos", RowId.make(asMove(args).from))
      .pipe(
        Effect.flatMap((current) =>
          current === undefined
            ? Effect.void
            : writer
                .del("todos", RowId.make(asMove(args).from))
                .pipe(Effect.andThen(writer.put("todos", RowId.make(asMove(args).to), current)))
        )
      ),
  "todo/reject": () => Effect.fail(new MutationRejected({ reason: "property test rejection" })),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const makeServer = Effect.fn("makeServer")(function* (): Effect.fn.Return<
  ServerHandler,
  never,
  Scope.Scope
> {
  const backend = yield* MemoryBackend.make(backendHandlers);
  const cvrStore = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvrStore),
    Effect.provideService(InvalidationBus.InvalidationBus, bus)
  );
});

const makeEngine = (handler: ServerHandler, store: ClientStore, group: string) =>
  ClientEngineModule.make({
    clientId: group,
    clientGroupId: ClientGroupId.make(group),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore, store),
    Effect.provideServiceEffect(ClientTransport, makeInMemory(handler, ClientGroupId.make(group)))
  );

const allTodos = Subset.make({ collection: "todos" });

// Deterministic PRNG (mulberry32) — not a project dependency, just enough for
// reproducible randomized interleavings across many seeds.
const mulberry32 = (seed: number) => {
  let shifted = seed >>> 0;
  return () => {
    shifted = (shifted + 0x6d2b79f5) | 0;
    let product = Math.imul(shifted ^ (shifted >>> 15), 1 | shifted);
    product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product;
    return ((product ^ (product >>> 14)) >>> 0) / 4294967296;
  };
};

type Step =
  | { readonly kind: "put"; readonly id: string; readonly value: number }
  | { readonly kind: "del"; readonly id: string }
  | { readonly kind: "bump"; readonly id: string }
  | { readonly kind: "reject"; readonly id: string; readonly value: number }
  | { readonly kind: "move"; readonly from: string; readonly to: string }
  | { readonly kind: "remote"; readonly id: string; readonly value: number }
  | { readonly kind: "remoteDel"; readonly id: string }
  | { readonly kind: "push" }
  | { readonly kind: "pull" };

const randomStep = (rng: () => number, ids: ReadonlyArray<string>): Step => {
  const rngValue = rng();
  const id = defined(ids[Math.floor(rng() * ids.length)]);
  const value = Math.floor(rng() * 1000);
  const other = defined(ids[Math.floor(rng() * ids.length)]);
  if (rngValue < 0.2) return { kind: "put", id, value };
  if (rngValue < 0.3) return { kind: "del", id };
  if (rngValue < 0.4) return { kind: "bump", id };
  if (rngValue < 0.45) return { kind: "reject", id, value };
  if (rngValue < 0.6) return { kind: "move", from: id, to: other };
  if (rngValue < 0.68) return { kind: "remote", id, value };
  if (rngValue < 0.76) return { kind: "remoteDel", id };
  if (rngValue < 0.88) return { kind: "push" };
  return { kind: "pull" };
};

const runStep = (
  engine: ClientEngineModule.ClientEngine,
  step: Step,
  other: Option.Option<ClientEngineModule.ClientEngine>
) =>
  Match.value(step).pipe(
    Match.discriminator("kind")("put", (put) =>
      engine.mutate("todo/put", { id: put.id, value: put.value })
    ),
    Match.discriminator("kind")("del", (del) => engine.mutate("todo/del", { id: del.id })),
    Match.discriminator("kind")("bump", (bump) => engine.mutate("todo/bump", { id: bump.id })),
    Match.discriminator("kind")("reject", (reject) =>
      engine.mutate("todo/reject", { id: reject.id, value: reject.value })
    ),
    Match.discriminator("kind")("move", (move) =>
      engine.mutate("todo/move", { from: move.from, to: move.to })
    ),
    // Another client's write, which only the next pull brings here.
    Match.discriminator("kind")("remote", (remote) =>
      Option.match(other, {
        onNone: () => Effect.void,
        onSome: (writer) =>
          writer
            .mutate("todo/put", { id: remote.id, value: remote.value })
            .pipe(Effect.andThen(writer.push)),
      })
    ),
    Match.discriminator("kind")("remoteDel", (remote) =>
      Option.match(other, {
        onNone: () => Effect.void,
        onSome: (writer) =>
          writer.mutate("todo/del", { id: remote.id }).pipe(Effect.andThen(writer.push)),
      })
    ),
    Match.discriminator("kind")("push", () => engine.push),
    Match.discriminator("kind")("pull", () => engine.pull),
    Match.exhaustive
  );

// Independently re-derives "confirmed rows + acknowledged-but-unpulled tail +
// pending journal, replayed on top" straight from the public `ClientStore`
// surface and the mutator registry's local handlers — deliberately not calling
// into `ClientEngine`'s private `computeOverlay`, so it is a genuine oracle for
// what the engine's delta-maintained cache should equal.
const referenceOverlay = (store: ClientStore, tail: ReadonlyArray<Mutation>) =>
  Effect.gen(function* () {
    const rows = MutableHashMap.empty<string, unknown>();
    Array.forEach(yield* store.listRows("todos"), (row) => {
      MutableHashMap.set(rows, row.id, row.value);
    });
    const writer = {
      put: (_collection: string, id: string, value: unknown) =>
        Effect.sync(() => MutableHashMap.set(rows, id, value)),
      del: (_collection: string, id: string) => Effect.sync(() => MutableHashMap.remove(rows, id)),
      get: (_collection: string, id: string) =>
        Effect.sync(() => Option.getOrUndefined(MutableHashMap.get(rows, id))),
    };
    yield* Effect.forEach(
      [...tail, ...(yield* store.pendingMutations)],
      (mutation) =>
        Effect.gen(function* () {
          const handler = mutators.handlers.get(mutation.mutator);
          if (handler === undefined) return;
          yield* handler(mutation.args, writer);
        }),
      { concurrency: 1, discard: true }
    );

    return rows;
  });

const byId = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]) =>
  left < right ? -1 : left > right ? 1 : 0;

const sortRows = (rows: ReadonlyArray<{ readonly id: string; readonly value: unknown }>) =>
  rows.map((row) => [row.id, row.value] as const).toSorted(byId);

const sortMap = (map: MutableHashMap.MutableHashMap<string, unknown>) => [...map].toSorted(byId);

/**
 * Run one step and track the acknowledged-but-unpulled tail. A push
 * trims the entries the backend applied from the journal; those stay overlaid
 * until a pull reports them, so the oracle takes them from the journal's
 * trims (the store does not hold the tail). A permanent rejection was not
 * applied, so it is never tail. A pull reports everything applied, so it
 * empties the tail.
 */
const runTracked = (
  engine: ClientEngineModule.ClientEngine,
  store: ClientStore,
  tail: Ref.Ref<ReadonlyArray<Mutation>>,
  step: Step,
  other: Option.Option<ClientEngineModule.ClientEngine> = Option.none()
) =>
  Effect.gen(function* () {
    const before = yield* store.pendingMutations;
    yield* runStep(engine, step, other);
    if (step.kind === "pull") yield* Ref.set(tail, []);
    if (step.kind !== "push") return;
    const remaining = HashSet.fromIterable(
      (yield* store.pendingMutations).map((pendingMutation) => pendingMutation.mutationId)
    );
    const applied = before.filter(
      (match) => !HashSet.has(remaining, match.mutationId) && match.mutator !== "todo/reject"
    );
    yield* Ref.update(tail, (current) => [...current, ...applied]);
  });

const SEEDS = 15;
const STEPS_PER_SEED = 25;
const IDS = ["a", "b", "c", "d"];

describe("optimistic overlay delta-maintenance property", () => {
  it.effect(
    `the cache (via engine.query) matches a from-scratch materialization after every step, across ${SEEDS} randomized mutate/push/pull/reject interleavings`,
    () =>
      Effect.forEach(
        Array.range(1, SEEDS),
        (seed) =>
          Effect.gen(function* () {
            const rng = mulberry32(seed * 7919);
            const handler = yield* makeServer();
            const store = yield* ClientStoreModule.makeMemory;
            const engine = yield* makeEngine(handler, store, `seed-${seed}`);
            yield* engine.subscribe(allTodos);
            const tail = yield* Ref.make<ReadonlyArray<Mutation>>([]);

            yield* Effect.forEach(
              Array.range(0, STEPS_PER_SEED - 1),
              (step) =>
                Effect.gen(function* () {
                  yield* runTracked(engine, store, tail, randomStep(rng, IDS));
                  const actual = sortRows(yield* engine.query(allTodos));
                  const expected = sortMap(yield* referenceOverlay(store, yield* Ref.get(tail)));
                  expect(actual, `seed ${seed}, step ${step}`).toEqual(expected);
                }),
              { concurrency: 1, discard: true }
            );
          }),
        { concurrency: 1, discard: true }
      )
  );

  // `observe`'s changes flow through the change PubSub on a background fibre,
  // so the test clock is advanced past a settle window before each check.
  it.effect(
    "an observer's incrementally-folded LiveView matches the from-scratch materialization after a randomized run",
    () =>
      Effect.forEach(
        Array.range(1, 12),
        (seed) =>
          Effect.gen(function* () {
            const rng = mulberry32(seed * 104729);
            const handler = yield* makeServer();
            const store = yield* ClientStoreModule.makeMemory;
            const engine = yield* makeEngine(handler, store, `observer-seed-${seed}`);
            const other = yield* makeEngine(
              handler,
              yield* ClientStoreModule.makeMemory,
              `observer-other-${seed}`
            );
            yield* engine.subscribe(allTodos);

            const latest = yield* Ref.make<ReadonlyArray<{ id: string; value: unknown }>>([]);
            yield* Effect.forkScoped(
              Stream.runForEach(engine.observe(allTodos), (rows) => Ref.set(latest, rows))
            );
            // A window over the rows' values: a patch must refill it as a rebuild would.
            const top = Subset.make({
              collection: "todos",
              orderBy: [{ field: "value", direction: "desc" }],
              limit: 2,
            });
            const latestTop = yield* Ref.make<ReadonlyArray<{ id: string; value: unknown }>>([]);
            yield* Effect.forkScoped(
              Stream.runForEach(engine.observe(top), (rows) => Ref.set(latestTop, rows))
            );
            yield* TestClock.adjust(Duration.millis(20));

            const tail = yield* Ref.make<ReadonlyArray<Mutation>>([]);
            yield* Effect.forEach(
              Array.range(0, 39),
              (step) =>
                Effect.gen(function* () {
                  yield* runTracked(engine, store, tail, randomStep(rng, IDS), Option.some(other));
                  yield* TestClock.adjust(Duration.millis(20));
                  const reference = sortMap(yield* referenceOverlay(store, yield* Ref.get(tail)));
                  expect(sortRows(yield* Ref.get(latest)), `seed ${seed}, step ${step}`).toEqual(
                    reference
                  );
                  // The remote writes reach the view through the pull's patch, not a re-read.
                  expect(
                    sortRows(yield* engine.query(allTodos)),
                    `seed ${seed}, step ${step}`
                  ).toEqual(reference);
                  expect(
                    (yield* Ref.get(latestTop)).map((row) => row.id),
                    `seed ${seed}, step ${step}`
                  ).toEqual((yield* engine.query(top)).map((row) => row.id));
                }),
              { concurrency: 1, discard: true }
            );
          }),
        { concurrency: 1, discard: true }
      )
  );

  it.effect(
    "a pull that makes a pending mutation write other rows patches them into an observer",
    () =>
      Effect.gen(function* () {
        const handler = yield* makeServer();
        const store = yield* ClientStoreModule.makeMemory;
        const engine = yield* makeEngine(handler, store, "move-reader");
        const other = yield* makeEngine(handler, yield* ClientStoreModule.makeMemory, "move-other");
        yield* engine.subscribe(allTodos);
        const latest = yield* Ref.make<ReadonlyArray<{ id: string; value: unknown }>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(engine.observe(allTodos), (rows) => Ref.set(latest, rows))
        );
        yield* TestClock.adjust(Duration.millis(20));

        // Pending here: a move from a row this client does not have yet, so
        // its overlay writes nothing.
        yield* engine.mutate("todo/put", { id: "c", value: 1 });
        yield* engine.mutate("todo/move", { from: "a", to: "b" });
        yield* other.mutate("todo/put", { id: "a", value: 7 });
        yield* other.push;
        // The pull brings "a", and the replayed move now moves it to "b".
        yield* engine.pull;
        yield* TestClock.adjust(Duration.millis(20));
        expect(sortRows(yield* Ref.get(latest))).toEqual([
          ["b", 7],
          ["c", 1],
        ]);
      })
  );
});
