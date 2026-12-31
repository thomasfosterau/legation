/**
 * The probe page `opfs-sqlite-browser.test.ts` and `opfs-sqlite.bench.ts` drive in Chromium: the
 * shared `ClientStore` conformance cases, a durability check across worker restarts, and timings of
 * the OPFS SQLite store against the IndexedDB store, exposed on `globalThis.legation`.
 */
import { ClientStore, type StoreError } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as IndexedDbClientStore from "../../IndexedDbClientStore.js";
import * as OpfsSqliteClientStore from "../../OpfsSqliteClientStore.js";
import { cases } from "../client-store-conformance.js";
import { measureLock } from "./account-lock.js";
import { lockAndUnlock, refusal } from "./passkey.js";
import { withLayer } from "../with-layer.js";

/** A dedicated worker serving the OPFS database `file`, terminated with the scope. */
const spawn = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(
      () =>
        new Worker(new URL("./sqlite-worker.ts", import.meta.url), { type: "module", name: file })
    ),
    (worker) => Effect.sync(() => worker.terminate())
  );

/** A store over a fresh port to `worker`, each time the layer is built. */
const over = (worker: Worker) =>
  Layer.unwrap(
    Effect.sync(() => OpfsSqliteClientStore.layer(OpfsSqliteClientStore.connect(worker)))
  );

interface Outcome {
  readonly store: string;
  readonly name: string;
  readonly failure: string;
}

const outcome = <E>(store: string, name: string, run: Effect.Effect<void, E>) =>
  Effect.match(run, {
    onSuccess: (): Outcome => ({ store, name, failure: "" }),
    onFailure: (error): Outcome => ({ store, name, failure: String(error) }),
  });

const conformance = Effect.forEach(
  cases,
  (conformanceCase, index) =>
    Effect.zipWith(
      outcome(
        "opfs-sqlite",
        conformanceCase.name,
        Effect.scoped(
          Effect.flatMap(spawn(`conformance-${index}.sqlite3`), (worker) =>
            conformanceCase.run(over(worker))
          )
        )
      ),
      outcome(
        "indexeddb",
        conformanceCase.name,
        conformanceCase.run(IndexedDbClientStore.layerWindow({ database: `conformance-${index}` }))
      ),
      Array.make
    ),
  { concurrency: 1 }
).pipe(Effect.map(Array.flatten));

const RowId = (id: string) => Protocol.RowId.make(id);

/** Rows written by one worker, then read by another over the same file after the first stopped. */
const durability = Effect.fn("durability")(function* () {
  const file = "durability.sqlite3";
  yield* Effect.scoped(
    Effect.flatMap(spawn(file), (worker) =>
      Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;
        yield* store.applyRowOps(
          Array.makeBy(100, (index) => ({
            _tag: "Put" as const,
            collection: "todo",
            id: RowId(`${index}`),
            version: "1",
            value: { n: index },
          }))
        );
        yield* store.setCookie("after-100");
      }).pipe(withLayer(over(worker)))
    )
  );
  return yield* Effect.scoped(
    Effect.flatMap(spawn(file), (worker) =>
      Effect.gen(function* () {
        const store = yield* ClientStore.ClientStore;

        return { rows: (yield* store.listRows("todo")).length, cookie: yield* store.getCookie };
      }).pipe(withLayer(over(worker)))
    )
  );
});

// ─── Measurements ─────────────────────────────────────────────────────────────

const WORDS = ["alpha", "bravo", "charlie", "Ångström", "naïve", "𝒳-ray", "東京"];

const row = (count: number, version: number): Protocol.PatchOp => ({
  _tag: "Put",
  collection: "items",
  id: RowId(`item-${String(count).padStart(6, "0")}`),
  version: String(version),
  value: {
    name: `${WORDS[count % WORDS.length] ?? ""} ${count}`,
    qty: count % 1000,
    tags: [WORDS[(count * 7) % WORDS.length] ?? ""],
    updatedAt: 1_700_000_000_000 + count,
  },
});

/** How long `self` took, in milliseconds to one decimal place. */
const millis = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.timed(self), ([duration]) => Math.round(Duration.toMillis(duration) * 10) / 10);

