/**
 * The in-process presence hub (ADR-0043): each instance's live peers and members, in memory only,
 * and a frame feed per member. The reference semantics a fan-out shard must match.
 */

import * as Array from "effect/Array";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import { SyncRejectedError } from "../Errors.js";
import type * as Presence from "../Presence.js";
import type {
  ClientGroupId,
  PresenceFrame,
  PresenceOp,
  PresencePeer,
  PresenceRequest,
  PresenceResponse,
} from "../Protocol.js";

/**
 * Who a request comes from: a client group as one identity, since anyone may name a group. Its key
 * is {@link memberKey}.
 */
export interface Session {
  readonly clientGroupId: ClientGroupId;
  /** The key of the identity the request's credentials resolved to. */
  readonly viewer: string;
}

interface Peer {
  readonly member: string;
  readonly clock: number;
  readonly state: unknown;
  readonly seenAt: number;
}

interface Member {
  /** When the member's read of the row was last checked. */
  readonly checkedAt: number;
  readonly seenAt: number;
}

interface Instance {
  readonly ttl: number;
  readonly peers: HashMap.HashMap<string, Peer>;
  readonly members: HashMap.HashMap<string, Member>;
}

interface Addressed {
  readonly to: string;
  readonly frame: PresenceFrame;
}

const invalid = (message: string): SyncRejectedError =>
  new SyncRejectedError({ reason: "Invalid", message });

const emptyOf = (ttl: number): Instance => ({
  ttl,
  peers: HashMap.empty(),
  members: HashMap.empty(),
});

const FRAME_CAPACITY = 1024;

/** The most peers (tabs) one member may have in an instance. */
const MAX_MEMBER_PEERS = 64;

/** The most peers an instance holds. */
const MAX_PEERS = 1024;

/** The longest encoded state a peer may set, in characters of JSON. */
const MAX_STATE_LENGTH = 16_384;

/** The peer ids the hub keeps derived. */
const PEER_ID_CACHE_CAPACITY = 10_000;

/** The hub's two operations, which `SyncServer` puts behind its handler. */
export interface PresenceHub {
  readonly handle: (
    request: PresenceRequest,
    session: Session,
    /** Whether the requesting session may read the instance's row. */
    readable: Effect.Effect<boolean, SyncRejectedError>
  ) => Effect.Effect<PresenceResponse, SyncRejectedError>;
  /** The frames of a listener, once `session` says who it is: none is missed meanwhile. */
  readonly frames: <E>(session: Effect.Effect<Session, E>) => Stream.Stream<PresenceFrame, E>;
}

const Key = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));
const keyOf = (channel: string, id: string): string => Schema.encodeSync(Key)([channel, id]);
const memberKey = ({ clientGroupId, viewer }: Session): string =>
  Schema.encodeSync(Key)([clientGroupId, viewer]);

const AnyJson = Schema.fromJsonString(Schema.Unknown);

/** A state as `channel` declares it, with nothing the schema doesn't name; or why it is refused. */
const stateOf = (
  channel: Presence.AnyChannel,
  published: { readonly state: unknown }
): Effect.Effect<unknown, SyncRejectedError> =>
  Schema.decodeUnknownEffect(channel.state)(published.state).pipe(
    Effect.flatMap(Schema.encodeUnknownEffect(channel.state)),
    Effect.mapError(() => invalid(`Invalid state for presence channel "${channel.name}"`)),
    Effect.filterOrFail(
      (encoded) => Schema.encodeSync(AnyJson)(encoded).length <= MAX_STATE_LENGTH,
      () =>
        invalid(
          `A state of presence channel "${channel.name}" is longer than the ${MAX_STATE_LENGTH} characters this server accepts`
        )
    )
  );

const entriesOf = (peers: HashMap.HashMap<string, Peer>, now: number): Array<PresencePeer> =>
  Array.map(Array.fromIterable(peers), ([peer, entry]) => ({
    peer,
    clock: entry.clock,
    state: entry.state,
    age: now - entry.seenAt,
  }));

const swept = (instance: Instance, now: number): Instance => ({
  ttl: instance.ttl,
  peers: HashMap.filter(instance.peers, (peer) => now - peer.seenAt < instance.ttl),
  members: HashMap.filter(instance.members, (member) => now - member.seenAt < instance.ttl),
});

