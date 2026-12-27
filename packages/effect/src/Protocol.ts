/**
 * Protocol
 *
 * The sync protocol's schema-defined messages (ADR-0008). Mutator intents
 * flow up (push); server-computed state patches flow down (pull). The
 * protocol is carrier-agnostic: any transport that can move these messages
 * qualifies (Transport.ts), with the RPC implementation as the default.
 *
 * `Pull(cookie) → patch` is the canonical correctness path: sync must be
 * correct over pull alone. Pokes and streamed patches (a poke carrying the
 * pull the server ran for the client, `StreamedPatch`) are optimizations.
 */

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProtocolError } from "./Errors.js";
import { Subset } from "./Subset.js";

// ─── Ids ─────────────────────────────────────────────────────────────────────

/**
 * A mutation's per-client sequence number: a non-negative integer on the
 * wire, branded so it cannot be confused with a version, a count or a cookie.
 * Build one from a literal with `MutationId.make(1)`.
 */
export const MutationId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand("legation/MutationId")
);

/**
 * A row version on the wire: a string, or a finite number (JSON cannot carry
 * `NaN` or the infinities).
 */
const RowVersion = Schema.Union([Schema.String, Schema.Finite]);

/** The type {@link MutationId} decodes to. */
export type MutationId = typeof MutationId.Type;

/**
 * A client group's id: one replica shared by a browser profile's tabs, and
 * the unit the server keys its CVRs and mutation ledgers by. A string on the
 * wire, branded so it cannot be confused with a client id; build one with
 * `ClientGroupId.make("…")`.
 */
export const ClientGroupId = Schema.String.pipe(Schema.brand("legation/ClientGroupId"));

/** The type {@link ClientGroupId} decodes to. */
export type ClientGroupId = typeof ClientGroupId.Type;

/**
 * The id of one row within a collection: a string on the wire and in CVR
 * bookkeeping, branded so it cannot be confused with a collection name or a
 * cookie. A node's branded id (`Node.Id`) is a `RowId` too; build one from a
 * literal with `RowId.make("…")`.
 */
export const RowId = Schema.String.pipe(Schema.brand("legation/RowId"));

/** The type {@link RowId} decodes to. */
export type RowId = typeof RowId.Type;

/** The highest applied {@link MutationId} per client id. */
export const LastMutationIds = Schema.Record(Schema.String, MutationId);

/** The type {@link LastMutationIds} decodes to. */
export type LastMutationIds = typeof LastMutationIds.Type;

// ─── Mutations (upstream) ────────────────────────────────────────────────────

/**
 * One invocation of a mutator: name + args + per-client sequence number.
 * `mutationId` is sequential per client, giving the backend exactly-once,
 * in-order application and giving the client precise acknowledgement.
 */
export const Mutation = Schema.Struct({
  clientId: Schema.String,
  mutationId: MutationId,
  mutator: Schema.String,
  args: Schema.Unknown,
  /** Client wall-clock at creation (finite milliseconds); informational only. */
  createdAt: Schema.Finite,
});

/** The type {@link Mutation} decodes to. */
export type Mutation = typeof Mutation.Type;

/** Push request: pending mutations in journal order. */
export const PushRequest = Schema.Struct({
  clientGroupId: ClientGroupId,
  mutations: Schema.Array(Mutation),
  /**
   * The client build's schema version. Additive and optional: an old
   * client omits it and still decodes, a new server tolerates its absence. The
   * server's acceptor may reject an unsupported version up front
   * (VersionNotSupportedError) so an obsolete build is told to update.
   */
  schemaVersion: Schema.optional(Schema.String),
  /**
   * Whether the sender's replica belongs to a signed-in user. A server that then finds nobody
   * signed in refuses the request (`Unauthorized`), instead of answering as for a signed-out
   * reader, which would empty the replica of that user's rows. Absent means no, which is what an
   * older client sends; an older server ignores it.
   */
  signedIn: Schema.optional(Schema.Boolean),
});

/** The type {@link PushRequest} decodes to. */
export type PushRequest = typeof PushRequest.Type;

/**
 * A mutation the backend permanently rejected: its id is acknowledged, but its
 * effects were not applied, and `reason` is the backend's stated cause.
 */
export const RejectedMutation = Schema.Struct({
  clientId: Schema.String,
  mutationId: MutationId,
  reason: Schema.String,
});

