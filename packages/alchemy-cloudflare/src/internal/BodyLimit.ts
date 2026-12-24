/**
 * The bound on a sync request's body, checked against its declared length before
 * any of it is read. The room also counts what it reads, since a body can come
 * without a length.
 */

import * as ByteSize from "effect/ByteSize";
import * as Headers from "effect/http/Headers";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";

/** The largest sync request body a room reads unless told otherwise. */
const defaultMaxBodySize: ByteSize.ByteSize = ByteSize.mebibytes(10);

/** A configured limit, or the default 10 MiB. */
export const limitOf = (configured?: ByteSize.Input): ByteSize.ByteSize =>
  configured === undefined ? defaultMaxBodySize : ByteSize.fromInputUnsafe(configured);

/** Whether a request declares a body longer than `limit`. */
export const declaresOver = (
  request: HttpServerRequest.HttpServerRequest,
  limit: ByteSize.ByteSize
): boolean =>
  Option.exists(
    Headers.get(request.headers, "content-length"),
    (length) => Number(length) > ByteSize.toNumberUnsafe(limit)
  );

/** The answer to a body over the limit. */
export const bodyTooLarge: HttpServerResponse.HttpServerResponse = HttpServerResponse.jsonUnsafe(
  { error: "request body too large" },
  { status: 413 }
);
