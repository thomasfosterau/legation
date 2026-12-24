/**
 * Ledger stores: the in-memory default and the key/value store adapter.
 */
import { describeWrapped, expect, layer, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { KeyValueStore } from "effect/persistence";
import { BackendError, type Backend } from "@thomasfosterau/legation";
import * as JsonApiBackend from "../JsonApiBackend.js";
import * as JsonApiSync from "../JsonApiSync.js";
import * as Ledger from "../Ledger.js";
import { Protocol } from "@thomasfosterau/legation/internal";

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonText);

const group: Ledger.GroupLedger = {
  lastMutationIds: {
    "client-1": Protocol.MutationId.make(3),
    "client-2": Protocol.MutationId.make(1),
  },
  rejections: [
    { clientId: "client-1", mutationId: Protocol.MutationId.make(2), reason: "title taken" },
  ],
  owners: { "client-1": "user-1" },
};

describeWrapped("Ledger.memory", (it) => {
  it.effect("reads an empty group and persists nothing", () =>
    Effect.gen(function* () {
      expect(yield* Ledger.memory.read("g")).toEqual(Ledger.emptyGroup);
      yield* Ledger.memory.write("g", group);
      expect(yield* Ledger.memory.read("g")).toEqual(Ledger.emptyGroup);
    })
  );
});

describe("Ledger.keyValue", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("reads an unknown group as empty", () =>
      Effect.gen(function* () {
        const store = Ledger.keyValue(yield* KeyValueStore.KeyValueStore);
        expect(yield* store.read("never-written")).toEqual(Ledger.emptyGroup);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("round-trips a group, keeping each group under its own key", () =>
      Effect.gen(function* () {
        const kv = yield* KeyValueStore.KeyValueStore;
        const store = Ledger.keyValue(kv);
        yield* store.write("g", group);
        expect(yield* store.read("g")).toEqual(group);
        expect(yield* store.read("other")).toEqual(Ledger.emptyGroup);
        expect(yield* kv.has("legation-jsonapi:ledger:g")).toBe(true);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("reads a ledger stored before clients had owners", () =>
      Effect.gen(function* () {
        const kv = yield* KeyValueStore.KeyValueStore;
        const stored = { lastMutationIds: group.lastMutationIds, rejections: group.rejections };
        yield* kv.set("legation-jsonapi:ledger:g", encodeJson(stored));
        expect(yield* Ledger.keyValue(kv).read("g")).toEqual(stored);
      })
    );
  });

  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect(
      "refuses a stored value that does not decode, rather than reading it as empty",
      () =>
        Effect.gen(function* () {
          const kv = yield* KeyValueStore.KeyValueStore;
          yield* kv.set("legation-jsonapi:ledger:g", "{not json");
          const store = Ledger.keyValue(kv);
          const notJson = yield* Effect.flip(store.read("g"));
          expect(notJson).toBeInstanceOf(BackendError);
          yield* kv.set("legation-jsonapi:ledger:g", encodeJson({ lastMutationIds: { a: "x" } }));
          const notLedger = yield* Effect.flip(store.read("g"));
          expect(notLedger).toBeInstanceOf(BackendError);
        })
    );
  });
});

/**
 * The forgetting bound on the backend (as for MemoryBackend): a
 * rejection at exactly a push's floor is still reported, because the push does
 * not start past it, and it stops being reported once a push starts past it.
 * The per-resource server refuses every update and delete with a 422.
 */
const idParam = { params: Schema.Struct({ id: Schema.String }) };
const boundApi = HttpApi.make("app").add(
  HttpApiGroup.make("todos")
    .add(HttpApiEndpoint.get("getOne", "/todos/:id", { ...idParam, success: Schema.Unknown }))
    .add(
      HttpApiEndpoint.post("create", "/todos", {
        payload: Schema.Unknown,
        success: Schema.Unknown,
      })
    )
    .add(
      HttpApiEndpoint.patch("update", "/todos/:id", {
        ...idParam,
        payload: Schema.Unknown,
        success: Schema.Unknown,
      })
    )
    .add(HttpApiEndpoint.make("DELETE")("remove", "/todos/:id", idParam))
);
const boundInspected = JsonApiSync.inspect(boundApi);

const json = (status: number, document: unknown) =>
  new Response(encodeJson(document), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });

