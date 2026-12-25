/**
 * JsonApiBackend
 *
 * An implementation of the core `Backend` contract (ADR-0009) backed by a
 * JSON:API HTTP surface instead of app-owned storage. This is what lets the
 * library "figure out the sync story" from a plain REST API: the sync server
 * (in-process for the client-direct happy path) drives this backend's three
 * operations, and the existing engine supplies journal, overlay, rebase, and
 * CVR diffing on top.
 *
 * Mapping:
 * - `evaluate` lists the collection (`GET /{type}`), pushing the whole
 *   predicate to the server as the filter grammar's canonical `filter[...]`
 *   form via the `QueryEncoder` (exact under ADR-0028; a predicate that can
 *   never match skips the request) and applying predicate, order and limit
 *   locally with `Subset.apply` — the window is local, and re-running the
 *   filter is redundancy over an exact server answer, not correction.
 *   A paged listing is followed through its `links.next` until it is complete
 *   or the window is full; one that stays incomplete fails, so no rule is
 *   decided on part of a set.
 *   With `includes`, it adds `?include=...` and harvests the compound document's
 *   related rows, serving auto-subscribed `id IN (...)` subsets from that cache.
 * - `getRows` serves the values the same request's `evaluate` admitted, so a
 *   row changed since is never sent under the old value's authorization. A row
 *   the request did not evaluate comes from the cache `evaluate` populates and
 *   this backend's own writes keep current, or `GET /{type}/{id}`.
 *   The cache reflects this instance's own writes only, so a deployment runs
 *   one JsonApiBackend per server and writes the server only through it:
 *   another writer's changes go unseen, and `getRows` can serve a
 *   superseded row.
 * - `applyMutations` replays the batch as HTTP writes. Each mutation is one
 *   JSON:API write (`Write`: a create, update or delete of one resource —
 *   derived CRUD mutators map directly, and `writes` expresses custom
 *   mutators). With `atomic` configured the whole batch goes as one
 *   `atomic:operations` request (`create` → `add`, `update` → `update`,
 *   `delete` → `remove`, sent with the extension's media type); otherwise
 *   each write is its own `POST`/`PATCH`/`DELETE`.
 *
 * **Versioning.** A plain REST API exposes no row-version token, so versions
 * are a content hash of the resource value: the hash changes iff the row
 * changed, which is exactly what CVR diffing needs.
 *
 * **Change hints.** A push's hints carry each touched row's pre-push value as
 * `oldValues`, as MemoryBackend's do, so topic-derived fan-out (ADR-0023) pokes
 * the windows a row moved away from. A REST API keeps no change token, and
 * nothing here says whether a cached row is still current (a write made
 * elsewhere goes unseen; this backend's own writes do keep its cache
 * current), so the old value is always read: each update or delete does one
 * `GET /{type}/{id}` before its write, once per row per push. A row the push
 * creates was absent before the push, so it is not read (`enterBatchCreate`),
 * unless the server refuses the create and a later write of the row needs its
 * value (`readRefusedCreates`). An update or delete is either sent with its old
 * value or not sent: a row the server refuses for good to show (a 404 or
 * another permanent 4xx, or a 2xx with no resource) rejects the mutation, and
 * any other failed read fails the push with BackendError. On the atomic path nothing has been written by then, so the retry reads again. On the
 * per-resource path the writes before the failed read have already applied and
 * been acknowledged, so the retry does not resend them
 * and their hints are lost: the at-least-once delivery described below, as for
 * any transient write failure there. A resource that receives
 * updates or deletes needs a `getOne` route: without one each of its updates
 * and deletes fails its push, before anything is written. The new value of a
 * create or update is the server's returned document when it sends one, else
 * the row read before the push merged with the write (so a partial PATCH hints
 * the full row), else the written value.
 *
 * **Delivery semantics.** Without a cooperating server there is no
 * server-side mutation-id ledger, so this backend keeps one per client group:
 * the highest acknowledged id per client, and the rejections it remembers.
 * The ledger lives in this instance's memory by default (`Ledger.memory`), so
 * a restart of the backend forgets it: a resent mutation that was already
 * applied looks new, guarded only by the server's own idempotency, if any, and
 * a replayed copy or a pull can no longer report an earlier rejection. A
 * deployment that restarts its backend passes a durable `Ledger.LedgerStore`
 * (`ledger`, e.g. `Ledger.keyValue` over an Effect `KeyValueStore`) to keep
 * both across restarts. Each ledger change is written after the server
 * has applied its writes and before the ids are acknowledged, in the order the
 * push already uses. If that ledger write fails after the server write
 * succeeded, the push fails with a `BackendError`. Mutations acknowledged earlier
 * in the same push keep their acknowledgement; the failed one and the rest of the
 * push are not acknowledged, so the client's resend re-applies them. On the atomic
 * path a rejection recorded before the failing write stays remembered, and the
 * resend records it again. That is the same window as a crash between the two
 * writes, and with or without a store the server's own idempotency is what guards
 * it.
 *
 * Over an atomic operations endpoint (`atomic` set) a push is all-or-nothing
 * per batch: one request, and the ledger advances only once the server has
 * applied every operation in it. A transient failure — transport, 5xx, or a
 * 4xx naming no operation — leaves the server holding nothing and the ledger
 * unmoved, so the client's retry resends the same batch. A 4xx error document
 * whose `source.pointer` names an operation (`Atomic.operationPointer(i)`) is
 * a permanent rejection of that mutation (ADR-0008's poison-mutation
 * semantics): it is recorded as rejected and the batch is resent without it,
 * until the remainder applies or nothing is left; every mutation in the batch
 * is then acknowledged in order (one round trip per rejection, bounded by the
 * batch size). `lid` is supported by the wire format but unused: derived
 * creates carry the client-generated `id`, and no mutator yet needs a
 * server-assigned one.
 *
 * The ledger also remembers the rejections it has made, so a
 * replayed copy of a rejected mutation lists it in `rejected` with the same reason,
 * as MemoryBackend does. A push forgets the rejections below its lowest id per
 * client. The memory is bounded per client: a client that never pushes again keeps
 * its last push's rejections. It assumes one journal per `clientId`, which backend
 * contiguity already requires.
 *
 * Over per-resource endpoints (no `atomic`) delivery is *at-least-once*:
 * make writes idempotent (client-generated ids on create; PATCH/DELETE are
 * naturally idempotent) and retries are safe.
 */

import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Atomic } from "@thomasfosterau/effect-jsonapi";
import {
  Backend,
  BackendError,
  Collection,
  MutationRejected,
  Predicate,
} from "@thomasfosterau/legation";
import {
  Hash,
  Protocol,
  RejectionMemory,
  UnknownMutator,
  Defined,
} from "@thomasfosterau/legation/internal";
import { ClientOwner, InvalidArgs, Subset } from "@thomasfosterau/legation/internal";
import type { Mutation } from "@thomasfosterau/legation";
import {
  documentToRows,
  parseResponse,
  resourceToRow,
  type RelationshipRef,
} from "./CollectionLoader.js";
import type { EndpointRef, Operation, ResourceMap } from "./Convention.js";
import { toRow, type JsonApiRow, type OperationInfo } from "./Derive.js";
import { defaultEncoder, type QueryEncoder } from "./JsonApiQuery.js";
import type { InvalidWriteArgs } from "./errors.js";
import * as Ledger from "./Ledger.js";
import { type JsonApiDocument, Relationship, ResourceObject } from "./schema.js";

/**
 * One JSON:API write — the unit both delivery paths speak: a create (`POST`,
 * or atomic `add`), update (`PATCH` / `update`) or delete (`DELETE` /
 * `remove`) of one resource. Creates carry the client-generated id.
 */
export interface Write {
  readonly operation: "create" | "update" | "delete";
  readonly type: string;
  readonly id: Collection.RowId;
  readonly attributes?: Record<string, unknown>;
  readonly relationships?: Record<string, unknown>;
}

/**
 * How one mutator's decoded args replay as a single JSON:API {@link Write},
 * or the {@link InvalidWriteArgs} refusing them. A refusal fails the push as
 * args that do not decode do; a function that throws is a defect.
 */
export type Expression = (args: unknown) => Result.Result<Write, InvalidWriteArgs>;

/** One write waiting to be sent upstream, as {@link JsonApiBackendConfig.authorizeWrite} is asked about it. */
export interface WriteRequest {
  /** Who pushed it: `identity` is what the server's `identity` resolved, absent for an anonymous caller. */
  readonly context: Backend.SyncContext;
  /** The write as it would be sent, its `attributes` and `relationships` included. */
  readonly write: Write;
  /**
   * The row as the write would find it: read from the upstream, with this
   * push's earlier writes laid over it. `None` for a row the push does not
   * know, which a create's is.
   */
  readonly current: Option.Option<JsonApiRow>;
}

/** Whether a caller may make a write. A failure fails the push, which the client then retries. */
export type AuthorizeWrite = (request: WriteRequest) => Effect.Effect<boolean, BackendError>;

/**
 * Says that the upstream decides each write itself, by credentials the
 * `HttpClient` attaches for **the caller**: a client that runs in the caller's
 * own browser, or one that forwards their session. Never use it with a service
 * credential, which would let any caller make any write the service may.
 */
export const upstreamAuthorizes: unique symbol = Symbol.for(
  "@thomasfosterau/legation-jsonapi/upstreamAuthorizes"
);

