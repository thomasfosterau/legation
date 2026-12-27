/**
 * Errors
 *
 * Tagged errors shared across the sync engine. All errors extend
 * `Schema.TaggedError`, so they are yieldable in `Effect.gen`, catchable
 * with `Effect.catchTag` / `Effect.catchTags`, and carry a schema.
 */

import * as Schema from "effect/Schema";

/** A client or server storage operation failed. */
export class StoreError extends Schema.TaggedError<StoreError, { readonly brand: unique symbol }>()(
  "StoreError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

/** A protocol message could not be carried (connection lost, send failed). */
export class TransportError extends Schema.TaggedError<
  TransportError,
  { readonly brand: unique symbol }
>()("TransportError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A received frame was not a valid protocol message. */
export class ProtocolError extends Schema.TaggedError<
  ProtocolError,
  { readonly brand: unique symbol }
>()("ProtocolError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * The backend failed to apply mutations or evaluate a subscription. A
 * `BackendError` from a mutator handler is a *transient* failure: the push
 * batch is aborted and the client retries (correct for deadlocks, timeouts,
 * lost connections).
 */
export class BackendError extends Schema.TaggedError<
  BackendError,
  { readonly brand: unique symbol }
>()("BackendError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * A mutator was *permanently* rejected by the backend — failed server-side
 * validation, a revoked permission, a violated business rule. Unlike a
 * transient `BackendError`, the backend records the mutation as processed
 * (bumps `lastMutationId` without applying effects, atomically) so it never
 * poisons the queue: mutations behind it still apply, and the client drops the
 * optimistic effect on the next rebase. A mutator handler raises this to opt a
 * failure into the permanent class (Replicache's lastMutationID rule).
 */
export class MutationRejected extends Schema.TaggedError<
  MutationRejected,
  { readonly brand: unique symbol }
>()("MutationRejected", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * The server rejected a request because the client's declared `schemaVersion`
 * is not one this build accepts. Unlike a {@link MutationRejected} (a
 * per-mutation, permanent business verdict) this is a *transport-level* "your
 * build is obsolete" condition: it is raised up front, before any mutation is
 * applied or any patch computed, so the journal is never poisoned — the client
 * retains its pending intents and is told to update. Distinct from a
 * {@link TransportError} so the client reacts precisely: the in-memory seam
 * and the RPC carrier both deliver it as itself.
 */
export class VersionNotSupportedError extends Schema.TaggedError<
  VersionNotSupportedError,
  { readonly brand: unique symbol }
>()("VersionNotSupportedError", {
  schemaVersion: Schema.optional(Schema.String),
  message: Schema.String,
}) {}

/**
 * Why the sync server refused a push, pull or read (see {@link SyncRejectedError}):
 * `Unauthorized` (the identity resolver refused the request's credentials),
 * `Forbidden` (an auth filter or middleware denied it), `Invalid` (an unknown
 * or malformed query, or a filter or sort the collection does not declare),
 * `Unavailable` (the backend failed, which a retry may get past) or `Internal`
 * (the server is misconfigured, such as a named subscription with no
 * `QueryResolver`).
 */
export const SyncRejectedReason = Schema.Literals([
  "Unauthorized",
  "Forbidden",
  "Invalid",
  "Unavailable",
  "Internal",
]);

/** The type {@link SyncRejectedReason} decodes to. */
export type SyncRejectedReason = typeof SyncRejectedReason.Type;

/**
 * The sync server answered a push, pull or read with a refusal: the request
 * reached it, and it said no. Distinct from a {@link TransportError}, which
 * means the request or its answer was not carried, so a client branches on
 * `reason` instead of retrying: only `Unavailable` is retried, and none of
 * them makes `Transport.withFallback` change carriers. It crosses the wire as
 * itself, as {@link VersionNotSupportedError} does; a carrier sends a fixed
 * message per `reason` unless it is configured to expose the server's own,
 * and `cause` never leaves the server.
 */
export class SyncRejectedError extends Schema.TaggedError<
  SyncRejectedError,
  { readonly brand: unique symbol }
>()("SyncRejectedError", {
  reason: SyncRejectedReason,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A subscription or push was refused by auth filters or middleware. */
export class AuthorizationError extends Schema.TaggedError<
  AuthorizationError,
  { readonly brand: unique symbol }
>()("AuthorizationError", {
  message: Schema.String,
  collection: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The journal could not append, read, or acknowledge pending mutations. */
export class JournalError extends Schema.TaggedError<
  JournalError,
  { readonly brand: unique symbol }
>()("JournalError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A mutator was missing, its args failed validation, or it failed locally. */
export class MutatorError extends Schema.TaggedError<
  MutatorError,
  { readonly brand: unique symbol }
>()("MutatorError", {
  message: Schema.String,
  mutator: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * A named query was missing or its args failed validation; or a declarative
 * read could not be compiled (an unknown collection or edge) or parsed from
 * a URL. `parameter` names the offending query-string parameter
 * (`filter[age][gt]`, `include`, `page[limit]`) when the error comes from
 * URL parsing (`@thomasfosterau/legation-jsonapi`'s `JsonApiQuery.parseRead`) — the value a
 * JSON:API 400 document carries as `source.parameter`.
 */
export class QueryError extends Schema.TaggedError<QueryError, { readonly brand: unique symbol }>()(
  "QueryError",
  {
    message: Schema.String,
    query: Schema.optional(Schema.String),
    parameter: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  }
) {}

/**
 * A Node (or Collection) declared a filterable or sortable field its row does
 * not carry, or a filterable attribute whose literal kind can neither be
 * derived from its schema nor was given explicitly (ADR-0028). A static
 * definition bug surfaced at setup time, like {@link DuplicateNameError};
 * thrown by the synchronous `Node.make`.
 */
export class FilterDeclarationError extends Schema.TaggedError<
  FilterDeclarationError,
  { readonly brand: unique symbol }
>()("FilterDeclarationError", {
  collection: Schema.String,
  field: Schema.String,
  message: Schema.String,
}) {}

/**
 * A registry (collections, mutators, queries) was built with a duplicate
 * name — a static configuration bug surfaced at setup time. Thrown by the
 * synchronous `registry` builders; tagged so it is still identifiable.
 */
export class DuplicateNameError extends Schema.TaggedError<
  DuplicateNameError,
  { readonly brand: unique symbol }
>()("DuplicateNameError", {
  kind: Schema.Literals(["collection", "mutator", "query", "relationship"]),
  /** The name declared twice. */
  duplicate: Schema.String,
}) {
  override get message(): string {
    return `Duplicate ${this.kind} name: ${this.duplicate}`;
  }
}

/**
 * A collection declared a relationship pointing at a foreign collection that is
 * not present in the registry — a static configuration bug surfaced at setup
 * time (like {@link DuplicateNameError}). Thrown by the synchronous
 * `Collection.registry` builder.
 */
export class UnknownCollectionError extends Schema.TaggedError<
  UnknownCollectionError,
  { readonly brand: unique symbol }
>()("UnknownCollectionError", {
  /** The collection declaring the relationship. */
  from: Schema.String,
  /** The relationship name whose `collection` is unknown. */
  relationship: Schema.String,
  /** The missing foreign collection the relationship points at. */
  collection: Schema.String,
}) {
  override get message(): string {
    return `Relationship "${this.relationship}" on collection "${this.from}" points at unknown collection: ${this.collection}`;
  }
}

/**
 * A local-only collection (ADR-0038) was declared where only synced ones may
 * be: a synced node's edge to a local node, or a server authorization policy
 * that would serve one. A static definition bug surfaced at setup time, like
 * {@link UnknownCollectionError}; thrown by the synchronous builders.
 */
export class LocalCollectionError extends Schema.TaggedError<
  LocalCollectionError,
  { readonly brand: unique symbol }
>()("LocalCollectionError", {
  /** The local collection. */
  collection: Schema.String,
  /** Where it was refused: the synced node and edge, or the policy. */
  refusedBy: Schema.String,
}) {
  override get message(): string {
    return `Local collection "${this.collection}" can't be used by ${this.refusedBy}: local rows never leave the device`;
  }
}

/**
 * A mutation's handler crossed the single-writer line (ADR-0038 §3): a local
 * mutation wrote a synced collection, or an ordinary mutation wrote a local
 * one. It reaches the caller as the `cause` of a {@link MutatorError}.
 */
export class LocalWriteMismatch extends Schema.TaggedError<
  LocalWriteMismatch,
  { readonly brand: unique symbol }
>()("LocalWriteMismatch", {
  /** The collection the handler tried to write. */
  collection: Schema.String,
  /** Whether that collection is local (so the mutation was an ordinary one). */
  local: Schema.Boolean,
}) {
  override get message(): string {
    return this.local
      ? `An ordinary mutation can't write local collection "${this.collection}"; use a local mutation`
      : `A local mutation can't write synced collection "${this.collection}"`;
  }
}

/**
 * The carrier has no presence (ADR-0043): it offers neither `presence` nor `presenceFrames`, or the
 * server declares no channel of that name. Reported instead of an empty room, so a page never
 * shows "nobody here" when it simply cannot know.
 */
export class PresenceUnavailable extends Schema.TaggedError<
  PresenceUnavailable,
  { readonly brand: unique symbol }
>()("PresenceUnavailable", {
  channel: Schema.String,
  message: Schema.String,
}) {}

/**
 * The server refused a presence join (ADR-0043): the session's read authorisation does not admit
 * the row, at the join or at a later renewal.
 */
export class PresenceRejected extends Schema.TaggedError<
  PresenceRejected,
  { readonly brand: unique symbol }
>()("PresenceRejected", {
  channel: Schema.String,
  id: Schema.String,
  message: Schema.String,
}) {}

/**
 * An account could not be locked, or its unsent work not unlocked (ADR-0050), and nothing was
 * changed. `reason` says why:
 *
 * - `NoMethod`: there is unsent work, and the account has no unlock method to seal it with.
 * - `NotOffered`: the app does not offer the method, or nobody is signed in to set it up for.
 * - `Unsupported`: the page has no `crypto.subtle`, which needs a secure context.
 * - `Refused`: the secret opens nothing.
 * - `Altered`: what is sealed was changed, or moved from another account or key.
 *
 * Where it stops a reset, it reaches `Client.reset` as the `cause` of a {@link StoreError}.
 */
export class SealError extends Schema.TaggedError<SealError, { readonly brand: unique symbol }>()(
  "SealError",
  {
    reason: Schema.Literals(["NoMethod", "NotOffered", "Unsupported", "Refused", "Altered"]),
    message: Schema.String,
    /** The account that could not be locked. */
    identity: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  }
) {}
