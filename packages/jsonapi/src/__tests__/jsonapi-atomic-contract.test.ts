/**
 * JsonApiBackend contract test, atomic mode
 *
 * `BackendContract.verifyBackendContract` over `JsonApiBackend` pushing to a
 * real effect-jsonapi server: `Endpoint.operations` behind `HttpApiBuilder`
 * over an in-memory table, served in-process through a web handler that the
 * backend reaches as an `HttpClient`. The contract's own mutators (`put`,
 * `del`, `fail`, `reject`) are expressed as JSON:API writes through the
 * backend's `writes` seam; the server's rules make `reject` a 422 pointing at
 * the operation and `fail` a server fault (500).
 */
import { expect, layer, describe } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { awaitPromise } from "./await-promise.js";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { KeyValueStore } from "effect/persistence";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import {
  ApiError,
  Atomic,
  Document,
  Endpoint,
  Group,
  Handlers,
  Middleware,
  Resource,
} from "@thomasfosterau/effect-jsonapi";
import { BackendError, type Backend, type Mutation } from "@thomasfosterau/legation";
import { BackendContract, Subset, Defined, Protocol } from "@thomasfosterau/legation/internal";
import * as Convention from "../Convention.js";
import * as JsonApiBackend from "../JsonApiBackend.js";
import * as Ledger from "../Ledger.js";
import { flakyLedger } from "./flaky-ledger.js";
import { defined } from "./defined.js";
import { TestFailure } from "./test-failure.js";

// ─── The api ─────────────────────────────────────────────────────────────────

const COLLECTION = "contract";
const EVAL_COLLECTION = `${COLLECTION}_eval`;

// One attribute set covers everything the contract writes: `n` (rows),
// `rank`/`tag` (subset evaluation, whose generated corpus writes NULL and
// absent values under ADR-0028, so both are nullable and optional), plus the
// two server rules below.
const attributes = {
  n: Schema.optionalKey(Schema.Finite),
  rank: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  tag: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** A row the server refuses to store: a permanent rejection (422). */
  poison: Schema.optionalKey(Schema.Boolean),
  /** A row that makes the server fall over: a transient failure (500). */
  crash: Schema.optionalKey(Schema.Boolean),
  /**
   * The count-up probe (rule 11): the server reads `n`, parks at the named gate,
   * then stores `n + 1`. Never stored: it names the gate for this one update.
   */
  increment: Schema.optionalKey(Schema.String),
};
const Row = Resource.make(COLLECTION, { attributes });
const EvalRow = Resource.make(EVAL_COLLECTION, { attributes });
type Attributes = (typeof Row.Type)["attributes"];
type AnyResource = typeof Row.Type | typeof EvalRow.Type;

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  title: "Resource not found",
}) {}

/**
 * A 422 whose error objects point at the failed operation (`source.pointer`),
 * as the extension recommends. `ApiError.make` has no `source` member, so the
 * error is the error document schema itself, with its status.
 */
const OperationRejected = Document.ErrorDocument().pipe(HttpApiSchema.status(422));
type Rejection = (typeof OperationRejected)["Type"];
const rejection = (index: number, detail: string): Rejection => ({
  errors: [
    {
      status: "422",
      title: "Operation rejected",
      detail,
      source: { pointer: Atomic.operationPointer(index) },
    },
  ],
});

const readOnly = {
  endpoints: { create: false, update: false, delete: false },
  relationships: false,
  include: false,
  fields: false,
  sort: false,
  errors: [NotFound],
} as const;

/**
 * The request document this server accepts: its operations decoded one by one
 * by the handler (`decodeOperation`), so an `add` may carry the client id
 * `JsonApiBackend` sends. Since effect-jsonapi 0.18 the default request
 * document refuses a client-generated `data.id` with 403, and
 * `Endpoint.operations`' `payload` option is how an api that honours client
 * ids declares so.
 */
const ClientIdRequest = Schema.Struct({
  "atomic:operations": Schema.NonEmptyArray(Schema.Unknown),
});

/** One operation, as the default request document would decode it, without the add's client id. */
const decodeOperation = (raw: unknown): Effect.Effect<BatchOperation> => {
  const { id: _clientId, ...data } =
    Predicate.hasProperty(raw, "data") && Predicate.isObject(raw.data) ? raw.data : {};
  const withoutId = Predicate.hasProperty(raw, "op") && raw.op === "add" ? { ...raw, data } : raw;
  return Schema.decodeUnknownEffect(Atomic.Operations([Row, EvalRow]))(withoutId).pipe(
    Effect.orDie
  );
};

const api = HttpApi.make("contract")
  .add(Group.make(Row, ...Endpoint.resource(Row, readOnly)))
  .add(Group.make(EvalRow, ...Endpoint.resource(EvalRow, readOnly)))
  .add(
    Group.make(
      "operations",
      Endpoint.operations([Row, EvalRow], {
        error: OperationRejected,
        payload: ClientIdRequest,
      })
    )
  );