/** Configuration for {@link make}. */
export interface JsonApiBackendConfig {
  /** Base URL the resource paths are resolved against (no trailing slash). */
  readonly baseUrl: string;
  readonly resources: ResourceMap;
  /** Mutator definitions, for decoding/validating pushed args. */
  readonly mutators: ReadonlyMap<string, Mutation.AnyMutator>;
  /** Mutator name → CRUD operation + type. */
  readonly operations: ReadonlyMap<string, OperationInfo>;
  /**
   * Mutators beyond the derived CRUD ones, and how to express each one's
   * decoded args as a single JSON:API `Write`. Consulted before `operations`,
   * so an app can push its own named intents through this backend as long
   * as each is one create/update/delete of one resource. A function refuses
   * args it cannot express by returning an {@link InvalidWriteArgs} failure.
   */
  readonly writes?: ReadonlyMap<string, Expression>;
  /**
   * Whether the caller may make a write, asked before it is sent. The sync
   * server's auth filters govern reads only, so nothing else stops a caller
   * from writing any row the `HttpClient`'s credentials can. Check both
   * `current` (whose row it is) and `write` (whose it would become). A write
   * answered `false` is rejected as the upstream's own 4xx is: acknowledged,
   * and rolled back on the client. {@link upstreamAuthorizes} leaves the
   * decision to the upstream.
   */
  readonly authorizeWrite: AuthorizeWrite | typeof upstreamAuthorizes;
  /**
   * The server's JSON:API Atomic Operations endpoint (`POST {path}`), when it
   * has one. With it set, `applyMutations` pushes a whole batch as one
   * all-or-nothing `atomic:operations` request; without it, each mutation is
   * its own request. `JsonApiSync` fills this in from the reflected api
   * (`Convention.reflectAtomic`).
   */
  readonly atomic?: { readonly path: string };
  /** Subset → JSON:API query string. Defaults to the exact filter-grammar encoder. */
  readonly query?: QueryEncoder;
  /**
   * Relationship names to compound-load per collection (`?include=...`). When a
   * listing pulls in related resources, they are harvested so an auto-subscribed
   * `id IN (...)` subset over those collections is served from the same response
   * — no extra round trip. See `Relationships.related`.
   */
  readonly includes?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * Where each client group's ledger (its acknowledged mutation ids and
   * remembered rejections) is kept across restarts. Unset, the ledger
   * lives in this instance's memory (`Ledger.memory`), so a restart forgets it.
   * `Ledger.keyValue` over a durable Effect `KeyValueStore` keeps it.
   */
  readonly ledger?: Ledger.LedgerStore;
  /**
   * How long one request (a read, a write or an atomic batch) may take, from
   * sending it to reading its answer, before it fails with a `BackendError`.
   * A write that times out may still have applied, like one whose connection
   * drops. Default 30 seconds.
   */
  readonly requestTimeout?: Duration.Input;
}

/** A mutation as the sync server pushes it to a backend. */
type PushedMutation = Protocol.Mutation;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The JSON:API media type, which a request document carries as its `Content-Type`. */
const MEDIA_TYPE = "application/vnd.api+json";

/**
 * Every request asks for a JSON:API document. Only a request with a body
 * names its content type: on a bodiless one it is meaningless, and since it is
 * not CORS-safelisted it would preflight every cross-origin read.
 */
const acceptHeaders = { Accept: MEDIA_TYPE } as const;

/** A `GET` for a JSON:API document. */
const getRequest = (url: string) =>
  HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(acceptHeaders));

/** A request carrying a JSON:API document. */
const documentRequest = (request: HttpClientRequest.HttpClientRequest, body: unknown) =>
  request.pipe(
    HttpClientRequest.bodyText(encodeJson(body), MEDIA_TYPE),
    HttpClientRequest.setHeaders(acceptHeaders)
  );

/** An atomic operations request asks for the extension media type its body carries. */
const atomicHeaders = { Accept: Atomic.MEDIA_TYPE } as const;

const trimSlashes = (s: string): string => s.replace(/\/+$/, "");

/**
 * A row id as one path segment, percent-encoded: `None` for an id that is
 * empty or a dot segment (`.` / `..`), which URL parsing would resolve to
 * another path.
 */
const pathSegment = (id: string): Option.Option<string> =>
  id === "" || id === "." || id === ".." ? Option.none() : Option.some(encodeURIComponent(id));

/** Whether a row id can name a resource in a URL path (see {@link pathSegment}). */
const isPathSafe = (id: string): boolean => Option.isSome(pathSegment(id));

/**
 * Resolve a route template against the base url. The id fills the template's
 * `:id` parameter, or its only parameter whatever its name; a template with
 * any other parameter, or an id {@link pathSegment} refuses, fails.
 */
const urlFor = (
  baseUrl: string,
  path: string,
  id?: string
): Effect.Effect<string, BackendError> => {
  const params = Array.from(path.matchAll(/:([^/]+)/g), (match) => match[1] ?? "");
  const idParam = params.length === 1 ? params[0] : "id";
  if (params.some((param) => param !== idParam))
    return Effect.fail(
      new BackendError({ message: `Route "${path}" has a parameter other than the row id` })
    );
  if (Arr.isReadonlyArrayEmpty(params)) return Effect.succeed(trimSlashes(baseUrl) + path);
  return Option.match(pathSegment(id ?? ""), {
    onNone: () =>
      Effect.fail(
        new BackendError({ message: `Row id "${id ?? ""}" cannot name a resource in a URL` })
      ),
    onSome: (segment) =>
      Effect.succeed(trimSlashes(baseUrl) + path.replace(/:[^/]+/g, () => segment)),
  });
};

/** A content-hash row version: a plain REST API exposes no version token. */
export const versionOf = Hash.contentHash;

const backendError = (message: string) => (cause: unknown) => new BackendError({ message, cause });

/** The refusal for a mutation past its client's next expected id (Backend.ts guarantee 1). */
const mutationGap = (clientId: string, expected: number, got: number) =>
  new BackendError({
    message: `Mutation-id gap for client "${clientId}": expected ${expected}, got ${got}`,
  });

/** Append `?`/`&`-joined params to an existing query string. */
const appendQuery = (query: string, extra: string): string =>
  extra === "" ? query : query === "" ? `?${extra}` : `${query}&${extra}`;

/**
 * The set of ids a subset pins via an `id IN (...)` / `id = ...` filter, or
 * `None` if it isn't id-pinned. Used to recognize auto-subscribed
 * relationship subsets that the include fast-path can serve from cache.
 */
const pinnedIds = (predicate: Predicate.Predicate): Option.Option<HashSet.HashSet<string>> =>
  Match.value(predicate).pipe(
    Match.withReturnType<Option.Option<HashSet.HashSet<string>>>(),
    Match.tag("In", (node) =>
      node.field === "id"
        ? Option.some(HashSet.fromIterable(node.values.map((value) => String(value))))
        : Option.none()
    ),
    Match.tag("Compare", (node) =>
      node.op === "eq" && node.field === "id"
        ? Option.some(HashSet.make(String(node.value)))
        : Option.none()
    ),
    Match.tag("And", (node) => Arr.findFirst(node.predicates, pinnedIds)),
    Match.orElse(() => Option.none())
  );

/** What an applied write leaves in its row: the value it wrote, or a delete. */
type WriteEffect = { readonly _tag: "put"; readonly value: unknown } | { readonly _tag: "delete" };

/**
 * Fold one applied write's effect into a push's PUT values (mutates `puts`). A
 * put records the row's value. A delete drops an earlier write's value for the
 * row, so a later delete in the same push leaves the hint naming it as a
 * delete.
 */
const recordEffect = (
  puts: Map<string, Map<Collection.RowId, unknown>>,
  collection: string,
  id: Collection.RowId,
  effect: WriteEffect
): void => {
  if (P.isTagged(effect, "put")) {
    puts.set(
      collection,
      (puts.get(collection) ?? new Map<Collection.RowId, unknown>()).set(id, effect.value)
    );
  } else {
    puts.get(collection)?.delete(id);
  }
};

/** Record a touched id under its collection (mutates `touched`). */
const recordTouched = (
  touched: Map<string, Set<Collection.RowId>>,
  collection: string,
  id: Collection.RowId
): void => {
  touched.set(collection, (touched.get(collection) ?? new Set<Collection.RowId>()).add(id));
};

/** What one push knows about a row it writes (ADR-0023's `oldValues`). */
interface RowEntry {
  /** The row's value before the push's first write to it: none when absent, or when the push created it. */
  readonly before: Option.Option<JsonApiRow>;
  /** The row's value after the writes applied so far: none once deleted, or when unknown. */
  current: Option.Option<JsonApiRow>;
}

/** The mutable accumulators one push folds its per-mutation outcomes into. */
interface WriteAccumulator {
  readonly touched: Map<string, Set<Collection.RowId>>;
  readonly puts: Map<string, Map<Collection.RowId, unknown>>;
  readonly rejected: Array<Backend.RejectedMutation>;
  /** The rows this push has read or applied a write to, by collection, then id. */
  readonly rows: Map<string, Map<Collection.RowId, RowEntry>>;
}

/** The row entry for (collection, id), if this push has entered the row. */
const entryOf = (
  acc: WriteAccumulator,
  collection: string,
  id: Collection.RowId
): Option.Option<RowEntry> => Option.fromUndefinedOr(acc.rows.get(collection)?.get(id));

/** A row's value after the push's writes so far: `None` when absent, or not entered. */
const currentOf = (acc: WriteAccumulator, write: Write): Option.Option<JsonApiRow> =>
  Option.flatMap(entryOf(acc, write.type, write.id), (entry) => entry.current);

/** Enter a row under (collection, id) (mutates `acc`). */
const setEntry = (
  acc: WriteAccumulator,
  collection: string,
  id: Collection.RowId,
  entry: RowEntry
): void => {
  acc.rows.set(
    collection,
    (acc.rows.get(collection) ?? new Map<Collection.RowId, RowEntry>()).set(id, entry)
  );
};

/**
 * The pre-push values this push read, as the hints' `olds`: the same snapshot
 * MemoryBackend takes before it applies a batch.
 */
