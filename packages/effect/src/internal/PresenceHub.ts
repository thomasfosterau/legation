/**
 * The in-process presence hub (ADR-0043): each instance's live peers and member groups, in memory
 * only, and a frame feed per client group. The reference semantics a fan-out shard must match.
 */

import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { SyncRejectedError } from "../Errors.js";
import type * as Presence from "../Presence.js";
import type {
  ClientGroupId,
  PresenceFrame,
  PresencePeer,
  PresenceRequest,
  PresenceResponse,
} from "../Protocol.js";

interface Peer {
  readonly clientGroupId: ClientGroupId;
  readonly clock: number;
  readonly state: unknown;
  readonly seenAt: number;
}

interface Member {
  /** When the group's read of the row was last checked. */
  readonly checkedAt: number;
  readonly seenAt: number;
}

interface Instance {
  readonly peers: HashMap.HashMap<string, Peer>;
  readonly members: HashMap.HashMap<ClientGroupId, Member>;
}

interface Addressed {
  readonly to: ClientGroupId;
  readonly frame: PresenceFrame;
}

const invalid = (message: string): SyncRejectedError =>
  new SyncRejectedError({ reason: "Invalid", message });

const empty: Instance = { peers: HashMap.empty(), members: HashMap.empty() };

const FRAME_CAPACITY = 1024;

/** The hub's two operations, which `SyncServer` puts behind its handler. */
export interface PresenceHub {
  readonly handle: (
    request: PresenceRequest,
    /** Whether the requesting session may read the instance's row. */
    readable: Effect.Effect<boolean, SyncRejectedError>
  ) => Effect.Effect<PresenceResponse, SyncRejectedError>;
  readonly frames: (clientGroupId: ClientGroupId) => Stream.Stream<PresenceFrame>;
}

const Key = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));
const keyOf = (channel: string, id: string): string => Schema.encodeSync(Key)([channel, id]);

const entriesOf = (peers: HashMap.HashMap<string, Peer>, now: number): Array<PresencePeer> =>
  Arr.map(Arr.fromIterable(peers), ([peer, entry]) => ({
    peer,
    clock: entry.clock,
    state: entry.state,
    age: now - entry.seenAt,
  }));

const swept = (instance: Instance, now: number, ttl: number): Instance => ({
  peers: HashMap.filter(instance.peers, (peer) => now - peer.seenAt < ttl),
  members: HashMap.filter(instance.members, (member) => now - member.seenAt < ttl),
});

/** Whether `group` must pass the read check again: a new member, or one past half the ttl. */
const needsCheck = (instance: Instance, group: ClientGroupId, now: number, ttl: number): boolean =>
  Option.match(HashMap.get(instance.members, group), {
    onNone: () => true,
    onSome: (member) => now - member.checkedAt >= ttl / 2,
  });

interface Outcome {
  readonly instance: Instance;
  /** The frame the other members get, if the request changed a peer. */
  readonly changed: Option.Option<ReadonlyArray<PresencePeer>>;
  readonly admitted: boolean;
}

/** A refused group: its peers leave, and it stops being a member. */
const refuse = (instance: Instance, group: ClientGroupId): Outcome => {
  const gone = HashMap.filter(instance.peers, (peer) => peer.clientGroupId === group);
  return {
    instance: {
      peers: HashMap.filter(instance.peers, (peer) => peer.clientGroupId !== group),
      members: HashMap.remove(instance.members, group),
    },
    changed: HashMap.isEmpty(gone)
      ? Option.none()
      : Option.some(
          Arr.map(Arr.fromIterable(gone), ([peer, entry]) => ({ peer, clock: entry.clock + 1 }))
        ),
    admitted: false,
  };
};

