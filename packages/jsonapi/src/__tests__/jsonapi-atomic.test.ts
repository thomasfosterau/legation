/**
 * JsonApiBackend atomic-operations tests
 *
 * The atomic push path over a scripted in-memory HttpClient: route
 * reflection recognises an `atomic:operations` endpoint structurally (no
 * phantom `operations` resource), a batch is one request carrying the
 * extension media type, a pointer-bearing 4xx rejects one mutation and the
 * rest is resent, transient failures move nothing, acknowledged mutations
 * are skipped on replay, and `JsonApiSync.layer` switches the path on when
 * the api advertises the extension.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as R from "effect/Record";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Atomic } from "@thomasfosterau/effect-jsonapi";
import type { Backend } from "@thomasfosterau/legation";
import { ClientEngine, Subset, Defined, Protocol } from "@thomasfosterau/legation/internal";
import * as Convention from "../Convention.js";
import * as JsonApiBackend from "../JsonApiBackend.js";
import * as JsonApiSync from "../JsonApiSync.js";
import { defined } from "./defined.js";
import { withLayer } from "./with-layer.js";

const decodeTitled = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }));
const decodeMaybeTitled = Schema.decodeUnknownSync(
  Schema.Struct({ title: Schema.optional(Schema.String) })
);

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonText);
const decodeJson = Schema.decodeSync(JsonText);

// A conventional JSON:API surface for `todos`, plus an atomic operations
// endpoint declared with a plain HttpApiEndpoint: what makes it atomic is its
// `atomic:operations` payload, not its path or the library that built it.
const idParam = { params: Schema.Struct({ id: Schema.String }) };
const body = { payload: Schema.Unknown, success: Schema.Unknown };
const AtomicRequest = Schema.Struct({ "atomic:operations": Schema.Array(Schema.Unknown) });
const todos = HttpApiGroup.make("todos")
  .add(HttpApiEndpoint.get("list", "/todos", { success: Schema.Unknown }))
  .add(HttpApiEndpoint.get("getOne", "/todos/:id", { ...idParam, success: Schema.Unknown }))
  .add(HttpApiEndpoint.post("create", "/todos", body))
  .add(HttpApiEndpoint.patch("update", "/todos/:id", { ...idParam, ...body }))
  .add(HttpApiEndpoint.make("DELETE")("remove", "/todos/:id", idParam));
const plainApi = HttpApi.make("app").add(todos);
const api = plainApi.add(
  HttpApiGroup.make("operations").add(
    HttpApiEndpoint.post("operations", "/operations", {
      payload: AtomicRequest,
      success: Schema.Unknown,
    })
  )
);

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: any;
}

const atomicHeaders = { "Content-Type": Atomic.MEDIA_TYPE };
const jsonHeaders = { "Content-Type": "application/vnd.api+json" };
const respond = (status: number, document: unknown, headers = atomicHeaders) =>
  new Response(encodeJson(document), { status, headers });
const empty = (status: number) => new Response(null, { status });
const readBody = (request: HttpClientRequest.HttpClientRequest): any =>
  request.body._tag === "Uint8Array"
    ? decodeJson(new TextDecoder().decode(request.body.body))
    : undefined;

/** A row a server holds: its attributes and, optionally, its relationships as a document has them. */
interface StoredRow {
  readonly attributes: Record<string, Schema.Json>;
  readonly relationships?: Record<string, Schema.Json>;
}

/** The rows a server holds, by id, for `GET /todos/:id`. */
type Rows = Readonly<Record<string, StoredRow>>;

/** A row's document, as `GET /todos/:id` answers it. */
const rowResponse = (id: string, row: StoredRow) =>
  respond(
    200,
    {
      data: {
        type: "todos",
        id,
        attributes: row.attributes,
        ...Defined.fields({ relationships: row.relationships }),
      },
    },
    jsonHeaders
  );

/**
 * An HttpClient that records every request and answers from a script. The
 * script's index counts the writes it is asked (0, 1, …), not the reads. A
 * `GET /todos/:id` is answered from `rows` (404 when absent), or by the next
 * entry of `readStatuses` while there are any, so a test can fail a read, or by
 * the next of `readDocuments`, a 200 carrying that document, so a test can
 * answer a read with a document that names no resource. A write the server
 * accepts (a 2xx) is kept in `rows` as the server would store it, so a read
 * after a write sees the written row, as it does on a real server.
 */
const makeServer = (
  script: (request: Recorded, index: number) => Response,
  options: {
    readonly rows?: Rows;
    readonly readStatuses?: ReadonlyArray<number>;
    readonly readDocuments?: ReadonlyArray<unknown>;
  } = {}
) => {
  const requests: Array<Recorded> = [];
  const rows = { ...options.rows } satisfies Record<string, StoredRow>;
  const readStatuses = [...(options.readStatuses ?? [])];
  const readDocuments = [...(options.readDocuments ?? [])];
  let writes = 0;
  const answer = (recorded: Recorded): Response => {
    const id = recorded.path.match(/^\/todos\/([^/]+)$/)?.[1];
    if (recorded.method === "GET" && id !== undefined) {
      const status = readStatuses.shift();
      if (status !== undefined)
        return respond(status, { errors: [{ title: "Refused" }] }, jsonHeaders);
      if (Arr.isReadonlyArrayNonEmpty(readDocuments))
        return respond(200, readDocuments.shift(), jsonHeaders);
      const row = rows[id];
      return row === undefined ? empty(404) : rowResponse(id, row);
    }
    if (recorded.method === "GET") return script(recorded, -1);
    const response = script(recorded, writes++);
    if (response.ok) storeWrite(rows, recorded);
    return response;
  };
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const recorded: Recorded = {
        method: request.method,
        path: url.pathname,
        headers: { ...request.headers },
        body: readBody(request),
      };
      requests.push(recorded);
      return HttpClientResponse.fromWeb(request, answer(recorded));
    })
  );
  return { requests, layer: Layer.succeed(HttpClient.HttpClient)(client) };
};

/** The requests a server received that wrote (everything but reads). */
const writesOf = (server: { readonly requests: ReadonlyArray<Recorded> }) =>
  server.requests.filter((request) => request.method !== "GET");

/** The reads of one path a server received. */
const readsOf = (server: { readonly requests: ReadonlyArray<Recorded> }, path: string) =>
  server.requests.filter((request) => request.method === "GET" && request.path === path);

/** The requests a server received, as `METHOD path`, in arrival order. */
const sequenceOf = (server: { readonly requests: ReadonlyArray<Recorded> }) =>
  server.requests.map((request) => `${request.method} ${request.path}`);

/** Store one resource object as the server keeps it: an update merges over the stored row. */
const storeRow = (rows: Record<string, StoredRow>, data: any, merge: boolean): void => {
  const existing = merge ? rows[data.id] : undefined;
  rows[data.id] = {
    attributes: { ...existing?.attributes, ...data.attributes },
    ...Defined.fields({
      relationships:
        existing?.relationships !== undefined || data.relationships !== undefined
          ? { ...existing?.relationships, ...data.relationships }
          : undefined,
    }),
  };
};

/** Apply the operations of one accepted atomic request to `rows`. */
const storeAtomic = (rows: Record<string, StoredRow>, request: Recorded): void => {
  const operations: ReadonlyArray<any> = request.body["atomic:operations"];
  Arr.forEach(operations, (operation) => {
    if (operation.op === "remove") delete rows[operation.ref.id];
    else storeRow(rows, operation.data, operation.op === "update");
  });
};

/** Apply one accepted per-resource write (`POST`, `PATCH` or `DELETE /todos/:id`) to `rows`. */
const storeResource = (rows: Record<string, StoredRow>, request: Recorded): void => {
  if (request.method === "DELETE") delete rows[request.path.replace("/todos/", "")];
  else if (request.method === "PATCH") storeRow(rows, request.body.data, true);
  else storeRow(rows, request.body.data, false);
};

/** Apply one accepted write to `rows`, the way the server would store it. */
const storeWrite = (rows: Record<string, StoredRow>, request: Recorded): void => {
  if (request.path === "/operations") storeAtomic(rows, request);
  else storeResource(rows, request);
};

const { resources, registry, operations } = JsonApiSync.inspect(api);
const makeBackend = (server: ReturnType<typeof makeServer>) =>
  JsonApiBackend.make({
    authorizeWrite: JsonApiBackend.upstreamAuthorizes,
    baseUrl: "http://api.test",
    resources,
    mutators: registry.mutators,
    operations,
    atomic: { path: "/operations" },
  }).pipe(withLayer(server.layer));

