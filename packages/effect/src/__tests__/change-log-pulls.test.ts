/**
 * Change-log pulls (ADR-0040): a pull presenting a cookie re-evaluates only
 * the subscriptions whose collections (or `Exists`-joined collections) were
 * written since the CVR's position, and reuses the stored answers of the rest.
 */
import { describe, expect, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { KeyValueStore } from "effect/persistence";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import * as Defined from "../Defined.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as RowPredicate from "../Predicate.js";
import { ClientGroupId, MutationId, type PatchOp, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import type { ServerHandler } from "../Transport.js";

const put = Mutator.make(
  "row/put",
  Schema.Struct({ collection: Schema.String, id: Schema.String, owner: Schema.String })
);

const todos = Subset.make({ collection: "todos", limit: 1 });
const notes = Subset.make({ collection: "notes" });
const owners = Subset.make({ collection: "owners" });
const withNotes = RowPredicate.exists({
  collection: "notes",
  localField: "id",
  foreignField: "owner",
});

/** A memory backend whose evaluations record the collections they read. */
const countingServer = Effect.fn("countingServer")(function* (options: {
  readonly changeLog: boolean;
}) {
  const inner = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(put, (args, backendWriter) =>
        backendWriter.put(args.collection, RowId.make(args.id), { id: args.id, owner: args.owner })
      ),
    ])
  );
  const evaluated = yield* Ref.make<ReadonlyArray<string>>([]);
  const record = (subsets: ReadonlyArray<Subset.Subset>) =>
    Ref.update(evaluated, (seen) => [
      ...seen,
      ...Array.map(subsets, (subset) => subset.collection),
    ]);
  const { changeLog, ...rest } = inner;
  const backend: Backend = {
    ...rest,
    evaluate: (context, subset) =>
      record([subset]).pipe(Effect.andThen(inner.evaluate(context, subset))),
    evaluateMany: undefined,
    evaluateCounted: (context, subsets) =>
      record(subsets).pipe(
        Effect.andThen(
          inner.evaluateCounted === undefined
            ? Effect.die("the memory backend counts")
            : inner.evaluateCounted(context, subsets)
        )
      ),
    ...Defined.fields({ changeLog: options.changeLog ? changeLog : undefined }),
  };
  const store = yield* Cvr.makeKeyValueStore();
  const read = yield* Ref.make<ReadonlyArray<string>>([]);
  const cvrStore: Cvr.CvrStore = {
    ...store,
    get: (cookie) =>
      Ref.update(read, (seen) => [...seen, cookie]).pipe(Effect.andThen(store.get(cookie))),
  };
  const server = yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        {
          todos: Authorization.allowAll,
          notes: Authorization.allowAll,
          owners: () => Effect.succeed(withNotes),
        },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvrStore),
    Effect.provideServiceEffect(InvalidationBus.InvalidationBus, InvalidationBus.makeInProcess)
  );

  const takeEvaluated = Ref.getAndSet(evaluated, []);
  return { server, takeEvaluated, takeRead: Ref.getAndSet(read, []) };
});

let nextId = 0;
const write = (server: ServerHandler, collection: string, id: string, owner = "o1") =>
  server.handlePush({
    clientGroupId: ClientGroupId.make("g"),
    mutations: [
      {
        clientId: "c",
        mutationId: MutationId.make((nextId += 1)),
        mutator: put.name,
        args: { collection, id, owner },
        createdAt: 0,
      },
    ],
  });

const pull = (
  server: ServerHandler,
  cookie: Option.Option<string>,
  subscriptions: ReadonlyArray<Subset.Subset>
) =>
  server.handlePull({
    clientGroupId: ClientGroupId.make("g"),
    cookie: Option.getOrUndefined(cookie),
    subscriptions,
  });

const putIds = (patch: ReadonlyArray<PatchOp>) =>
  Array.flatMap(patch, (op) =>
    Predicate.isTagged(op, "Put") ? [`${op.collection}/${op.id}`] : []
  );

const seed = Effect.fn("seed")(function* (server: ServerHandler) {
  nextId = 0;
  yield* write(server, "todos", "t1");
  yield* write(server, "todos", "t2");
  yield* write(server, "owners", "o1");
  yield* write(server, "owners", "o2");
});