const oldsOf = (acc: WriteAccumulator): Map<string, Map<Collection.RowId, unknown>> => {
  const olds = new Map<string, Map<Collection.RowId, unknown>>();
  acc.rows.forEach((entries, collection) =>
    entries.forEach((entry, id) => {
      if (Option.isSome(entry.before)) {
        olds.set(
          collection,
          (olds.get(collection) ?? new Map<Collection.RowId, unknown>()).set(id, entry.before.value)
        );
      }
    })
  );
  return olds;
};

/**
 * Fold one applied write into the push: the row's value after it, and the
 * write's effect on the hint. A row the push has not entered was absent before
 * the push wrote it (a create), so it starts with no value.
 */
const recordApplied = (
  acc: WriteAccumulator,
  write: Write,
  document: Option.Option<JsonApiRow>
): void => {
  const entry = Option.getOrElse(entryOf(acc, write.type, write.id), (): RowEntry => ({
    before: Option.none(),
    current: Option.none(),
  }));
  setEntry(acc, write.type, write.id, entry);
  entry.current =
    write.operation === "delete"
      ? Option.none<JsonApiRow>()
      : Option.some(rowAfter(write, entry.current, document));
  recordTouched(acc.touched, write.type, write.id);
  recordEffect(
    acc.puts,
    write.type,
    write.id,
    Option.isSome(entry.current) ? { _tag: "put", value: entry.current.value } : { _tag: "delete" }
  );
};

/** A write's `attributes` member, as sent. */
type WriteAttributes = NonNullable<Write["attributes"]>;

/** A write's `relationships` member, as sent. */
type WriteRelationships = NonNullable<Write["relationships"]>;

/** A resource object as a write sends it: `{ type, id, attributes, relationships? }`. */
interface WriteData {
  readonly type: string;
  readonly id: string;
  readonly attributes: WriteAttributes;
  readonly relationships?: WriteRelationships;
}

/** An atomic operation object: an `add` / `update` with its resource, or a `remove` by ref. */
type AtomicOperation =
  | { readonly op: "add" | "update"; readonly data: WriteData }
  | { readonly op: "remove"; readonly ref: { readonly type: string; readonly id: string } };

/** A JSON:API write body: one resource under `data`. */
interface WriteBody {
  readonly data: WriteData;
}

/** Build a JSON:API write body (`{ data: { type, id, attributes, ... } }`). */
const writeBody = (
  type: string,
  id: string,
  attributes: WriteAttributes,
  relationships?: WriteRelationships
): WriteBody => ({
  data: {
    type,
    id,
    attributes,
    ...Defined.fields({ relationships }),
  },
});

const decodeRelationship = Schema.decodeUnknownResult(Relationship);

/**
 * A write's relationships in the row's linkage shape, as `toRow` gives a
 * server document. A member that is not a JSON:API relationship object has
 * no linkage to give, so it is left out, as a relationship without `data` is.
 */
const linkageOf = (write: Write): Record<string, RelationshipRef> =>
  resourceToRow({
    type: write.type,
    id: write.id,
    relationships: R.filterMap(write.relationships ?? {}, (value) => decodeRelationship(value)),
  }).value.relationships;

/**
 * The value a create/update writes, as the hint carries it — the same shape
 * `toRow` gives a resource the server returned, so a hint looks alike
 * whichever path produced it and whatever the server answered.
 */
const writtenValue = (write: Write): JsonApiRow => ({
  ...write.attributes,
  id: write.id,
  relationships: linkageOf(write),
});

/** The row after a partial update: the row read before the push, with the write laid over it. */
const mergeWrite = (read: JsonApiRow, write: Write): JsonApiRow => ({
  ...read,
  ...write.attributes,
  id: write.id,
  relationships: { ...read.relationships, ...linkageOf(write) },
});

/**
 * The value a create or update leaves its row with: the server's document when
 * it returned one; otherwise the row's value so far merged with the write; or
 * the written value alone when the push does not know the row.
 */
const rowAfter = (
  write: Write,
  current: Option.Option<JsonApiRow>,
  document: Option.Option<JsonApiRow>
): JsonApiRow =>
  Option.getOrElse(document, () =>
    Option.isSome(current) ? mergeWrite(current.value, write) : writtenValue(write)
  );

/** Express a derived CRUD mutator's decoded args as one JSON:API write. */
const writeOf = (operation: OperationInfo, args: unknown): Effect.Effect<Write, BackendError> =>
  Match.value(operation.operation).pipe(
    Match.withReturnType<Effect.Effect<Write, BackendError>>(),
    Match.when("create", () => {
      // SAFETY: `operation` names a derived CRUD mutator, whose args schema
      // (`Derive.CreateArgs` here, and likewise below) decoded `args`.
      const a = args as {
        id: Collection.RowId;
        attributes: WriteAttributes;
        relationships?: WriteRelationships;
      };
      return Effect.succeed({
        operation: "create",
        type: operation.type,
        id: a.id,
        attributes: a.attributes,
        ...Defined.fields({ relationships: a.relationships }),
      });
    }),
    Match.when("update", () => {
      // SAFETY: decoded by `Derive.UpdateArgs` (see `create`).
      const a = args as { id: Collection.RowId; attributes: WriteAttributes };
      return Effect.succeed({
        operation: "update",
        type: operation.type,
        id: a.id,
        attributes: a.attributes,
      });
    }),
    Match.when("delete", () => {
      // SAFETY: decoded by `Derive.DeleteArgs` (see `create`).
      const a = args as { id: Collection.RowId };
      return Effect.succeed({ operation: "delete", type: operation.type, id: a.id });
    }),
    Match.orElse((op) =>
      Effect.fail(new BackendError({ message: `Operation "${op}" is not a write` }))
    )
  );

/** One write as an atomic operation object (`add` / `update` / `remove`). */
const operationOf = (write: Write): AtomicOperation =>
  Match.value(write.operation).pipe(
    Match.withReturnType<AtomicOperation>(),
    Match.when("create", () => ({
      op: "add",
      data: {
        type: write.type,
        id: write.id,
        attributes: write.attributes ?? {},
        ...Defined.fields({ relationships: write.relationships }),
      },
    })),
    Match.when("update", () => ({
      op: "update",
      data: {
        type: write.type,
        id: write.id,
        attributes: write.attributes ?? {},
        ...Defined.fields({ relationships: write.relationships }),
      },
    })),
    Match.when("delete", () => ({ op: "remove", ref: { type: write.type, id: write.id } })),
    Match.exhaustive
  );

/**
 * The index of the operation an error's `source.pointer` names — the
 * operation itself (`Atomic.operationPointer(i)`) or a member below it — or
 * `None` when the pointer names none of the `count` operations sent.
 */
const operationIndex = (pointer: string, count: number): Option.Option<number> => {
  const match = /^\/atomic:operations\/(\d+)(?:\/|$)/.exec(pointer);
  if (match === null) return Option.none();
  const index = Number(match[1]);
  return index < count && Atomic.operationPointer(index) === `/atomic:operations/${index}`
    ? Option.some(index)
    : Option.none();
};

/** The per-operation rejections an error document carries, by operation index. */
const rejectionsOf = (
  body: unknown,
  count: number,
  fallbackReason: string
): ReadonlyArray<{ readonly index: number; readonly reason: string }> => {
  // SAFETY: only `source.pointer` is relied on, after a string check; `detail`
  // and `title` are passed on as the server sent them, which JSON:API's error
  // object types as strings.
  const errors =
    P.isObject(body) && Array.isArray(body.errors)
      ? (body.errors as ReadonlyArray<{
          readonly title?: string;
          readonly detail?: string;
          readonly source?: { readonly pointer?: string };
        }>)
      : [];
  const byIndex = MutableHashMap.empty<number, string>();
  errors.forEach((error) => {
    const pointer = error?.source?.pointer;
    if (!P.isString(pointer)) return;
    const index = operationIndex(pointer, count);
    if (Option.isNone(index) || MutableHashMap.has(byIndex, index.value)) return;
    MutableHashMap.set(byIndex, index.value, error.detail ?? error.title ?? fallbackReason);
  });
  return [...byIndex].map(([index, reason]) => ({ index, reason }));
};

/** A write of one push's batch, with its position in the batch. */
interface BatchEntry {
  readonly index: number;
  readonly write: Write;
}

/** The row an `atomic:results` entry carries, if it returned a resource. */
const resultRow = (result: unknown): Option.Option<JsonApiRow> => {
  const data = P.isObject(result) ? result.data : undefined;
  return Option.map(Schema.decodeUnknownOption(ResourceObject)(data), (resource) =>
    toRow(resourceToRow(resource).value)
  );
};

/** One atomic request's outcome: everything applied, or some operations named as rejected. */
type AtomicOutcome =
  | { readonly _tag: "applied"; readonly results: ReadonlyArray<unknown> }
  | {
      readonly _tag: "rejected";
      readonly rejections: ReadonlyArray<{ readonly index: number; readonly reason: string }>;
    };

/**
 * Enter a row an atomic batch creates, before the batch's one request. The row
 * was absent before the push, so it needs no read: a later update or delete of
 * it in the same batch must not GET it, since that 404 would reject the write. An
 * entry already present (an earlier delete in the batch read the row) is kept.
 * A create the server refuses is the one case where the row may exist; the
 * resend reads it then (`readRefusedCreates`).
 */
const enterBatchCreate = (acc: WriteAccumulator, write: Write): void => {
  if (Option.isNone(entryOf(acc, write.type, write.id)))
    setEntry(acc, write.type, write.id, { before: Option.none(), current: Option.none() });
};

/**
 * How many client groups' ledgers are kept in memory beside a store that holds
 * them. A group past it is read from the store again.
 */
