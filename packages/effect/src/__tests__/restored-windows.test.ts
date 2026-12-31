/**
 * The windows the stored cookie's pull sent survive a restart (ADR-0029 amendment): a
 * restarted engine counts a window among them as pulled before any pull, so a covered read is
 * answered from the replica offline. They are written with the cookie and cleared with it.
 */
import { describe, expect, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { KeyValueStore } from "effect/persistence";
import { AtomicKeyValue } from "../AtomicKeyValue.js";
import * as Client from "../Client.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as ClientView from "../ClientView.js";
import { StoreError, TransportError } from "../Errors.js";
import * as Identity from "../Identity.js";
import * as Mutator from "../Mutator.js";
import * as Node from "../Node.js";
import type { PatchOp, PullRequest, PullResponse } from "../Protocol.js";
import * as Subset from "../Subset.js";
import { ClientTransport } from "../Transport.js";
import { TestFailure } from "./test-failure.js";
import { ClientGroupId, RowId } from "../Protocol.js";

const Product = Node.make("products", { attributes: { name: Schema.String } });
const Seller = Node.make("sellers", { attributes: { name: Schema.String } });
const nodes = Node.registry([Product, Seller]);
const products = { collection: "products" };
const sellers = { collection: "sellers" };

const put = (collection: string, id: string): PatchOp => ({
  _tag: "Put",
  collection,
  id: RowId.make(id),
  version: 1,
  value: { id, name: id },
});

/** A transport whose pulls answer from `answer`, numbered from 1; pushes are not part of these tests. */
const transportOf = (
  answer: (request: PullRequest, call: number) => Effect.Effect<PullResponse, TransportError>
): ClientTransport => {
  let calls = 0;
  return {
    push: () => Effect.die(new TestFailure({ message: "push is not part of this test" })),
    pull: (request) => {
      calls += 1;
      return answer(request, calls);
    },
    pokes: Stream.empty,
    status: Effect.succeed("disconnected"),
    statusChanges: Stream.empty,
  };
};

const online = () =>
  transportOf((_, call) =>
    Effect.succeed({
      cookie: `cvr-${call}`,
      patch: call === 1 ? [put("products", "p-1"), put("sellers", "s-1")] : [],
      lastMutationIds: {},
    })
  );
const offline = () => transportOf(() => Effect.fail(new TransportError({ message: "offline" })));

const engineOver = (store: ClientStore, transport: ClientTransport) =>
  ClientEngineModule.make({
    clientId: "client-924",
    clientGroupId: ClientGroupId.make("group-924"),
    mutators: Mutator.registry([]),
  }).pipe(
    Effect.provideService(ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );

/** A client over `store`: the view's marks are the ones under test. */
const clientOver = (store: ClientStore, transport: ClientTransport) =>
  Effect.gen(function* () {
    const engine = yield* engineOver(store, transport);

    const client = Client.fromView(nodes, ClientView.fromEngine(engine));
    return { engine, client };
  });

/** A batch that applies its operations in turn: enough to take the store's batch path. */
const sequentialBatch = (kv: KeyValueStore.KeyValueStore) =>
  AtomicKeyValue.of({
    apply: (ops) =>
      Effect.forEach(
        ops,
        (op) => (Predicate.isTagged(op, "Set") ? kv.set(op.key, op.value) : kv.remove(op.key)),
        { concurrency: 1, discard: true }
      ).pipe(Effect.mapError((cause) => new StoreError({ message: "batch failed", cause }))),
  });

/** Open a key-value store over the context's `KeyValueStore`, on the batch path or the record path. */
const openStore = (path: "batch" | "record", options?: ClientStoreModule.KeyValueOptions) =>
  Effect.gen(function* () {
    const kv = yield* KeyValueStore.KeyValueStore;
    const open = ClientStoreModule.makeKeyValue(options);
    return yield* path === "batch"
      ? open.pipe(Effect.provideService(AtomicKeyValue, sequentialBatch(kv)))
      : open;
  });

const productWindow = Subset.hash(Subset.make(products));

describe("windows restored across a restart", () => {
  Array.forEach(["batch", "record"] as const, (path) => {
    layer(KeyValueStore.layerMemory)((scoped) => {
      scoped.effect(
        `a restarted client counts the stored cookie's windows as pulled (${path} path)`,
        () =>
          Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const store = yield* openStore(path);
                const { engine, client } = yield* clientOver(store, online());
                yield* client.subscribe(products);
                yield* engine.pull;
                expect(yield* store.getPulledWindows ?? Effect.succeed([])).toEqual([
                  productWindow,
                ]);
              })
            );

            // The restart: a new store and engine over the same durable state, and no network.
            yield* Effect.scoped(
              Effect.gen(function* () {
                const store = yield* openStore(path);
                const { client } = yield* clientOver(store, offline());
                yield* client.subscribe(products);
                yield* client.subscribe(sellers);
                // The products window was sent by the stored cookie's pull; the sellers window was not.
                expect((yield* client.coverageOf(products))._tag).toBe("Covered");
                expect((yield* client.coverageOf(sellers))._tag).toBe("Uncovered");
                const answer = yield* client.answer(products);
                expect(answer.completeness).toBe("complete");
                expect(answer.rows.map((row) => row.id)).toEqual(["p-1"]);
              })
            );
          })
      );
    });
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("a window held while a pull is in flight is not restored", () =>
      Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* openStore("record");
            const { engine, client } = yield* clientOver(store, online());
            yield* client.subscribe(products);
            yield* engine.pull;
          })
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const issued = yield* Deferred.make<void>();
            const release = yield* Deferred.make<PullResponse, TransportError>();
            const gated = transportOf(() =>
              Deferred.succeed(issued, undefined).pipe(Effect.andThen(Deferred.await(release)))
            );
            const store = yield* openStore("record");
            const { engine, client } = yield* clientOver(store, gated);
            // The in-flight pull did not send the window, so its patch may drop the window's rows.
            const inFlight = yield* Effect.forkChild(engine.pull);
            yield* Deferred.await(issued);
            yield* client.subscribe(products);
            expect((yield* client.coverageOf(products))._tag).toBe("Uncovered");
            yield* Deferred.fail(release, new TransportError({ message: "offline" }));
            yield* Fiber.await(inFlight);
          })
        );
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("an identity reset forgets the windows with the cookie", () =>
      Effect.gen(function* () {
        const alice: Identity.Fingerprint = "alice";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* openStore("record", { identity: alice });
            const { engine, client } = yield* clientOver(store, online());
            yield* client.subscribe(products);
            yield* engine.pull;
            yield* engine.reset("bob");
            expect(yield* store.getCookie).toBeUndefined();
            expect(yield* store.getPulledWindows ?? Effect.succeed([])).toEqual([]);
            expect((yield* engine.pullCounts).restored.size).toBe(0);
          })
        );
      })
    );
  });
});

