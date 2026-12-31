/**
 * What a server pull costs when nothing changed and after a one-row write, by
 * the number of rows the group views, over the durable CVR store (an in-memory
 * key-value store, so no disk or network time).
 */
import { describe, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { medianMillis } from "./bench-engine.js";
import { report } from "./bench-report.js";

const SIZES = [1_000, 10_000, 50_000];
const SAMPLES = 7;
const all = Subset.make({ collection: "todos" });
const reader = ClientGroupId.make("reader");
const writer = ClientGroupId.make("writer");

/** Put the first `count` rows, stamped with `n`. */
const fill = Mutator.make("todo/fill", Schema.Struct({ count: Schema.Int, n: Schema.Int }));

const makeServer = Effect.fnUntraced(function* () {
  const storage = yield* Layer.build(KeyValueStore.layerMemory);
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(fill, ({ count, n: total }, tx) =>
        Effect.forEach(
          Array.makeBy(count, (index) => index),
          (rank) =>
            tx.put("todos", RowId.make(`r${rank}`), { rank, n: total, title: `Todo ${rank}` }),
          { concurrency: 1, discard: true }
        )
      ),
    ])
  );
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideServiceEffect(Cvr.CvrStore, Cvr.makeKeyValueStore()),
    Effect.provideServiceEffect(InvalidationBus.InvalidationBus, InvalidationBus.makeInProcess),
    Effect.provideContext(storage)
  );
});

const measure = Effect.fnUntraced(function* (rows: number) {
  const server = yield* makeServer();
  let writes = 0;
  const write = (count: number) =>
    Effect.suspend(() => {
      const total = ++writes;
      return server.handlePush({
        clientGroupId: writer,
        mutations: [
          {
            clientId: "writer",
            mutationId: MutationId.make(total),
            mutator: "todo/fill",
            args: { count, n: total },
            createdAt: 0,
          },
        ],
      });
    });
  yield* write(rows);
  let { cookie } = yield* server.handlePull({ clientGroupId: reader, subscriptions: [all] });
  const pull = Effect.suspend(() =>
    server.handlePull({ clientGroupId: reader, subscriptions: [all], cookie })
  ).pipe(
    Effect.tap((response) =>
      Effect.sync(() => {
        cookie = response.cookie;
      })
    )
  );
  const idle = yield* medianMillis(SAMPLES, Effect.void, pull);
  const changed = yield* medianMillis(SAMPLES, write(1), pull);

  return { "rows in view": rows, "idle pull (ms)": idle, "pull after a write (ms)": changed };
}, Effect.scoped);

describe("server pull", () => {
  // Live clock: the bench measures wall-clock time.
  it.live("idle and after a one-row write, by rows in view", () =>
    Effect.gen(function* () {
      yield* measure(1_000); // compile the paths before timing them
      const table = yield* Effect.forEach(SIZES, measure, { concurrency: 1 });
      yield* Effect.sync(() => report("Server pull by rows in view", table));
    })
  );
});
