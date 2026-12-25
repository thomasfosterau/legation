/**
 * How much one request may send. The server reads a body, or a WebSocket
 * message, into memory before anything looks at it, so each carrier is given a
 * bound. The engine's own limits (`Server.make`'s `limits`) count what is inside.
 */
import * as ByteSize from "effect/ByteSize";
import * as Layer from "effect/Layer";
import { HttpIncomingMessage } from "effect/http";
import { RpcSerialization } from "effect/rpc";

/** Room for a full push of the largest writes `rules.ts` accepts. */
const maxRequest = ByteSize.mebibytes(4);
const maxRequestBytes = Number(maxRequest);

/** Bounds the HTTP bodies of the app it is provided to. */
export const bodyLimit = Layer.succeed(HttpIncomingMessage.MaxBodySize)(maxRequest);

/** The sync carriers' framing. The bound is on one message, however many frames it is split across. */
export const serialization = RpcSerialization.layerNdjsonWith({ maxBufferSize: maxRequestBytes });

/** `NodeHttpServer`'s options: a WebSocket frame over the bound closes its socket. */
export const websocket = { maxPayload: maxRequestBytes };