// ─── The server ──────────────────────────────────────────────────────────────

interface Stored {
  readonly type: string;
  readonly id: string;
  readonly attributes: Attributes;
}
type Table = MutableHashMap.MutableHashMap<string, Stored>;
type Store = MutableHashMap.MutableHashMap<string, Table>;

const tableOf = (store: Store, type: string): Table => {
  const existing = MutableHashMap.get(store, type);
  if (Option.isSome(existing)) return existing.value;
  const created = MutableHashMap.empty<string, Stored>();
  MutableHashMap.set(store, type, created);
  return created;
};

const contractResource = (row: Stored): typeof Row.Type => ({
  type: COLLECTION,
  id: Row.Id.make(row.id),
  attributes: row.attributes,
});
const evalResource = (row: Stored): typeof EvalRow.Type => ({
  type: EVAL_COLLECTION,
  id: EvalRow.Id.make(row.id),
  attributes: row.attributes,
});
const resourceOf = (row: Stored): AnyResource =>
  row.type === COLLECTION ? contractResource(row) : evalResource(row);

const rowsLive = (store: Store) =>
  HttpApiBuilder.group(api, COLLECTION, (handlers) =>
    handlers
      .handle("list", () =>
        Effect.succeed(
          Handlers.collection(
            [...MutableHashMap.values(tableOf(store, COLLECTION))].map(contractResource)
          )
        )
      )
      .handle("get", ({ params }) =>
        Effect.gen(function* () {
          const row = MutableHashMap.get(tableOf(store, COLLECTION), params.id);
          if (Option.isNone(row)) return yield* new NotFound();

          return Handlers.data(contractResource(row.value));
        })
      )
  );

const evalRowsLive = (store: Store) =>
  HttpApiBuilder.group(api, EVAL_COLLECTION, (handlers) =>
    handlers
      .handle("list", () =>
        Effect.succeed(
          Handlers.collection(
            [...MutableHashMap.values(tableOf(store, EVAL_COLLECTION))].map(evalResource)
          )
        )
      )
      .handle("get", ({ params }) =>
        Effect.gen(function* () {
          const row = MutableHashMap.get(tableOf(store, EVAL_COLLECTION), params.id);
          if (Option.isNone(row)) return yield* new NotFound();

          return Handlers.data(evalResource(row.value));
        })
      )
  );

/**
 * The atomic operations handler: every operation is applied to a staged copy
 * of the store and the copy is committed only when all of them succeed —
 * all-or-nothing, as the extension requires.
 *
 * Two deliberate leniencies, both noted: effect-jsonapi's typed `add`
 * operation carries no `id` member (it expects the server to assign one), so
 * this server recovers the client-generated id from the raw request document
 * and honours it; and an `add` whose id already exists replaces the row
 * rather than answering 409, so the contract's `put` (an upsert) can be an
 * `add`.
 */
type Entry = { readonly data?: AnyResource };
type BatchOperation = Atomic.Operation<typeof Row | typeof EvalRow>["Type"];

/**
 * Test-only server behaviour for the visibility probe. `holds` parks a
 * batch after it has staged the row with that id, until the probe releases it.
 * `publishEarly` is the broken server the probe must catch: it copies a staged
 * row into the committed store at once, instead of at the batch's commit.
 */
interface Hold {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}
interface ServerProbe {
  readonly holds: HashMap.HashMap<string, Hold>;
  readonly publishEarly: boolean;
}
const noProbe: ServerProbe = { holds: HashMap.empty(), publishEarly: false };

/** `add`: honour the client id recovered from the raw document; apply the two server rules. */
const applyAdd = (
  staged: Store,
  committed: Store,
  probe: ServerProbe,
  index: number,
  operation: Extract<BatchOperation, { readonly op: "add" }>,
  clientId: Option.Option<string>
): Effect.Effect<Entry, Rejection> => {
  if (Option.isNone(clientId)) {
    return Effect.fail(rejection(index, "add without a client-generated id"));
  }
  const id = clientId.value;
  const row: Stored = {
    type: operation.data.type,
    id,
    attributes: Defined.fields(operation.data.attributes),
  };
  if (row.attributes.poison === true)
    return Effect.fail(rejection(index, "poison rows are refused"));
  // Staged before the crash check: a row written and then crashed must be
  // discarded with the batch, not leaked into the committed store.
  MutableHashMap.set(tableOf(staged, row.type), id, row);
  if (row.attributes.crash === true)
    return Effect.die(new TestFailure({ message: "the server fell over" }));
  return Effect.gen(function* () {
    if (probe.publishEarly) MutableHashMap.set(tableOf(committed, row.type), id, row);
    const hold = HashMap.get(probe.holds, id);
    if (Option.isSome(hold)) {
      yield* Deferred.succeed(hold.value.entered, undefined);
      yield* Deferred.await(hold.value.release);
    }

    return { data: resourceOf(row) };
  });
};