const context: Backend.SyncContext = { clientGroupId: Protocol.ClientGroupId.make("group-1") };
const mutation = (mutationId: number, mutator: string, args: unknown) => ({
  clientId: "client-1",
  mutationId: Protocol.MutationId.make(mutationId),
  mutator,
  args,
  createdAt: 0,
});
const three = [
  mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "first" } }),
  mutation(2, "todos/update", { type: "todos", id: "2", attributes: { title: "second" } }),
  mutation(3, "todos/delete", { type: "todos", id: "3" }),
];
const resource = (id: string, attributes: Record<string, Schema.Json>) => ({
  type: "todos",
  id,
  attributes,
});
const resultsFor = (ops: ReadonlyArray<any>) =>
  Atomic.results(
    ops.map((op) =>
      op.op === "remove"
        ? Atomic.emptyResult
        : Atomic.result(resource(op.data.id, op.data.attributes))
    )
  );
const rejectionAt = (index: number, detail: string) =>
  respond(422, {
    errors: [
      {
        status: "422",
        title: "Unprocessable",
        detail,
        source: { pointer: Atomic.operationPointer(index) },
      },
    ],
  });

describe("Convention.reflectAtomic", () => {
  it("recognises the operations endpoint by its payload, wherever it is routed", () => {
    expect(Convention.reflectAtomic(api)).toEqual(
      Option.some({
        groupId: "operations",
        name: "operations",
        method: "POST",
        path: "/operations",
      })
    );
    expect(Convention.reflectAtomic(plainApi)).toEqual(Option.none());
    const custom = plainApi.add(
      HttpApiGroup.make("batch").add(
        HttpApiEndpoint.post("batch", "/api/v2/batch", {
          payload: AtomicRequest,
          success: Schema.Unknown,
        })
      )
    );
    expect(Option.map(Convention.reflectAtomic(custom), ({ path }) => path)).toEqual(
      Option.some("/api/v2/batch")
    );
    // The document may be one arm of a union (or behind a suspension) and is still recognised.
    const unioned = plainApi.add(
      HttpApiGroup.make("batch").add(
        HttpApiEndpoint.post("batch", "/batch", {
          payload: Schema.Union([
            Schema.Struct({ legacy: Schema.Array(Schema.Unknown) }),
            Schema.suspend(() => AtomicRequest),
          ]),
          success: Schema.Unknown,
        })
      )
    );
    expect(Option.map(Convention.reflectAtomic(unioned), ({ path }) => path)).toEqual(
      Option.some("/batch")
    );
    expect(Convention.reflectResources(unioned).has("batch")).toBe(false);
  });

  it("does not derive a phantom `operations` resource", () => {
    const inspected = JsonApiSync.inspect(api);
    expect([...inspected.resources.keys()]).toEqual(["todos"]);
    expect(inspected.collections.map((c) => c.name)).toEqual(["todos"]);
    expect([...inspected.registry.mutators.keys()].toSorted()).toEqual([
      "todos/create",
      "todos/delete",
      "todos/update",
    ]);
    expect(inspected.operations.has("operations/create")).toBe(false);
    expect(Option.map(inspected.atomic, ({ path }) => path)).toEqual(Option.some("/operations"));
    expect(JsonApiSync.inspect(plainApi).atomic).toEqual(Option.none());
  });
});

/** The rows the server holds before `three` is pushed: the update's and the delete's targets. */
const threeRows = {
  "2": { attributes: { title: "old second", done: false } },
  "3": { attributes: { title: "old third" } },
} satisfies Rows;
const threeServer = (script: (request: Recorded, index: number) => Response) =>
  makeServer(script, { rows: threeRows });