const isEmpty = (instance: Instance): boolean =>
  HashMap.isEmpty(instance.peers) && HashMap.isEmpty(instance.members);

/** Whether `member` must pass the read check again: a new one, or one past half the ttl. */
const needsCheck = (instance: Instance, member: string, now: number): boolean =>
  Option.match(HashMap.get(instance.members, member), {
    onNone: () => true,
    onSome: ({ checkedAt }) => now - checkedAt >= instance.ttl / 2,
  });

interface Outcome {
  readonly instance: Instance;
  /** The frame the other members get, if the request changed a peer. */
  readonly changed: Option.Option<ReadonlyArray<PresencePeer>>;
  readonly refusal: Option.Option<SyncRejectedError>;
}

/** A refused member: its own peers leave, and it stops being one. */
const refuse = (instance: Instance, member: string, refusal: SyncRejectedError): Outcome => {
  const [kept, gone] = [
    HashMap.filter(instance.peers, (peer) => peer.member !== member),
    HashMap.filter(instance.peers, (peer) => peer.member === member),
  ];
  return {
    instance: { ...instance, peers: kept, members: HashMap.remove(instance.members, member) },
    changed: HashMap.isEmpty(gone)
      ? Option.none()
      : Option.some(
          Array.map(Array.fromIterable(gone), ([peer, entry]) => ({ peer, clock: entry.clock + 1 }))
        ),
    refusal: Option.some(refusal),
  };
};

/** Whether `member` may add one more peer to `instance`. */
const hasRoom = (instance: Instance, member: string): boolean =>
  HashMap.size(instance.peers) < MAX_PEERS &&
  HashMap.size(HashMap.filter(instance.peers, (peer) => peer.member === member)) < MAX_MEMBER_PEERS;

/** A request from a member that passed the read check: `peer` is the id the others know it by. */
interface Admission {
  readonly member: string;
  readonly peer: string;
  readonly clock: number;
  readonly op: PresenceOp;
  readonly checked: boolean;
  readonly now: number;
}

/** An admitted request: the membership renewed, and the peer's op applied unless stale. */
const admit = (before: Instance, { member, peer, clock, op, checked, now }: Admission): Outcome => {
  const instance: Instance = {
    ...before,
    members: HashMap.set(before.members, member, {
      checkedAt: Option.match(HashMap.get(before.members, member), {
        onNone: () => now,
        onSome: ({ checkedAt }) => (checked ? now : checkedAt),
      }),
      seenAt: now,
    }),
  };
  const unchanged: Outcome = { instance, changed: Option.none(), refusal: Option.none() };
  const known = HashMap.get(instance.peers, peer);
  if (Option.exists(known, (entry) => entry.clock >= clock)) return unchanged;
  return Match.valueTags(op, {
    Set: ({ state }): Outcome =>
      Option.isNone(known) && !hasRoom(instance, member)
        ? {
            ...unchanged,
            refusal: Option.some(
              invalid("This presence instance has as many peers as the server keeps")
            ),
          }
        : {
            ...unchanged,
            instance: {
              ...instance,
              peers: HashMap.set(instance.peers, peer, { member, clock, state, seenAt: now }),
            },
            changed: Option.some([{ peer, clock, state }]),
          },
    Leave: (): Outcome => ({
      ...unchanged,
      instance: { ...instance, peers: HashMap.remove(instance.peers, peer) },
      changed: Option.some([{ peer, clock }]),
    }),
    Join: (): Outcome =>
      Option.match(known, {
        onNone: () => unchanged,
        onSome: (entry) => ({
          ...unchanged,
          instance: {
            ...instance,
            peers: HashMap.set(instance.peers, peer, { ...entry, seenAt: now }),
          },
        }),
      }),
  });
};