/**
 * `update`: merge attributes over an existing row. An `increment` attribute
 * instead reads `n` from the staged row, parks at the gate it names, and stores
 * `n + 1` (the count-up probe, rule 11). The gate sits between the read and the
 * write, as a backend's own handler would park.
 */
const applyUpdate = (
  staged: Store,
  gates: BackendContract.ParkGates,
  index: number,
  operation: Extract<BatchOperation, { readonly op: "update" }>
): Effect.Effect<Entry, Rejection> => {
  const id = operation.data.id;
  const current =
    id === undefined
      ? undefined
      : Option.getOrUndefined(MutableHashMap.get(tableOf(staged, operation.data.type), id));
  if (id === undefined || current === undefined) {
    return Effect.fail(rejection(index, "no such row to update"));
  }
  const { increment, ...merge } = operation.data.attributes ?? {};
  if (increment === undefined) {
    const row: Stored = {
      ...current,
      attributes: { ...current.attributes, ...Defined.fields(merge) },
    };
    MutableHashMap.set(tableOf(staged, row.type), id, row);
    return Effect.succeed({ data: resourceOf(row) });
  }
  return Effect.gen(function* () {
    const read = current.attributes.n ?? 0;
    yield* gates.park(increment);

    const row: Stored = { ...current, attributes: { ...current.attributes, n: read + 1 } };
    MutableHashMap.set(tableOf(staged, row.type), id, row);
    return { data: resourceOf(row) };
  });
};

/** `remove`: by id only. */
const applyRemove = (
  staged: Store,
  index: number,
  operation: Extract<BatchOperation, { readonly op: "remove" }>
): Effect.Effect<Entry, Rejection> => {
  if (!("id" in operation.ref)) {
    return Effect.fail(rejection(index, "remove by lid is unsupported"));
  }
  MutableHashMap.remove(tableOf(staged, operation.ref.type), operation.ref.id);
  return Effect.succeed({});
};

const applyOperation = (
  staged: Store,
  committed: Store,
  probe: ServerProbe,
  gates: BackendContract.ParkGates,
  index: number,
  operation: BatchOperation,
  clientId: Option.Option<string>
): Effect.Effect<Entry, Rejection> =>
  Match.value(operation).pipe(
    Match.discriminator("op")("add", (add) =>
      applyAdd(staged, committed, probe, index, add, clientId)
    ),
    Match.discriminator("op")("update", (update) => applyUpdate(staged, gates, index, update)),
    Match.discriminator("op")("remove", (remove) => applyRemove(staged, index, remove)),
    Match.exhaustive
  );

/** The client ids a request document's operations carry, where they carry one. */
const RequestClientIds = Schema.Struct({
  "atomic:operations": Schema.Array(
    Schema.Struct({
      data: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String) })),
    })
  ),
});

/**
 * `lock` serialises whole batches: a batch copies the store, runs, and commits
 * over it, so two overlapping batches would lose the first one's writes. One
 * batch at a time is the store-wide lock that meets guarantee 1.
 */
const operationsLive = (
  store: Store,
  lock: Semaphore.Semaphore,
  probe: ServerProbe,
  gates: BackendContract.ParkGates
) =>
  HttpApiBuilder.group(api, "operations", (handlers) =>
    handlers.handle("operations", ({ payload, request }) =>
      Effect.gen(function* () {
        // The request body is cached, so it can be re-read after decoding.
        const raw = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RequestClientIds)),
          Effect.orDie
        );
        const staged: Store = MutableHashMap.fromIterable(
          Array.map(
            Array.fromIterable(store),
            ([type, rows]) => [type, MutableHashMap.fromIterable(rows)] as const
          )
        );
        const entries: Array<Entry> = [];
        yield* Effect.forEach(
          payload["atomic:operations"].entries(),
          ([index, rawOperation]) =>
            Effect.gen(function* () {
              const operation = yield* decodeOperation(rawOperation);
              const clientId = Option.fromUndefinedOr(raw["atomic:operations"][index]?.data?.id);
              entries.push(
                yield* applyOperation(staged, store, probe, gates, index, operation, clientId)
              );
            }),
          { concurrency: 1, discard: true }
        );

        // Commit.
        MutableHashMap.clear(store);
        Array.forEach(staged, ([type, rows]) => {
          MutableHashMap.set(store, type, rows);
        });
        return Atomic.results(entries);
      }).pipe(Semaphore.withPermits(lock, 1))
    )
  );