describe("JsonApiBackend in atomic mode", () => {
  it.effect("pushes a three-mutation batch as one atomic:operations request", () =>
    Effect.gen(function* () {
      const server = threeServer((request) =>
        respond(200, resultsFor(request.body["atomic:operations"]))
      );
      const backend = yield* makeBackend(server);

      const result = yield* backend.applyMutations(context, three);

      expect(writesOf(server)).toHaveLength(1);
      const [request] = writesOf(server);
      expect(defined(request).method).toBe("POST");
      expect(defined(request).path).toBe("/operations");
      expect(defined(request).headers["content-type"]).toBe(Atomic.MEDIA_TYPE);
      expect(defined(request).headers["accept"]).toBe(Atomic.MEDIA_TYPE);
      expect(defined(request).body).toEqual({
        "atomic:operations": [
          { op: "add", data: { type: "todos", id: "1", attributes: { title: "first" } } },
          { op: "update", data: { type: "todos", id: "2", attributes: { title: "second" } } },
          { op: "remove", ref: { type: "todos", id: "3" } },
        ],
      });
      expect(result.lastMutationIds).toEqual({ "client-1": 3 });
      expect(result.rejected).toBeUndefined();
      expect(yield* backend.lastMutationIds(context)).toEqual({ "client-1": 3 });
    })
  );

  it.effect("derives change hints from the result document, deletes as bare ids", () =>
    Effect.gen(function* () {
      // The server decorates what it stored; the hint must carry its value.
      const server = threeServer(() =>
        respond(
          200,
          Atomic.results([
            Atomic.result(resource("1", { title: "first", createdAt: "server" })),
            Atomic.result(resource("2", { title: "second" })),
            Atomic.emptyResult,
          ])
        )
      );
      const backend = yield* makeBackend(server);
      const result = yield* backend.applyMutations(context, three);
      expect(result.hints).toEqual([
        {
          collection: "todos",
          ids: ["1", "2", "3"],
          values: [
            { id: "1", value: { title: "first", createdAt: "server", id: "1", relationships: {} } },
            { id: "2", value: { title: "second", id: "2", relationships: {} } },
          ],
          // The updated and deleted rows' values before the push, as read.
          oldValues: [
            { id: "2", value: { title: "old second", done: false, id: "2", relationships: {} } },
            { id: "3", value: { title: "old third", id: "3", relationships: {} } },
          ],
        },
      ]);
    })
  );

  it.effect(
    "falls back to the row read before the push, merged with the write, without a resource",
    () =>
      Effect.gen(function* () {
        const server = threeServer(() => empty(204));
        const backend = yield* makeBackend(server);
        const result = yield* backend.applyMutations(context, three);
        expect(result.lastMutationIds).toEqual({ "client-1": 3 });
        // The fallback carries the same shape a returned resource would (`toRow`).
        expect(result.hints[0]?.values).toEqual([
          { id: "1", value: { id: "1", title: "first", relationships: {} } },
          {
            id: "2",
            value: { id: "2", title: "second", done: false, relationships: {} },
          },
        ]);
        expect(result.hints[0]?.oldValues).toEqual([
          { id: "2", value: { title: "old second", done: false, id: "2", relationships: {} } },
          { id: "3", value: { title: "old third", id: "3", relationships: {} } },
        ]);
      })
  );

  it.effect("resends without a permanently rejected operation and acknowledges all three", () =>
    Effect.gen(function* () {
      const server = threeServer((request, index) =>
        index === 0
          ? rejectionAt(1, "title taken")
          : respond(200, resultsFor(request.body["atomic:operations"]))
      );
      const backend = yield* makeBackend(server);

      const result = yield* backend.applyMutations(context, three);

      expect(writesOf(server)).toHaveLength(2);
      expect(defined(writesOf(server)[0]).body["atomic:operations"]).toHaveLength(3);
      expect(defined(writesOf(server)[1]).body["atomic:operations"]).toEqual([
        { op: "add", data: { type: "todos", id: "1", attributes: { title: "first" } } },
        { op: "remove", ref: { type: "todos", id: "3" } },
      ]);
      expect(result.rejected).toEqual([
        { clientId: "client-1", mutationId: Protocol.MutationId.make(2), reason: "title taken" },
      ]);
      expect(result.lastMutationIds).toEqual({ "client-1": 3 });
      expect(result.hints).toEqual([
        {
          collection: "todos",
          ids: ["1", "3"],
          values: [{ id: "1", value: { title: "first", id: "1", relationships: {} } }],
          oldValues: [{ id: "3", value: { title: "old third", id: "3", relationships: {} } }],
        },
      ]);
    })
  );

  it.effect(
    "a pointer below the operation still names it; several rejections drop in one round trip",
    () =>
      Effect.gen(function* () {
        const server = threeServer((request, index) =>
          index === 0
            ? respond(422, {
                errors: [
                  {
                    detail: "bad title",
                    source: { pointer: `${Atomic.operationPointer(0)}/data/attributes/title` },
                  },
                  { title: "Gone", source: { pointer: Atomic.operationPointer(2) } },
                ],
              })
            : respond(200, resultsFor(request.body["atomic:operations"]))
        );
        const backend = yield* makeBackend(server);
        const result = yield* backend.applyMutations(context, three);
        expect(writesOf(server)).toHaveLength(2);
        expect(
          defined(writesOf(server)[1]).body["atomic:operations"].map((op: any) => op.op)
        ).toEqual(["update"]);
        expect(result.rejected).toEqual([
          { clientId: "client-1", mutationId: Protocol.MutationId.make(1), reason: "bad title" },
          { clientId: "client-1", mutationId: Protocol.MutationId.make(3), reason: "Gone" },
        ]);
        expect(result.lastMutationIds).toEqual({ "client-1": 3 });
      })
  );

  it.effect("acknowledges nothing when the whole batch is rejected", () =>
    Effect.gen(function* () {
      const server = threeServer(() => rejectionAt(0, "no"));
      const backend = yield* makeBackend(server);
      const result = yield* backend.applyMutations(context, [defined(three[0])]);
      expect(server.requests).toHaveLength(1);
      expect(result.rejected).toHaveLength(1);
      expect(result.hints).toEqual([]);
      expect(result.lastMutationIds).toEqual({ "client-1": 1 });
    })
  );

  it.effect("splits a batch the server keeps refusing one operation of, and settles it all", () =>
    Effect.gen(function* () {
      // Refuses the first create it meets whose title is refused, one per request.
      const server = makeServer((request) => {
        const sent: ReadonlyArray<any> = request.body["atomic:operations"];
        const index = sent.findIndex((op) => op.data.attributes.title === "refused");
        return index === -1 ? respond(200, resultsFor(sent)) : rejectionAt(index, "Refused");
      });
      const backend = yield* makeBackend(server);
      const push = Arr.makeBy(100, (n) =>
        mutation(n + 1, "todos/create", {
          type: "todos",
          id: String(n + 1),
          attributes: { title: n % 2 === 0 ? "refused" : "kept" },
        })
      );
      const result = yield* backend.applyMutations(context, push);
      expect(result.lastMutationIds).toEqual({ "client-1": 100 });
      expect(result.rejected?.map((rejection) => rejection.mutationId)).toEqual(
        push.filter((_, n) => n % 2 === 0).map((sent) => sent.mutationId)
      );
      // Sent whole each round, 50 refusals of 100 creates would be about 3,800 operations.
      const operationsSent = writesOf(server).reduce(
        (total, request) => total + request.body["atomic:operations"].length,
        0
      );
      expect(operationsSent).toBeLessThan(2000);
      // Each kept create was applied once.
      const applied = writesOf(server).filter((request) =>
        request.body["atomic:operations"].every((op: any) => op.data.attributes.title === "kept")
      );
      const appliedIds = applied.flatMap((request) =>
        request.body["atomic:operations"].map((op: any) => op.data.id)
      );
      expect(new Set(appliedIds).size).toBe(50);
      expect(appliedIds).toHaveLength(50);
    })
  );

  it.effect("a 5xx is transient: BackendError and no ledger movement", () =>
    Effect.gen(function* () {
      const server = threeServer(() => empty(500));
      const backend = yield* makeBackend(server);
      const failure = yield* Effect.flip(backend.applyMutations(context, three));
      expect(failure._tag).toBe("BackendError");
      expect(failure.message).toContain("HTTP 500");
      expect(writesOf(server)).toHaveLength(1);
      expect(yield* backend.lastMutationIds(context)).toEqual({});
    })
  );

  it.effect("a 4xx naming no operation is transient too", () =>
    Effect.gen(function* () {
      const server = threeServer(() =>
        respond(403, { errors: [{ status: "403", title: "Forbidden" }] })
      );
      const backend = yield* makeBackend(server);
      const failure = yield* Effect.flip(backend.applyMutations(context, three));
      expect(failure._tag).toBe("BackendError");
      expect(yield* backend.lastMutationIds(context)).toEqual({});
    })
  );

  it.effect("a rejection followed by a transient failure records nothing as applied", () =>
    Effect.gen(function* () {
      // Mid-batch rejection, then the resend fails: the server holds nothing,
      // so neither the rejection nor the survivors are acknowledged — the
      // client's retry resends all three.
      const server = threeServer((_request, index) =>
        index === 0 ? rejectionAt(1, "no") : empty(503)
      );
      const backend = yield* makeBackend(server);
      const failure = yield* Effect.flip(backend.applyMutations(context, three));
      expect(failure._tag).toBe("BackendError");
      expect(writesOf(server)).toHaveLength(2);
      expect(yield* backend.lastMutationIds(context)).toEqual({});
    })
  );

  it.effect("skips acknowledged mutations on replay and rejects gaps", () =>
    Effect.gen(function* () {
      const server = threeServer((request) =>
        respond(200, resultsFor(request.body["atomic:operations"]))
      );
      const backend = yield* makeBackend(server);
      yield* backend.applyMutations(context, [defined(three[0]), defined(three[1])]);

      const replay = yield* backend.applyMutations(context, [defined(three[1]), defined(three[2])]);
      expect(writesOf(server)).toHaveLength(2);
      expect(defined(writesOf(server)[1]).body["atomic:operations"]).toEqual([
        { op: "remove", ref: { type: "todos", id: "3" } },
      ]);
      expect(replay.lastMutationIds).toEqual({ "client-1": 3 });

      // An already-acknowledged batch sends nothing at all.
      const nothing = yield* backend.applyMutations(context, three);
      expect(writesOf(server)).toHaveLength(2);
      expect(nothing.hints).toEqual([]);

      const gap = yield* Effect.flip(
        backend.applyMutations(context, [mutation(5, "todos/delete", { type: "todos", id: "5" })])
      );
      expect(gap._tag).toBe("BackendError");
      expect(writesOf(server)).toHaveLength(2);
      expect(yield* backend.lastMutationIds(context)).toEqual({ "client-1": 3 });
    })
  );
});

/**
 * Change hints across the mutations of one push (as for
 * MemoryBackend). A row a later mutation of the push deletes carries no value,
 * on both delivery paths: the atomic request and the per-resource writes.
 */
type HintMode = "atomic" | "per-resource";

/**
 * The atomic path answers every operation; the per-resource path answers each
 * write with 204. `rows` are the rows the server holds before the push.
 */
const modeServer = (mode: HintMode, rows: Rows = {}) =>
  makeServer(
    (request) =>
      mode === "atomic" ? respond(200, resultsFor(request.body["atomic:operations"])) : empty(204),
    { rows }
  );

const makeModeBackend = (mode: HintMode, server: ReturnType<typeof makeServer>) =>
  JsonApiBackend.make({
    authorizeWrite: JsonApiBackend.upstreamAuthorizes,
    baseUrl: "http://api.test",
    resources,
    mutators: registry.mutators,
    operations,
    ...Defined.fields({ atomic: mode === "atomic" ? { path: "/operations" } : undefined }),
  }).pipe(withLayer(server.layer));

