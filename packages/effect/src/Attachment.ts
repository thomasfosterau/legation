/**
 * Offline attachments (ADR-0039): file bytes kept beside the replica and moved
 * through storage adapters, while the metadata that names them syncs as rows.
 *
 * A row holds an attachment's id ({@link Ref}). The bytes live in a local
 * `KeyValueStore` and a {@link RemoteBlobStore}. A mutation whose args name an
 * attachment that has not uploaded yet is held in the journal ({@link Queue.gate}),
 * so no other client receives a row whose file does not exist.
 */
import * as Array from "effect/Array";
import * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as SyncRef from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { KeyValueStore } from "effect/persistence";
import type { ClientStore, CompactionResult } from "./ClientStore.js";
import type { IdentityScoped, Replicas, UnsentBeside } from "./ClientEngine.js";
import * as Defined from "./Defined.js";
import { StoreError, type TransportError } from "./Errors.js";
import * as Identity from "./Identity.js";
import * as IdentityGate from "./internal/IdentityGate.js";
import * as Seal from "./internal/Seal.js";
import type { Mutation } from "./Protocol.js";

/**
 * A kind of attachment: its name (part of every id it issues) and what it accepts.
 */
export interface AttachmentType<Name extends string = string> {
  readonly name: Name;
  /** The largest file accepted, in bytes. Unset accepts any size. */
  readonly maxBytes?: number;
  /** Accepted media types; `type/*` matches a whole family. Unset accepts any. */
  readonly mediaTypes?: ReadonlyArray<string>;
}

/**
 * Declare an attachment type. The name must not contain `:`, which separates the parts of an id.
 */
export const make = <const Name extends string>(
  name: Name,
  options?: { readonly maxBytes?: number; readonly mediaTypes?: ReadonlyArray<string> }
): AttachmentType<Name> => {
  if (String.isEmpty(name) || name.includes(":")) {
    throw new AttachmentError({
      reason: "InvalidType",
      message: `Attachment type name "${name}" must be non-empty and contain no ":"`,
    });
  }
  return { name, ...options };
};

/** The prefix every attachment id starts with. */
const ID_PREFIX = "att:";

/** Text as one URL path segment, or `None` for text no URL can hold, such as a lone surrogate. */
const encodeSegment = Option.liftThrowable(encodeURIComponent);

/** `att:{type}:{uuid}`. The type name holds no lone surrogate, which no URL could carry. */
const ID_FORM = /^att:[^:\p{Cs}]+:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/**
 * An attachment's id: `att:{type}:{uuid}`. The form is fixed so that the queue can find
 * references in mutation args and rows without their schemas.
 */
export const Id = Schema.String.check(Schema.isPattern(ID_FORM)).pipe(
  Schema.brand("@thomasfosterau/legation/AttachmentId")
);

/**
 * The type {@link Id} decodes to.
 */
export type Id = typeof Id.Type;

/** An attachment id from text already known to have the id's form. */
const asId: Brand.Constructor<Id> = Brand.nominal<Id>();

/**
 * A row field holding an attachment of `type`, by id. An id of another type does not decode, so a
 * mutation cannot put a file under that type's limits where this one's are expected.
 */
export const Ref = (type: AttachmentType) =>
  Id.check(Schema.isStartingWith(`${ID_PREFIX}${type.name}:`)).annotate({
    description: `An attachment of type "${type.name}"`,
  });

/**
 * Whether `value` has the form of an attachment id.
 */
export const isId = (value: unknown): value is Id =>
  Predicate.isString(value) && value.startsWith(ID_PREFIX) && ID_FORM.test(value);

/**
 * The type name an id was issued for.
 */
export const typeOf = (id: Id): string => id.split(":")[1] ?? "";

/**
 * Where an attachment is in its life:
 *
 * - `queuedUpload`: stored locally, not yet uploaded. Mutations naming it are held.
 * - `queuedDownload`: referenced by a row, bytes not held here yet.
 * - `synced`: uploaded or downloaded, bytes held here.
 * - `queuedDelete`: removed here, the remote copy not yet deleted.
 * - `archived`: bytes held but no row references it; first to be evicted.
 * - `failed`: the upload failed permanently. Mutations naming it are dropped.
 */
export const State = Schema.Literals([
  "queuedUpload",
  "queuedDownload",
  "synced",
  "queuedDelete",
  "archived",
  "failed",
]);

/**
 * The type {@link State} decodes to.
 */
export type State = typeof State.Type;

/**
 * What the queue records about one attachment.
 */
export const AttachmentRecord = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  state: State,
  mediaType: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Finite),
  attempts: Schema.Finite,
  /** Clock milliseconds of the last write or read, for eviction order. */
  touchedAt: Schema.Finite,
  /**
   * The identity an unsent upload or delete is set aside for, while the replica is another's.
   * The queue leaves such a record alone until the replica is that identity's.
   */
  heldFor: Schema.optional(Schema.String),
});

/**
 * The type {@link AttachmentRecord} decodes to.
 */
export type AttachmentRecord = typeof AttachmentRecord.Type;

/**
 * A file's bytes and media type.
 */