/** The type {@link RejectedMutation} decodes to. */
export type RejectedMutation = typeof RejectedMutation.Type;

/**
 * Push response: the highest mutation id the backend has applied, per
 * client. Mutations at or below these ids are acknowledged; effects arrive
 * via the next pull's patch, which is when the optimistic overlay drops.
 */
export const PushResponse = Schema.Struct({
  lastMutationIds: LastMutationIds,
  /**
   * Mutations the backend permanently rejected: their `lastMutationId` is
   * bumped (so they are acknowledged and skipped, never poisoning the queue)
   * but their effects were not applied. Additive and optional, so older clients
   * ignore it; the per-mutation outcome surface reads it.
   */
  rejected: Schema.optional(Schema.Array(RejectedMutation)),
});

/** The type {@link PushResponse} decodes to. */
export type PushResponse = typeof PushResponse.Type;

// ─── Patches (downstream) ────────────────────────────────────────────────────

/**
 * One patch operation. `Put` and `Del` address rows; `Clear` resets the
 * client's view (sent when the server does not recognize the cookie).
 */
export const PatchOp = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("Put"),
    collection: Schema.String,
    id: RowId,
    version: RowVersion,
    value: Schema.Unknown,
  }),
  Schema.Struct({ _tag: Schema.tag("Del"), collection: Schema.String, id: RowId }),
  Schema.Struct({ _tag: Schema.tag("Clear") }),
]);

/** The type {@link PatchOp} decodes to. */
export type PatchOp = typeof PatchOp.Type;

/** A named-query subscription: resolved to a Subset server-side (Query.ts). */
export const NamedSubscription = Schema.Struct({
  name: Schema.String,
  args: Schema.Unknown,
});

/** The type {@link NamedSubscription} decodes to. */
export type NamedSubscription = typeof NamedSubscription.Type;

/** Pull request: what the client has (cookie) and wants (subsets). */
export const PullRequest = Schema.Struct({
  clientGroupId: ClientGroupId,
  /** Cookie from the previous pull; absent on first sync. */
  cookie: Schema.optional(Schema.String),
  subscriptions: Schema.Array(Subset),
  /** Named queries the server resolves to subsets (optional). */
  namedSubscriptions: Schema.optional(Schema.Array(NamedSubscription)),
  /**
   * The collections the client group reads through shared pulls (ADR-0032),
   * which this pull leaves out of `subscriptions`. The server evaluates none
   * of them for the group: a write to one pokes the group, which then pulls
   * its shared conversations. Absent means none, which is what an older
   * client sends; an older server ignores it.
   */
  sharedCollections: Schema.optional(Schema.Array(Schema.String)),
  /** {@inheritDoc PushRequest.schemaVersion} */
  schemaVersion: Schema.optional(Schema.String),
  /** {@inheritDoc PushRequest.signedIn} */
  signedIn: Schema.optional(Schema.Boolean),
});

/** The type {@link PullRequest} decodes to. */
export type PullRequest = typeof PullRequest.Type;

/**
 * A shared pull (ADR-0032): one public subscription and the shared cookie the
 * client holds for it. It names no client group, so its answer depends only on
 * the subscription and the cookie, and readers at one cookie share it.
 */
export const SharedPullRequest = Schema.Struct({
  subscription: Subset,
  /** The shared cookie from the subscription's previous shared pull; absent on its first. */
  cookie: Schema.optional(Schema.String),
  /** {@inheritDoc PushRequest.schemaVersion} */
  schemaVersion: Schema.optional(Schema.String),
});

/** The type {@link SharedPullRequest} decodes to. */
export type SharedPullRequest = typeof SharedPullRequest.Type;

/**
 * A shared pull's answer: the patch to the conversation's generation and its
 * shared cookie. No mutation acknowledgements: those are per client group, so
 * a client with a journal pulls its windows per session instead.
 */