Arr.forEach(["atomic", "per-resource"] as const, (mode) => {
  describe(`JsonApiBackend change hints across mutations, ${mode} path`, () => {
    it.effect("a create then a later delete of the same row in one push carries no value", () =>
      Effect.gen(function* () {
        const server = modeServer(mode);
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "x" } }),
          mutation(2, "todos/delete", { type: "todos", id: "1" }),
        ]);

        // The row was written then deleted: the hint names it as a delete.
        expect(result.hints).toEqual([{ collection: "todos", ids: ["1"], values: [] }]);
        expect(result.lastMutationIds).toEqual({ "client-1": 2 });
        // The row was absent before the push, so the delete reads nothing.
        expect(readsOf(server, "/todos/1")).toHaveLength(0);
      })
    );

    it.effect("an update of an existing row then a later delete carries its pre-push value", () =>
      Effect.gen(function* () {
        const server = modeServer(mode, { "1": before });
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "second" } }),
          mutation(2, "todos/delete", { type: "todos", id: "1" }),
        ]);

        // The delete leaves no new value, and the old value is the row as the push found it.
        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["1"],
            values: [],
            oldValues: [
              { id: "1", value: { title: "before", done: false, id: "1", relationships: {} } },
            ],
          },
        ]);
        // The read precedes the first write on both paths: it sees the row as the push found it.
        expect(sequenceOf(server)).toEqual(
          mode === "atomic"
            ? ["GET /todos/1", "POST /operations"]
            : ["GET /todos/1", "PATCH /todos/1", "DELETE /todos/1"]
        );
      })
    );

    it.effect(
      "a delete then a later create of the same row in one push carries the new value",
      () =>
        Effect.gen(function* () {
          const server = modeServer(mode, { "1": before });
          const backend = yield* makeModeBackend(mode, server);

          const result = yield* backend.applyMutations(context, [
            mutation(1, "todos/delete", { type: "todos", id: "1" }),
            mutation(2, "todos/create", { type: "todos", id: "1", attributes: { title: "again" } }),
          ]);

          // The row exists again at the end of the push, so its final value is hinted, and
          // the delete read the row the push found, which is its old value.
          expect(result.hints).toEqual([
            {
              collection: "todos",
              ids: ["1"],
              values: [{ id: "1", value: { title: "again", id: "1", relationships: {} } }],
              oldValues: [{ id: "1", value: beforeRow }],
            },
          ]);
        })
    );

    it.effect("create, delete, then create of the same row carries the final value", () =>
      Effect.gen(function* () {
        const server = modeServer(mode);
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "first" } }),
          mutation(2, "todos/delete", { type: "todos", id: "1" }),
          mutation(3, "todos/create", { type: "todos", id: "1", attributes: { title: "again" } }),
        ]);

        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["1"],
            values: [{ id: "1", value: { title: "again", id: "1", relationships: {} } }],
          },
        ]);
      })
    );

    it.effect(
      "a single update with a 204 (no-body) response carries the row read before it, merged with the write",
      () =>
        Effect.gen(function* () {
          // No response document: the hint merges the write over the row read before the push.
          const server = makeServer(() => empty(204), { rows: { "1": before } });
          const backend = yield* makeModeBackend(mode, server);

          const result = yield* backend.applyMutations(context, [
            mutation(1, "todos/update", {
              type: "todos",
              id: "1",
              attributes: { title: "second" },
            }),
          ]);

          expect(result.hints).toEqual([
            {
              collection: "todos",
              ids: ["1"],
              values: [
                { id: "1", value: { title: "second", done: false, id: "1", relationships: {} } },
              ],
              oldValues: [{ id: "1", value: beforeRow }],
            },
          ]);
        })
    );

    it.effect("[create 1, delete 1 rejected] keeps the create's value", () =>
      Effect.gen(function* () {
        // The delete is rejected, so the row still exists and its create's value is hinted.
        const server =
          mode === "atomic"
            ? makeServer((request, index) =>
                index === 0
                  ? rejectionAt(1, "gone")
                  : respond(200, resultsFor(request.body["atomic:operations"]))
              )
            : makeServer((request) =>
                request.method === "DELETE"
                  ? respond(422, {
                      errors: [{ status: "422", title: "Unprocessable", detail: "gone" }],
                    })
                  : empty(204)
              );
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "x" } }),
          mutation(2, "todos/delete", { type: "todos", id: "1" }),
        ]);

        expect(result.rejected).toEqual([
          {
            clientId: "client-1",
            mutationId: Protocol.MutationId.make(2),
            reason: expect.any(String),
          },
        ]);
        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["1"],
            values: [{ id: "1", value: { title: "x", id: "1", relationships: {} } }],
          },
        ]);
      })
    );
  });
});

/**
 * Change hints carry each row's pre-push value as `oldValues` (as
 * MemoryBackend does). An update or delete reads its row before the push
 * writes it, once per row per push, on both delivery paths.
 */
const before: StoredRow = { attributes: { title: "before", done: false } };
const beforeRow = { title: "before", done: false, id: "1", relationships: {} };

/** The writes a server answers without a document: empty atomic results, or 204. */
const bareWrites = (mode: HintMode) => (request: Recorded) =>
  mode === "atomic"
    ? respond(200, Atomic.results(request.body["atomic:operations"].map(() => Atomic.emptyResult)))
    : empty(204);

