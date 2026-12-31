/**
 * RoomProtocol
 *
 * The room's wire format, chosen so that eviction loses nothing: requests
 * (push/pull/read) travel as stateless HTTP POST JSON — a fresh instance
 * answers them as well as the one it replaced — while the WebSocket carries
 * exactly one thing: **poke** frames. A socket opened for one client group
 * (`?clientGroupId=`) may get a poke carrying a streamed patch, the pull the
 * room ran for that group; any other gets contentless ones. A streamed patch
 * is an optimization a pull recovers, so eviction still loses nothing.
 *
 * A failed request is answered with a non-2xx status and an {@link ErrorBody}.
 *
 * Shard ↔ room traffic is not on this wire: it is typed RPC on the Durable
 * Object stubs (`FanoutShard.ShardObject`, `Room.RoomObject`).
 */

import type * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ProtocolError } from "@thomasfosterau/legation";
import { HttpWire, Protocol } from "@thomasfosterau/legation/internal";

type Decoder<A> = (input: unknown) => Effect.Effect<A, ProtocolError>;

/**
 * The room's HTTP routes. A room answers a route by the request path's last
 * segment, so a request forwarded with its base path intact (`/sync/push`)
 * reaches the same route as `/push`.
 */
export const routes = {
  push: "/push",
  pull: "/pull",
  read: "/read",
  /** WebSocket upgrade: the poke channel. */
  socket: "/socket",
  /**
   * The cacheable `GET` of a shared anonymous pull (ADR-0032,
   * `SharedPullHttp`). `Worker.routeSync` sends it to the one shared room,
   * whoever asks.
   */
  sharedPull: "/shared-pull",
} as const;

/** One of the room's {@link routes}. */
export type Route = (typeof routes)[keyof typeof routes];

const isRoute = Schema.is(
  Schema.Literals([routes.push, routes.pull, routes.read, routes.socket, routes.sharedPull])
);

/**
 * The route a request path addresses: its last segment, when that names one of
 * the {@link routes}.
 */
export const routeOf = (pathname: string): Route | undefined => {
  const route = pathname.slice(pathname.lastIndexOf("/"));
  return isRoute(route) ? route : undefined;
};

/**
 * The query parameter a poke socket names its client group with. A socket
 * that names one gets that group's pokes, streamed patches included; one that
 * names none gets a contentless poke on every write the room fans out.
 */
export const clientGroupParam = "clientGroupId";

/**
 * The frame a room socket sends: a poke, carrying the pull the room ran for
 * the socket's client group when it streams patches. Additive (ADR-0018): a
 * client that reads every frame as a contentless poke still pulls.
 */
export const PokeFrame = Schema.Struct({
  type: Schema.Literal("poke"),
  streamed: Schema.optional(Protocol.StreamedPatch),
});

/** The type {@link PokeFrame} decodes to. */
export type PokeFrame = typeof PokeFrame.Type;

/** The contentless poke frame, as a value to serialize. */
export const pokeFrame: PokeFrame = { type: "poke" };

/** The frame that carries `poke`: its streamed patch, if it has one. */
export const pokeFrameOf = (poke: Protocol.Poke): PokeFrame =>
  poke.streamed === undefined ? pokeFrame : { type: "poke", streamed: poke.streamed };

const PokeFrameJson = Schema.fromJsonString(PokeFrame);
const encodeFrame = Schema.encodeSync(PokeFrameJson);
const decodeFrame = Schema.decodeOption(PokeFrameJson);

/** Encode a poke frame as the socket's JSON text. */
export const encodePokeFrame = (frame: PokeFrame): string => encodeFrame(frame);

/**
 * The poke a socket frame carries. A frame that is not a {@link PokeFrame}
 * (a newer room's, say) is still a poke: a contentless one.
 */
export const pokeOfFrame = (text: string): Protocol.Poke =>
  Option.match(decodeFrame(text), {
    onNone: () => ({}),
    onSome: (frame) => (frame.streamed === undefined ? {} : { streamed: frame.streamed }),
  });