describe("the stored windows", () => {
  const stores = {
    memory: ClientStoreModule.makeMemory,
    keyValue: openStore("record"),
  };
  Array.forEach(Record.toEntries(stores), ([name, open]) => {
    layer(KeyValueStore.layerMemory)((scoped) => {
      scoped.effect(`go with the cookie, the rows and a patch's Clear (${name})`, () =>
        Effect.gen(function* () {
          const store = yield* open;
          const windowsOf = store.getPulledWindows ?? Effect.succeed([]);
          yield* store.setCookie("cvr-1", ["a", "b"]);
          expect(yield* windowsOf).toEqual(["a", "b"]);
          // A cookie written without windows, as hydration writes one, leaves none.
          yield* store.setCookie("cvr-2");
          expect(yield* windowsOf).toEqual([]);
          yield* store.setCookie("cvr-3", ["a"]);
          yield* store.clearCookie;
          expect(yield* windowsOf).toEqual([]);
          yield* store.setCookie("cvr-4", ["a"]);
          yield* store.clearRows;
          expect(yield* windowsOf).toEqual([]);
          yield* store.setCookie("cvr-5", ["a"]);
          yield* store.applyRowOps([{ _tag: "Clear" }]);
          expect(yield* windowsOf).toEqual([]);
        })
      );
    });
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("are disowned by a cookie written beside them by an older engine", () =>
      Effect.gen(function* () {
        const store = yield* openStore("record");
        yield* store.setCookie("cvr-1", ["a"]);
        // An engine that predates the windows writes the cookie key alone.
        const kv = yield* KeyValueStore.KeyValueStore;
        expect(yield* kv.get("legation/cookie")).toBe("cvr-1");
        yield* kv.set("legation/cookie", "cvr-2");
        expect(yield* store.getPulledWindows ?? Effect.succeed([])).toEqual([]);
      })
    );
  });
});