describe("change-log pulls", () => {
  layer(KeyValueStore.layerMemory)((it) => {
    it.effect("re-evaluates only the subscriptions a write touched", () =>
      Effect.gen(function* () {
        const { server, takeEvaluated } = yield* countingServer({ changeLog: true });
        yield* seed(server);
        const first = yield* pull(server, Option.none(), [todos, notes]);
        expect(yield* takeEvaluated).toEqual(["todos", "notes"]);
        expect(first.totals).toEqual([2, 0]);

        yield* write(server, "notes", "n1");
        const second = yield* pull(server, Option.some(first.cookie), [todos, notes]);
        expect(yield* takeEvaluated).toEqual(["notes"]);
        expect(putIds(second.patch)).toEqual(["notes/n1"]);
        expect(second.patch.some((op) => Predicate.isTagged(op, "Del"))).toBe(false);
        // The reused subscription's total survives from the stored answer.
        expect(second.totals).toEqual([2, 1]);

        // Nothing written: nothing evaluated, nothing patched.
        const third = yield* pull(server, Option.some(second.cookie), [todos, notes]);
        expect(yield* takeEvaluated).toEqual([]);
        expect(third.patch).toEqual([]);
        expect(third.totals).toEqual([2, 1]);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((it) => {
    it.effect("a write to an Exists-joined collection re-evaluates the subscription", () =>
      Effect.gen(function* () {
        const { server, takeEvaluated } = yield* countingServer({ changeLog: true });
        yield* seed(server);
        const first = yield* pull(server, Option.none(), [todos, owners]);
        yield* takeEvaluated;
        expect(putIds(first.patch)).toEqual(["todos/t1"]);

        yield* write(server, "notes", "n1", "o2");
        const second = yield* pull(server, Option.some(first.cookie), [todos, owners]);
        expect(yield* takeEvaluated).toEqual(["owners"]);
        expect(putIds(second.patch)).toEqual(["owners/o2"]);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((it) => {
    it.effect("a changed subscription list evaluates only the new subscription", () =>
      Effect.gen(function* () {
        const { server, takeEvaluated } = yield* countingServer({ changeLog: true });
        yield* seed(server);
        const first = yield* pull(server, Option.none(), [todos]);
        yield* takeEvaluated;
        yield* pull(server, Option.some(first.cookie), [todos, notes]);
        expect(yield* takeEvaluated).toEqual(["notes"]);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((it) => {
    it.effect("without a change log every subscription is evaluated", () =>
      Effect.gen(function* () {
        const { server, takeEvaluated } = yield* countingServer({ changeLog: false });
        yield* seed(server);
        const first = yield* pull(server, Option.none(), [todos, notes]);
        yield* takeEvaluated;
        yield* write(server, "notes", "n1");
        const second = yield* pull(server, Option.some(first.cookie), [todos, notes]);
        expect(yield* takeEvaluated).toEqual(["todos", "notes"]);
        expect(putIds(second.patch)).toEqual(["notes/n1"]);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((it) => {
    it.effect("a CVR without a position (an older server's) evaluates everything", () =>
      Effect.gen(function* () {
        const { server: old, takeEvaluated: _ } = yield* countingServer({ changeLog: false });
        yield* seed(old);
        const first = yield* pull(old, Option.none(), [todos, notes]);
        // A new server over the same CVR storage, with a change log.
        const { server, takeEvaluated } = yield* countingServer({ changeLog: true });
        yield* seed(server);
        yield* pull(server, Option.some(first.cookie), [todos, notes]);
        expect(yield* takeEvaluated).toEqual(["todos", "notes"]);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((it) => {
    it.effect("an idle pull answers without reading the stored CVR", () =>
      Effect.gen(function* () {
        const { server, takeEvaluated, takeRead } = yield* countingServer({ changeLog: true });
        yield* seed(server);
        const first = yield* pull(server, Option.none(), [todos, notes]);
        yield* takeEvaluated;

        // A write to a collection nobody here reads still moves the watermark.
        yield* write(server, "owners", "o3");
        const idle = yield* pull(server, Option.some(first.cookie), [todos, notes]);
        expect(yield* takeRead).toEqual([]);
        expect(yield* takeEvaluated).toEqual([]);
        expect(idle).toEqual({
          cookie: first.cookie,
          patch: [],
          lastMutationIds: { c: 5 },
          totals: [2, 0],
        });

        // The position it kept is the first pull's, so the next write is not missed.
        yield* write(server, "notes", "n1");
        const changed = yield* pull(server, Option.some(first.cookie), [todos, notes]);
        expect(yield* takeRead).toEqual([first.cookie]);
        expect(putIds(changed.patch)).toEqual(["notes/n1"]);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((it) => {
    it.effect("a pull reads the CVR when the last view cannot answer it", () =>
      Effect.gen(function* () {
        const { server, takeRead } = yield* countingServer({ changeLog: true });
        yield* seed(server);
        yield* write(server, "notes", "n1");
        const first = yield* pull(server, Option.none(), [todos, notes]);

        // A dropped subscription: its rows leave the replica.
        const fewer = yield* pull(server, Option.some(first.cookie), [todos]);
        expect(yield* takeRead).toEqual([first.cookie]);
        expect(fewer.patch).toEqual([{ _tag: "Del", collection: "notes", id: "n1" }]);

        // Another cookie than the last one, from a client that lost the answer.
        const again = yield* pull(server, Option.some(first.cookie), [todos]);
        expect(yield* takeRead).toEqual([first.cookie]);
        expect(again.patch).toEqual(fewer.patch);

        // A server that has not served the group.
        const other = yield* countingServer({ changeLog: true });
        yield* pull(other.server, Option.some(again.cookie), [todos]);
        expect(yield* other.takeRead).toEqual([again.cookie]);
      })
    );

    it.effect("idle pulls read the CVR now and then, so its store sees it in use", () =>
      Effect.gen(function* () {
        const { server, takeRead } = yield* countingServer({ changeLog: true });
        yield* seed(server);
        const { cookie } = yield* pull(server, Option.none(), [todos]);
        const idle = pull(server, Option.some(cookie), [todos]);
        yield* TestClock.adjust("4 minutes");
        yield* idle;
        expect(yield* takeRead).toEqual([]);
        yield* TestClock.adjust("1 minute");
        yield* idle;
        expect(yield* takeRead).toEqual([cookie]);
        yield* idle;
        expect(yield* takeRead).toEqual([]);
      })
    );
  });
});