/** The prefix of a hibernation tag naming a socket's client group. */
const groupTagPrefix = "group:";

/** Cloudflare's longest hibernation tag. */
const maxTagLength = 256;

/**
 * The hibernation tag for a socket serving `clientGroupId`: none when the id
 * is too long for a tag, and the socket is then served as an untagged one.
 */
export const groupTag = (clientGroupId: string): Option.Option<string> =>
  Option.liftPredicate(
    `${groupTagPrefix}${clientGroupId}`,
    (tag) => clientGroupId !== "" && tag.length <= maxTagLength
  );

/** The client group a socket's hibernation tags name, if any. */
export const groupOfTags = (tags: ReadonlyArray<string>): Option.Option<Protocol.ClientGroupId> =>
  Array.findFirst(tags, (tag) => tag.startsWith(groupTagPrefix)).pipe(
    Option.map((tag) => Protocol.ClientGroupId.make(tag.slice(groupTagPrefix.length)))
  );

/** The prefix of a hibernation tag naming who opened a socket. */
const viewerTagPrefix = "viewer:";

/**
 * The hibernation tag for a socket opened by `viewer`, a key from
 * `ServerHandler.pokeViewer`: what the room streams patches by after an
 * eviction, when the socket's credentials are gone.
 */
export const viewerTag = (viewer: string): string => `${viewerTagPrefix}${viewer}`;

/** The viewer a socket's hibernation tags name; none, and it gets no streamed patch. */
export const viewerOfTags = (tags: ReadonlyArray<string>): Option.Option<string> =>
  Array.findFirst(tags, (tag) => tag.startsWith(viewerTagPrefix)).pipe(
    Option.map((tag) => tag.slice(viewerTagPrefix.length))
  );

/**
 * The liveness frame a client writes on the poke socket. The room registers it
 * as its WebSocket auto-response, so the runtime answers {@link pongFrame}
 * without running the room's code.
 */
export const pingFrame = "ping";

/** The room runtime's answer to {@link pingFrame}: liveness, not a poke. */
export const pongFrame = "pong";

/** Re-exported request decoders — the room's HTTP bodies are the protocol's. */
export const decodePushRequest: Decoder<Protocol.PushRequest> = Protocol.decodePushRequest;
/** The protocol's pull-request decoder. */
export const decodePullRequest: Decoder<Protocol.PullRequest> = Protocol.decodePullRequest;
/** The protocol's read-request decoder. */
export const decodeReadRequest: Decoder<Protocol.ReadRequest> = Protocol.decodeReadRequest;

/**
 * A room's non-2xx answers: the status of a refusal by its `reason`, of a
 * version verdict, and the body a client decodes back into the error
 * (`HttpWire` in the core, which the shared pull's `GET` answers with too).
 */
export const refusalStatus = HttpWire.refusalStatus;
/** {@inheritDoc HttpWire.versionNotSupportedStatus} */
export const versionNotSupportedStatus = HttpWire.versionNotSupportedStatus;
/** {@inheritDoc HttpWire.ErrorBody} */
export const ErrorBody = HttpWire.ErrorBody;
/** The type {@link ErrorBody} decodes to. */
export type ErrorBody = HttpWire.ErrorBody;
/** {@inheritDoc HttpWire.errorOfBody} */
export const errorOfBody = HttpWire.errorOfBody;

/** The prefix of a hibernation tag recording when a socket was opened. */
const openedTagPrefix = "opened:";

/** The hibernation tag of a socket opened at `at` (epoch milliseconds). */
export const openedTag = (at: number): string => `${openedTagPrefix}${at}`;

/** When a socket's tags say it was opened: `None` for one that does not say. */
export const openedOfTags = (tags: ReadonlyArray<string>): Option.Option<number> =>
  Array.findFirst(tags, (tag) => tag.startsWith(openedTagPrefix)).pipe(
    Option.map((tag) => Number(tag.slice(openedTagPrefix.length))),
    Option.filter(Number.isFinite)
  );