/** The whole api as a web handler, and an `HttpClient` that calls it in-process. */
const makeInProcessClient = (store: Store, probe: ServerProbe = noProbe) =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    // The server's count-up probe parks at the gates the contract opens.
    const gates = yield* BackendContract.ParkGates;
    const middleware = Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] });
    // effect-jsonapi 0.12's `:id` endpoint declarations leak an `unknown`
    // requirement into their handlers (see examples/commerce/server/client.ts);
    // the runtime carries nothing, so narrow it here.
    const app = HttpApiBuilder.layer(api).pipe(
      Layer.provide(
        Layer.mergeAll(
          rowsLive(store),
          evalRowsLive(store),
          operationsLive(store, lock, probe, gates)
        ).pipe(Layer.provide(middleware))
      ),
      Layer.provide(middleware),
      Layer.provide(HttpServer.layerServices)
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(app, { disableLogger: true })),
      ({ dispose }) => awaitPromise(dispose).pipe(Effect.orDie)
    );

    const requests: Array<{ readonly method: string; readonly path: string }> = [];
    const client = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        requests.push({ method: request.method, path: url.pathname });
        const web = yield* HttpClientRequest.toWeb(request);
        const response = yield* awaitPromise(() => handler(web));

        return HttpClientResponse.fromWeb(request, response);
      }).pipe(Effect.orDie)
    );
    return { client, requests };
  });

// ─── The backend under test ──────────────────────────────────────────────────

/** The contract mutators, for decoding pushed args. */
const mutators = new Map<string, Mutation.AnyMutator>(
  [
    BackendContract.putRow,
    BackendContract.delRow,
    BackendContract.failAlways,
    BackendContract.rejectAlways,
    BackendContract.writeThenFail,
    BackendContract.countUp,
  ].map((mutator) => [mutator.name, mutator])
);

const decodePutRow = Schema.decodeUnknownSync(BackendContract.putRow.args);
const decodeRowRef = Schema.decodeUnknownSync(BackendContract.delRow.args);
const decodeCountUp = Schema.decodeUnknownSync(BackendContract.countUp.args);
const decodeAttributes = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

/**
 * Each contract mutator as one JSON:API write. `put` is an upsert, so it is an
 * `add` with the client-generated id (the server above replaces on conflict);
 * `fail` and `reject` trip the server's `crash` / `poison` rules.
 */
const expressions: ReadonlyArray<readonly [string, (args: unknown) => JsonApiBackend.Write]> = [
  [
    BackendContract.putRow.name,
    (args) => {
      const putRow = decodePutRow(args);
      return {
        operation: "create",
        type: putRow.collection,
        id: putRow.id,
        attributes: decodeAttributes(putRow.value),
      };
    },
  ],
  [
    BackendContract.delRow.name,
    (args) => {
      const rowRef = decodeRowRef(args);
      return { operation: "delete", type: rowRef.collection, id: rowRef.id };
    },
  ],
  [
    BackendContract.failAlways.name,
    () => ({
      operation: "create",
      type: COLLECTION,
      id: Protocol.RowId.make("crash"),
      attributes: { crash: true },
    }),
  ],
  [
    BackendContract.rejectAlways.name,
    (args) => {
      const rowRef = decodeRowRef(args);
      return {
        operation: "create",
        type: rowRef.collection,
        id: rowRef.id,
        attributes: { poison: true },
      };
    },
  ],
  [
    BackendContract.countUp.name,
    (args) => {
      const countUp = decodeCountUp(args);
      // An update the server turns into the increment (see applyUpdate).
      return {
        operation: "update",
        type: countUp.collection,
        id: countUp.id,
        attributes: { increment: countUp.gate },
      };
    },
  ],
  [
    BackendContract.writeThenFail.name,
    (args) => {
      const rowRef = decodeRowRef(args);
      // The server stages the row before it falls over (see applyAdd), so the
      // staged write must be discarded with the batch.
      return {
        operation: "create",
        type: rowRef.collection,
        id: rowRef.id,
        attributes: { n: 99, crash: true },
      };
    },
  ],
];

/** The expressions as the backend's `writes`: none of them refuses. */
const writes = new Map<string, JsonApiBackend.Expression>(
  expressions.map(([name, express]) => [name, (args) => Result.succeed(express(args))])
);

/** A copy of `map` without `key`. */
const without = <V>(map: ReadonlyMap<string, V>, key: string) =>
  new Map([...map].filter(([name]) => name !== key));

/**
 * What a test may hand the backend besides the default: its ledger store,
 * and the server's tables, so a backend restarted over the same server keeps them.
 */
interface BackendOptions {
  readonly ledger?: Ledger.LedgerStore;
  readonly store?: Store;
}

/**
 * The JSON:API backend under test. `omitted` leaves one contract mutator out of
 * both the decode and the write maps, as a backend that never registered it.
 */
const makeBackend = (
  omitted?: string,
  probe: ServerProbe = noProbe,
  options: BackendOptions = {}
) =>
  Effect.gen(function* () {
    const store: Store = options.store ?? MutableHashMap.empty();
    const { client, requests } = yield* makeInProcessClient(store, probe);
    const atomic = yield* Effect.fromOption(Convention.reflectAtomic(api));
    const backend = yield* JsonApiBackend.make({
      authorizeWrite: JsonApiBackend.upstreamAuthorizes,
      baseUrl: "http://contract.test",
      resources: Convention.reflectResources(api),
      mutators: omitted === undefined ? mutators : without(mutators, omitted),
      operations: new Map(),
      writes: omitted === undefined ? writes : without(writes, omitted),
      atomic: { path: atomic.path },
      // The server declares no filter/sort parameters (its list endpoint is the
      // whole table); the backend re-applies the subset locally anyway, so an
      // empty query is exact over this server.
      query: { encode: () => Effect.succeedSome("") },
      ...Defined.fields({ ledger: options.ledger }),
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));

    return { backend, requests, store };
  });

