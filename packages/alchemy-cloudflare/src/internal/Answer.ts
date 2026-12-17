/**
 * How a room answers a protocol request over HTTP: the handler's response as
 * JSON, or its failure as a non-2xx `RoomProtocol.ErrorBody`, logged first and
 * redacted unless the room exposes its messages.
 */

import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Match from "effect/Match";
import type {
  ProtocolError,
  SyncRejectedError,
  TransportError,
  VersionNotSupportedError,
} from "@thomasfosterau/legation";
import { Transport } from "@thomasfosterau/legation";
import { Defined } from "@thomasfosterau/legation/internal";
import { refusalStatus, versionNotSupportedStatus } from "../RoomProtocol.js";

/** What a protocol request can fail with: an undecodable body, or the handler's own errors. */
export type AnswerError =
  | ProtocolError
  | TransportError
  | SyncRejectedError
  | VersionNotSupportedError;

/** Options for {@link answer}. */
export interface AnswerOptions {
  /** Send a refusal's own message instead of the fixed one for its reason. */
  readonly exposeErrorMessages: boolean;
}

const respond = (body: unknown, status: number) =>
  Effect.succeed(HttpServerResponse.jsonUnsafe(body, { status }));

const logged = (error: TransportError | SyncRejectedError) =>
  Effect.logWarning("legation-alchemy-cloudflare/Room: a protocol request failed", error);

/**
 * A failed request's answer. An undecodable body is the client's own, so its
 * `400` names the problem; a version verdict crosses whole with `409`. A
 * refusal is answered with its reason's status, a relaying handler's
 * `TransportError` with `502`, each logged with its message and cause and
 * sent with a fixed message unless `exposeErrorMessages` is set.
 */
const failure = (options: AnswerOptions) => (error: AnswerError) =>
  Match.valueTags(error, {
    ProtocolError: (refused) => respond({ error: refused.message }, 400),
    VersionNotSupportedError: (verdict) =>
      respond(
        {
          _tag: "VersionNotSupportedError",
          error: verdict.message,
          ...Defined.fields({ schemaVersion: verdict.schemaVersion }),
        },
        versionNotSupportedStatus
      ),
    SyncRejectedError: (refusal) =>
      logged(refusal).pipe(
        Effect.andThen(
          respond(
            {
              _tag: "SyncRejectedError",
              reason: refusal.reason,
              error: options.exposeErrorMessages
                ? refusal.message
                : Transport.publicMessage(refusal),
            },
            refusalStatus[refusal.reason]
          )
        )
      ),
    TransportError: (trouble) =>
      logged(trouble).pipe(
        Effect.andThen(
          respond(
            {
              error: options.exposeErrorMessages
                ? trouble.message
                : Transport.publicMessage(trouble),
            },
            502
          )
        )
      ),
  });

/** Answer one JSON protocol request with the handler operation's response or failure. */
export const answer = <A>(handle: Effect.Effect<A, AnswerError>, options: AnswerOptions) =>
  handle.pipe(
    Effect.map((response) => HttpServerResponse.jsonUnsafe(response)),
    Effect.catch(failure(options))
  );