export const SharedPullResponse = Schema.Struct({
  cookie: Schema.String,
  patch: Schema.Array(PatchOp),
  /** The subscription's total, as {@link PullResponse.totals} gives it; absent when the backend cannot count. */
  total: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

/** The type {@link SharedPullResponse} decodes to. */
export type SharedPullResponse = typeof SharedPullResponse.Type;

/**
 * Pull response: patch to the new cookie, plus mutation acknowledgements.
 *
 * A pull acknowledges every id its `lastMutationIds` covers, and a permanently
 * rejected id is one of them (its bump is what makes it acknowledged). So the
 * response also carries the rejections the watermark covers: the client
 * settles those entries as rejected, not applied, before it acknowledges the
 * rest. The list is additive and optional, like the push response's: an older
 * client ignores it and keeps its previous settlement, and a pull from an older
 * server omits it, which the client reads as none. No protocol version bump
 * is needed, since neither side fails to decode the other's response.
 */
export const PullResponse = Schema.Struct({
  cookie: Schema.String,
  patch: Schema.Array(PatchOp),
  lastMutationIds: LastMutationIds,
  /**
   * The permanently rejected mutations of this client group that
   * `lastMutationIds` covers, each with its reason. Omitted when none.
   */
  rejected: Schema.optional(Schema.Array(RejectedMutation)),
  /**
   * Each subscription's **total** (ADR-0029 amendment): how many
   * rows its subset's `where` matches under the server's auth filter,
   * whatever its window. One entry per `PullRequest.subscriptions` entry, in
   * that order, so a windowed subscription's total is the collection's and
   * not the window's. Named subscriptions get none. Additive and optional:
   * omitted when the backend cannot count (`Backend.evaluateCounted` absent)
   * or the pull middleware changed the number of subscriptions; an older
   * client ignores it.
   */
  totals: Schema.optional(Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  /**
   * Of `PullRequest.sharedCollections`, those this user must pull for themselves: the auth filter
   * lets them read other rows than the public, or the collection is not shared at all. Sent, empty
   * or not, whenever the request names a shared collection, so its absence means a server that
   * cannot tell. Additive and optional: an older client ignores it.
   */
  notShared: Schema.optional(Schema.Array(Schema.String)),
});

/** The type {@link PullResponse} decodes to. */
export type PullResponse = typeof PullResponse.Type;

/**
 * Read request: a point-in-time batch subset evaluation (ADR-0025) — the
 * server-fallthrough tier. Evaluated under the same auth filters as pull,
 * with **no CVR involvement**: no cookie, no registration, no
 * `lastMutationIds`.
 */
export const ReadRequest = Schema.Struct({
  clientGroupId: ClientGroupId,
  subsets: Schema.Array(Subset),
  /** {@inheritDoc PushRequest.schemaVersion} */
  schemaVersion: Schema.optional(Schema.String),
  /** {@inheritDoc PushRequest.signedIn} */
  signedIn: Schema.optional(Schema.Boolean),
});

/** The type {@link ReadRequest} decodes to. */
export type ReadRequest = typeof ReadRequest.Type;

/** Read response: the matching rows, point-in-time. */
export const ReadResponse = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      collection: Schema.String,
      id: RowId,
      version: RowVersion,
      value: Schema.Unknown,
    })
  ),
});

/** The type {@link ReadResponse} decodes to. */
export type ReadResponse = typeof ReadResponse.Type;

/**
 * A pull the server ran for a session on its own, after a write it fans out to
 * (ADR-0008's streamed patches): the response, and the cookie it was diffed
 * from. A client applies it as the answer to a pull it had asked for, but only
 * when `baseCookie` is its current cookie and its subscriptions are the ones
 * it last pulled with; otherwise it drops it and pulls, as for a poke.
 */
export const StreamedPatch = Schema.Struct({
  /** The cookie the patch was computed from: the client must hold exactly this one. */
  baseCookie: Schema.String,
  /** The pull's answer, as a pull presenting `baseCookie` would have had it. */
  response: PullResponse,
});

/** The type {@link StreamedPatch} decodes to. */
export type StreamedPatch = typeof StreamedPatch.Type;

/**
 * A "pull soon" hint. On a carrier that streams, it may carry the pull itself
 * (`streamed`), saving the round trip. Additive and optional (ADR-0018): an
 * older client decodes a poke carrying one as a contentless poke and pulls,
 * and a client of an older server only ever sees contentless pokes.
 */
export const Poke = Schema.Struct({
  reason: Schema.optional(Schema.String),
  /** The pull the server ran for this client group, when it streams patches. */
  streamed: Schema.optional(StreamedPatch),
});

/** The type {@link Poke} decodes to. */
export type Poke = typeof Poke.Type;