layer(BackendContract.layerParkGates)(
  "JsonApiBackend in atomic mode against effect-jsonapi's Endpoint.operations",
  (it) => {
    it.effect("satisfies verifyBackendContract", () =>
      Effect.gen(function* () {
        const { backend, requests } = yield* makeBackend();
        yield* BackendContract.verifyBackendContract(backend, { collection: COLLECTION });
        // Every write went through the atomic endpoint; reads through the resources.
        const writeRequests = requests.filter((request) => request.method !== "GET");
        expect(writeRequests.length).toBeGreaterThan(0);
        expect(writeRequests.every((request) => request.path === "/operations")).toBe(true);
      }).pipe(Effect.scoped)
    );

    it.effect("catches an unregistered write-then-fail mutator", () =>
      Effect.gen(function* () {
        const { backend } = yield* makeBackend(BackendContract.writeThenFail.name);
        const failure = yield* Effect.flip(
          BackendContract.verifyBackendContract(backend, { collection: COLLECTION })
        );
        expect(failure.rule).toContain("discards");
        expect(failure.message).toContain("not registered");
      }).pipe(Effect.scoped)
    );

    it("reflects the atomic operations endpoint", () => {
      expect(Convention.reflectAtomic(api)).toEqual(
        Option.some({
          groupId: "operations",
          name: "operations",
          method: "POST",
          path: "/operations",
        })
      );
    });

    it("reflects the effect-jsonapi api without a phantom `operations` resource", () => {
      const resources = Convention.reflectResources(api);
      expect([...resources.keys()].toSorted()).toEqual([COLLECTION, EVAL_COLLECTION]);
      expect(Option.map(defined(resources.get(COLLECTION)).getOne, ({ path }) => path)).toEqual(
        Option.some(`/${COLLECTION}/:id`)
      );
      expect(defined(resources.get(COLLECTION)).create).toEqual(Option.none());
    });
  }
);

// ─── Visibility before the bump (guarantee 1) ──────────────────────────

const probeContext = { clientGroupId: Protocol.ClientGroupId.make("visibility-group") };
const probeClient = "visibility-client";
const heldRow = "held";

/** What a concurrent reader sees: the row, the evaluated subset and the ledger. */
const readView = (backend: Backend.Backend) =>
  Effect.gen(function* () {
    const rows = (yield* backend.getRows(probeContext, COLLECTION, [
      Protocol.RowId.make(heldRow),
    ])).map((row) => row.value);
    const entries = yield* backend.evaluate(probeContext, Subset.make({ collection: COLLECTION }));
    const ledger = yield* backend.lastMutationIds(probeContext);

    return { rows, entries, ledger };
  });

/**
 * Pushes one create whose server batch parks after staging its row. A concurrent
 * read is taken while it is parked (the server's lock is held, but reads are not
 * behind it), then the batch is released and read again.
 */
const probeBatch = (publishEarly: boolean) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const { backend } = yield* makeBackend(undefined, {
      holds: HashMap.make([heldRow, { entered, release }]),
      publishEarly,
    });
    const push = yield* Effect.forkChild(
      backend.applyMutations(probeContext, [
        {
          clientId: probeClient,
          mutationId: Protocol.MutationId.make(1),
          mutator: BackendContract.putRow.name,
          args: { collection: COLLECTION, id: heldRow, value: { n: 1 } },
          createdAt: 0,
        },
      ])
    );
    yield* Deferred.await(entered);
    const parked = yield* readView(backend).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined).pipe(Effect.ignore))
    );
    const result = yield* Fiber.join(push);

    return { parked, committed: yield* readView(backend), reported: result.lastMutationIds };
  }).pipe(Effect.scoped);

/** The guarantee: a parked batch's row and bump are invisible to a concurrent reader. */
const expectInvisibleWhileParked = (parked: {
  readonly rows: ReadonlyArray<unknown>;
  readonly entries: ReadonlyArray<unknown>;
  readonly ledger: Readonly<Record<string, number>>;
}) => {
  expect(parked.rows).toEqual([]);
  expect(parked.entries).toEqual([]);
  expect(parked.ledger).toEqual({});
};