/** Build the hub over `channels`; frames to a member whose feed is full are dropped. */
export const make = (
  channels: ReadonlyArray<Presence.AnyChannel>
): Effect.Effect<PresenceHub, never, Scope.Scope> =>
  Effect.gen(function* () {
    const instances = yield* Ref.make(HashMap.empty<string, Instance>());
    const feed = yield* PubSub.dropping<Addressed>({ capacity: FRAME_CAPACITY });
    yield* Effect.addFinalizer(() => PubSub.shutdown(feed));

    // The id the other members know a peer by. It is derived from who sends for it, so no one who
    // has seen it can send under it, whether or not the peer is still listed.
    const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest);
    const peerIds = yield* Cache.make({
      capacity: PEER_ID_CACHE_CAPACITY,
      lookup: (key: string) =>
        digest.digestHex(Digest.sha256, new TextEncoder().encode(`legation-presence/v2:${key}`)),
    });

    // Drop what expired in instances nobody asks about any more, at most once per shortest ttl.
    const sweepEvery = Array.reduce(channels, Number.POSITIVE_INFINITY, (least, channel) =>
      Math.min(least, Duration.toMillis(channel.ttl))
    );
    const lastSweep = yield* Ref.make(Number.NEGATIVE_INFINITY);
    const sweep = Effect.fnUntraced(function* (now: number) {
      const due = yield* Ref.modify(lastSweep, (last) =>
        now - last >= sweepEvery ? ([true, now] as const) : ([false, last] as const)
      );
      if (!due) return;
      yield* Ref.update(instances, (map) =>
        HashMap.filter(
          HashMap.map(map, (instance) => swept(instance, now)),
          (instance) => !isEmpty(instance)
        )
      );
    });

    const handle: PresenceHub["handle"] = Effect.fnUntraced(function* (request, session, readable) {
      const found = Array.findFirst(channels, (candidate) => candidate.name === request.channel);
      if (Option.isNone(found)) {
        return yield* invalid(`Unknown presence channel "${request.channel}"`);
      }
      const channel = found.value;
      const op: PresenceOp = Predicate.isTagged(request.op, "Set")
        ? { _tag: "Set", state: yield* stateOf(channel, request.op) }
        : request.op;
      const member = memberKey(session);
      const peer = yield* Cache.get(peerIds, keyOf(member, request.peer));
      const ttl = Duration.toMillis(channel.ttl);
      const key = keyOf(request.channel, request.id);
      const current = (map: HashMap.HashMap<string, Instance>, now: number) =>
        swept(
          Option.getOrElse(HashMap.get(map, key), () => emptyOf(ttl)),
          now
        );
      const asked = yield* Clock.currentTimeMillis;
      yield* sweep(asked);
      const checked = needsCheck(current(yield* Ref.get(instances), asked), member, asked);
      const readableNow = checked ? yield* readable : true;
      const now = yield* Clock.currentTimeMillis;
      // One atomic step from the instance as it is now, so concurrent requests never lose a peer.
      const outcome = yield* Ref.modify(
        instances,
        (
          map: HashMap.HashMap<string, Instance>
        ): readonly [Outcome, HashMap.HashMap<string, Instance>] => {
          const instance = current(map, now);
          const next = readableNow
            ? admit(instance, { member, peer, clock: request.clock, op, checked, now })
            : refuse(
                instance,
                member,
                new SyncRejectedError({
                  reason: "Forbidden",
                  message: `Presence channel "${channel.name}": the row is not readable`,
                })
              );
          return [
            next,
            isEmpty(next.instance)
              ? HashMap.remove(map, key)
              : HashMap.set(map, key, next.instance),
          ];
        }
      );
      yield* Option.match(outcome.changed, {
        onNone: () => Effect.void,
        onSome: (peers) =>
          Effect.forEach(
            HashMap.keys(outcome.instance.members),
            (to) =>
              PubSub.publish(feed, {
                to,
                frame: { channel: request.channel, id: request.id, peers },
              }),
            { concurrency: 1, discard: true }
          ),
      });
      if (Option.isSome(outcome.refusal)) return yield* outcome.refusal.value;

      return { self: peer, peers: entriesOf(outcome.instance.peers, now) };
    });

    return {
      handle,
      frames: (session) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(feed);
            const member = memberKey(yield* session);

            return Stream.fromSubscription(subscription).pipe(
              Stream.filter((addressed) => addressed.to === member),
              Stream.map((addressed) => addressed.frame)
            );
          })
        ),
    };
  });
