/**
 * RequestOrigin
 *
 * Which web origins may call a sync server that reads cookies (ADR-0049). A
 * browser attaches a user's cookies to a request another site makes, and lets
 * that site open a WebSocket, so a server checks the `Origin` header, which a
 * page cannot forge.
 */
import * as Option from "effect/Option";
import * as Result from "effect/Result";

/**
 * The origins allowed beside the server's own, each as a browser sends it
 * (`https://app.example.com`), or `"any"` for a server that reads no cookie.
 */
export type AllowedOrigins = ReadonlyArray<string> | "any";

/** What {@link isAllowed} decides from. */
export interface OriginRequest {
  /** The request's `Origin` header. */
  readonly origin: Option.Option<string>;
  /** The host the request was made to, port included: its `Host` header, or its URL's. */
  readonly host: Option.Option<string>;
}

const hostOf = (origin: string): Option.Option<string> =>
  Result.getSuccess(Result.try(() => new URL(origin).host));

/**
 * Whether a request may be served: it comes from the host it was made to, from
 * an allowed origin, or from no web page at all. A browser names an `Origin` on
 * every `POST` and WebSocket upgrade, so a request without one is another kind
 * of client, which no site can make send a user's cookies. `null`, the origin
 * of a sandboxed frame, is nobody's own.
 */
export const isAllowed = ({ origin, host }: OriginRequest, allowed: AllowedOrigins = []): boolean =>
  allowed === "any" ||
  Option.match(origin, {
    onNone: () => true,
    onSome: (from) =>
      allowed.includes(from) ||
      Option.exists(
        Option.zipWith(hostOf(from), host, (left, right) => left === right.toLowerCase()),
        Boolean
      ),
  });
