/**
 * HttpWire
 *
 * How the plain-HTTP carriers (a room's JSON routes, the shared pull's `GET`)
 * answer a failed protocol request: a non-2xx status and an {@link ErrorBody}
 * a client decodes back into the error the server raised.
 */

import * as Effect from "effect/Effect";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import * as Defined from "./Defined.js";
import {
  type ProtocolError,
  SyncRejectedError,
  SyncRejectedReason,
  TransportError,
  VersionNotSupportedError,
} from "./Errors.js";
import * as Transport from "./Transport.js";

/**
 * The HTTP status a refusal is answered with, by its `reason`: a credential
 * the resolver refused is `401`, a denial `403`, an invalid request `400`, an
 * unavailable backend `503`, a misconfigured server `500`.
 */
export const refusalStatus = {
  Unauthorized: 401,
  Forbidden: 403,
  Invalid: 400,
  Unavailable: 503,
  Internal: 500,
} as const satisfies Record<SyncRejectedReason, number>;

/** The status a `VersionNotSupportedError` is answered with. */
export const versionNotSupportedStatus = 409;

const RefusalBody = Schema.TaggedStruct("SyncRejectedError", {
  reason: SyncRejectedReason,
  error: Schema.String,
});
const VersionBody = Schema.TaggedStruct("VersionNotSupportedError", {
  schemaVersion: Schema.optionalKey(Schema.String),
  error: Schema.String,
});
const MessageBody = Schema.Struct({ error: Schema.optionalKey(Schema.String) });

/**
 * The body of a non-2xx answer. `error` is a message for any reader. A refusal
 * adds `_tag: "SyncRejectedError"` and its `reason`, a version verdict
 * `_tag: "VersionNotSupportedError"` and the `schemaVersion` it refused, so a
 * client decodes either as itself; anything else is carrier trouble.
 */
export const ErrorBody = Schema.Union([RefusalBody, VersionBody, MessageBody]);

/** The type {@link ErrorBody} decodes to. */
export type ErrorBody = typeof ErrorBody.Type;

const isRefusalBody = Schema.is(RefusalBody);
const isVersionBody = Schema.is(VersionBody);

/**
 * The error a client reads from a non-2xx `body`: a refusal or a version
 * verdict as itself, anything else a `TransportError` with the body's
 * `error`, or `fallback` when it has none.
 */
export const errorOfBody = (
  body: ErrorBody,
  fallback: string
): SyncRejectedError | VersionNotSupportedError | TransportError => {
  if (isRefusalBody(body)) {
    return new SyncRejectedError({ reason: body.reason, message: body.error });
  }
  if (isVersionBody(body)) {
    return new VersionNotSupportedError({
      message: body.error,
      ...Defined.fields({ schemaVersion: body.schemaVersion }),
    });
  }
  return new TransportError({ message: body.error ?? fallback });
};

const decodeErrorBody = HttpClientResponse.schemaBodyJson(ErrorBody);

/**
 * Fail with the error a non-2xx `response` carries ({@link errorOfBody}); a
 * body that is not an {@link ErrorBody} fails as a `TransportError` with
 * `fallback`.
 */
export const failWithResponse = (
  response: HttpClientResponse.HttpClientResponse,
  fallback: string
): Effect.Effect<never, SyncRejectedError | VersionNotSupportedError | TransportError> =>
  decodeErrorBody(response).pipe(
    Effect.orElseSucceed((): ErrorBody => ({})),
    Effect.flatMap((body) => Effect.fail(errorOfBody(body, fallback)))
  );

/** What a protocol request answered over HTTP can fail with: an undecodable request, or the handler's errors. */
export type AnswerError = ProtocolError | Transport.CallError;

/** Options for {@link failure}. */
export interface FailureOptions {
  /** Send a refusal's own message instead of the fixed one for its reason. */
  readonly exposeErrorMessages: boolean;
  /** Names the carrier in the warning a refusal or carrier failure is logged with. */
  readonly label: string;
}

const respond = (body: unknown, status: number) =>
  Effect.succeed(HttpServerResponse.jsonUnsafe(body, { status }));

/**
 * A failed request's answer. An undecodable request is the client's own, so
 * its `400` names the problem; a version verdict crosses whole with `409`. A
 * refusal is answered with its reason's status, a relaying handler's
 * `TransportError` with `502`, each logged with its message and cause and sent
 * with a fixed message unless `exposeErrorMessages` is set.
 */
export const failure = (
  options: FailureOptions
): ((error: AnswerError) => Effect.Effect<HttpServerResponse.HttpServerResponse>) => {
  const logged = (failed: TransportError | SyncRejectedError) =>
    Effect.logWarning(`${options.label}: a protocol request failed`, failed);
  return (error) =>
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
};