const MAX_KEPT_GROUPS = 10_000;

/** Why a write `authorizeWrite` refused was rejected, as its client is told. */
const NOT_ALLOWED = "not allowed";

/** The most requests one push makes for its whole atomic batch before it splits it. */
const MAX_ATOMIC_ROUNDS = 8;

/** The operations in each part of a split atomic batch. */
const ATOMIC_PART = 32;

/**
 * A client group's ledger as the backend holds it: the highest acknowledged
 * mutation id per client, and the rejections remembered per client, by mutation id.
 */
interface Group {
  readonly acknowledged: ReadonlyMap<string, Backend.MutationId>;
  readonly rejections: ReadonlyMap<string, ReadonlyMap<Backend.MutationId, string>>;
  /** The principal each bound client belongs to. */
  readonly owners: Readonly<Record<string, string>>;
}

/** A stored group ledger, as the backend holds it. */
const groupOf = (ledger: Ledger.GroupLedger): Group => {
  const rejections = new Map<string, Map<Backend.MutationId, string>>();
  ledger.rejections.forEach((entry) => {
    const ids = rejections.get(entry.clientId) ?? new Map<Backend.MutationId, string>();
    ids.set(entry.mutationId, entry.reason);
    rejections.set(entry.clientId, ids);
  });
  return {
    acknowledged: new Map(R.toEntries(ledger.lastMutationIds)),
    rejections,
    owners: ledger.owners ?? {},
  };
};

/** A group as the store holds it. */
const ledgerOf = (group: Group): Ledger.GroupLedger => ({
  lastMutationIds: R.fromEntries(group.acknowledged),
  rejections: [...group.rejections].flatMap(([clientId, ids]) =>
    [...ids].map(([mutationId, reason]) => ({ clientId, mutationId, reason }))
  ),
  ...Defined.fields({
    owners: R.isEmptyReadonlyRecord(group.owners) ? undefined : group.owners,
  }),
});

/** A listing's own `meta.total`, when it reports a non-negative integer. */
const reportedTotal = (document: JsonApiDocument): Option.Option<number> => {
  const total = P.hasProperty(document.meta, "total") ? document.meta.total : undefined;
  return P.isNumber(total) && Number.isInteger(total) && total >= 0
    ? Option.some(total)
    : Option.none();
};

/** The `links.next` a page names: `None` on the last page. */
const nextLink = (document: JsonApiDocument): Option.Option<string> => {
  const next = document.links?.["next"];
  const href = P.hasProperty(next, "href") ? next.href : next;
  return Option.map(Option.fromNullishOr(href), String);
};

/**
 * A page link as a URL on the API's own origin, whatever host the link names:
 * the request carries the API's credentials. `None` when it is not a URL.
 */
const pageUrl = (from: string, link: string): Option.Option<string> => {
  // A relative `baseUrl` has no origin to resolve against, so it borrows one.
  const placeholder = "http://relative.invalid";
  return Result.getSuccess(
    Result.try(() => {
      const base = new URL(from, placeholder);
      const { pathname, search } = new URL(link, base);
      return `${base.origin === placeholder ? "" : base.origin}${pathname}${search}`;
    })
  );
};

/** The most pages one listing is followed through. */
const MAX_PAGES = 1000;

/** The rows one request's evaluations admitted, by collection, then id. */
type Served = Map<string, Map<string, JsonApiRow>>;

// A subset's entries and total from the rows a listing (or the
// include cache) holds: the window is cut here, so the total is the
// matching rows before the cut, unless the listing reported its own
// `meta.total` (an upstream that pages its listings knows better).
const countedFrom = (
  values: ReadonlyArray<JsonApiRow>,
  subset: Subset.Subset,
  reported: Option.Option<number>,
  served: Served
): Backend.CountedEntries => {
  const { rows, total } = Subset.applyCounted(
    values.map((value) => ({ id: Collection.RowId.make(value.id), value })),
    subset
  );
  const admitted = served.get(subset.collection) ?? new Map<string, JsonApiRow>();
  rows.forEach(({ value }) => admitted.set(value.id, value));
  served.set(subset.collection, admitted);
  return {
    entries: rows.map((row) => ({ id: row.id, version: versionOf(row.value) })),
    total: Option.getOrElse(reported, () => total),
  };
};

/**
 * Build the JsonApiBackend from its config; requires an `HttpClient`.
 *
 * Every request goes through that client, so a cross-origin API called from a
 * browser needs `HttpClient.TracerPropagationEnabled` set to `false` there, or
 * `b3` and `traceparent` in its `Access-Control-Allow-Headers`.
 */