layer(BackendContract.layerParkGates)(
  "JsonApiBackend visibility before the bump (guarantee 1)",
  (it) => {
    it.effect("a concurrent read sees neither a parked batch's row nor its bump", () =>
      Effect.gen(function* () {
        const observed = yield* probeBatch(false);
        expectInvisibleWhileParked(observed.parked);
      })
    );

    it.effect("the row and the bump are both visible once the batch commits", () =>
      Effect.gen(function* () {
        const observed = yield* probeBatch(false);
        expect(observed.reported).toEqual({ [probeClient]: 1 });
        expect(observed.committed.rows).toEqual([expect.objectContaining({ n: 1 })]);
        expect(observed.committed.entries).toEqual([expect.objectContaining({ id: heldRow })]);
        expect(observed.committed.ledger).toEqual({ [probeClient]: 1 });
      })
    );

    // Mutation: a server that publishes each staged row at once. The probe must
    // see the row (and so the subset) while the batch is parked. The ledger stays
    // empty: the client acknowledges only after the server's response.
    it.effect(
      "leaks the staged row, and only the row, from a server that publishes before commit (mutation)",
      () =>
        Effect.gen(function* () {
          const observed = yield* probeBatch(true);
          expect(observed.parked.rows).toEqual([expect.objectContaining({ n: 1 })]);
          expect(observed.parked.entries).toEqual([expect.objectContaining({ id: heldRow })]);
          expect(observed.parked.ledger).toEqual({});
        })
    );
  }
);

// ─── The ledger store across a restart ────────────────────────────────

const restartClient = "restart-client";
const restartContext = { clientGroupId: Protocol.ClientGroupId.make("restart-group") };

/** One applied create and one permanently rejected create, in order. */
const restartPush = () => [
  {
    clientId: restartClient,
    mutationId: Protocol.MutationId.make(1),
    mutator: BackendContract.putRow.name,
    args: { collection: COLLECTION, id: "kept", value: { n: 1 } },
    createdAt: 0,
  },
  {
    clientId: restartClient,
    mutationId: Protocol.MutationId.make(2),
    mutator: BackendContract.rejectAlways.name,
    args: { collection: COLLECTION, id: "poisoned" },
    createdAt: 0,
  },
];

/** A ledger's key-value store, and the gates the contract opens (the server parks at them). */
const ledgerServices = Layer.merge(KeyValueStore.layerMemory, BackendContract.layerParkGates);

describe("JsonApiBackend ledger store, atomic mode", () => {
  layer(ledgerServices)((scoped) => {
    scoped.effect("satisfies verifyBackendContract over a durable ledger store", () =>
      Effect.gen(function* () {
        const ledger = Ledger.keyValue(yield* KeyValueStore.KeyValueStore);
        const { backend } = yield* makeBackend(undefined, noProbe, { ledger });
        yield* BackendContract.verifyBackendContract(backend, { collection: COLLECTION });
      })
    );
  });

  layer(ledgerServices)((scoped) => {
    scoped.effect("keeps lastMutationIds and a committed rejection across a restart", () =>
      Effect.gen(function* () {
        const ledger = Ledger.keyValue(yield* KeyValueStore.KeyValueStore);
        const server: Store = MutableHashMap.empty();
        const first = yield* makeBackend(undefined, noProbe, { ledger, store: server });
        const pushed = yield* first.backend.applyMutations(restartContext, restartPush());
        const rejected = pushed.rejected ?? [];
        expect(rejected.map((entry) => entry.mutationId)).toEqual([2]);

        // A restart: a new backend over the same ledger store and the same server.
        const second = yield* makeBackend(undefined, noProbe, { ledger, store: server });
        expect(yield* second.backend.lastMutationIds(restartContext)).toEqual({
          [restartClient]: 2,
        });
        expect(yield* second.backend.rejections(restartContext)).toEqual(rejected);

        // A replayed copy is acknowledged: nothing is sent, and the stored rejection is reported.
        const replay = yield* second.backend.applyMutations(restartContext, restartPush());
        expect(replay.rejected).toEqual(rejected);
        expect(second.requests.filter((request) => request.method !== "GET")).toEqual([]);
        expect(replay.lastMutationIds).toEqual({ [restartClient]: 2 });
      })
    );
  });
});

// ─── Ledger store failures and the forgetting bound ───────────────────

