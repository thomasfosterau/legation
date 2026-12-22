/**
 * How a room answers a protocol request over HTTP: the handler's response as
 * JSON, or its failure as a non-2xx `RoomProtocol.ErrorBody`, logged first and
 * redacted unless the room exposes its messages.
 */

import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { HttpWire } from "@thomasfosterau/legation/internal";

/** What a protocol request can fail with: an undecodable body, or the handler's own errors. */
export type AnswerError = HttpWire.AnswerError;

/** Options for {@link answer}. */
export interface AnswerOptions {
  /** Send a refusal's own message instead of the fixed one for its reason. */
  readonly exposeErrorMessages: boolean;
}

/** Answer one JSON protocol request with the handler operation's response or failure. */
export const answer = <A>(handle: Effect.Effect<A, AnswerError>, options: AnswerOptions) =>
  handle.pipe(
    Effect.map((response) => HttpServerResponse.jsonUnsafe(response)),
    Effect.catch(
      HttpWire.failure({
        exposeErrorMessages: options.exposeErrorMessages,
        label: "legation-alchemy-cloudflare/Room",
      })
    )
  );