const median = (samples: ReadonlyArray<number>) =>
  Option.getOrElse(
    Array.get(Array.sort(samples, Order.Number), Math.floor(samples.length / 2)),
    () => Number.NaN
  );

/** A store, opened twice over the same data: `open` is a cold start of it. */
interface Subject {
  readonly label: string;
  readonly open: Layer.Layer<ClientStore.ClientStore, StoreError>;
}

/**
 * A pull's write as the engine makes it: one `commitPull` (rows, cookie and journal trim in one
 * batch) where the store has the atomic seam, as both stores here do, else `applyRowOps`.
 */
const pull = (store: ClientStore.ClientStore, patch: ReadonlyArray<Protocol.PatchOp>) =>
  store.commitPull === undefined
    ? store.applyRowOps(patch)
    : store.commitPull({ lastMutationIds: {}, cookie: `c${patch.length}`, patch });

const pulls = (size: number, times: number, start: number) =>
  Effect.gen(function* () {
    const store = yield* ClientStore.ClientStore;
    const samples = yield* Effect.forEach(
      Array.range(1, times),
      (round) =>
        millis(
          pull(
            store,
            Array.makeBy(size, (index) => row((index * 37 + round) % start, round + 1))
          )
        ),
      { concurrency: 1 }
    );

    return median(samples);
  });

const measureOne = (subject: Subject, rows: number) =>
  Effect.gen(function* () {
    const seed = yield* millis(
      Effect.flatMap(ClientStore.ClientStore, (store) =>
        pull(
          store,
          Array.makeBy(rows, (index) => row(index, 1))
        )
      ).pipe(withLayer(subject.open))
    );
    const coldLoad = yield* millis(
      Effect.flatMap(ClientStore.ClientStore, (store) => store.listRows("items")).pipe(
        withLayer(subject.open)
      )
    );
    const [one, hundred, thousand, point] = yield* Effect.gen(function* () {
      const store = yield* ClientStore.ClientStore;

      return [
        yield* pulls(1, 21, rows),
        yield* pulls(100, 9, rows),
        yield* pulls(1000, 5, rows),
        median(
          yield* Effect.forEach(
            Array.range(1, 51),
            (count) =>
              millis(store.getRow("items", RowId(`item-${String(count * 13).padStart(6, "0")}`))),
            { concurrency: 1 }
          )
        ),
      ] as const;
    }).pipe(withLayer(subject.open));

    return {
      store: subject.label,
      rows,
      "seed (1 pull of every row) ms": seed,
      "cold start + listRows ms": coldLoad,
      "1-op pull ms": one,
      "100-op pull ms": hundred,
      "1000-op pull ms": thousand,
      "getRow ms": point,
    };
  });

const measure = (rows: number) =>
  Effect.gen(function* () {
    const indexedDb = yield* measureOne(
      {
        label: "IndexedDbClientStore",
        open: IndexedDbClientStore.layerWindow({ database: `measure-${rows}` }),
      },
      rows
    );
    const sqlite = yield* Effect.scoped(
      Effect.flatMap(spawn(`measure-${rows}.sqlite3`), (worker) =>
        measureOne({ label: "OpfsSqliteClientStore (worker)", open: over(worker) }, rows)
      )
    );
    // A cold start of the SQLite store includes the worker and its wasm, which `over` reuses.
    const workerStart = yield* millis(
      Effect.scoped(
        Effect.flatMap(spawn(`measure-${rows}.sqlite3`), (worker) =>
          Effect.flatMap(ClientStore.ClientStore, (store) => store.listRows("items")).pipe(
            withLayer(over(worker))
          )
        )
      )
    );

    return [indexedDb, { ...sqlite, "new worker + listRows ms": workerStart }];
  });

Object.assign(globalThis, {
  legation: {
    conformance: () => Effect.runPromise(conformance),
    durability: () => Effect.runPromise(durability()),
    passkey: () => Effect.runPromise(lockAndUnlock),
    passkeyRefusal: () => Effect.runPromise(refusal),
    measureLock: (rows: number) => Effect.runPromise(measureLock(rows)),
    measure: (rows: number) => Effect.runPromise(measure(rows)),
  },
});