// ─── Decode helpers ──────────────────────────────────────────────────────────

const decodeWith =
  <A, I>(schema: Schema.Codec<A, I>, what: string) =>
  (input: unknown): Effect.Effect<A, ProtocolError> =>
    Schema.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError((cause) => new ProtocolError({ message: `Invalid ${what}`, cause }))
    );

// ─── Presence (ADR-0043) ──────────────────────────────────────────────────────

/** What a presence request does: join (to observe), publish a state, or leave. */
export const PresenceOp = Schema.Union([
  Schema.TaggedStruct("Join", {}),
  /** The peer's state, in the channel schema's encoded (JSON) form. */
  Schema.TaggedStruct("Set", { state: Schema.Unknown }),
  Schema.TaggedStruct("Leave", {}),
]);

/** The type {@link PresenceOp} decodes to. */
export type PresenceOp = typeof PresenceOp.Type;

/**
 * A client's presence request on one channel instance (a channel and a row id), sent beside push
 * and pull. `peer` names the tab to the server, which lists it to the others under an id of its
 * own (`PresenceResponse.self`); `clock` rises on every request it sends, so the latest wins.
 */
export const PresenceRequest = Schema.Struct({
  clientGroupId: ClientGroupId,
  channel: Schema.String,
  id: RowId,
  peer: Schema.String,
  clock: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  op: PresenceOp,
});

/** The type {@link PresenceRequest} decodes to. */
export type PresenceRequest = typeof PresenceRequest.Type;

/**
 * One peer of a channel instance: its state (encoded), or none for a peer that left. `age` is how
 * long ago, in milliseconds, the server last heard from it, when it answers from memory.
 */
export const PresencePeer = Schema.Struct({
  peer: Schema.String,
  clock: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  state: Schema.optional(Schema.Unknown),
  age: Schema.optional(Schema.Finite),
});

/** The type {@link PresencePeer} decodes to. */
export type PresencePeer = typeof PresencePeer.Type;

/** One channel instance's changed peers, as the server sends them to the groups that joined it. */
export const PresenceFrame = Schema.Struct({
  channel: Schema.String,
  id: RowId,
  peers: Schema.Array(PresencePeer),
});

/** The type {@link PresenceFrame} decodes to. */
export type PresenceFrame = typeof PresenceFrame.Type;

/**
 * The answer to a presence request: every live peer of the instance, so a joiner starts complete.
 * `self` is the id the server lists the asking tab under, which it derives from who sent the
 * request; absent, it is the request's own `peer`.
 */
export const PresenceResponse = Schema.Struct({
  peers: Schema.Array(PresencePeer),
  self: Schema.optional(Schema.String),
});

/** The type {@link PresenceResponse} decodes to. */
export type PresenceResponse = typeof PresenceResponse.Type;

/**
 * Decode an untrusted push request; fails with `ProtocolError` when it doesn't match the schema.
 */
export const decodePushRequest = decodeWith(PushRequest, "push request");
/**
 * Decode an untrusted pull request; fails with `ProtocolError` when it doesn't match the schema.
 */
export const decodePullRequest = decodeWith(PullRequest, "pull request");
/**
 * Decode an untrusted read request; fails with `ProtocolError` when it doesn't match the schema.
 */
export const decodeReadRequest = decodeWith(ReadRequest, "read request");
/**
 * Decode an untrusted shared pull request; fails with `ProtocolError` when it doesn't match the schema.
 */
export const decodeSharedPullRequest = decodeWith(SharedPullRequest, "shared pull request");
/** Decode a shared pull response; fails with `ProtocolError` when it doesn't match the schema. */
export const decodeSharedPullResponse = decodeWith(SharedPullResponse, "shared pull response");
/** Decode a push response; fails with `ProtocolError` when it doesn't match the schema. */
export const decodePushResponse = decodeWith(PushResponse, "push response");
/** Decode a pull response; fails with `ProtocolError` when it doesn't match the schema. */
export const decodePullResponse = decodeWith(PullResponse, "pull response");
/** Decode one patch operation; fails with `ProtocolError` when it doesn't match the schema. */
export const decodePatchOp = decodeWith(PatchOp, "patch op");
/** Decode an untrusted presence request; fails with `ProtocolError` when it doesn't match the schema. */
export const decodePresenceRequest = decodeWith(PresenceRequest, "presence request");