Arr.forEach(["atomic", "per-resource"] as const, (mode) => {
  describe(`JsonApiBackend change hints carry the pre-push row, ${mode} path`, () => {
    it.effect("an update of an existing row emits its pre-push value as oldValues", () =>
      Effect.gen(function* () {
        const server = makeServer(bareWrites(mode), { rows: { "1": before } });
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
        ]);

        // A partial PATCH hints the full row: `done` is carried over from the read.
        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["1"],
            values: [
              { id: "1", value: { title: "after", done: false, id: "1", relationships: {} } },
            ],
            oldValues: [{ id: "1", value: beforeRow }],
          },
        ]);
        expect(sequenceOf(server)).toEqual(
          mode === "atomic"
            ? ["GET /todos/1", "POST /operations"]
            : ["GET /todos/1", "PATCH /todos/1"]
        );
      })
    );

    it.effect("a row several writes of one push touch is read once, before the first", () =>
      Effect.gen(function* () {
        const server = makeServer(bareWrites(mode), { rows: { "1": before } });
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "a" } }),
          mutation(2, "todos/update", { type: "todos", id: "1", attributes: { title: "b" } }),
        ]);

        // One atomic request carries both writes; the per-resource path sends two.
        expect(sequenceOf(server)).toEqual(
          mode === "atomic"
            ? ["GET /todos/1", "POST /operations"]
            : ["GET /todos/1", "PATCH /todos/1", "PATCH /todos/1"]
        );
        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["1"],
            values: [{ id: "1", value: { title: "b", done: false, id: "1", relationships: {} } }],
            oldValues: [{ id: "1", value: beforeRow }],
          },
        ]);
      })
    );

    it.effect("a row the push creates has no old value, and a later update merges over it", () =>
      Effect.gen(function* () {
        const server = makeServer(bareWrites(mode));
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/create", {
            type: "todos",
            id: "2",
            attributes: { title: "new", done: false },
          }),
          mutation(2, "todos/update", { type: "todos", id: "2", attributes: { title: "newer" } }),
        ]);

        // A row the push creates was absent before the push: neither path reads it, so a
        // 404 on that read cannot fail the push. The hint has no old value.
        expect(readsOf(server, "/todos/2")).toHaveLength(0);
        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["2"],
            values: [
              { id: "2", value: { title: "newer", done: false, id: "2", relationships: {} } },
            ],
          },
        ]);
      })
    );

    it.effect("the server's document is the row's value when it returns one", () =>
      Effect.gen(function* () {
        const serverRow = { title: "after", done: false, createdAt: "server" };
        const server = makeServer(
          mode === "atomic"
            ? () => respond(200, Atomic.results([Atomic.result(resource("1", serverRow))]))
            : () => respond(200, { data: resource("1", serverRow) }, jsonHeaders),
          { rows: { "1": before } }
        );
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
        ]);

        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["1"],
            values: [
              {
                id: "1",
                value: {
                  title: "after",
                  done: false,
                  createdAt: "server",
                  id: "1",
                  relationships: {},
                },
              },
            ],
            oldValues: [{ id: "1", value: beforeRow }],
          },
        ]);
      })
    );

    it.effect("a relationship a write sets, or leaves, is hinted in the row's linkage shape", () =>
      Effect.gen(function* () {
        const withAuthor: StoredRow = {
          attributes: { title: "before", done: false },
          relationships: { author: { data: { type: "users", id: "u1" } } },
        };
        const server = makeServer(bareWrites(mode), { rows: { "1": withAuthor } });
        const backend = yield* makeModeBackend(mode, server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/create", {
            type: "todos",
            id: "2",
            attributes: { title: "new" },
            relationships: { author: { data: { type: "users", id: "u2" } } },
          }),
          mutation(2, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
        ]);

        // The derived update writes attributes only, so the read row's `author` carries over unchanged.
        // Rows are hinted in the order the push applied their writes.
        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["2", "1"],
            values: [
              {
                id: "2",
                value: {
                  title: "new",
                  id: "2",
                  relationships: { author: { type: "users", id: "u2" } },
                },
              },
              {
                id: "1",
                value: {
                  title: "after",
                  done: false,
                  id: "1",
                  relationships: { author: { type: "users", id: "u1" } },
                },
              },
            ],
            oldValues: [
              {
                id: "1",
                value: {
                  title: "before",
                  done: false,
                  id: "1",
                  relationships: { author: { type: "users", id: "u1" } },
                },
              },
            ],
          },
        ]);
      })
    );

    it.effect(
      "a read that fails transiently fails the push, writes nothing, and a retry applies it",
      () =>
        Effect.gen(function* () {
          const server = makeServer(bareWrites(mode), {
            rows: { "1": before },
            readStatuses: [503],
          });
          const backend = yield* makeModeBackend(mode, server);
          const update = [
            mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
          ];

          const failure = yield* Effect.flip(backend.applyMutations(context, update));
          expect(failure._tag).toBe("BackendError");
          expect(failure.message).toContain("HTTP 503");
          expect(writesOf(server)).toHaveLength(0);
          expect(yield* backend.lastMutationIds(context)).toEqual({});

          const result = yield* backend.applyMutations(context, update);
          expect(writesOf(server)).toHaveLength(1);
          expect(result.lastMutationIds).toEqual({ "client-1": 1 });
          expect(result.hints[0]?.oldValues).toEqual([{ id: "1", value: beforeRow }]);
        })
    );

    it.effect(
      "a read that fails after an earlier write: atomic writes nothing, per-resource keeps that write",
      () =>
        Effect.gen(function* () {
          const server = makeServer(bareWrites(mode), {
            rows: { "1": before },
            readStatuses: [503],
          });
          const backend = yield* makeModeBackend(mode, server);
          // The create reads nothing, so the update's read is the one that fails.
          const push = [
            mutation(1, "todos/create", { type: "todos", id: "2", attributes: { title: "new" } }),
            mutation(2, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
          ];

          const failure = yield* Effect.flip(backend.applyMutations(context, push));
          expect(failure._tag).toBe("BackendError");
          // Atomic: every read precedes the one request, so nothing was sent. Per-resource:
          // the create applied and is acknowledged, so the retry does not resend it.
          expect(writesOf(server)).toHaveLength(mode === "atomic" ? 0 : 1);
          expect(yield* backend.lastMutationIds(context)).toEqual(
            mode === "atomic" ? {} : { "client-1": 1 }
          );

          const result = yield* backend.applyMutations(context, push);
          expect(writesOf(server)).toHaveLength(mode === "atomic" ? 1 : 2);
          expect(result.lastMutationIds).toEqual({ "client-1": 2 });
          // The per-resource retry hints only the update: the create's hint went with the failed push.
          expect(result.hints.map((hint) => hint.ids)).toEqual(
            mode === "atomic" ? [["2", "1"]] : [["1"]]
          );
        })
    );

    it.effect("a 2xx read whose document names no resource fails the push and sends no write", () =>
      Effect.gen(function* () {
        const server = makeServer(bareWrites(mode), { readDocuments: [{ data: null }] });
        const backend = yield* makeModeBackend(mode, server);

        const failure = yield* Effect.flip(
          backend.applyMutations(context, [
            mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
          ])
        );
        // A read with no row cannot supply the old value, so the update is not sent without one.
        expect(failure._tag).toBe("BackendError");
        expect(failure.message).toContain("returned no resource");
        expect(readsOf(server, "/todos/1")).toHaveLength(1);
        expect(writesOf(server)).toHaveLength(0);
        expect(yield* backend.lastMutationIds(context)).toEqual({});
      })
    );

    Arr.forEach([403, 404], (status) => {
      it.effect(`a read refused with HTTP ${status} fails the push and writes nothing`, () =>
        Effect.gen(function* () {
          const server = makeServer(bareWrites(mode), {
            rows: { "1": before },
            readStatuses: [status],
          });
          const backend = yield* makeModeBackend(mode, server);

          const failure = yield* Effect.flip(
            backend.applyMutations(context, [
              mutation(1, "todos/update", {
                type: "todos",
                id: "1",
                attributes: { title: "after" },
              }),
            ])
          );
          // The read is the one thing that decides whether the write may go: a refused read
          // stops the push, so the server is not written and the ledger does not move.
          expect(failure._tag).toBe("BackendError");
          expect(failure.message).toContain(`HTTP ${status}`);
          expect(writesOf(server)).toHaveLength(0);
          expect(yield* backend.lastMutationIds(context)).toEqual({});
        })
      );

      it.effect(
        `a read refused with HTTP ${status} after an earlier write: atomic writes nothing, per-resource keeps that write`,
        () =>
          Effect.gen(function* () {
            const server = makeServer(bareWrites(mode), {
              rows: { "1": before },
              readStatuses: [status],
            });
            const backend = yield* makeModeBackend(mode, server);
            const push = [
              mutation(1, "todos/create", { type: "todos", id: "2", attributes: { title: "new" } }),
              mutation(2, "todos/update", {
                type: "todos",
                id: "1",
                attributes: { title: "after" },
              }),
            ];

            const failure = yield* Effect.flip(backend.applyMutations(context, push));
            expect(failure._tag).toBe("BackendError");
            expect(writesOf(server)).toHaveLength(mode === "atomic" ? 0 : 1);
            expect(yield* backend.lastMutationIds(context)).toEqual(
              mode === "atomic" ? {} : { "client-1": 1 }
            );
          })
      );
    });
  });
});

/** The first request is refused on its create; the resend and later requests apply. */
const refusedCreate = (request: Recorded, index: number) =>
  index === 0 ? rejectionAt(0, "exists") : bareWrites("atomic")(request);

/**
 * A create the atomic path refuses (the row already exists, a conflict) leaves
 * its row in place, so a later update or delete of that row in the same batch
 * must still carry the pre-push value. The batch reads that row before
 * the resend, and only when such a write is still to be sent.
 */
describe("JsonApiBackend atomic batch after a refused create", () => {
  it.effect(
    "an update of the refused create's row carries the pre-push row, merged with the write",
    () =>
      Effect.gen(function* () {
        const server = makeServer(refusedCreate, { rows: { "1": before } });
        const backend = yield* makeModeBackend("atomic", server);

        const result = yield* backend.applyMutations(context, [
          mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "again" } }),
          mutation(2, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
        ]);

        // The refused request, the read of the row, then the resend without the create.
        expect(sequenceOf(server)).toEqual([
          "POST /operations",
          "GET /todos/1",
          "POST /operations",
        ]);
        expect(result.rejected).toEqual([
          { clientId: "client-1", mutationId: Protocol.MutationId.make(1), reason: "exists" },
        ]);
        expect(result.lastMutationIds).toEqual({ "client-1": 2 });
        expect(result.hints).toEqual([
          {
            collection: "todos",
            ids: ["1"],
            values: [
              { id: "1", value: { title: "after", done: false, id: "1", relationships: {} } },
            ],
            oldValues: [{ id: "1", value: beforeRow }],
          },
        ]);
      })
  );

  it.effect("a delete of the refused create's row carries the pre-push row", () =>
    Effect.gen(function* () {
      const server = makeServer(refusedCreate, { rows: { "1": before } });
      const backend = yield* makeModeBackend("atomic", server);

      const result = yield* backend.applyMutations(context, [
        mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "again" } }),
        mutation(2, "todos/delete", { type: "todos", id: "1" }),
      ]);

      expect(sequenceOf(server)).toEqual(["POST /operations", "GET /todos/1", "POST /operations"]);
      expect(result.lastMutationIds).toEqual({ "client-1": 2 });
      expect(result.hints).toEqual([
        {
          collection: "todos",
          ids: ["1"],
          values: [],
          oldValues: [{ id: "1", value: beforeRow }],
        },
      ]);
    })
  );

  Arr.forEach([503, 404], (status) => {
    it.effect(
      `a read of the refused create's row failing with HTTP ${status} fails the push, sends no resend, and a retry applies it`,
      () =>
        Effect.gen(function* () {
          // The first two requests are refused on the create (the retry's first request too),
          // so the resend happens only once the read succeeds.
          const server = makeServer(
            (request, index) =>
              index <= 1 ? rejectionAt(0, "exists") : bareWrites("atomic")(request),
            { rows: { "1": before }, readStatuses: [status] }
          );
          const backend = yield* makeModeBackend("atomic", server);
          const push = [
            mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "again" } }),
            mutation(2, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
          ];

          const failure = yield* Effect.flip(backend.applyMutations(context, push));
          expect(failure._tag).toBe("BackendError");
          expect(failure.message).toContain(`HTTP ${status}`);
          // The refused batch was never resent, so nothing was written and the ledger is unmoved.
          expect(sequenceOf(server)).toEqual(["POST /operations", "GET /todos/1"]);
          expect(yield* backend.lastMutationIds(context)).toEqual({});

          const result = yield* backend.applyMutations(context, push);
          expect(sequenceOf(server)).toEqual([
            "POST /operations",
            "GET /todos/1",
            "POST /operations",
            "GET /todos/1",
            "POST /operations",
          ]);
          expect(result.lastMutationIds).toEqual({ "client-1": 2 });
          expect(result.hints[0]?.oldValues).toEqual([{ id: "1", value: beforeRow }]);
        })
    );
  });

  it.effect("a refused create with no later write of its row is not read", () =>
    Effect.gen(function* () {
      const server = makeServer(refusedCreate, { rows: { "1": before } });
      const backend = yield* makeModeBackend("atomic", server);

      const result = yield* backend.applyMutations(context, [
        mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "again" } }),
        mutation(2, "todos/create", { type: "todos", id: "2", attributes: { title: "new" } }),
      ]);

      // Nothing the resend writes needs the refused row's old value, so no read can fail the push.
      expect(readsOf(server, "/todos/1")).toHaveLength(0);
      expect(sequenceOf(server)).toEqual(["POST /operations", "POST /operations"]);
      expect(result.rejected).toEqual([
        { clientId: "client-1", mutationId: Protocol.MutationId.make(1), reason: "exists" },
      ]);
      expect(result.hints[0]?.oldValues).toBeUndefined();
    })
  );
});

