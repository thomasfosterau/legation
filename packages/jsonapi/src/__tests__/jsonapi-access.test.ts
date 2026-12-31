/**
 * What JsonApiBackend does before it trusts a write or a listing: a write the
 * caller may not make is never sent, a paged listing is read to its end or
 * refused, and a request is answered with the rows its own evaluation admitted.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Backend, Collection } from "@thomasfosterau/legation";
import { Defined, Protocol, Subset } from "@thomasfosterau/legation/internal";
import * as JsonApiBackend from "../JsonApiBackend.js";
import * as JsonApiSync from "../JsonApiSync.js";

const idParam = { params: Schema.Struct({ id: Schema.String }) };
const body = { payload: Schema.Unknown, success: Schema.Unknown };
const api = HttpApi.make("app").add(
  HttpApiGroup.make("orders")
    .add(HttpApiEndpoint.get("list", "/orders", { success: Schema.Unknown }))
    .add(HttpApiEndpoint.get("getOne", "/orders/:id", { ...idParam, success: Schema.Unknown }))
    .add(HttpApiEndpoint.post("create", "/orders", body))
    .add(HttpApiEndpoint.patch("update", "/orders/:id", { ...idParam, ...body }))
    .add(HttpApiEndpoint.delete("delete", "/orders/:id", { ...idParam, success: Schema.Unknown }))
);
const { resources, registry, operations } = JsonApiSync.inspect(api);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const respond = (status: number, document?: unknown) =>
  new Response(document === undefined ? null : encodeJson(document), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });

const order = (id: string, owner: string) => ({ type: "orders", id, attributes: { owner } });

const isWrite = (request: string) => !request.startsWith("GET");

/** A backend over a server that answers `GET`s from `answer`, and every write with `write`. */
const backendOver = Effect.fnUntraced(function* (options: {
  readonly answer: (url: URL) => Response;
  readonly write?: (writes: number) => Response;
  readonly authorizeWrite?: JsonApiBackend.AuthorizeWrite;
  readonly atomic?: boolean;
  readonly baseUrl?: string;
}) {
  const requests = yield* Ref.make<ReadonlyArray<string>>([]);
  const client = HttpClient.make((request, url) =>
    Ref.updateAndGet(requests, (all) => [
      ...all,
      `${request.method} ${url.pathname}${url.search}`,
    ]).pipe(
      Effect.map((all) =>
        HttpClientResponse.fromWeb(
          request,
          request.method === "GET"
            ? options.answer(url)
            : (options.write?.(all.filter(isWrite).length) ?? respond(204))
        )
      )
    )
  );
  const backend = yield* JsonApiBackend.make({
    authorizeWrite: options.authorizeWrite ?? JsonApiBackend.upstreamAuthorizes,
    baseUrl: options.baseUrl ?? "http://api.test",
    resources,
    mutators: registry.mutators,
    operations,
    ...Defined.fields({ atomic: options.atomic === true ? { path: "/operations" } : undefined }),
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));

  return { backend, requests, writes: Effect.map(Ref.get(requests), Array.filter(isWrite)) };
});

const mallory: Backend.SyncContext = {
  clientGroupId: Protocol.ClientGroupId.make("group-1"),
  identity: "mallory",
};

const mutation = (
  mutationId: number,
  mutator: string,
  args: Readonly<Record<string, Schema.Json>>
) => ({
  clientId: "client-1",
  mutationId: Protocol.MutationId.make(mutationId),
  mutator,
  args: { type: "orders", ...args },
  createdAt: 0,
});

/** The caller owns the row as it is, when there is one, and as the write leaves it. */
const ownRows: JsonApiBackend.AuthorizeWrite = ({ context, write, current }) =>
  Effect.succeed(
    Option.match(current, {
      onNone: () => write.attributes?.["owner"] === context.identity,
      onSome: (row) =>
        row["owner"] === context.identity &&
        (write.attributes?.["owner"] ?? row["owner"]) === context.identity,
    })
  );

const refusal = (mutationId: number) => ({
  clientId: "client-1",
  mutationId,
  reason: "not allowed",
});