export interface Blob {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

/**
 * Why an attachment operation failed. `TooLarge`, `MediaType` and `UnknownType` refuse a
 * `put`; `Storage` wraps a local store failure; `InvalidType` is thrown by {@link make}.
 */
export class AttachmentError extends Schema.TaggedError<
  AttachmentError,
  { readonly brand: unique symbol }
>()("AttachmentError", {
  reason: Schema.Literals(["TooLarge", "MediaType", "UnknownType", "Storage", "InvalidType"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * A remote store's failure. `transient` failures are retried on the next sync, up to the
 * queue's `maxAttempts`; others are final. An `unreachable` failure is a transient one no server
 * answered (the device is offline, say): it is retried without counting, so time spent offline
 * never fails an upload.
 */
export class RemoteBlobError extends Schema.TaggedError<
  RemoteBlobError,
  { readonly brand: unique symbol }
>()("RemoteBlobError", {
  transient: Schema.Boolean,
  unreachable: Schema.optional(Schema.Boolean),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Where attachment bytes live off the device (R2 in the Cloudflare adapter).
 */
export interface RemoteBlobStore {
  readonly upload: (id: Id, blob: Blob) => Effect.Effect<void, RemoteBlobError>;
  /**
   * The file's bytes. `maxBytes` is the most its type accepts, for a store that can stop reading
   * there; the queue refuses a larger one either way.
   */
  readonly download: (
    id: Id,
    options?: { readonly maxBytes?: number }
  ) => Effect.Effect<Blob, RemoteBlobError>;
  readonly delete: (id: Id) => Effect.Effect<void, RemoteBlobError>;
}

const blobKey = (id: string) => `blob/${id}`;
const mediaKey = (id: string) => `media/${id}`;
/** Whose files the queue holds: the replica's stamp, kept beside them. */
const IDENTITY_KEY = "identity";

/** Where what a lock sealed for `identity` goes, and that of one lock. */
const sealedFor = (identity: Identity.Fingerprint) => `sealed/${Identity.keySegment(identity)}/`;
const sealedUnder = (identity: Identity.Fingerprint, lock: string) =>
  `${sealedFor(identity)}${lock}/`;

const RecordFromJson = Schema.fromJsonString(AttachmentRecord);

/** A queued file's own media type, which its record need not repeat. */
const mediaTypeOf = (record: AttachmentRecord, blob: Option.Option<Blob>) =>
  Option.match(blob, { onNone: () => record.mediaType, onSome: ({ mediaType }) => mediaType });

const storage = (message: string) => (cause: unknown) =>
  new AttachmentError({ reason: "Storage", message, cause });

const isBlocking = (state: State) => state === "queuedUpload" || state === "failed";

/**
 * An in-memory {@link RemoteBlobStore}, for tests. `objects` is its contents.
 */
export const memoryRemote: Effect.Effect<
  RemoteBlobStore & { readonly objects: SyncRef.Ref<HashMap.HashMap<Id, Blob>> }
> = SyncRef.make(HashMap.empty<Id, Blob>()).pipe(
  Effect.map((objects) => ({
    objects,
    upload: (id, blob) => SyncRef.update(objects, HashMap.set(id, blob)),
    download: (id) =>
      SyncRef.get(objects).pipe(
        Effect.flatMap((hashMap) =>
          Effect.fromOption(HashMap.get(hashMap, id)).pipe(
            Effect.mapError(
              () => new RemoteBlobError({ transient: false, message: `No object ${id}` })
            )
          )
        )
      ),
    delete: (id) => SyncRef.update(objects, HashMap.remove(id)),
  }))
);

/**
 * The attachment queue: the local copy of every attachment this client holds, their states,
 * and the work that moves them.
 */
export interface Queue {
  /** Store a file locally and queue its upload. Put the returned id in a mutation's args. */
  readonly put: (type: AttachmentType, blob: Blob) => Effect.Effect<Id, AttachmentError>;
  /** The file's bytes, when held here. A referenced file not held yet is queued by `reconcile`. */
  readonly get: (id: Id) => Effect.Effect<Option.Option<Blob>, AttachmentError>;
  /** What the queue records about an attachment, as this queue last read or wrote it. */
  readonly record: (id: Id) => Effect.Effect<Option.Option<AttachmentRecord>>;
  /** Every record, for devtools and tests. */
  readonly records: Effect.Effect<ReadonlyArray<AttachmentRecord>>;
  /**
   * Read every record again from the local store, picking up what another context's queue over the
   * same store (a tab beside a service worker) has written. {@link round} starts with it.
   */
  readonly reload: Effect.Effect<void, AttachmentError>;
  /** Delete an attachment: drop the local bytes now and the remote copy on the next sync. */
  readonly remove: (id: Id) => Effect.Effect<void, AttachmentError>;
  /**
   * Run one round of queued work: uploads, then deletes, then downloads, then eviction.
   * Reports whether any upload finished, so a caller can push what it held.
   */
  readonly sync: Effect.Effect<{ readonly uploaded: boolean }, AttachmentError>;
  /**
   * Match the queue to the ids rows and pending mutations reference: queue downloads for
   * referenced files of a registered type not held here, and archive held files nothing references.
   */
  readonly reconcile: (referenced: HashSet.HashSet<string>) => Effect.Effect<void, AttachmentError>;
  /**
   * The pushable prefix of `pending`: up to the first mutation naming an unfinished upload. An id
   * this queue has no record of is looked up in the local store, where another context's queue may
   * have put it.
   */
  readonly gate: (pending: ReadonlyArray<Mutation>) => Effect.Effect<ReadonlyArray<Mutation>>;
  /** The ids of `pending`'s mutations that name an upload that failed for good. */
  readonly failedIn: (pending: ReadonlyArray<Mutation>) => Effect.Effect<ReadonlyArray<number>>;
  /** Forget failed records once their mutations are dropped. */
  readonly clearFailed: Effect.Effect<void, AttachmentError>;
  /**
   * Belong to `identity` from now on, as the replica does. When it takes over from someone else,
   * files they downloaded or uploaded are deleted from the device, and their unsent uploads and
   * deletes are set aside until they are back. A round in flight stops. {@link identityScoped}
   * gives this to the engine.
   */
  readonly adopt: (
    identity: Identity.Fingerprint,
    options?: Identity.TransitionOptions
  ) => Effect.Effect<void, AttachmentError>;
  /** Delete the files set aside for `identity`: their unsent uploads are lost. */
  readonly discard: (identity: Identity.Fingerprint) => Effect.Effect<void, AttachmentError>;
  /**
   * The files a user has not sent, and the deletes, as a lock of their account treats them: sent
   * first if there is time, then sealed (`Accounts`).
   */
  readonly unsent: UnsentBeside;
}

/** Whether the server has yet to hear of what the record holds. */
const isUnsent = (record: AttachmentRecord) =>
  isBlocking(record.state) || record.state === "queuedDelete";

const asStoreError = (error: AttachmentError) =>
  new StoreError({ message: error.message, cause: error });

/**
 * The queue as something that changes hands with the replica, for the engine's `identityScoped`.
 * `Client.make({ attachments })` passes it; pass it yourself to an engine you build, beside the
 * queue's `gate`, with the engine's own `keepAnonymous`.
 */
export const identityScoped = (
  queue: Queue,
  options?: Identity.TransitionOptions
): IdentityScoped => {
  return {
    adopt: (identity) => Effect.mapError(queue.adopt(identity, options), asStoreError),
    discard: (identity) => Effect.mapError(queue.discard(identity), asStoreError),
    unsent: queue.unsent,
  };
};

/**
 * Options for {@link makeQueue}.
 */
export interface QueueOptions {
  readonly types: ReadonlyArray<AttachmentType>;
  readonly remote: RemoteBlobStore;
  /** Bytes of archived (unreferenced) files kept before the oldest are evicted. Default 50 MB. */
  readonly archivedCacheLimit?: number;
  /**
   * Attempts a server may fail before a transiently failing upload or download is given up. An
   * `unreachable` failure is not counted. Default 5.
   */
  readonly maxAttempts?: number;
  /** Key prefix in the local store. Default `"legation-attachments/"`. */
  readonly prefix?: string;
  /**
   * Who {@link Queue.put} stores files for, read at each one: the fingerprint of the user this
   * context works for, as the replica is stamped for them. Give it wherever a page puts files and
   * users can change. A file put before the host has taken the replica over is then set aside for
   * its owner. Without it, the file is taken for the replica's last user.
   */
  readonly identity?: Effect.Effect<Identity.Fingerprint>;
}

/**
 * Every attachment id in `value`, however deeply nested: the ids a mutation's args or a
 * row's value name.
 */
export const idsIn = (value: unknown): ReadonlyArray<Id> =>
  isId(value)
    ? [value]
    : globalThis.Array.isArray(value)
      ? Array.flatMap(value, idsIn)
      : Predicate.isReadonlyObject(value)
        ? Array.flatMap(Record.values(value), idsIn)
        : [];

/**
 * Whether `type` accepts a file of `mediaType`: its `mediaTypes` name it, or a `type/*` family
 * holding it, or it declares none.
 */
export const accepts = (type: AttachmentType, mediaType: string): boolean =>
  type.mediaTypes === undefined ||
  Array.some(type.mediaTypes, (pattern) =>
    String.endsWith("/*")(pattern)
      ? mediaType.startsWith(pattern.slice(0, -1))
      : pattern === mediaType
  );

/** Options for {@link httpRemote}. */
export interface HttpRemoteOptions {
  /** The attachments endpoint, such as `https://example.com/attachments`; each id is a path segment under it. */
  readonly url: string;
}

/** Whether a failed status is worth retrying: a timeout, a rate limit or a server error. */
const isTransientStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

/**
 * A request that failed before a usable response. A client that fails non-2xx statuses itself still
 * carries the response, so its status decides; with none, no server answered.
 */
const requestFailure = (message: string, cause: HttpClientError.HttpClientError): RemoteBlobError =>
  cause.response === undefined
    ? new RemoteBlobError({ transient: true, unreachable: true, message, cause })
    : new RemoteBlobError({ transient: isTransientStatus(cause.response.status), message, cause });

/** `path` without its trailing slashes (a loop, not a regex: a backtracking `/\/+$/` is quadratic). */
const withoutTrailingSlashes = (path: string): string =>
  Option.match(
    Array.findLastIndex(String.split(path, ""), (char) => char !== "/"),
    { onNone: () => "", onSome: (last) => path.slice(0, last + 1) }
  );

/** What has been read of a body. */
interface BodyRead {
  readonly size: number;
  readonly chunks: Array<Uint8Array>;
}

/** A response's body, read no further than `maxBytes`: a larger one is a final failure. */
const bodyWithin = (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
  id: Id
): Effect.Effect<Uint8Array, RemoteBlobError> =>
  Stream.runFoldEffect(
    response.stream,
    (): BodyRead => ({ size: 0, chunks: [] }),
    (read, chunk) => {
      const size = read.size + chunk.byteLength;
      if (size > maxBytes) {
        return Effect.fail(
          new RemoteBlobError({
            transient: false,
            message: `GET ${id} answered more than ${maxBytes} bytes`,
          })
        );
      }
      read.chunks.push(chunk);
      return Effect.succeed({ size, chunks: read.chunks });
    }
  ).pipe(
    Effect.map(({ size, chunks }) => {
      const bytes = new Uint8Array(size);
      Array.reduce(chunks, 0, (at, chunk) => {
        bytes.set(chunk, at);
        return at + chunk.byteLength;
      });
      return bytes;
    }),
    Effect.catchTag("HttpClientError", (cause) =>
      Effect.fail(new RemoteBlobError({ transient: true, message: `GET ${id} body failed`, cause }))
    )
  );

/**
 * A {@link RemoteBlobStore} over HTTP, for a Worker's attachment route (the Cloudflare adapter's
 * `Attachments.route`) or any server speaking the same three requests: `PUT {url}/{id}` with the
 * bytes and their `content-type`, `GET {url}/{id}` and `DELETE {url}/{id}`. A network failure, a 408,
 * a 429 or a 5xx is transient, so the queue retries it (a network failure without counting it as an
 * attempt); any other status is final, except a 404 on `DELETE`, which is a success (the object is already gone). Credentials are the `HttpClient`'s: add
 * them with `HttpClient.mapRequest` before providing it.
 */
export const httpRemote = (
  options: HttpRemoteOptions
): Effect.Effect<RemoteBlobStore, never, HttpClient.HttpClient> =>
  Effect.map(Effect.service(HttpClient.HttpClient), (client) => {
    const base = withoutTrailingSlashes(options.url);
    const urlOf = (id: Id) => Option.map(encodeSegment(id), (segment) => `${base}/${segment}`);
    const send = (
      method: string,
      id: Id,
      build: (url: string) => HttpClientRequest.HttpClientRequest,
      ok: (status: number) => boolean = (status) => status >= 200 && status < 300
    ): Effect.Effect<HttpClientResponse.HttpClientResponse, RemoteBlobError> =>
      Effect.fromOption(urlOf(id)).pipe(
        Effect.mapError(
          () => new RemoteBlobError({ transient: false, message: `${method}: the id has no URL` })
        ),
        Effect.flatMap((url) =>
          Effect.mapError(client.execute(build(url)), (cause) =>
            requestFailure(`${method} ${id} failed`, cause)
          )
        ),
        Effect.filterOrFail(
          (response) => ok(response.status),
          (response) =>
            new RemoteBlobError({
              transient: isTransientStatus(response.status),
              message: `${method} ${id} answered ${response.status}`,
            })
        )
      );
    return {
      upload: (id, blob) =>
        Effect.asVoid(
          send("PUT", id, (url) =>
            HttpClientRequest.bodyUint8Array(HttpClientRequest.put(url), blob.bytes, blob.mediaType)
          )
        ),
      download: (id, limits) =>
        send("GET", id, HttpClientRequest.get).pipe(
          Effect.flatMap((response) =>
            bodyWithin(response, limits?.maxBytes ?? Number.POSITIVE_INFINITY, id).pipe(
              Effect.map((bytes): Blob => ({
                bytes,
                mediaType: Option.getOrElse(
                  Headers.get(response.headers, "content-type"),
                  () => "application/octet-stream"
                ),
              }))
            )
          )
        ),
      delete: (id) =>
        Effect.asVoid(
          send(
            "DELETE",
            id,
            HttpClientRequest.delete,
            (status) => status === 404 || (status >= 200 && status < 300)
          )
        ),
    };
  });

/**
 * Build an attachment queue over the local `KeyValueStore` in context (IndexedDB in the browser
 * through `@effect/platform-browser`, memory in tests). Records and bytes persist there, so a
 * restart resumes the queued work.
 */
export const makeQueue = Effect.fn("legation/Attachment.makeQueue")(function* (
  options: QueueOptions
) {
  const kv = KeyValueStore.prefix(
    yield* KeyValueStore.KeyValueStore,
    options.prefix ?? "legation-attachments/"
  );
  const recordStore = KeyValueStore.toSchemaStore(
    KeyValueStore.prefix(kv, "record/"),
    Schema.fromJsonString(AttachmentRecord)
  );
  const cacheLimit = options.archivedCacheLimit ?? 50_000_000;
  const maxAttempts = options.maxAttempts ?? 5;
  const typeNamed = (name: string) => Array.findFirst(options.types, (type) => type.name === name);
  const lock = yield* Semaphore.make(1);
  // Stops a round's transfers when the identity changes.
  const boundary = yield* IdentityGate.make;

  const readRecord = (id: string) =>
    recordStore.get(id).pipe(Effect.mapError(storage(`Corrupt attachment record ${id}`)));
  const loadAll = Effect.fnUntraced(function* () {
    const keys = yield* kv.keys.pipe(Effect.mapError(storage("Failed to list attachments")));
    const loaded = yield* Effect.forEach(
      Array.map(Array.filter(keys, String.startsWith("record/")), (key) =>
        key.slice("record/".length)
      ),
      readRecord,
      { concurrency: 1 }
    );

    return Array.getSomes(loaded);
  });
  const owner =
    options.identity === undefined ? Effect.succeedNone : Effect.asSome(options.identity);
  // Whose the files are that no record says are another's.
  const stamp = kv
    .get(IDENTITY_KEY)
    .pipe(Effect.mapError(storage("Failed to read the attachments' identity")));
  /** The files of this queue's own user, those that wait for the replica to be theirs included. */
  const isMine = Effect.map(
    owner,
    (own) =>
      ({ heldFor }: AttachmentRecord) =>
        heldFor === undefined || Option.contains(own, heldFor)
  );
  // Every stored record but those set aside for another identity.
  const load = Effect.fnUntraced(function* () {
    const mine = Array.filter(yield* loadAll(), yield* isMine);

    return HashMap.fromIterable(Array.map(mine, (result) => [result.id, result] as const));
  });
  // Every write reaches the store before this map, so the store is the authority and the map its
  // copy: another context's queue over the same store may have moved on (see `reload`).
  const records = yield* SyncRef.make(yield* load());
  const reload: Queue["reload"] = load().pipe(
    Effect.flatMap((loaded) => SyncRef.set(records, loaded)),
    Semaphore.withPermit(lock)
  );

  const save = (record: AttachmentRecord) =>
    recordStore
      .set(record.id, record)
      .pipe(
        Effect.mapError(storage(`Failed to write attachment record ${record.id}`)),
        Effect.andThen(SyncRef.update(records, HashMap.set(record.id, record)))
      );
  const forget = (id: string) =>
    Effect.all([recordStore.remove(id), kv.remove(blobKey(id)), kv.remove(mediaKey(id))], {
      concurrency: 1,
      discard: true,
    }).pipe(
      Effect.mapError(storage(`Failed to remove attachment ${id}`)),
      Effect.andThen(SyncRef.update(records, HashMap.remove(id)))
    );
  const writeBlob = (id: string, blob: Blob) =>
    Effect.all([kv.set(blobKey(id), blob.bytes), kv.set(mediaKey(id), blob.mediaType)], {
      concurrency: 1,
      discard: true,
    }).pipe(Effect.mapError(storage(`Failed to write attachment ${id}`)));
  const readBlob = (id: string) =>
    Effect.all([kv.getUint8Array(blobKey(id)), kv.get(mediaKey(id))], { concurrency: 1 }).pipe(
      Effect.mapError(storage(`Failed to read attachment ${id}`)),
      Effect.map(([bytes, mediaType]) =>
        bytes === undefined
          ? Option.none<Blob>()
          : Option.some<Blob>({ bytes, mediaType: mediaType ?? "application/octet-stream" })
      )
    );
  const dropBlob = (id: string) =>
    Effect.all([kv.remove(blobKey(id)), kv.remove(mediaKey(id))], {
      concurrency: 1,
      discard: true,
    }).pipe(Effect.mapError(storage(`Failed to evict attachment ${id}`)));
  const recordOf = (id: string) => SyncRef.get(records).pipe(Effect.map(HashMap.get(id)));
  // The record as stored now, so a change based on it does not undo another context's.
  const latest = (id: string) =>
    Effect.zipWith(readRecord(id), isMine, (found, mine) => Option.filter(found, mine)).pipe(
      Effect.tap((found) =>
        SyncRef.update(
          records,
          Option.match(found, {
            onNone: () => HashMap.remove<string>(id),
            onSome: (record) => HashMap.set(id, record),
          })
        )
      )
    );
  const withState = (state: State) =>
    SyncRef.get(records).pipe(
      Effect.map((hashMap) =>
        Array.filter(
          HashMap.toValues(hashMap),
          (record) => record.state === state && record.heldFor === undefined
        )
      )
    );

  const put: Queue["put"] = (type, blob) =>
    Effect.gen(function* () {
      if (Option.isNone(typeNamed(type.name))) {
        return yield* new AttachmentError({
          reason: "UnknownType",
          message: `Attachment type "${type.name}" is not registered with this queue`,
        });
      }
      if (type.maxBytes !== undefined && blob.bytes.byteLength > type.maxBytes) {
        return yield* new AttachmentError({
          reason: "TooLarge",
          message: `${blob.bytes.byteLength} bytes exceeds "${type.name}"'s ${type.maxBytes}`,
        });
      }
      if (!accepts(type, blob.mediaType)) {
        return yield* new AttachmentError({
          reason: "MediaType",
          message: `"${type.name}" does not accept ${blob.mediaType}`,
        });
      }
      const id = asId(`${ID_PREFIX}${type.name}:${crypto.randomUUID()}`);
      const replicaIs = yield* stamp;
      const heldFor = Option.filter(yield* owner, (own) => own !== replicaIs);
      yield* writeBlob(id, blob);
      yield* save({
        id,
        type: type.name,
        state: "queuedUpload",
        mediaType: blob.mediaType,
        size: blob.bytes.byteLength,
        attempts: 0,
        touchedAt: yield* Clock.currentTimeMillis,
        ...Defined.fields({ heldFor: Option.getOrUndefined(heldFor) }),
      });

      return id;
    }).pipe(Semaphore.withPermit(lock));

  const get: Queue["get"] = (id) =>
    Effect.gen(function* () {
      const record = yield* latest(id);
      if (Option.isNone(record) || record.value.state === "queuedDelete") return Option.none();
      const blob = yield* readBlob(id);
      if (Option.isSome(blob)) {
        yield* save({ ...record.value, touchedAt: yield* Clock.currentTimeMillis });
      }

      return blob;
    }).pipe(Semaphore.withPermit(lock));

  const remove: Queue["remove"] = (id) =>
    Effect.gen(function* () {
      const record = yield* latest(id);
      if (Option.isNone(record)) return;
      // An upload that never left needs no remote delete.
      yield* isBlocking(record.value.state)
        ? forget(id)
        : dropBlob(id).pipe(
            Effect.andThen(save({ ...record.value, state: "queuedDelete", attempts: 0 }))
          );
    }).pipe(Semaphore.withPermit(lock));

  // A remote failure: counted if a server answered, and final once permanent or out of attempts.
  const attemptsAfter = (record: AttachmentRecord, error: RemoteBlobError) =>
    error.unreachable === true ? record.attempts : record.attempts + 1;
  const failure = (record: AttachmentRecord, error: RemoteBlobError, finalState: State) =>
    Effect.gen(function* () {
      const attempts = attemptsAfter(record, error);
      const final = !error.transient || attempts >= maxAttempts;
      yield* save({ ...record, attempts, state: final ? finalState : record.state });
    });

  // Each upload in turn; reports whether any finished.
  const upload = (session: IdentityGate.Session) => (record: AttachmentRecord) =>
    Effect.gen(function* () {
      const blob = yield* readBlob(record.id);
      if (Option.isNone(blob)) {
        yield* save({ ...record, state: "failed" });
        return false;
      }
      return yield* boundary
        .during(session, options.remote.upload(asId(record.id), blob.value))
        .pipe(
          Effect.andThen(save({ ...record, state: "synced", attempts: 0 })),
          Effect.as(true),
          Effect.catchTag("RemoteBlobError", (error) =>
            Effect.as(failure(record, error, "failed"), false)
          )
        );
    });
  const runUploads = (session: IdentityGate.Session) =>
    withState("queuedUpload").pipe(
      Effect.flatMap((queued) => Effect.forEach(queued, upload(session), { concurrency: 1 })),
      Effect.map(Array.some((done) => done))
    );

  const deleteRemote = (session: IdentityGate.Session) => (record: AttachmentRecord) =>
    boundary.during(session, options.remote.delete(asId(record.id))).pipe(
      Effect.andThen(forget(record.id)),
      Effect.catchTag("RemoteBlobError", (error) =>
        error.transient ? failure(record, error, "queuedDelete") : forget(record.id)
      )
    );
  const runDeletes = (session: IdentityGate.Session) =>
    withState("queuedDelete").pipe(
      Effect.flatMap((queued) =>
        Effect.forEach(queued, deleteRemote(session), { concurrency: 1, discard: true })
      )
    );

  /** The remote file, if its registered type would accept it: the id came with another user's row. */
  const fetchAccepted = Effect.fnUntraced(function* (
    record: AttachmentRecord
  ): Effect.fn.Return<Blob, RemoteBlobError> {
    const refused = (message: string) => new RemoteBlobError({ transient: false, message });
    const type = typeNamed(record.type);
    if (Option.isNone(type)) return yield* refused(`"${record.type}" is not a registered type`);
    const { maxBytes } = type.value;
    const blob = yield* options.remote.download(asId(record.id), Defined.fields({ maxBytes }));
    if (maxBytes !== undefined && blob.bytes.byteLength > maxBytes) {
      return yield* refused(`${record.id} exceeds "${record.type}"'s ${maxBytes} bytes`);
    }
    const essence = String.toLowerCase(String.trim(blob.mediaType.split(";")[0] ?? ""));
    if (!accepts(type.value, blob.mediaType) && !accepts(type.value, essence)) {
      return yield* refused(`"${record.type}" does not accept ${blob.mediaType}`);
    }

    return blob;
  });
  const download = (session: IdentityGate.Session) => (record: AttachmentRecord) =>
    boundary.during(session, fetchAccepted(record)).pipe(
      Effect.flatMap((blob) =>
        // A file the local store cannot keep (it is full, say) counts as an attempt, so it is not
        // fetched again on every round.
        Effect.mapError(
          writeBlob(record.id, blob),
          (cause) => new RemoteBlobError({ transient: true, message: cause.message, cause })
        ).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((touchedAt) =>
            save({
              ...record,
              state: "synced",
              attempts: 0,
              mediaType: blob.mediaType,
              size: blob.bytes.byteLength,
              touchedAt,
            })
          )
        )
      ),
      // A download stays queued while referenced; past its attempts it waits for a restart.
      Effect.catchTag("RemoteBlobError", (error) =>
        save({
          ...record,
          attempts: error.transient ? attemptsAfter(record, error) : maxAttempts,
        })
      )
    );
  const runDownloads = (session: IdentityGate.Session) =>
    withState("queuedDownload").pipe(
      Effect.map(Array.filter((record) => record.attempts < maxAttempts)),
      Effect.flatMap((queued) =>
        Effect.forEach(queued, download(session), { concurrency: 1, discard: true })
      )
    );

  // Evict archived files, least recently touched first, until they fit the cache limit.
  const byTouched = Order.mapInput(Order.Number, (record: AttachmentRecord) => record.touchedAt);
  const evict = withState("archived").pipe(
    Effect.flatMap((archived) => {
      const total = Array.reduce(archived, 0, (result, value) => result + (value.size ?? 0));
      const [, evicted] = Array.mapAccum(Array.sort(archived, byTouched), total, (left, record) =>
        left > cacheLimit
          ? [left - (record.size ?? 0), Option.some(record.id)]
          : [left, Option.none<string>()]
      );
      return Effect.forEach(Array.getSomes(evicted), forget, { concurrency: 1, discard: true });
    })
  );

  // A round the identity changed under stops where it is: the next one is the new identity's.
  const sync: Queue["sync"] = Effect.flatMap(boundary.enter, (session) =>
    Effect.gen(function* () {
      const uploaded = yield* runUploads(session);
      yield* runDeletes(session);
      yield* runDownloads(session);
      yield* evict;

      return { uploaded };
    }).pipe(Semaphore.withPermit(lock))
  ).pipe(Effect.catchTag("Superseded", () => Effect.succeed({ uploaded: false })));

  // Set the last identity's unsent work aside and delete the rest of its files, stray bytes
  // with no record included.
  const setAside = Effect.fnUntraced(function* (last: Identity.Fingerprint) {
    const all = yield* loadAll();
    yield* Effect.forEach(
      Array.filter(all, (record) => record.heldFor === undefined),
      (record) => (isUnsent(record) ? save({ ...record, heldFor: last }) : forget(record.id)),
      { concurrency: 1, discard: true }
    );
    const held = HashSet.fromIterable(
      Array.filter(all, (record) => record.heldFor !== undefined || isUnsent(record)).flatMap(
        ({ id }) => [blobKey(id), mediaKey(id)]
      )
    );
    const keys = yield* kv.keys.pipe(Effect.mapError(storage("Failed to list attachments")));
    yield* Effect.forEach(
      keys.filter(
        (key) => (key.startsWith("blob/") || key.startsWith("media/")) && !HashSet.has(held, key)
      ),
      (key) => kv.remove(key).pipe(Effect.mapError(storage("Failed to remove an attachment"))),
      { concurrency: 1, discard: true }
    );
  });

  // Bring back what was set aside for `identity`, whose replica it is.
  const release = Effect.fnUntraced(function* (identity: Identity.Fingerprint) {
    yield* Effect.forEach(
      Array.filter(yield* loadAll(), (record) => record.heldFor === identity),
      (record) => save({ ...record, heldFor: undefined }),
      { concurrency: 1, discard: true }
    );
  });
  const adopt: Queue["adopt"] = (identity, rule) =>
    Effect.gen(function* () {
      // Unstamped files are from before the queue kept a stamp: they go to this identity.
      const last = (yield* stamp) ?? identity;
      if (Identity.transitionOf(last, identity, rule) === "Reset") yield* setAside(last);
      yield* release(identity);
      yield* kv
        .set(IDENTITY_KEY, identity)
        .pipe(Effect.mapError(storage("Failed to write the attachments' identity")));
      yield* SyncRef.set(records, yield* load());
    }).pipe(Semaphore.withPermit(lock), boundary.supersede);

  const listed = (prefix: string) =>
    kv.keys.pipe(
      Effect.mapError(storage("Failed to list attachments")),
      Effect.map(Array.filter(String.startsWith(prefix)))
    );
  const drop = (keys: ReadonlyArray<string>) =>
    Effect.forEach(
      keys,
      (key) => kv.remove(key).pipe(Effect.mapError(storage("Failed to remove an attachment"))),
      { concurrency: 1, discard: true }
    );

  const discard: Queue["discard"] = (identity) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        Array.filter(yield* loadAll(), (record) => record.heldFor === identity),
        (record) => forget(record.id),
        { concurrency: 1, discard: true }
      );
      yield* drop(yield* listed(sealedFor(identity)));
    }).pipe(Semaphore.withPermit(lock));

  // A file is sealed in two parts, its bytes and then its record: with the record there, both are.
  const sealOne = Effect.fnUntraced(function* (
    prefix: string,
    record: AttachmentRecord,
    by: Seal.Sealer
  ) {
    const recordAt = `${prefix}record/${record.id}`;
    const failed = storage(`Failed to seal attachment ${record.id}`);
    if (!(yield* kv.has(recordAt).pipe(Effect.mapError(failed)))) {
      const blob = yield* readBlob(record.id);
      if (Option.isSome(blob)) {
        const blobAt = `${prefix}blob/${record.id}`;
        const bytes = yield* by.seal(blobAt, blob.value.bytes);
        yield* kv.set(blobAt, bytes).pipe(Effect.mapError(failed));
      }
      const { heldFor: _heldFor, ...own } = record;
      const kept = { ...own, ...Defined.fields({ mediaType: mediaTypeOf(record, blob) }) };
      const text = yield* Effect.orDie(Schema.encodeEffect(RecordFromJson)(kept));
      const sealed = yield* Seal.sealText(by, recordAt, text);
      yield* kv.set(recordAt, sealed).pipe(Effect.mapError(failed));
    }
    // The record last: while it is there, a lock that was cut short finds the rest.
    yield* dropBlob(record.id);
    yield* forget(record.id);
  });
  const openOne = Effect.fnUntraced(function* (
    prefix: string,
    id: string,
    by: Seal.Sealer,
    heldFor: Identity.Fingerprint
  ) {
    const recordAt = `${prefix}record/${id}`;
    const blobAt = `${prefix}blob/${id}`;
    const failed = storage(`Failed to unseal attachment ${id}`);
    const sealed = yield* kv.get(recordAt).pipe(Effect.mapError(failed));
    if (sealed === undefined) return;
    const text = yield* Seal.openText(by, recordAt, sealed);
    const record = yield* Schema.decodeEffect(RecordFromJson)(text).pipe(Effect.mapError(failed));
    const bytes = yield* kv.getUint8Array(blobAt).pipe(Effect.mapError(failed));
    if (bytes !== undefined) {
      yield* writeBlob(record.id, {
        bytes: yield* by.open(blobAt, bytes),
        mediaType: record.mediaType ?? "application/octet-stream",
      });
    }
    yield* save({ ...record, heldFor });
    yield* drop([recordAt, blobAt]);
  });

  const ownUnsent = Effect.fnUntraced(function* (identity: Identity.Fingerprint) {
    const replicaIs = yield* stamp;

    return Array.filter(
      yield* loadAll(),
      (record) => isUnsent(record) && (record.heldFor ?? replicaIs) === identity
    );
  });

  const unsent: Queue["unsent"] = {
    send: Effect.flatMap(boundary.enter, (session) =>
      Effect.andThen(runUploads(session), runDeletes(session)).pipe(Semaphore.withPermit(lock))
    ).pipe(
      Effect.catchTag("Superseded", () => Effect.void),
      Effect.mapError(asStoreError)
    ),
    exists: (identity) =>
      ownUnsent(identity).pipe(
        Effect.map(Array.isReadonlyArrayNonEmpty),
        Semaphore.withPermit(lock),
        Effect.mapError(asStoreError)
      ),
    seal: (identity, by) =>
      Effect.flatMap(ownUnsent(identity), (mine) =>
        Effect.forEach(mine, (record) => sealOne(sealedUnder(identity, by.id), record, by), {
          concurrency: 1,
          discard: true,
        })
      ).pipe(
        Semaphore.withPermit(lock),
        boundary.supersede,
        Effect.catchTag("AttachmentError", (error) => Effect.fail(asStoreError(error)))
      ),
    unseal: (identity, by) =>
      Effect.gen(function* () {
        const prefix = sealedUnder(identity, by.id);
        const sealed = `${prefix}record/`;
        yield* Effect.forEach(
          yield* listed(sealed),
          (key) => openOne(prefix, key.slice(sealed.length), by, identity),
          { concurrency: 1, discard: true }
        );
        yield* SyncRef.set(records, yield* load());
      }).pipe(
        Semaphore.withPermit(lock),
        boundary.supersede,
        Effect.catchTag("AttachmentError", (error) => Effect.fail(asStoreError(error)))
      ),
  };

  const reconcile: Queue["reconcile"] = (referenced) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      // Another context's `put` may have read the stamp just before `adopt` changed it.
      const replicaIs = yield* stamp;
      if (replicaIs !== undefined) yield* release(replicaIs);
      const current = yield* SyncRef.get(records);
      const wanted = (id: Id) =>
        Effect.gen(function* () {
          if (Option.isNone(typeNamed(typeOf(id)))) return;
          // Unknown here may still be stored: another context's upload must not become a download.
          const known = HashMap.get(current, id);
          const record = Option.isSome(known) ? known : yield* latest(id);
          if (Option.isNone(record)) {
            yield* save({
              id,
              type: typeOf(id),
              state: "queuedDownload",
              attempts: 0,
              touchedAt: now,
            });
          } else if (record.value.state === "archived") {
            yield* save({ ...record.value, state: "synced", touchedAt: now });
          }
        });
      // A held file nobody references is archived; a download nobody wants is dropped.
      const unwanted = (record: AttachmentRecord) =>
        HashSet.has(referenced, record.id)
          ? Effect.void
          : record.state === "synced"
            ? save({ ...record, state: "archived" })
            : record.state === "queuedDownload"
              ? forget(record.id)
              : Effect.void;
      yield* Effect.forEach(Array.filter(Array.fromIterable(referenced), isId), wanted, {
        concurrency: 1,
        discard: true,
      });
      yield* Effect.forEach(HashMap.toValues(current), unwanted, { concurrency: 1, discard: true });
    }).pipe(Semaphore.withPermit(lock));

  // Whether an unfinished upload stands behind `id`. One the store cannot answer for is held.
  const blocksPush = (id: Id) =>
    recordOf(id).pipe(
      Effect.filterOrElse(Option.isSome, () => readRecord(id)),
      Effect.map(Option.exists((record) => isBlocking(record.state))),
      Effect.catch((error) =>
        Effect.logWarning(
          "legation: holding a mutation whose attachment is unreadable",
          error
        ).pipe(Effect.as(true))
      )
    );
  const gate: Queue["gate"] = (pending) =>
    Effect.gen(function* () {
      const ids = HashSet.fromIterable(Array.flatMap(pending, (mutation) => idsIn(mutation.args)));
      const blocking = HashSet.fromIterable(
        yield* Effect.filter(ids, blocksPush, { concurrency: 1 })
      );

      return Array.takeWhile(
        pending,
        (mutation) => !Array.some(idsIn(mutation.args), (id) => HashSet.has(blocking, id))
      );
    });

  const failedIn: Queue["failedIn"] = (pending) =>
    SyncRef.get(records).pipe(
      Effect.map((hashMap) =>
        Array.map(
          Array.filter(pending, (mutation) =>
            Array.some(idsIn(mutation.args), (id) =>
              Option.exists(HashMap.get(hashMap, id), (result) => result.state === "failed")
            )
          ),
          (mutation) => mutation.mutationId
        )
      )
    );

  const clearFailed: Queue["clearFailed"] = withState("failed").pipe(
    Effect.flatMap((failed) =>
      Effect.forEach(failed, (record) => forget(record.id), { concurrency: 1, discard: true })
    ),
    Semaphore.withPermit(lock)
  );

  return {
    put,
    get,
    record: recordOf,
    records: SyncRef.get(records).pipe(Effect.map(HashMap.toValues)),
    reload,
    remove,
    sync,
    reconcile,
    gate,
    failedIn,
    clearFailed,
    adopt,
    discard,
    unsent,
  } satisfies Queue;
});

/** What one {@link round} reads from and drives in the engine. */
export interface RoundDeps {
  readonly store: Pick<
    ClientStore,
    "listCollections" | "listRows" | "listLocalCollections" | "listLocalRows" | "pendingMutations"
  >;
  readonly dropIfPending: (
    mutationIds: ReadonlyArray<number>
  ) => Effect.Effect<CompactionResult, StoreError>;
  /** Push the journal, after an upload let held mutations through. */
  readonly push: Effect.Effect<void>;
}

/** Every attachment id the confirmed rows, the local rows and the pending journal name. */
const referencedIds = (store: RoundDeps["store"]) =>
  Effect.gen(function* () {
    const collections = yield* store.listCollections;
    const rows = yield* Effect.forEach(collections, store.listRows, { concurrency: 1 });
    const local = yield* Effect.forEach(yield* store.listLocalCollections, store.listLocalRows, {
      concurrency: 1,
    });
    const pending = yield* store.pendingMutations;

    return HashSet.fromIterable<string>([
      ...Array.flatMap(Array.flatten(rows), (row) => idsIn(row.value)),
      ...Array.flatMap(Array.flatten(local), (row) => idsIn(row.value)),
      ...Array.flatMap(pending, (mutation) => idsIn(mutation.args)),
    ]);
  });

/**
 * One round of attachment work against an engine: reload the queue's records, reconcile the queue with the ids the replica
 * and journal reference, run the queued transfers, drop the pending mutations whose upload failed
 * for good (the journal's own compaction, so ids stay contiguous), and push when an upload let
 * held mutations through. {@link runRounds} repeats it.
 */
export const round = (
  queue: Queue,
  deps: RoundDeps
): Effect.Effect<void, AttachmentError | StoreError> =>
  Effect.gen(function* () {
    yield* queue.reload;
    yield* queue.reconcile(yield* referencedIds(deps.store));
    const { uploaded } = yield* queue.sync;
    const failed = yield* queue.failedIn(yield* deps.store.pendingMutations);
    if (Array.isReadonlyArrayNonEmpty(failed)) {
      yield* deps.dropIfPending(failed);
      // A drop skipped by a push in flight leaves the record, so the gate keeps holding them.
      const left = yield* queue.failedIn(yield* deps.store.pendingMutations);
      if (Array.isReadonlyArrayEmpty(left)) yield* queue.clearFailed;
    }
    if (uploaded) yield* deps.push;
  });

/** The queue an engine works through while it runs. */
export interface Attached {
  /** The queue ({@link makeQueue}) whose files the engine's rows and mutations name. */
  readonly queue: Queue;
  /** The time between one {@link round} and the next. Default 5 seconds. */
  readonly interval?: Duration.Input;
}

/** What {@link runRounds} drives: {@link RoundDeps}, and what each round waits for. */
export interface RoundsDeps extends RoundDeps {
  /** Several accounts on the device (`Accounts.replicas`), whose public rows name files too. */
  readonly accounts?: Replicas;
  /** Run before each round, which waits for it and is skipped if it fails. */
  readonly before?: Effect.Effect<void, TransportError>;
}

/**
 * Run {@link round} on `attached`'s interval for the scope's life. A failed round is logged and
 * tried again at the next. `Client.make` and the browser package's `ElectedHost` do this; do it
 * yourself for an engine you build, beside the queue's `gate` and {@link identityScoped}.
 */
export const runRounds = (
  attached: Attached,
  deps: RoundsDeps
): Effect.Effect<void, never, Scope.Scope> => {
  const { accounts, before = Effect.void, store } = deps;
  const shared = accounts?.shared;
  const all: RoundDeps =
    shared === undefined
      ? deps
      : {
          ...deps,
          store: {
            ...store,
            listCollections: Effect.map(store.listCollections, Array.union(shared.collections)),
          },
        };
  const attempt = Effect.matchEffect(before, {
    onFailure: () => Effect.void,
    onSuccess: () => round(attached.queue, all),
  });

  return attempt.pipe(
    Effect.catchCause((cause) => Effect.logWarning("legation: attachment round failed", cause)),
    Effect.repeat(Schedule.spaced(attached.interval ?? "5 seconds")),
    Effect.forkScoped,
    Effect.asVoid
  );
};