/**
 * A push that writes a resource with no `getOne` route is refused before its
 * first write on either delivery path, so the writes before it are not sent (S2).
 */
describe("JsonApiBackend checks getOne for the whole push before its first write", () => {
  const mixed = HttpApi.make("app")
    .add(
      HttpApiGroup.make("todos")
        .add(HttpApiEndpoint.get("getOne", "/todos/:id", { ...idParam, success: Schema.Unknown }))
        .add(HttpApiEndpoint.post("create", "/todos", body))
    )
    .add(
      HttpApiGroup.make("notes").add(
        HttpApiEndpoint.patch("update", "/notes/:id", { ...idParam, ...body })
      )
    );

  Arr.forEach(["atomic", "per-resource"] as const, (mode) => {
    it.effect(
      `a write no getOne route can read sends nothing, even after an earlier write, ${mode} path`,
      () =>
        Effect.gen(function* () {
          const inspected = JsonApiSync.inspect(mixed);
          const server = makeServer(bareWrites(mode));
          const backend = yield* JsonApiBackend.make({
            authorizeWrite: JsonApiBackend.upstreamAuthorizes,
            baseUrl: "http://api.test",
            resources: inspected.resources,
            mutators: inspected.registry.mutators,
            operations: inspected.operations,
            ...Defined.fields({ atomic: mode === "atomic" ? { path: "/operations" } : undefined }),
          }).pipe(withLayer(server.layer));

          const failure = yield* Effect.flip(
            backend.applyMutations(context, [
              mutation(1, "todos/create", { type: "todos", id: "2", attributes: { title: "new" } }),
              mutation(2, "notes/update", {
                type: "notes",
                id: "1",
                attributes: { body: "after" },
              }),
            ])
          );
          expect(failure._tag).toBe("BackendError");
          expect(failure.message).toContain('"notes" has no getOne route');
          expect(server.requests).toHaveLength(0);
          expect(yield* backend.lastMutationIds(context)).toEqual({});
        })
    );
  });
});

/** A resource that receives updates or deletes but has no `getOne` route cannot be read before a write. */
describe("JsonApiBackend without a getOne route for updated or deleted resources", () => {
  const writeOnly = HttpApi.make("app").add(
    HttpApiGroup.make("todos")
      .add(HttpApiEndpoint.patch("update", "/todos/:id", { ...idParam, ...body }))
      .add(HttpApiEndpoint.make("DELETE")("remove", "/todos/:id", idParam))
  );

  Arr.forEach(["atomic", "per-resource"] as const, (mode) => {
    it.effect(`an update or delete fails its push before any write, ${mode} path`, () =>
      Effect.gen(function* () {
        const inspected = JsonApiSync.inspect(writeOnly);
        const server = makeServer(bareWrites(mode));
        const backend = yield* JsonApiBackend.make({
          authorizeWrite: JsonApiBackend.upstreamAuthorizes,
          baseUrl: "http://api.test",
          resources: inspected.resources,
          mutators: inspected.registry.mutators,
          operations: inspected.operations,
          ...Defined.fields({ atomic: mode === "atomic" ? { path: "/operations" } : undefined }),
        }).pipe(withLayer(server.layer));

        const failure = yield* Effect.flip(
          backend.applyMutations(context, [
            mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "after" } }),
          ])
        );
        expect(failure._tag).toBe("BackendError");
        expect(failure.message).toContain('"todos" has no getOne route');
        expect(server.requests).toHaveLength(0);
        expect(yield* backend.lastMutationIds(context)).toEqual({});
      })
    );
  });

  it.effect("a resource that only receives creates needs no getOne route", () =>
    Effect.gen(function* () {
      const createOnly = HttpApi.make("app").add(
        HttpApiGroup.make("todos").add(HttpApiEndpoint.post("create", "/todos", body))
      );
      const inspected = JsonApiSync.inspect(createOnly);
      const server = makeServer(() => empty(204));
      const backend = yield* JsonApiBackend.make({
        authorizeWrite: JsonApiBackend.upstreamAuthorizes,
        baseUrl: "http://api.test",
        resources: inspected.resources,
        mutators: inspected.registry.mutators,
        operations: inspected.operations,
      }).pipe(withLayer(server.layer));
      const result = yield* backend.applyMutations(context, [
        mutation(1, "todos/create", { type: "todos", id: "1", attributes: { title: "x" } }),
      ]);
      expect(result.lastMutationIds).toEqual({ "client-1": 1 });
    })
  );
});

/**
 * A mutation whose args do not decode fails the push where its turn comes, as
 * it did before the getOne check: on the per-resource path the writes before it
 * are delivered, and on the atomic path nothing is sent, since the batch decodes
 * before its one request.
 */
describe("JsonApiBackend and a mutation whose args do not decode", () => {
  const push = [
    mutation(1, "todos/create", { type: "todos", id: "2", attributes: { title: "x" } }),
    mutation(2, "todos/update", { type: "todos", id: "1", attributes: 5 }),
  ];

  it.effect(
    "an undecodable later mutation does not block the earlier writes, per-resource path",
    () =>
      Effect.gen(function* () {
        const server = makeServer(bareWrites("per-resource"));
        const backend = yield* makeModeBackend("per-resource", server);

        const failure = yield* Effect.flip(backend.applyMutations(context, push));
        expect(failure._tag).toBe("BackendError");
        expect(failure.message).toContain('Invalid args for mutator "todos/update"');
        // The create reached the server; the undecodable update is refused before any read.
        expect(sequenceOf(server)).toEqual(["POST /todos"]);
        expect(yield* backend.lastMutationIds(context)).toEqual({ "client-1": 1 });
      })
  );

  it.effect("an undecodable mutation sends nothing on the atomic path", () =>
    Effect.gen(function* () {
      const server = makeServer(bareWrites("atomic"));
      const backend = yield* makeModeBackend("atomic", server);

      const failure = yield* Effect.flip(backend.applyMutations(context, push));
      expect(failure._tag).toBe("BackendError");
      expect(failure.message).toContain('Invalid args for mutator "todos/update"');
      expect(server.requests).toHaveLength(0);
      expect(yield* backend.lastMutationIds(context)).toEqual({});
    })
  );
});

/**
 * A mutation-id gap is refused before the push sends anything, on both paths
 * (Backend.ts guarantee 1). The per-resource path used to acknowledge a later
 * mutation while the skipped one was never applied.
 */