describe("JsonApiBackend ledger store failures, atomic mode", () => {
  layer(ledgerServices)((scoped) => {
    scoped.effect(
      "a ledger write that fails after the server write fails the push, the store and cache agree, and a retry acknowledges",
      () =>
        Effect.gen(function* () {
          const kv = yield* KeyValueStore.KeyValueStore;
          const failWrites = yield* Ref.make(0);
          const failReads = yield* Ref.make(0);
          const ledger = flakyLedger(Ledger.keyValue(kv), { failWrites, failReads });
          const server: Store = MutableHashMap.empty();
          const { backend } = yield* makeBackend(undefined, noProbe, { ledger, store: server });

          // The batch's rejection is remembered by the first ledger write, which runs
          // after the server has applied the batch's create.
          yield* Ref.set(failWrites, 1);
          const failure = yield* Effect.flip(backend.applyMutations(restartContext, restartPush()));
          expect(failure).toBeInstanceOf(BackendError);
          expect(MutableHashMap.has(tableOf(server, COLLECTION), "kept")).toBe(true);

          // Nothing is acknowledged: the cache and the store both hold the group as it was.
          expect(yield* backend.lastMutationIds(restartContext)).toEqual({});
          expect(yield* backend.rejections(restartContext)).toEqual([]);
          expect(yield* kv.has("legation-jsonapi:ledger:restart-group")).toBe(false);

          // The resend re-applies the create (an upsert) and acknowledges both mutations.
          const retried = yield* backend.applyMutations(restartContext, restartPush());
          const rejected = retried.rejected ?? [];
          expect(rejected.map((entry) => entry.mutationId)).toEqual([2]);
          expect(retried.lastMutationIds).toEqual({ [restartClient]: 2 });
          expect(yield* Ledger.keyValue(kv).read(restartContext.clientGroupId)).toEqual({
            lastMutationIds: { [restartClient]: 2 },
            rejections: rejected,
          });
          expect(yield* backend.rejections(restartContext)).toEqual(rejected);
        })
    );
  });

  layer(ledgerServices)((scoped) => {
    scoped.effect("a ledger read that fails is a BackendError and fills no cache", () =>
      Effect.gen(function* () {
        const kv = yield* KeyValueStore.KeyValueStore;
        const durable = Ledger.keyValue(kv);
        // Seed the store with a ledger that a backend over it must read back.
        const seeded = yield* makeBackend(undefined, noProbe, {
          ledger: durable,
          store: MutableHashMap.empty(),
        });
        yield* seeded.backend.applyMutations(restartContext, restartPush());

        const failReads = yield* Ref.make(1);
        const ledger = flakyLedger(durable, { failWrites: yield* Ref.make(0), failReads });
        const { backend } = yield* makeBackend(undefined, noProbe, {
          ledger,
          store: MutableHashMap.empty(),
        });
        const failure = yield* Effect.flip(backend.lastMutationIds(restartContext));
        expect(failure).toBeInstanceOf(BackendError);
        // The failed read cached nothing, so the next read reaches the store and sees its ledger.
        expect(yield* backend.lastMutationIds(restartContext)).toEqual({ [restartClient]: 2 });
        expect(yield* backend.rejections(restartContext)).toHaveLength(1);
      })
    );
  });

  layer(ledgerServices)((scoped) => {
    scoped.effect("the forgetting bound persists across a restart", () =>
      Effect.gen(function* () {
        const kv = yield* KeyValueStore.KeyValueStore;
        const ledger = Ledger.keyValue(kv);
        const server: Store = MutableHashMap.empty();
        const first = yield* makeBackend(undefined, noProbe, { ledger, store: server });
        const mutation = (mutationId: number, mutator: string, args: unknown) => ({
          clientId: restartClient,
          mutationId: Protocol.MutationId.make(mutationId),
          mutator,
          args,
          createdAt: 0,
        });
        const putOne = mutation(1, BackendContract.putRow.name, {
          collection: COLLECTION,
          id: "first",
          value: { n: 1 },
        });
        const rejectTwo = mutation(2, BackendContract.rejectAlways.name, {
          collection: COLLECTION,
          id: "poisoned",
        });
        const putThree = mutation(3, BackendContract.putRow.name, {
          collection: COLLECTION,
          id: "third",
          value: { n: 3 },
        });
        // Mutation 2 is rejected and remembered; the push acknowledges up to 3.
        yield* first.backend.applyMutations(restartContext, [putOne, rejectTwo, putThree]);
        expect(yield* first.backend.rejections(restartContext)).toHaveLength(1);
        // A replayed copy of 3 alone has floor 3, so it forgets the rejection of 2. Nothing
        // else changes, so the forgetting is the only ledger write this push makes.
        const replay = yield* first.backend.applyMutations(restartContext, [putThree]);
        expect(replay.rejected).toBeUndefined();
        expect(yield* first.backend.rejections(restartContext)).toEqual([]);

        // After a restart the forgetting is kept, and a replayed copy of 2 is acknowledged, not reported.
        const second = yield* makeBackend(undefined, noProbe, { ledger, store: server });
        expect(yield* second.backend.rejections(restartContext)).toEqual([]);
        expect(yield* second.backend.lastMutationIds(restartContext)).toEqual({
          [restartClient]: 3,
        });
        const replayRejected = yield* second.backend.applyMutations(restartContext, [rejectTwo]);
        expect(replayRejected.rejected).toBeUndefined();
        expect(second.requests.filter((request) => request.method !== "GET")).toEqual([]);
      })
    );
  });

  layer(ledgerServices)((scoped) => {
    scoped.effect(
      "restarts over the same durable store with the first group's ledger, and runs the contract in a fresh group",
      () =>
        Effect.gen(function* () {
          const ledger = Ledger.keyValue(yield* KeyValueStore.KeyValueStore);
          // The first run uses one group, and its ledger is what a restart must bring back.
          // The restarted backend runs the contract in another group; the same group is the
          // restart test below.
          const firstContext = { clientGroupId: Protocol.ClientGroupId.make("contract-first") };
          const first = yield* makeBackend(undefined, noProbe, { ledger });
          yield* BackendContract.verifyBackendContract(first.backend, {
            collection: COLLECTION,
            clientGroupId: Protocol.ClientGroupId.make(firstContext.clientGroupId),
          });
          const acknowledged = yield* first.backend.lastMutationIds(firstContext);
          const rejected = yield* first.backend.rejections(firstContext);
          expect(Record.keys(acknowledged)).not.toHaveLength(0);
          expect(rejected).not.toHaveLength(0);

          // The restart: a new backend over the same durable store reports the group it left.
          const restarted = yield* makeBackend(undefined, noProbe, { ledger });
          expect(yield* restarted.backend.lastMutationIds(firstContext)).toEqual(acknowledged);
          expect(yield* restarted.backend.rejections(firstContext)).toEqual(rejected);

          // The restarted backend then runs the contract in another group.
          yield* BackendContract.verifyBackendContract(restarted.backend, {
            collection: COLLECTION,
            clientGroupId: Protocol.ClientGroupId.make("contract-restarted"),
          });
        })
    );
  });
});