export const make: (
  config: JsonApiBackendConfig
) => Effect.Effect<Backend.Backend, never, HttpClient.HttpClient> = Effect.fn(
  "legation-jsonapi/JsonApiBackend.make"
)(function* (config) {
  const client = yield* HttpClient.HttpClient;
  /** A resource's endpoint for a CRUD role; `None` when it has no such resource or role. */
  const endpointOf = (type: string, operation: Operation): Option.Option<EndpointRef> =>
    Option.flatMap(
      Option.fromUndefinedOr(config.resources.get(type)),
      (endpoints) => endpoints[operation]
    );
  const encoder = config.query ?? defaultEncoder;
  const includes = config.includes ?? {};
  const writes = Option.fromUndefinedOr(config.writes);
  const atomicEndpoint = Option.fromUndefinedOr(config.atomic);
  // collection → id → the latest value this backend listed or wrote (warms getRows).
  const cache = yield* Ref.make(new Map<string, Map<string, JsonApiRow>>());
  // collection → ids known complete in cache via a compound `included` harvest.
  const includedIds = yield* Ref.make(new Map<string, Set<string>>());
  // clientGroupId → the group's ledger: read from the store on first use,
  // then kept current with each change written to it.
  // By client group, the least recently used first. Read and changed under `ledgerLock`.
  const groups = new Map<string, Group>();
  const ledgerStore = config.ledger ?? Ledger.memory;
  // Every ledger read-modify-write runs under this lock, so the store is never
  // written with a group that a concurrent change has already moved past.
  const ledgerLock = yield* Semaphore.make(1);

  // `withScope` ties each response to the scope `exchange` opens, so closing it
  // releases the body on every status path, whether it was read or not.
  const scopedClient = HttpClient.withScope(client);
  const requestTimeout = Duration.fromInputUnsafe(config.requestTimeout ?? Duration.seconds(30));
  /**
   * Send a request and handle its response; the response is released once
   * `onResponse` ends. Both together are bounded by `requestTimeout`.
   */
  const exchange = <A, E>(
    request: HttpClientRequest.HttpClientRequest,
    failure: string,
    onResponse: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>
  ): Effect.Effect<A, E | BackendError> =>
    scopedClient.execute(request).pipe(
      Effect.mapError(backendError(failure)),
      Effect.flatMap(onResponse),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () =>
          Effect.fail(
            new BackendError({
              message: `${failure}: timed out after ${Duration.format(requestTimeout)}`,
            })
          ),
      })
    );

  // A transport-level failure (connection lost) or a 5xx is transient — a
  // BackendError that aborts the push. A 4xx is a permanent rejection (bad
  // request, forbidden, conflict): the server did not apply the write, so it
  // is a MutationRejected that skips the mutation without poisoning the queue.
  // 408/429 are the transient exceptions in the 4xx band (timeout, rate limit).
  const transientStatuses = HashSet.make(408, 429);
  const isPermanentStatus = (status: number): boolean =>
    status >= 400 && status < 500 && !HashSet.has(transientStatuses, status);
  /** Send one write; the resource document it answers with, if it answers with one. */
  const sendWrite = (request: HttpClientRequest.HttpClientRequest) =>
    exchange(
      request,
      "JSON:API write failed",
      (response): Effect.Effect<Option.Option<JsonApiRow>, BackendError | MutationRejected> => {
        if (response.status >= 200 && response.status < 300)
          return response.json.pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.map(resultRow)
          );
        const message = `JSON:API write returned HTTP ${response.status}`;
        return isPermanentStatus(response.status)
          ? Effect.fail(new MutationRejected({ reason: message }))
          : Effect.fail(new BackendError({ message }));
      }
    );

  /**
   * The `getOne` route an update or delete reads its row through. A resource
   * with no such route cannot be written by update or delete, so the write
   * fails with BackendError before anything is sent.
   */
  const getOneFor = (type: string): Effect.Effect<{ readonly path: string }, BackendError> =>
    Effect.fromOption(endpointOf(type, "getOne")).pipe(
      Effect.mapError(
        () =>
          new BackendError({
            message: `"${type}" has no getOne route, so its updates and deletes cannot read the row before writing it`,
          })
      )
    );

  /**
   * Read a row before the push writes it: the value the server holds now. A
   * read the server answers for good (a 404 and any other permanent 4xx, or a
   * 2xx whose document carries no resource) is a MutationRejected, as the write
   * itself would be: another user may have deleted the row, and a push that
   * failed on it would hold back everything its client wrote since. The write is
   * not sent, because without its old value it would hint no `oldValues`. Any
   * other failure fails the push with BackendError. On the atomic path every
   * read precedes the one request, so nothing is written on a read the push
   * cannot complete. On the per-resource path the writes before the failed read
   * have already applied, and their hints are lost (see the module header's
   * delivery note).
   *
   * The cache is never consulted here: it has no freshness signal for a write
   * made elsewhere (a version token would be needed), and this backend's own
   * writes keep it current for `getRows` only. So each push reads the row.
   */
  const readBefore = Effect.fnUntraced(function* (
    type: string,
    id: string
  ): Effect.fn.Return<JsonApiRow, BackendError | MutationRejected> {
    const getOne = yield* getOneFor(type);
    const document = yield* exchange(
      getRequest(yield* urlFor(config.baseUrl, getOne.path, id)),
      `Failed to read ${type}/${id} before writing it`,
      (response): Effect.Effect<JsonApiDocument, BackendError | MutationRejected> => {
        if (response.status >= 200 && response.status < 300)
          return parseResponse(response).pipe(
            Effect.mapError(backendError(`Invalid JSON:API resource ${type}/${id}`))
          );
        const message = `JSON:API read of ${type}/${id} returned HTTP ${response.status}`;
        return isPermanentStatus(response.status)
          ? Effect.fail(new MutationRejected({ reason: message }))
          : Effect.fail(new BackendError({ message }));
      }
    );
    const resource = documentToRows(document).rows[0]?.value;
    if (resource === undefined)
      return yield* new MutationRejected({
        reason: `JSON:API read of ${type}/${id} returned no resource`,
      });
    return toRow(resource);
  });

  /**
   * Enter a row the write touches. An update or delete reads the row on the
   * push's first write to it, so the pre-push value is kept for the hint (the
   * read is `readBefore`, where a cache hit would replace it). A row
   * already entered is not read again. A create reads nothing and enters no
   * row: its row is entered when the create applies, or up front for the
   * atomic path's batch (`enterBatchCreate`).
   */
  const enterRow = (
    acc: WriteAccumulator,
    write: Write
  ): Effect.Effect<void, BackendError | MutationRejected> => {
    if (write.operation === "create" || Option.isSome(entryOf(acc, write.type, write.id)))
      return Effect.void;
    return readBefore(write.type, write.id).pipe(
      Effect.map((before) =>
        setEntry(acc, write.type, write.id, {
          before: Option.some(before),
          current: Option.some(before),
        })
      )
    );
  };

  /**
   * Refuse a write that cannot be read before it is sent: an update or delete
   * of a resource with no `getOne` route. Checked for a whole push before its
   * first write, so a push that cannot be read sends nothing on either path.
   */
  const checkReadable = (write: Write): Effect.Effect<void, BackendError> =>
    write.operation === "create" ? Effect.void : getOneFor(write.type).pipe(Effect.asVoid);

  /** Enter one write of an atomic batch before its request: a create as absent, others by reading the row. */
  const enterBatchWrite = (
    acc: WriteAccumulator,
    write: Write
  ): Effect.Effect<void, BackendError | MutationRejected> =>
    write.operation === "create"
      ? Effect.sync(() => enterBatchCreate(acc, write))
      : enterRow(acc, write);

  /**
   * Read the rows the batch's refused creates would have made absent.
   * The batch entered each row a create touches as absent, which is right only
   * while the create applies. The server refused these creates, so the row may
   * exist: when a later update or delete of it is still to be sent, read it
   * now, before the resend, so that write carries its pre-push value. Each row
   * is read at most once, and a row no remaining update or delete touches is
   * not read, so a create that applies never makes a read that can fail the push.
   * A row the server will not show is `rejected` instead, with each write the
   * batch still holds of it, up to one that creates it again.
   */
  const readRefusedCreates = (
    acc: WriteAccumulator,
    refused: ReadonlyArray<BatchEntry>,
    remaining: ReadonlyArray<BatchEntry>,
    reject: (entry: BatchEntry, reason: string) => void
  ): Effect.Effect<void, BackendError> =>
    Effect.forEach(
      refused.filter((entry) => entry.write.operation === "create"),
      (create) => {
        const { type, id } = create.write;
        const later = Arr.takeWhile(
          remaining.filter(
            (entry) =>
              entry.index > create.index && entry.write.type === type && entry.write.id === id
          ),
          (entry) => entry.write.operation !== "create"
        );
        const entry = entryOf(acc, type, id);
        if (
          Arr.isReadonlyArrayEmpty(later) ||
          Option.exists(entry, (known) => Option.isSome(known.before))
        )
          return Effect.void;
        return readBefore(type, id).pipe(
          Effect.map((row) =>
            setEntry(acc, type, id, { before: Option.some(row), current: Option.some(row) })
          ),
          Effect.catchTag("MutationRejected", ({ reason }) =>
            Effect.sync(() => later.forEach((write) => reject(write, reason)))
          )
        );
      },
      { concurrency: 1, discard: true }
    );

  const cacheRows = (collection: string, rows: ReadonlyArray<JsonApiRow>) =>
    Ref.update(cache, (current) => {
      const next = new Map(current);
      const map = new Map(next.get(collection) ?? []);
      rows.forEach((value) => map.set(value.id, value));
      next.set(collection, map);
      return next;
    });

  /**
   * Bring the cache into line with a write the server has applied: the
   * row's value after the push's writes so far, or no row once a delete has
   * applied, so `getRows` never serves a value the push has superseded.
   */
  const cacheApplied = (acc: WriteAccumulator, write: Write) => {
    const current = currentOf(acc, write);
    return Ref.update(cache, (rows) => {
      const next = new Map(rows);
      const map = new Map(next.get(write.type) ?? []);
      if (Option.isSome(current)) map.set(write.id, current.value);
      else map.delete(write.id);
      next.set(write.type, map);
      return next;
    });
  };

  /** Harvest a compound document's `included` rows; record their ids complete. */
  const harvestIncluded = Effect.fnUntraced(function* (
    included: ReadonlyArray<JsonApiRow & { readonly $collection: string }>
  ) {
    const byCollection = Arr.groupBy(included, (row) => row.$collection);
    yield* Effect.forEach(
      R.toEntries(byCollection),
      ([collection, rows]) =>
        cacheRows(collection, rows).pipe(
          Effect.andThen(
            Ref.update(includedIds, (current) => {
              const next = new Map(current);
              const ids = new Set(next.get(collection) ?? []);
              rows.forEach((row) => ids.add(row.id));
              next.set(collection, ids);
              return next;
            })
          )
        ),
      { concurrency: 1, discard: true }
    );
  });

  const NO_ROWS: Backend.CountedEntries = { entries: [], total: 0 };

  /**
   * A subset's listing, page after page: its rows, and the total it reports.
   * It stops once the rows fill the subset's window. A listing that ends short
   * of its own total, or whose next page cannot be named, fails.
   */
  const listAll = Effect.fnUntraced(function* (
    subset: Subset.Subset,
    first: string
  ): Effect.fn.Return<
    { readonly values: ReadonlyArray<JsonApiRow>; readonly total: Option.Option<number> },
    BackendError
  > {
    const { collection, limit } = subset;
    const incomplete = (why: string) =>
      new BackendError({ message: `The listing of "${collection}" is incomplete: ${why}` });
    // By id: a row that moved between pages while they were read counts once.
    const values = new Map<string, JsonApiRow>();
    const isFull = () =>
      limit !== undefined &&
      Subset.applyCounted(
        Arr.map([...values.values()], (value) => ({ id: Collection.RowId.make(value.id), value })),
        subset
      ).rows.length >= limit;
    const visit = Effect.fnUntraced(function* (
      url: string,
      seen: HashSet.HashSet<string>
    ): Effect.fn.Return<Option.Option<number>, BackendError> {
      const document = yield* exchange(
        getRequest(url),
        `Failed to list "${collection}"`,
        (response) =>
          parseResponse(response).pipe(
            Effect.mapError(backendError(`Invalid JSON:API listing "${collection}"`))
          )
      );
      const loaded = documentToRows(document);
      const page = loaded.rows.map((row) => toRow(row.value));
      page.forEach((value) => values.set(value.id, value));
      yield* cacheRows(collection, page);
      yield* harvestIncluded(
        loaded.included.map((row) =>
          Object.assign(toRow(row.value), { $collection: row.collection })
        )
      );
      const total = reportedTotal(document);
      const link = nextLink(document);
      if (Option.isNone(link)) {
        if (Option.exists(total, (count) => count > values.size) && !isFull())
          return yield* incomplete("it reports more rows than it returned, and no next page");
        return total;
      }
      if (isFull()) return total;
      const next = pageUrl(url, link.value);
      if (Option.isNone(next)) return yield* incomplete("its next page link is not a URL");
      if (HashSet.has(seen, next.value))
        return yield* incomplete("its next page link names a page already read");
      if (HashSet.size(seen) >= MAX_PAGES)
        return yield* incomplete(`it has more than ${MAX_PAGES} pages`);
      return yield* visit(next.value, HashSet.add(seen, next.value));
    });
    const total = yield* visit(first, HashSet.make(first));
    return { values: [...values.values()], total };
  });

  const evaluateOne = Effect.fnUntraced(function* (
    subset: Subset.Subset,
    served: Served
  ): Effect.fn.Return<Backend.CountedEntries, BackendError> {
    const list = endpointOf(subset.collection, "list");
    if (Option.isNone(list)) return NO_ROWS;
    // Correlated Exists is a relational join this REST backend can't resolve;
    // fail closed rather than silently skip the filter (denormalize, or use a
    // backend that resolves Exists).
    if (Predicate.hasExists(subset.where)) {
      return yield* new BackendError({
        message: `JSON:API backend does not support Exists predicates on "${subset.collection}"`,
      });
    }

    // Include fast-path: an auto-subscribed `id IN (...)` subset whose ids
    // were all delivered by a prior compound `included` harvest is served
    // from cache — the related rows arrived with their parent, no round trip.
    const pinned = pinnedIds(subset.where);
    if (Option.isSome(pinned)) {
      const ids = pinned.value;
      const complete = (yield* Ref.get(includedIds)).get(subset.collection);
      if (complete !== undefined && [...ids].every((id) => complete.has(id))) {
        const cached = (yield* Ref.get(cache)).get(subset.collection);
        if (cached !== undefined && [...ids].every((id) => cached.has(id))) {
          return countedFrom([...cached.values()], subset, Option.none(), served);
        }
      }
    }

    // The exact filter goes to the server; a predicate no row can match
    // (an empty allow-set) is answered here without a request. A
    // predicate with no URL form fails closed.
    const encoded = yield* encoder
      .encode(subset)
      .pipe(Effect.mapError(backendError(`Subset on "${subset.collection}" has no URL form`)));
    if (Option.isNone(encoded)) return NO_ROWS;
    const includeParam = (includes[subset.collection] ?? []).join(",");
    const query = appendQuery(
      encoded.value,
      includeParam === "" ? "" : `include=${encodeURIComponent(includeParam)}`
    );
    const url = (yield* urlFor(config.baseUrl, list.value.path)) + query;
    const { values, total } = yield* listAll(subset, url);
    return countedFrom(values, subset, total, served);
  });

  const getRows = Effect.fn("legation-jsonapi/JsonApiBackend.getRows")(function* (
    collection: string,
    ids: ReadonlyArray<Collection.RowId>,
    served: Served
  ): Effect.fn.Return<Effect.Success<ReturnType<Backend.Backend["getRows"]>>, BackendError> {
    const admitted = served.get(collection);
    const cached = (yield* Ref.get(cache)).get(collection);
    const getOne = endpointOf(collection, "getOne");
    const found = yield* Effect.forEach(
      ids,
      (id) =>
        Effect.gen(function* () {
          const hit = admitted?.get(id) ?? cached?.get(id);
          if (hit !== undefined) return [{ id, version: versionOf(hit), value: hit }];
          // An id no URL can name is no resource upstream: absent.
          if (Option.isNone(getOne) || !isPathSafe(id)) return [];
          const document = yield* exchange(
            getRequest(yield* urlFor(config.baseUrl, getOne.value.path, id)),
            `Failed to fetch ${collection}/${id}`,
            (response) =>
              // A 404 is an absent row: omitted, as the contract requires.
              response.status === 404
                ? Effect.succeedNone
                : parseResponse(response).pipe(
                    Effect.asSome,
                    Effect.mapError(backendError(`Invalid JSON:API resource ${collection}/${id}`))
                  )
          );
          if (Option.isNone(document)) return [];
          const resource = documentToRows(document.value).rows[0]?.value;
          if (resource === undefined) return [];
          const value = toRow(resource);
          return [{ id, version: versionOf(value), value }];
        }),
      { concurrency: 1 }
    );
    return found.flat();
  });

  /** Decode a pushed mutation's args and express it as one JSON:API write. */
  const writeFor = Effect.fnUntraced(function* (
    mutation: PushedMutation
  ): Effect.fn.Return<Write, BackendError> {
    const definition = config.mutators.get(mutation.mutator);
    const custom = Option.flatMap(writes, (byName) =>
      Option.fromUndefinedOr(byName.get(mutation.mutator))
    );
    const operation = config.operations.get(mutation.mutator);
    if (definition === undefined || (Option.isNone(custom) && operation === undefined))
      return yield* UnknownMutator.make(mutation.mutator);
    const args = yield* Schema.decodeUnknownEffect(definition.args)(mutation.args).pipe(
      Effect.mapError((cause) => InvalidArgs.make(mutation.mutator, cause))
    );
    const write = Option.isSome(custom)
      ? yield* Effect.fromResult(custom.value(args)).pipe(
          Effect.mapError((cause) => InvalidArgs.make(mutation.mutator, cause))
        )
      : operation === undefined
        ? yield* UnknownMutator.make(mutation.mutator)
        : yield* writeOf(operation, args);
    // The id is a path segment of the write's URL: one that is empty or a dot
    // segment would address another resource, so it is refused as invalid args.
    if (!isPathSafe(write.id))
      return yield* InvalidArgs.make(
        mutation.mutator,
        write.id,
        `row id "${write.id}" cannot name a resource in a URL`
      );
    return write;
  });

  // Apply one write as its own request. Resolves to the resource document the
  // server answered a create or update with, if it sent one.
  const applyOne = (
    write: Write
  ): Effect.Effect<Option.Option<JsonApiRow>, BackendError | MutationRejected> =>
    Match.value(write.operation).pipe(
      Match.withReturnType<
        Effect.Effect<Option.Option<JsonApiRow>, BackendError | MutationRejected>
      >(),
      Match.when("create", () => {
        const endpoint = endpointOf(write.type, "create");
        if (Option.isNone(endpoint))
          return Effect.fail(
            new BackendError({ message: `No create endpoint for "${write.type}"` })
          );
        return urlFor(config.baseUrl, endpoint.value.path).pipe(
          Effect.flatMap((url) =>
            sendWrite(
              documentRequest(
                HttpClientRequest.post(url),
                writeBody(write.type, write.id, write.attributes ?? {}, write.relationships)
              )
            )
          )
        );
      }),
      Match.when("update", () => {
        const endpoint = endpointOf(write.type, "update");
        if (Option.isNone(endpoint))
          return Effect.fail(
            new BackendError({ message: `No update endpoint for "${write.type}"` })
          );
        return urlFor(config.baseUrl, endpoint.value.path, write.id).pipe(
          Effect.flatMap((url) =>
            sendWrite(
              documentRequest(
                HttpClientRequest.patch(url),
                writeBody(write.type, write.id, write.attributes ?? {}, write.relationships)
              )
            )
          )
        );
      }),
      Match.when("delete", () => {
        const endpoint = endpointOf(write.type, "delete");
        if (Option.isNone(endpoint))
          return Effect.fail(
            new BackendError({ message: `No delete endpoint for "${write.type}"` })
          );
        return urlFor(config.baseUrl, endpoint.value.path, write.id).pipe(
          Effect.flatMap((url) =>
            sendWrite(
              HttpClientRequest.make("DELETE")(url).pipe(
                HttpClientRequest.setHeaders(acceptHeaders)
              )
            )
          ),
          Effect.as(Option.none())
        );
      }),
      Match.exhaustive
    );

  /** The group's ledger, filled from the store on first use. Callers hold `ledgerLock`. */
  const fillGroup = Effect.fnUntraced(function* (
    clientGroupId: string
  ): Effect.fn.Return<Group, BackendError> {
    const cached = groups.get(clientGroupId);
    if (cached !== undefined) {
      keepGroup(clientGroupId, cached);
      return cached;
    }
    // Not kept until it is written: a pull names any group it likes, and one that
    // has pushed nothing has no ledger worth its memory.
    return groupOf(yield* ledgerStore.read(clientGroupId));
  });

  // Keep a group's ledger, as the most recently used. A store that has it too lets
  // the least recently used go; the in-memory default has the only copy.
  const keepGroup = (clientGroupId: string, group: Group) => {
    groups.delete(clientGroupId);
    groups.set(clientGroupId, group);
    if (ledgerStore === Ledger.memory || groups.size <= MAX_KEPT_GROUPS) return;
    const [oldest] = groups.keys();
    if (oldest !== undefined) groups.delete(oldest);
  };

  /** A client group's ledger, read under `ledgerLock` so a first read cannot race an update. */
  const readGroup = (clientGroupId: string): Effect.Effect<Group, BackendError> =>
    Semaphore.withPermit(ledgerLock, fillGroup(clientGroupId));

  /**
   * Change a client group's ledger. `change` returns the group it becomes, or
   * the group it was when nothing changes, and then nothing is written. The
   * store is written before the new group is kept, so a failed write leaves the
   * store and this instance agreeing on the old group.
   */
  const updateGroup = (clientGroupId: string, change: (group: Group) => Group) =>
    Semaphore.withPermit(
      ledgerLock,
      Effect.gen(function* () {
        const current = yield* fillGroup(clientGroupId);
        const next = change(current);
        if (next === current) return;
        yield* ledgerStore.write(clientGroupId, ledgerOf(next));
        keepGroup(clientGroupId, next);
      })
    );

  /** Fail when a client a push names belongs to someone else. */
  const checkOwners = Effect.fnUntraced(function* (
    context: Backend.SyncContext,
    mutations: ReadonlyArray<PushedMutation>
  ): Effect.fn.Return<void, BackendError> {
    const claims = ClientOwner.claimsOf(context, mutations);
    const { owners } = yield* readGroup(context.clientGroupId);
    yield* Effect.forEach(
      claims,
      ({ clientId }) => ClientOwner.check(context, clientId, R.get(owners, clientId)),
      { concurrency: 1, discard: true }
    );
  });

  /**
   * Acknowledge mutations in the ledger, in the order given, in one update. It also
   * records the push's principal as the owner of each client that has none.
   */
  const bumpLedger = (context: Backend.SyncContext, mutations: ReadonlyArray<PushedMutation>) =>
    Arr.isReadonlyArrayEmpty(mutations)
      ? Effect.void
      : updateGroup(context.clientGroupId, (group) => {
          const acknowledged = new Map(group.acknowledged);
          mutations.forEach((mutation) => acknowledged.set(mutation.clientId, mutation.mutationId));
          const claimed = ClientOwner.claimsOf(context, mutations).flatMap(
            ({ clientId, principal }) =>
              Arr.map(Arr.fromOption(principal), (owner) => [clientId, owner] as const)
          );
          // An owner already recorded wins.
          const owners = { ...R.fromEntries(claimed), ...group.owners };
          return { ...group, acknowledged, owners };
        });

  /** Remember permanent rejections, so a replayed copy of them reports the same outcome. */
  const rememberRejections = (
    context: Backend.SyncContext,
    rejected: ReadonlyArray<Backend.RejectedMutation>
  ) =>
    Arr.isReadonlyArrayEmpty(rejected)
      ? Effect.void
      : updateGroup(context.clientGroupId, (group) => {
          const rejections = new Map(group.rejections);
          rejected.forEach((entry) => {
            const ids = new Map(rejections.get(entry.clientId) ?? []);
            ids.set(entry.mutationId, entry.reason);
            rejections.set(entry.clientId, ids);
          });
          Arr.forEach(Arr.dedupe(rejected.map((entry) => entry.clientId)), (clientId) => {
            const ids = rejections.get(clientId);
            if (ids !== undefined) rejections.set(clientId, RejectionMemory.newest(ids));
          });
          return { ...group, rejections };
        });

  /**
   * Forget the rejections this push's floors have moved past, so the
   * memory is bounded per client, as MemoryBackend's is.
   */
  const forgetRejections = (
    context: Backend.SyncContext,
    mutations: ReadonlyArray<PushedMutation>
  ) =>
    updateGroup(context.clientGroupId, (group) => {
      const rejections = RejectionMemory.forgetBelow(
        group.rejections,
        RejectionMemory.floorsOf(mutations)
      );
      return rejections === group.rejections ? group : { ...group, rejections };
    });

  /**
   * The rejections a push's replayed copies were committed with (an id the ledger
   * already covers, with a remembered rejection). They are reported again.
   */
  const replayedRejections = Effect.fnUntraced(function* (
    context: Backend.SyncContext,
    mutations: ReadonlyArray<PushedMutation>
  ): Effect.fn.Return<Array<Backend.RejectedMutation>, BackendError> {
    const group = yield* readGroup(context.clientGroupId);
    return mutations.flatMap((mutation): Array<Backend.RejectedMutation> => {
      if (mutation.mutationId > (group.acknowledged.get(mutation.clientId) ?? 0)) return [];
      const reason = group.rejections.get(mutation.clientId)?.get(mutation.mutationId);
      return reason === undefined
        ? []
        : [{ clientId: mutation.clientId, mutationId: mutation.mutationId, reason }];
    });
  });

  /** The group's ledger, without the clients that belong to someone else. */
  const ledgerFor = (context: Backend.SyncContext): Effect.Effect<Backend.Ledger, BackendError> =>
    Effect.map(readGroup(context.clientGroupId), (group) => {
      const visible = (clientId: string) =>
        ClientOwner.isVisible(context, R.get(group.owners, clientId));
      const { lastMutationIds, rejections } = ledgerOf(group);
      return {
        lastMutationIds: R.filter(lastMutationIds, (_, clientId) => visible(clientId)),
        rejections: rejections.filter(({ clientId }) => visible(clientId)),
      };
    });

  const lastMutationIdsOf = (context: Backend.SyncContext) =>
    Effect.map(ledgerFor(context), (ledger) => ledger.lastMutationIds);

  /** The group's remembered rejections, each with its reason. A pull reports those its watermark covers. */
  const rememberedRejections = (context: Backend.SyncContext) =>
    Effect.map(ledgerFor(context), (ledger) => ledger.rejections);

  /**
   * The mutations a push still has to send, in order, each with its write. A
   * mutation at or below its client's acknowledged id was already applied, so it
   * is skipped (idempotent, acknowledged). With `strict`, a mutation past the next
   * expected id is a gap the push cannot apply, so the push is refused.
   */
  const unacknowledged = Effect.fnUntraced(function* (
    context: Backend.SyncContext,
    mutations: ReadonlyArray<PushedMutation>,
    strict: boolean
  ): Effect.fn.Return<
    Array<{ readonly mutation: PushedMutation; readonly write: Write }>,
    BackendError
  > {
    const group = yield* readGroup(context.clientGroupId);
    const expected = new Map<string, number>(group.acknowledged);
    const batch: Array<{ readonly mutation: PushedMutation; readonly write: Write }> = [];
    yield* Effect.forEach(
      mutations,
      (mutation) => {
        const last = expected.get(mutation.clientId) ?? 0;
        if (mutation.mutationId <= last) return Effect.void; // idempotent (acknowledged)
        if (strict && mutation.mutationId > last + 1)
          return Effect.fail(mutationGap(mutation.clientId, last + 1, mutation.mutationId));
        expected.set(mutation.clientId, mutation.mutationId);
        return Effect.map(writeFor(mutation), (write) => {
          batch.push({ mutation, write });
        });
      },
      { concurrency: 1, discard: true }
    );
    return batch;
  });

  /**
   * The mutations a per-resource push still has to send, in order. A mutation
   * at or below its client's acknowledged id was already applied, so it is
   * skipped (idempotent, acknowledged). A mutation past the next expected id is a
   * gap, refused with a `BackendError` before any write of the push is sent, as
   * the atomic path refuses it (`unacknowledged`, strict). Unlike
   * `unacknowledged`, nothing is decoded here: the send loop decodes each write
   * in turn, so an undecodable mutation still fails at its own place in the push.
   */
  const pendingEach = Effect.fnUntraced(function* (
    context: Backend.SyncContext,
    mutations: ReadonlyArray<PushedMutation>
  ): Effect.fn.Return<ReadonlyArray<PushedMutation>, BackendError> {
    const expected = new Map<string, number>(
      (yield* readGroup(context.clientGroupId)).acknowledged
    );
    const pending: Array<PushedMutation> = [];
    yield* Effect.forEach(
      mutations,
      (mutation) => {
        const last = expected.get(mutation.clientId) ?? 0;
        if (mutation.mutationId <= last) return Effect.void; // idempotent (acknowledged)
        if (mutation.mutationId > last + 1)
          return Effect.fail(mutationGap(mutation.clientId, last + 1, mutation.mutationId));
        expected.set(mutation.clientId, mutation.mutationId);
        pending.push(mutation);
        return Effect.void;
      },
      { concurrency: 1, discard: true }
    );
    return pending;
  });

  /** Whether the caller may make a write, given the row's value as the push has it. */
  const isAllowed = (
    context: Backend.SyncContext,
    write: Write,
    current: Option.Option<JsonApiRow>
  ): Effect.Effect<boolean, BackendError> => {
    const { authorizeWrite } = config;
    return authorizeWrite === upstreamAuthorizes
      ? Effect.succeed(true)
      : authorizeWrite({ context, write, current });
  };

  /**
   * The writes of an unsent batch the caller may not make, each checked against
   * its row as the batch's earlier writes would leave it. What follows a denied
   * write of the same row is left for the next check: it was to find a row the
   * denied write will not make.
   */
  const deniedOf = Effect.fnUntraced(function* <Entry extends BatchEntry>(
    context: Backend.SyncContext,
    acc: WriteAccumulator,
    pending: ReadonlyArray<Entry>
  ): Effect.fn.Return<ReadonlyArray<Entry>, BackendError> {
    if (config.authorizeWrite === upstreamAuthorizes) return [];
    const predicted = MutableHashMap.empty<string, Option.Option<JsonApiRow>>();
    const denied = new Map<string, Entry>();
    yield* Effect.forEach(
      pending,
      Effect.fnUntraced(function* (entry) {
        const { write } = entry;
        const key = encodeJson([write.type, write.id]);
        if (denied.has(key)) return;
        const current = Option.getOrElse(MutableHashMap.get(predicted, key), () =>
          currentOf(acc, write)
        );
        if (!(yield* isAllowed(context, write, current))) {
          denied.set(key, entry);
          return;
        }
        MutableHashMap.set(
          predicted,
          key,
          write.operation === "delete"
            ? Option.none()
            : Option.some(rowAfter(write, current, Option.none()))
        );
      }),
      { concurrency: 1, discard: true }
    );
    return [...denied.values()];
  });

  /**
   * Replay each write as its own request (at-least-once, in order). Before the
   * first request, each pending mutation that decodes is checked for a `getOne`
   * route, so a write that cannot be read sends nothing. A mutation whose args
   * do not decode is not checked: the loop fails the push at it, after the
   * writes before it, as it always has.
   */
  const applyEach = Effect.fnUntraced(function* (
    context: Backend.SyncContext,
    mutations: ReadonlyArray<PushedMutation>
  ): Effect.fn.Return<Backend.ApplyResult, BackendError> {
    const acc: WriteAccumulator = {
      touched: new Map(),
      puts: new Map(),
      rejected: [],
      rows: new Map(),
    };
    const replays = yield* replayedRejections(context, mutations);
    const pending = yield* pendingEach(context, mutations);
    const decoded = yield* Effect.forEach(
      pending,
      (mutation) =>
        Effect.gen(function* () {
          const write = yield* writeFor(mutation).pipe(Effect.option);
          if (Option.isSome(write)) yield* checkReadable(write.value);
          return { mutation, write };
        }),
      { concurrency: 1 }
    );

    yield* Effect.forEach(
      decoded,
      ({ mutation, write: decodedWrite }) =>
        Effect.gen(function* () {
          // An undecodable mutation decodes again here and fails the push with the
          // same BackendError it always raised, leaving its ledger entry unmoved.
          const write = Option.isSome(decodedWrite)
            ? decodedWrite.value
            : yield* writeFor(mutation);
          // A row the server won't show, a write the caller may not make, or a permanent HTTP
          // rejection (4xx) skips this mutation but still bumps its id, so it is acknowledged
          // and never poisons the queue. A transient failure propagates and aborts the push.
          const send = Effect.gen(function* () {
            yield* enterRow(acc, write);
            const allowed = yield* isAllowed(context, write, currentOf(acc, write));
            return allowed
              ? yield* applyOne(write)
              : yield* new MutationRejected({ reason: NOT_ALLOWED });
          });
          const outcome = yield* send.pipe(
            Effect.map((document) => ({ _tag: "applied", document }) as const),
            Effect.catchTag("MutationRejected", (error) =>
              Effect.succeed({ _tag: "rejected", reason: error.reason } as const)
            )
          );
          if (P.isTagged(outcome, "applied")) {
            recordApplied(acc, write, outcome.document);
            yield* cacheApplied(acc, write);
          } else {
            const rejection = {
              clientId: mutation.clientId,
              mutationId: mutation.mutationId,
              reason: outcome.reason,
            };
            acc.rejected.push(rejection);
            // Remembered before the id is acknowledged, so a copy that sees the id
            // as covered also sees its rejection.
            yield* rememberRejections(context, [rejection]);
          }
          yield* bumpLedger(context, [mutation]);
        }),
      { concurrency: 1, discard: true }
    );

    const rejected = [...replays, ...acc.rejected];
    return {
      lastMutationIds: yield* lastMutationIdsOf(context),
      hints: Backend.buildChangeHints(acc.touched, acc.puts, oldsOf(acc)),
      ...Defined.fields({
        rejected: Arr.isReadonlyArrayNonEmpty(rejected) ? rejected : undefined,
      }),
    };
  });

  /** Send one `atomic:operations` request and classify the server's answer. */
  const sendAtomic = Effect.fn("legation-jsonapi/JsonApiBackend.sendAtomic")(function* (
    path: string,
    operations: ReadonlyArray<AtomicOperation>
  ): Effect.fn.Return<AtomicOutcome, BackendError> {
    // A 204 (or an unparseable success body) still means every operation applied.
    const { status, body } = yield* exchange(
      HttpClientRequest.post(yield* urlFor(config.baseUrl, path)).pipe(
        HttpClientRequest.bodyText(
          encodeJson({ "atomic:operations": operations }),
          Atomic.MEDIA_TYPE
        ),
        HttpClientRequest.setHeaders(atomicHeaders)
      ),
      "JSON:API atomic:operations request failed",
      (response) =>
        response.json.pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.map((parsed) => ({ status: response.status, body: parsed }))
        )
    );
    const message = `JSON:API atomic:operations returned HTTP ${status}`;
    if (status >= 200 && status < 300) {
      const results = P.isObject(body) ? body["atomic:results"] : undefined;
      return { _tag: "applied", results: Array.isArray(results) ? results : [] } as const;
    }
    if (isPermanentStatus(status)) {
      const rejections = rejectionsOf(body, operations.length, message);
      if (Arr.isReadonlyArrayNonEmpty(rejections)) return { _tag: "rejected", rejections } as const;
    }
    // 5xx, 408/429, transport, or a 4xx naming no operation: transient.
    return yield* new BackendError({ message });
  });

  /**
   * Push the batch as one `atomic:operations` request. Nothing is
   * acknowledged until the server has applied the whole (remaining) batch;
   * permanently rejected operations are dropped and the rest resent. A server
   * that names one refused operation per answer would have the whole batch sent
   * once for each, so after {@link MAX_ATOMIC_ROUNDS} the rest goes in parts of
   * {@link ATOMIC_PART} operations, each acknowledged as it settles.
   */
  const applyAtomic = Effect.fn("legation-jsonapi/JsonApiBackend.applyAtomic")(function* (
    context: Backend.SyncContext,
    mutations: ReadonlyArray<PushedMutation>,
    atomic: { readonly path: string }
  ): Effect.fn.Return<Backend.ApplyResult, BackendError> {
    const replays = yield* replayedRejections(context, mutations);
    const batch = yield* unacknowledged(context, mutations, true);

    // Read the rows the batch updates or deletes before the one request that
    // writes them, so a failed read sends nothing. A row the batch creates is
    // not read (see enterBatchCreate).
    const acc: WriteAccumulator = {
      touched: new Map(),
      puts: new Map(),
      rejected: [],
      rows: new Map(),
    };
    // Batch index → rejection reason: a row the server won't show here, then at
    // least one with each round trip that settles nothing.
    const rejectedAt = MutableHashMap.empty<number, string>();
    const reject = ({ index }: { readonly index: number }, reason: string) => {
      MutableHashMap.set(rejectedAt, index, reason);
    };
    yield* Effect.forEach(
      batch,
      ({ write }, index) =>
        enterBatchWrite(acc, write).pipe(
          Effect.catchTag("MutationRejected", ({ reason }) =>
            Effect.sync(() => reject({ index }, reason))
          )
        ),
      { concurrency: 1, discard: true }
    );

    type Pending = ReadonlyArray<(typeof batch)[number] & { readonly index: number }>;
    const indexed: Pending = batch.map(({ mutation, write }, index) => ({
      mutation,
      write,
      index,
    }));
    const unrefused = (entries: Pending): Pending =>
      entries.filter((entry) => !MutableHashMap.has(rejectedAt, entry.index));
    // One round trip; refused operations are dropped and the rest resent.
    // `None` when `rounds` were not enough to settle them.
    const round = Effect.fnUntraced(function* (
      pending: Pending,
      rounds: number
    ): Effect.fn.Return<
      Option.Option<{ readonly pending: Pending; readonly results: ReadonlyArray<unknown> }>,
      BackendError
    > {
      if (Arr.isReadonlyArrayEmpty(pending)) return Option.some({ pending, results: [] });
      // Checked before every send: a refused write changes the row a later one finds.
      const denied = yield* deniedOf(context, acc, pending);
      if (Arr.isReadonlyArrayNonEmpty(denied)) {
        denied.forEach((entry) => reject(entry, NOT_ALLOWED));
        yield* readRefusedCreates(acc, denied, unrefused(indexed), reject);
        return yield* round(unrefused(pending), rounds);
      }
      if (rounds < 1) return Option.none();
      const outcome = yield* sendAtomic(
        atomic.path,
        pending.map((entry) => operationOf(entry.write))
      );
      if (P.isTagged(outcome, "applied")) {
        return Option.some({ pending, results: outcome.results });
      }
      const refused = outcome.rejections.flatMap(({ index }) => {
        const entry = pending[index];
        return entry === undefined ? [] : [entry];
      });
      outcome.rejections.forEach(({ index, reason }) => {
        const entry = pending[index];
        if (entry !== undefined) reject(entry, reason);
      });
      // A create the server refused may have left its row in place: read it
      // before the resend when a later write of it still needs the old value.
      yield* readRefusedCreates(acc, refused, unrefused(indexed), reject);
      return yield* round(unrefused(pending), rounds - 1);
    });

    const rejectionsIn = (entries: Pending): ReadonlyArray<Backend.RejectedMutation> =>
      entries.flatMap(({ index, mutation }) =>
        Arr.map(Arr.fromOption(MutableHashMap.get(rejectedAt, index)), (reason) => ({
          clientId: mutation.clientId,
          mutationId: mutation.mutationId,
          reason,
        }))
      );
    // Record a settled part: its hints, then its rejections, then its ids.
    const settled = Effect.fnUntraced(function* (
      part: Pending,
      applied: Pending,
      results: ReadonlyArray<unknown>
    ) {
      // Hints from what applied, in push order: each row's value from the
      // result document where the server returned one, else as merged or
      // written. A delete drops an earlier write's value for the row.
      yield* Effect.forEach(
        applied,
        ({ write }, position) => {
          recordApplied(acc, write, resultRow(results[position]));
          return cacheApplied(acc, write);
        },
        { concurrency: 1, discard: true }
      );
      // The rejections are remembered before the ids are acknowledged.
      yield* rememberRejections(context, rejectionsIn(part));
      // Applied and rejected alike are acknowledged, in original order.
      yield* bumpLedger(
        context,
        part.map(({ mutation }) => mutation)
      );
    });
    // A part needs no more rounds than it has operations: each drops one.
    const settle = Effect.fnUntraced(function* (part: Pending, rounds: number) {
      const outcome = yield* round(unrefused(part), rounds);
      if (Option.isNone(outcome)) return false;
      yield* settled(part, outcome.value.pending, outcome.value.results);
      return true;
    });
    if (!(yield* settle(indexed, MAX_ATOMIC_ROUNDS))) {
      yield* Effect.forEach(
        Arr.chunksOf(indexed, ATOMIC_PART),
        (part) =>
          Effect.filterOrFail(
            settle(part, part.length),
            (done) => done,
            () =>
              new BackendError({
                message: "JSON:API atomic:operations refused operations it was not sent",
              })
          ),
        { concurrency: 1, discard: true }
      );
    }

    const reported = [...replays, ...rejectionsIn(indexed)];
    return {
      lastMutationIds: yield* lastMutationIdsOf(context),
      hints: Backend.buildChangeHints(acc.touched, acc.puts, oldsOf(acc)),
      ...Defined.fields({
        rejected: Arr.isReadonlyArrayNonEmpty(reported) ? reported : undefined,
      }),
    };
  });

  const applyMutations: Backend.Backend["applyMutations"] = Effect.fn(
    "legation-jsonapi/JsonApiBackend.applyMutations"
  )(function* (context, mutations) {
    yield* checkOwners(context, mutations);
    // The rejections this push has moved past are forgotten first.
    yield* forgetRejections(context, mutations);
    return Option.isNone(atomicEndpoint)
      ? yield* applyEach(context, mutations)
      : yield* applyAtomic(context, mutations, atomicEndpoint.value);
  });

  // One instance per request, so `getRows` answers with what that request evaluated.
  const requestBackend = (served: Served): Backend.Backend => ({
    applyMutations,
    lastMutationIds: lastMutationIdsOf,
    rejections: rememberedRejections,
    ledger: ledgerFor,
    evaluate: (_context, subset) =>
      Effect.map(evaluateOne(subset, served), (answer) => answer.entries),
    // Each subset is the listing `evaluate` makes; the total comes with it.
    evaluateCounted: (_context, subsets) =>
      Effect.forEach(subsets, (subset) => evaluateOne(subset, served), { concurrency: 1 }),
    getRows: (_context, collection, ids) => getRows(collection, ids, served),
  });
  return yield* Backend.perRequest(Effect.sync(() => requestBackend(new Map())));
});