describe("JsonApiBackend refuses a mutation-id gap before any write", () => {
  Arr.forEach(["atomic", "per-resource"] as const, (mode) => {
    it.effect(`a push that skips an id is refused and sends nothing, ${mode} path`, () =>
      Effect.gen(function* () {
        const server = modeServer(mode);
        const backend = yield* makeModeBackend(mode, server);
        yield* backend.applyMutations(context, [
          mutation(1, "todos/create", { type: "todos", id: "2", attributes: { title: "one" } }),
        ]);
        const writesBefore = writesOf(server).length;

        const failure = yield* Effect.flip(
          backend.applyMutations(context, [
            mutation(3, "todos/create", { type: "todos", id: "3", attributes: { title: "three" } }),
            mutation(4, "todos/create", { type: "todos", id: "4", attributes: { title: "four" } }),
          ])
        );
        expect(failure._tag).toBe("BackendError");
        expect(failure.message).toBe('Mutation-id gap for client "client-1": expected 2, got 3');
        expect(writesOf(server)).toHaveLength(writesBefore);
        expect(yield* backend.lastMutationIds(context)).toEqual({ "client-1": 1 });
      })
    );
  });
});

/** A stateful server answering both the per-resource and the atomic routes. */
const makeStatefulServer = () => {
  const store = MutableHashMap.empty<
    string,
    { type: string; id: string; attributes: Record<string, Schema.Json> }
  >();
  const server = makeServer((request) => {
    if (request.method === "GET" && request.path === "/todos")
      return respond(200, { data: [...MutableHashMap.values(store)] }, jsonHeaders);
    if (request.method === "POST" && request.path === "/todos") {
      const data = request.body.data;
      MutableHashMap.set(store, data.id, {
        type: "todos",
        id: data.id,
        attributes: data.attributes,
      });
      return respond(201, { data }, jsonHeaders);
    }
    if (request.method === "POST" && request.path === "/operations") {
      const ops: ReadonlyArray<any> = request.body["atomic:operations"];
      Arr.forEach(ops, (op) => {
        if (op.op === "add")
          MutableHashMap.set(store, op.data.id, {
            type: "todos",
            id: op.data.id,
            attributes: op.data.attributes,
          });
      });
      return respond(200, resultsFor(ops));
    }
    return empty(405);
  });
  return { ...server, store };
};

describe("JsonApiSync.layer atomic detection", () => {
  const all = Subset.make({ collection: "todos" });
  const createAndSync = Effect.fn("createAndSync")(function* () {
    const engine = yield* ClientEngine.ClientEngine;
    yield* engine.subscribe(all);
    yield* engine.mutate("todos/create", {
      type: "todos",
      id: "1",
      attributes: { title: "atomic" },
    });
    yield* engine.push;
    yield* engine.pull;
    return (yield* engine.query(all)).map((row) => decodeTitled(row.value).title);
  });

  it.effect("pushes through the reflected operations endpoint", () =>
    Effect.gen(function* () {
      const server = makeStatefulServer();
      const titles = yield* createAndSync().pipe(
        withLayer(
          JsonApiSync.layer(api, {
            baseUrl: "http://api.test",
            clientId: "client-1",
            clientGroupId: Protocol.ClientGroupId.make("group-1"),
          }).pipe(Layer.provide(server.layer))
        )
      );
      expect(titles).toEqual(["atomic"]);
      expect(MutableHashMap.has(server.store, "1")).toBe(true);
      const writes = server.requests.filter((request) => request.method === "POST");
      expect(writes.map((request) => request.path)).toEqual(["/operations"]);
    }).pipe(Effect.scoped)
  );

  it.effect("`atomic: false` keeps one request per mutation", () =>
    Effect.gen(function* () {
      const server = makeStatefulServer();
      const titles = yield* createAndSync().pipe(
        withLayer(
          JsonApiSync.layer(api, {
            baseUrl: "http://api.test",
            clientId: "client-1",
            clientGroupId: Protocol.ClientGroupId.make("group-1"),
            atomic: false,
          }).pipe(Layer.provide(server.layer))
        )
      );
      expect(titles).toEqual(["atomic"]);
      const writes = server.requests.filter((request) => request.method === "POST");
      expect(writes.map((request) => request.path)).toEqual(["/todos"]);
    }).pipe(Effect.scoped)
  );
});

/**
 * Rejection memory (as for MemoryBackend): a replayed copy of a push
 * whose mutations were committed as rejected reports those rejections again,
 * with their reasons, and a push that starts past them forgets them. Both
 * delivery paths are covered. The server rejects the update of row 2 and the
 * delete of row 3, so one push carries two rejections.
 */
const rejectingOps = (mode: HintMode) => {
  // The atomic path rejects operations 1 and 2 of its first request, then
  // accepts the resend. The per-resource path rejects the update and the delete.
  const script = (request: Recorded, index: number): Response => {
    if (mode === "atomic") {
      if (index === 0)
        return respond(422, {
          errors: [
            {
              title: "Gone",
              detail: "title taken",
              source: { pointer: Atomic.operationPointer(1) },
            },
            {
              title: "Gone",
              detail: "not allowed",
              source: { pointer: Atomic.operationPointer(2) },
            },
          ],
        });
      return respond(200, resultsFor(request.body["atomic:operations"]));
    }
    return request.method === "PATCH" || request.method === "DELETE"
      ? respond(422, { errors: [{ title: "Refused", detail: "no" }] }, jsonHeaders)
      : empty(204);
  };
  return makeServer(script, { rows: threeRows });
};

const makeRejectingBackend = (mode: HintMode, server: ReturnType<typeof rejectingOps>) =>
  JsonApiBackend.make({
    authorizeWrite: JsonApiBackend.upstreamAuthorizes,
    baseUrl: "http://api.test",
    resources,
    mutators: registry.mutators,
    operations,
    ...Defined.fields({ atomic: mode === "atomic" ? { path: "/operations" } : undefined }),
  }).pipe(withLayer(server.layer));

const createFour = mutation(4, "todos/create", {
  type: "todos",
  id: "4",
  attributes: { title: "fourth" },
});

Arr.forEach(["atomic", "per-resource"] as const, (mode) => {
  describe(`JsonApiBackend rejection memory, ${mode} path`, () => {
    it.effect(
      "a replayed push reports the committed rejections and their reasons, sending nothing",
      () =>
        Effect.gen(function* () {
          const server = rejectingOps(mode);
          const backend = yield* makeRejectingBackend(mode, server);

          const first = yield* backend.applyMutations(context, three);
          expect(first.rejected?.map((entry) => entry.mutationId)).toEqual([2, 3]);
          const writesAfterFirst = writesOf(server).length;

          // A retry after a lost response: every id is acknowledged, so nothing is
          // sent, and the response reports the same two rejections.
          const replay = yield* backend.applyMutations(context, three);
          expect(writesOf(server)).toHaveLength(writesAfterFirst);
          expect(replay.rejected).toEqual(first.rejected);
          expect(replay.hints).toEqual([]);
          expect(replay.lastMutationIds).toEqual({ "client-1": 3 });
        })
    );

    it.effect(
      "a rejection is forgotten once a push starts past it, and kept while a push still carries it",
      () =>
        Effect.gen(function* () {
          const server = rejectingOps(mode);
          const backend = yield* makeRejectingBackend(mode, server);
          const first = yield* backend.applyMutations(context, three);
          expect(first.rejected).toHaveLength(2);

          // A push that still carries 2 and 3 keeps their rejections.
          const kept = yield* backend.applyMutations(context, [...three, createFour]);
          expect(kept.rejected).toEqual(first.rejected);
          expect(kept.lastMutationIds).toEqual({ "client-1": 4 });

          // The next push starts at 5, so the client has seen the outcome of 1 to 4.
          const late = yield* backend.applyMutations(context, [
            mutation(5, "todos/create", {
              type: "todos",
              id: "5",
              attributes: { title: "fifth" },
            }),
          ]);
          expect(late.lastMutationIds).toEqual({ "client-1": 5 });
          const replay = yield* backend.applyMutations(context, three);
          expect(replay.rejected).toBeUndefined();
          expect(replay.lastMutationIds).toEqual({ "client-1": 5 });
        })
    );
  });
});

/** A server whose listing answers one row, `1`, and which takes the push's writes. */
const listingServer = (mode: HintMode) =>
  makeServer(
    (request) => {
      if (request.method === "GET")
        return respond(
          200,
          { data: [{ type: "todos", id: "1", attributes: before.attributes }] },
          jsonHeaders
        );
      return mode === "atomic"
        ? respond(200, resultsFor(request.body["atomic:operations"]))
        : empty(204);
    },
    { rows: { "1": before } }
  );