// ─── The contract across a restart in the same client group ───

const sameGroup = Protocol.ClientGroupId.make("contract-same-group");
const CONTRACT_CLIENT = "contract-client";

/**
 * Runs the full contract in one client group, then restarts a backend over the
 * ledger the first run left: `restartWith` picks the store the restart reads. The
 * restarted backend has its own server tables, since the contract needs them empty.
 * The restarted run is verified with the ledgers the first run left, returned as
 * `outcome` (the restored ledger is what a restart expects), together with what
 * the restarted backend reports before the contract runs.
 */
const restartInSameGroup = (restartWith: (ledger: Ledger.LedgerStore) => Ledger.LedgerStore) =>
  Effect.gen(function* () {
    const ledger = Ledger.keyValue(yield* KeyValueStore.KeyValueStore);
    const context = { clientGroupId: sameGroup };
    const peerContext = { clientGroupId: Protocol.ClientGroupId.make(`${sameGroup}-peer`) };
    const first = yield* makeBackend(undefined, noProbe, { ledger });
    yield* BackendContract.verifyBackendContract(first.backend, {
      collection: COLLECTION,
      clientGroupId: Protocol.ClientGroupId.make(sameGroup),
    });
    const acknowledged = yield* first.backend.lastMutationIds(context);
    const peerAcknowledged = yield* first.backend.lastMutationIds(peerContext);
    const rejected = yield* first.backend.rejections(context);
    expect(acknowledged[CONTRACT_CLIENT]).toBeGreaterThan(0);
    expect(peerAcknowledged[CONTRACT_CLIENT]).toBeGreaterThan(0);

    const restarted = yield* makeBackend(undefined, noProbe, { ledger: restartWith(ledger) });
    const restartedLedger = yield* restarted.backend.lastMutationIds(context);
    const restartedRejected = yield* restarted.backend.rejections(context);
    const outcome = yield* Effect.exit(
      BackendContract.verifyBackendContract(restarted.backend, {
        collection: COLLECTION,
        clientGroupId: Protocol.ClientGroupId.make(sameGroup),
        restoredLedger: acknowledged[CONTRACT_CLIENT] ?? 0,
        restoredPeerLedger: peerAcknowledged[CONTRACT_CLIENT] ?? 0,
      })
    );

    return { acknowledged, rejected, restartedLedger, restartedRejected, outcome };
  });

describe("JsonApiBackend restarted on the same ledger in the same group, atomic mode", () => {
  layer(ledgerServices)((scoped) => {
    scoped.effect(
      "runs the full contract over a backend restarted on the same durable ledger",
      () =>
        Effect.gen(function* () {
          const run = yield* restartInSameGroup((ledger) => ledger);
          expect(run.restartedLedger).toEqual(run.acknowledged);
          expect(run.restartedRejected).toEqual(run.rejected);
          expect(Exit.isSuccess(run.outcome)).toBe(true);
        })
    );
  });

  layer(ledgerServices)((scoped) => {
    scoped.effect(
      "fails a backend that forgets its ledger on restart through the restored-ledger rule",
      () =>
        Effect.gen(function* () {
          // Ledger.memory reads an empty group: the restarted backend reports {} where the
          // restored run expects the ids the first run acknowledged, so the contract fails
          // its first rule and never reaches the mutations.
          const run = yield* restartInSameGroup(() => Ledger.memory);
          expect(run.restartedLedger).toEqual({});
          const violation = Option.getOrUndefined(Exit.findErrorOption(run.outcome));
          expect(violation).toBeInstanceOf(BackendContract.ContractViolation);
          expect(violation?.rule).toBe("reports the ledger the run expects");
          expect(violation?.message).toContain("the backend forgot its ledger on restart");
        })
    );
  });
});