describe("JsonApiBackend authorizeWrite", () => {
  const stored = { mine: "mallory", theirs: "alice" };
  const answer = (url: URL) => {
    const id = url.pathname.replace("/orders/", "");
    return id === "mine" || id === "theirs"
      ? respond(200, { data: order(id, stored[id]) })
      : respond(404);
  };

  it.effect.each([true, false])(
    "sends only the writes the caller may make, and settles the rest (atomic: %j)",
    (atomic) =>
      Effect.gen(function* () {
        const { backend, writes } = yield* backendOver({ answer, authorizeWrite: ownRows, atomic });
        const result = yield* backend.applyMutations(mallory, [
          mutation(1, "orders/update", { id: "theirs", attributes: { status: "refunded" } }),
          mutation(2, "orders/delete", { id: "theirs" }),
          mutation(3, "orders/update", { id: "mine", attributes: { status: "refunded" } }),
          // The caller's own row, but given to someone else.
          mutation(4, "orders/update", { id: "mine", attributes: { owner: "alice" } }),
          mutation(5, "orders/create", { id: "new", attributes: { owner: "mallory" } }),
          // Allowed by the create before it, which is not on the server yet.
          mutation(6, "orders/update", { id: "new", attributes: { status: "paid" } }),
        ]);
        expect(result.rejected).toEqual([refusal(1), refusal(2), refusal(4)]);
        expect(result.lastMutationIds).toEqual({ "client-1": 6 });
        expect(result.hints.flatMap(({ ids }) => ids)).toEqual(["mine", "new"]);
        expect(yield* writes).toEqual(
          atomic
            ? ["POST /operations"]
            : ["PATCH /orders/mine", "POST /orders", "PATCH /orders/new"]
        );
      })
  );

  it.effect("checks an atomic batch's later write against the row a refused create left", () =>
    Effect.gen(function* () {
      const { backend, writes } = yield* backendOver({
        answer,
        authorizeWrite: ownRows,
        atomic: true,
        write: () =>
          respond(409, {
            errors: [{ detail: "taken", source: { pointer: "/atomic:operations/0" } }],
          }),
      });
      const result = yield* backend.applyMutations(mallory, [
        mutation(1, "orders/create", { id: "theirs", attributes: { owner: "mallory" } }),
        mutation(2, "orders/update", { id: "theirs", attributes: { status: "refunded" } }),
      ]);
      expect(result.rejected).toEqual([{ ...refusal(1), reason: "taken" }, refusal(2)]);
      expect(yield* writes).toEqual(["POST /operations"]);
    })
  );
});

/** A listing page of one order, with its next link and `meta`. */
const page = (id: string, next?: unknown, meta?: Readonly<Record<string, Schema.Json>>) =>
  respond(200, {
    data: [order(id, "alice")],
    ...Defined.fields({ links: next === undefined ? undefined : { next }, meta }),
  });

describe("JsonApiBackend listings", () => {
  const all = Subset.make({ collection: "orders" });

  it.effect("reads every page, on the API's own origin", () =>
    Effect.gen(function* () {
      const { backend, requests } = yield* backendOver({
        answer: (url) =>
          url.searchParams.get("page") === "2"
            ? page("b", { href: "/orders?page=3" })
            : url.searchParams.get("page") === "3"
              ? page("c")
              : page("a", "http://elsewhere.test/orders?page=2"),
      });
      const entries = yield* backend.evaluate(mallory, all);
      expect(entries.map(({ id }) => id)).toEqual(["a", "b", "c"]);
      expect(yield* Ref.get(requests)).toEqual([
        "GET /orders",
        "GET /orders?page=2",
        "GET /orders?page=3",
      ]);
    })
  );

  it.effect("reads no page past a full window", () =>
    Effect.gen(function* () {
      const { backend, requests } = yield* backendOver({
        answer: () => page("a", "/orders?page=2", { total: 9 }),
      });
      const [answer] = yield* (
        backend.evaluateCounted?.(mallory, [Subset.make({ collection: "orders", limit: 1 })]) ??
        Effect.die("the backend counts")
      );
      expect(answer).toMatchObject({ entries: [{ id: "a" }], total: 9 });
      expect(yield* Ref.get(requests)).toHaveLength(1);
    })
  );

  it.effect.each([
    ["a total above what it returned", () => page("a", undefined, { total: 2 })],
    ["a next page already read", () => page("a", "/orders?page=2")],
    ["a next page that is not a URL", () => page("a", "http://[")],
  ] as const)("refuses an incomplete listing: %s", ([, answer]) =>
    Effect.gen(function* () {
      const { backend } = yield* backendOver({ answer });
      const error = yield* Effect.flip(backend.evaluate(mallory, all));
      expect(error.message).toContain('listing of "orders" is incomplete');
    })
  );

  it.effect("answers a request with the values it evaluated, not a later listing's", () =>
    Effect.gen(function* () {
      const attributes = MutableHashMap.make(["note", "public"]);
      const { backend } = yield* backendOver({
        answer: () =>
          respond(200, {
            data: [{ type: "orders", id: "a", attributes: Object.fromEntries(attributes) }],
          }),
      });
      const ids = [Collection.RowId.make("a")];
      const request = yield* Backend.forRequest(backend);
      const [entry] = yield* request.evaluate(mallory, all);
      MutableHashMap.set(attributes, "note", "private");
      yield* backend.evaluate(mallory, all);
      const [row] = yield* request.getRows(mallory, "orders", ids);
      expect(row).toMatchObject({ version: entry?.version, value: { note: "public" } });
    }).pipe(Effect.scoped)
  );
});