/**
 * A listing caches its rows, and `getRows` serves a cached row without a read.
 * The backend's own writes must keep that cache current: a row the push
 * updates or deletes is not served at its pre-push value afterwards.
 */
describe("JsonApiBackend getRows after its own writes", () => {
  Arr.forEach(["atomic", "per-resource"] as const, (mode) => {
    it.effect(`getRows returns a row's post-update value without a re-list, ${mode} path`, () =>
      Effect.gen(function* () {
        const server = listingServer(mode);
        const backend = yield* makeModeBackend(mode, server);
        yield* backend.evaluate(context, Subset.make({ collection: "todos" }));

        yield* backend.applyMutations(context, [
          mutation(1, "todos/update", { type: "todos", id: "1", attributes: { title: "second" } }),
        ]);

        const [row] = yield* backend.getRows(context, "todos", [Protocol.RowId.make("1")]);
        expect(defined(row).value).toHaveProperty("title", "second");
        // Only the listing and the read before the write reached the server.
        expect(readsOf(server, "/todos")).toHaveLength(1);
        expect(readsOf(server, "/todos/1")).toHaveLength(1);
      })
    );

    it.effect(`getRows omits a row a listing cached once a push deletes it, ${mode} path`, () =>
      Effect.gen(function* () {
        const server = listingServer(mode);
        const backend = yield* makeModeBackend(mode, server);
        yield* backend.evaluate(context, Subset.make({ collection: "todos" }));

        yield* backend.applyMutations(context, [
          mutation(1, "todos/delete", { type: "todos", id: "1" }),
        ]);

        // The row is gone from the cache, so the server answers the read: its 404 omits it.
        expect(yield* backend.getRows(context, "todos", [Protocol.RowId.make("1")])).toEqual([]);
      })
    );
  });
});

/** A listing answers rows 1 and 2, both `before`; `write` answers the push's writes, by arrival index. */
const twoRowServer = (write: (request: Recorded, index: number) => Response) =>
  makeServer(
    (request, index) =>
      request.method === "GET"
        ? respond(
            200,
            {
              data: ["1", "2"].map((id) => ({ type: "todos", id, attributes: before.attributes })),
            },
            jsonHeaders
          )
        : write(request, index),
    { rows: { "1": before, "2": before } }
  );

/** Updates of rows 1 and 2, each to "second". */
const updateRowOne = mutation(1, "todos/update", {
  type: "todos",
  id: "1",
  attributes: { title: "second" },
});
const updateRowTwo = mutation(2, "todos/update", {
  type: "todos",
  id: "2",
  attributes: { title: "second" },
});
const twoUpdates = [updateRowOne, updateRowTwo];

/** The title `getRows` serves for each row, by id. */
const titlesOf = (rows: ReadonlyArray<{ readonly id: string; readonly value: unknown }>) =>
  R.fromEntries(rows.map((row) => [row.id, decodeMaybeTitled(row.value).title]));

/**
 * The cache is updated only by writes the server applied: a rejected or
 * failed write leaves the row at its pre-push value, and a write that applied
 * before a failure keeps its new value.
 */
describe("JsonApiBackend getRows after rejected and failed writes", () => {
  it.effect(
    "a per-resource update the server rejects with 409 leaves getRows at the pre-push value",
    () =>
      Effect.gen(function* () {
        const server = twoRowServer((request) =>
          request.path === "/todos/1" && request.method === "PATCH"
            ? respond(409, { errors: [{ title: "Conflict", detail: "stale" }] }, jsonHeaders)
            : empty(204)
        );
        const backend = yield* makeModeBackend("per-resource", server);
        yield* backend.evaluate(context, Subset.make({ collection: "todos" }));

        const result = yield* backend.applyMutations(context, [updateRowOne]);
        expect(result.rejected?.map((entry) => entry.mutationId)).toEqual([1]);
        expect(
          titlesOf(yield* backend.getRows(context, "todos", [Protocol.RowId.make("1")]))
        ).toEqual({
          "1": "before",
        });
      })
  );

  it.effect(
    "an atomic 422 on operation 1 of 2 applies row 1 and leaves row 2 at its pre-push value",
    () =>
      Effect.gen(function* () {
        const server = twoRowServer((request, index) =>
          index === 0
            ? rejectionAt(1, "stale")
            : respond(200, resultsFor(request.body["atomic:operations"]))
        );
        const backend = yield* makeModeBackend("atomic", server);
        yield* backend.evaluate(context, Subset.make({ collection: "todos" }));

        const result = yield* backend.applyMutations(context, twoUpdates);
        expect(result.rejected?.map((entry) => entry.mutationId)).toEqual([2]);
        expect(
          titlesOf(
            yield* backend.getRows(context, "todos", [
              Protocol.RowId.make("1"),
              Protocol.RowId.make("2"),
            ])
          )
        ).toEqual({
          "1": "second",
          "2": "before",
        });
      })
  );

  it.effect("a transient 500 on the atomic request leaves both rows at their pre-push value", () =>
    Effect.gen(function* () {
      const server = twoRowServer(() => respond(500, { errors: [{ title: "Down" }] }, jsonHeaders));
      const backend = yield* makeModeBackend("atomic", server);
      yield* backend.evaluate(context, Subset.make({ collection: "todos" }));

      const failure = yield* Effect.flip(backend.applyMutations(context, twoUpdates));
      expect(failure._tag).toBe("BackendError");
      expect(
        titlesOf(
          yield* backend.getRows(context, "todos", [
            Protocol.RowId.make("1"),
            Protocol.RowId.make("2"),
          ])
        )
      ).toEqual({
        "1": "before",
        "2": "before",
      });
    })
  );

  it.effect(
    "a per-resource write applied before a 500 keeps its value, and the failed row stays at its pre-push value",
    () =>
      Effect.gen(function* () {
        const server = twoRowServer((_request, index) =>
          index === 0 ? empty(204) : respond(500, { errors: [{ title: "Down" }] }, jsonHeaders)
        );
        const backend = yield* makeModeBackend("per-resource", server);
        yield* backend.evaluate(context, Subset.make({ collection: "todos" }));

        const failure = yield* Effect.flip(backend.applyMutations(context, twoUpdates));
        expect(failure._tag).toBe("BackendError");
        expect(
          titlesOf(
            yield* backend.getRows(context, "todos", [
              Protocol.RowId.make("1"),
              Protocol.RowId.make("2"),
            ])
          )
        ).toEqual({
          "1": "second",
          "2": "before",
        });
      })
  );
});

/** A per-resource backend over a client that records each request's abort signal. */
const recordingBackend = (answer: (request: HttpClientRequest.HttpClientRequest) => Response) => {
  const signals: Array<AbortSignal> = [];
  const client = HttpClient.make((request, _url, signal) =>
    Effect.sync(() => {
      signals.push(signal);
      return HttpClientResponse.fromWeb(request, answer(request));
    })
  );
  const inspected = JsonApiSync.inspect(plainApi);
  return JsonApiBackend.make({
    authorizeWrite: JsonApiBackend.upstreamAuthorizes,
    baseUrl: "http://api.test",
    resources: inspected.resources,
    mutators: inspected.registry.mutators,
    operations: inspected.operations,
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.map((backend) => ({ backend, signals }))
  );
};

/**
 * A response whose body the backend never reads (a refused write, an absent
 * row) is still released: its request's signal is aborted once handled.
 */
describe("JsonApiBackend releases unread response bodies", () => {
  it.effect("a write answered 500", () =>
    Effect.gen(function* () {
      const { backend, signals } = yield* recordingBackend(() =>
        respond(500, { errors: [{ title: "Down" }] }, jsonHeaders)
      );
      const failure = yield* Effect.flip(
        backend.applyMutations(context, [
          mutation(1, "todos/create", { type: "todos", id: "1", attributes: {} }),
        ])
      );
      expect(failure._tag).toBe("BackendError");
      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    })
  );

  it.effect("a row read answered 404", () =>
    Effect.gen(function* () {
      const { backend, signals } = yield* recordingBackend(() =>
        respond(404, { errors: [{ title: "Not found" }] }, jsonHeaders)
      );
      expect(yield* backend.getRows(context, "todos", [Protocol.RowId.make("1")])).toEqual([]);
      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    })
  );
});