const refusingServer = HttpClient.make((request, url) =>
  Effect.sync(() => {
    const id = url.pathname.match(/^\/todos\/([^/]+)$/)?.[1];
    if (request.method === "GET" && id !== undefined)
      return HttpClientResponse.fromWeb(
        request,
        json(200, { data: { type: "todos", id, attributes: { title: "stored" } } })
      );
    if (request.method === "PATCH" || request.method === "DELETE")
      return HttpClientResponse.fromWeb(
        request,
        json(422, { errors: [{ title: "Refused", detail: "no" }] })
      );
    return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
  })
);

const boundMutation = (mutationId: number, mutator: string, args: unknown) => ({
  clientId: "client-1",
  mutationId: Protocol.MutationId.make(mutationId),
  mutator,
  args,
  createdAt: 0,
});

describeWrapped("JsonApiBackend rejection memory bound", (it) => {
  it.effect("a rejection at a push's floor is kept, and forgotten once a push starts past it", () =>
    Effect.gen(function* () {
      const backend = yield* JsonApiBackend.make({
        authorizeWrite: JsonApiBackend.upstreamAuthorizes,
        baseUrl: "http://api.test",
        resources: boundInspected.resources,
        mutators: boundInspected.registry.mutators,
        operations: boundInspected.operations,
      }).pipe(Effect.provideService(HttpClient.HttpClient, refusingServer));
      const context: Backend.SyncContext = {
        clientGroupId: Protocol.ClientGroupId.make("group-1"),
      };
      const update = boundMutation(1, "todos/update", {
        type: "todos",
        id: "1",
        attributes: { title: "x" },
      });
      const create = (mutationId: number, id: string) =>
        boundMutation(mutationId, "todos/create", {
          type: "todos",
          id,
          attributes: { title: id },
        });

      const first = yield* backend.applyMutations(context, [update]);
      expect(first.rejected?.map((entry) => entry.mutationId)).toEqual([1]);

      // A push whose lowest id is 1, the rejection's own id, does not start past it.
      const atFloor = yield* backend.applyMutations(context, [update, create(2, "4")]);
      expect(atFloor.rejected).toEqual(first.rejected);
      expect(atFloor.lastMutationIds).toEqual({ "client-1": 2 });

      // A push whose lowest id is 3 passes 1, so a copy of 1 is no longer reported.
      yield* backend.applyMutations(context, [create(3, "5")]);
      const late = yield* backend.applyMutations(context, [update]);
      expect(late.rejected).toBeUndefined();
      expect(late.lastMutationIds).toEqual({ "client-1": 3 });
    })
  );
});

const as = (principal: string): Backend.SyncContext => ({
  clientGroupId: Protocol.ClientGroupId.make("group-1"),
  principal,
});

// A gap: it binds its client and applies nothing, so only the binding is written.
const gapOf = (clientId: string) => ({ ...boundMutation(5, "none", {}), clientId });

describeWrapped("JsonApiBackend ledger writes", (it) => {
  it.effect("binds a push's clients in one write, and none of them if one is refused", () =>
    Effect.gen(function* () {
      const writes = yield* Ref.make<ReadonlyArray<Ledger.GroupLedger>>([]);
      const store: Ledger.LedgerStore = {
        ...Ledger.memory,
        write: (_clientGroupId, ledger) => Ref.update(writes, (all) => [...all, ledger]),
      };
      const backend = yield* JsonApiBackend.make({
        authorizeWrite: JsonApiBackend.upstreamAuthorizes,
        baseUrl: "http://api.test",
        resources: boundInspected.resources,
        mutators: boundInspected.registry.mutators,
        operations: boundInspected.operations,
        ledger: store,
      }).pipe(Effect.provideService(HttpClient.HttpClient, refusingServer));
      const clients = (prefix: string) =>
        Array.from({ length: 40 }, (_, n) => gapOf(`${prefix}-${n}`));

      yield* Effect.exit(backend.applyMutations(as("u1"), clients("mine")));
      const bound = yield* Ref.get(writes);
      expect(bound).toHaveLength(1);

      const mixed = yield* Effect.exit(
        backend.applyMutations(as("u2"), [...clients("theirs"), gapOf("mine-0")])
      );
      expect(Exit.isFailure(mixed)).toBe(true);
      expect(yield* Ref.get(writes)).toHaveLength(1);
      // So the first user may still take one of the ids the refused push named.
      yield* Effect.exit(backend.applyMutations(as("u1"), [gapOf("theirs-0")]));
      expect(yield* Ref.get(writes)).toHaveLength(2);
    })
  );
});