/** An admitted request: the group's membership renewed, and the peer's op applied unless stale. */
const admit = (
  instance: Instance,
  request: PresenceRequest,
  checked: boolean,
  now: number
): Outcome => {
  const group = request.clientGroupId;
  const members = HashMap.set(instance.members, group, {
    checkedAt: checked
      ? now
      : Option.match(HashMap.get(instance.members, group), {
          onNone: () => now,
          onSome: (member) => member.checkedAt,
        }),
    seenAt: now,
  });
  const known = HashMap.get(instance.peers, request.peer);
  // A peer belongs to the group that set it; the other members know its id but cannot move it.
  if (
    Option.exists(known, (entry) => entry.clock >= request.clock || entry.clientGroupId !== group)
  ) {
    return { instance: { peers: instance.peers, members }, changed: Option.none(), admitted: true };
  }
  const { peer, clock } = request;
  return Match.valueTags(request.op, {
    Set: ({ state }): Outcome => ({
      instance: {
        peers: HashMap.set(instance.peers, peer, {
          clientGroupId: group,
          clock,
          state,
          seenAt: now,
        }),
        members,
      },
      changed: Option.some([{ peer, clock, state }]),
      admitted: true,
    }),
    Leave: (): Outcome => ({
      instance: { peers: HashMap.remove(instance.peers, peer), members },
      changed: Option.some([{ peer, clock }]),
      admitted: true,
    }),
    Join: (): Outcome => ({
      instance: {
        peers: Option.match(known, {
          onNone: () => instance.peers,
          onSome: (entry) => HashMap.set(instance.peers, peer, { ...entry, seenAt: now }),
        }),
        members,
      },
      changed: Option.none(),
      admitted: true,
    }),
  });
};

/** Build the hub over `channels`; frames to a group whose feed is full are dropped. */
export const make = (
  channels: ReadonlyArray<Presence.AnyChannel>
): Effect.Effect<PresenceHub, never, Scope.Scope> =>
  Effect.gen(function* () {
    const instances = yield* Ref.make(HashMap.empty<string, Instance>());
    const feed = yield* PubSub.dropping<Addressed>({ capacity: FRAME_CAPACITY });
    yield* Effect.addFinalizer(() => PubSub.shutdown(feed));

    const handle: PresenceHub["handle"] = Effect.fnUntraced(function* (request, readable) {
      const found = Arr.findFirst(channels, (candidate) => candidate.name === request.channel);
      if (Option.isNone(found)) {
        return yield* invalid(`Unknown presence channel "${request.channel}"`);
      }
      const channel = found.value;
      if (
        Match.valueTags(request.op, {
          Set: ({ state }) => Option.isNone(Schema.decodeUnknownOption(channel.state)(state)),
          Join: () => false,
          Leave: () => false,
        })
      ) {
        return yield* invalid(`Invalid state for presence channel "${channel.name}"`);
      }
      const ttl = Duration.toMillis(channel.ttl);
      const key = keyOf(request.channel, request.id);
      const current = (map: HashMap.HashMap<string, Instance>, now: number) =>
        swept(
          Option.getOrElse(HashMap.get(map, key), () => empty),
          now,
          ttl
        );
      const checked = needsCheck(
        current(yield* Ref.get(instances), yield* Clock.currentTimeMillis),
        request.clientGroupId,
        yield* Clock.currentTimeMillis,
        ttl
      );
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
            ? admit(instance, request, checked, now)
            : refuse(instance, request.clientGroupId);
          return [next, HashMap.set(map, key, next.instance)];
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
      if (!outcome.admitted) {
        return yield* new SyncRejectedError({
          reason: "Forbidden",
          message: `Presence channel "${channel.name}": the row is not readable`,
        });
      }
      return { peers: entriesOf(outcome.instance.peers, now) };
    });

    return {
      handle,
      frames: (clientGroupId) =>
        Stream.fromPubSub(feed).pipe(
          Stream.filter((addressed) => addressed.to === clientGroupId),
          Stream.map((addressed) => addressed.frame)
        ),
    };
  });
