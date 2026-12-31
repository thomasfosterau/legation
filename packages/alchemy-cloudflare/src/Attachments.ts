/**
 * Attachments
 *
 * The server half of `Attachment.httpRemote`: a Worker route that stores attachment bytes in an R2
 * bucket, through Alchemy's bucket client. It answers `PUT`, `GET` and `DELETE` on
 * `{basePath}/{id}` and `Option.none()` for every other path, so it composes inside a Worker's
 * `fetch` beside `Worker.routeSync`.
 */
import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as String from "effect/String";
import { Attachment } from "@thomasfosterau/legation";
import { declaresOver, limitOf } from "./internal/BodyLimit.js";

/** What the caller asks to do with an attachment, for {@link Options.authorize}. */
export interface Access {
  readonly method: "PUT" | "GET" | "DELETE";
  readonly id: Attachment.Id;
}

/** Options for {@link make}. */
export interface Options<R = never> {
  /**
   * The attachment types the route stores. A `PUT` of an id whose type is not here is a 404, and
   * one over the type's `maxBytes` or outside its `mediaTypes` a 413 or a 415.
   */
  readonly types: ReadonlyArray<Attachment.AttachmentType>;
  /**
   * The largest file of a type that declares no `maxBytes`, since an upload is read into memory.
   * Default 10 MiB.
   */
  readonly maxBodySize?: ByteSize.Input;
  /**
   * Whether the caller may do this: `false` answers a 403. Required, since the ids are not secrets:
   * an attachment id names a type and a random UUID, and a row that references it is readable by
   * everyone its collection is readable by.
   */
  readonly authorize: (
    request: HttpServerRequest.HttpServerRequest,
    access: Access
  ) => Effect.Effect<boolean, never, R>;
  /** The path the attachments hang off. Default `/attachments`. */
  readonly basePath?: string;
  /** A prefix for every R2 key, so attachments can share a bucket. Default `attachments/`. */
  readonly keyPrefix?: string;
}

/** The route {@link make} builds. */
export interface Route<R = never> {
  /**
   * Answer one request: `Option.none()` for a path outside the base path, otherwise the response.
   * An R2 failure is a 503, which `Attachment.httpRemote` treats as transient.
   */
  readonly route: Effect.Effect<
    Option.Option<HttpServerResponse.HttpServerResponse>,
    never,
    HttpServerRequest.HttpServerRequest | R
  >;
}

const text = (body: string, status: number) =>
  Option.some(HttpServerResponse.text(body, { status }));

/** A path segment decoded, or nothing for a malformed escape. */
const decode = Option.liftThrowable(decodeURIComponent);

/** The attachment id a path segment names: one segment, decoded, of the id's form. */
const idIn = (segment: string): Option.Option<Attachment.Id> =>
  segment.includes("/") ? Option.none() : Option.filter(decode(segment), Attachment.isId);

const isMethod = (method: string): method is Access["method"] =>
  method === "PUT" || method === "GET" || method === "DELETE";

const notAllowed = Option.some(
  HttpServerResponse.text("method not allowed", {
    status: 405,
    headers: { allow: "GET, PUT, DELETE" },
  })
);

/** Media types a browser shows as a page of their own without running script in them. */
const inertTypes = HashSet.make(
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain"
);

/** The type of a file whose own is missing or malformed. */
const unknownType = "application/octet-stream";

const token = "[!#$%&'*+.^_`|~0-9a-zA-Z-]+";

/** One `type/subtype` with its parameters. No comma may appear, quoted or not. */
const mediaTypePattern = new RegExp(
  `^(${token}/${token})(?:[ \\t]*;[ \\t]*${token}=(?:${token}|"[^",\\\\]*"))*$`,
  "u"
);

/**
 * A media type's `type/subtype`, lowercased, or nothing for a value that is not exactly one media
 * type: a browser reads `image/png;, text/html` as a list and takes its last entry.
 */
const essenceOf = (mediaType: string): Option.Option<string> =>
  Option.map(Option.fromNullishOr(mediaTypePattern.exec(mediaType)?.[1]), String.toLowerCase);

/**
 * The headers a file goes out with. Its media type is its uploader's claim and the route is on
 * the app's origin, so a browser must not sniff another type, and an HTML or SVG file opened by
 * its URL must neither run script nor read the app: it is sandboxed, and anything not known to be
 * inert is a download. `<img>`, `<video>` and `fetch` ignore both headers.
 */
const contentHeaders = (essence: Option.Option<string>) => ({
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "content-disposition": Option.exists(essence, (type) => HashSet.has(inertTypes, type))
    ? "inline"
    : "attachment",
});

const unavailable = (method: string, id: string) => (cause: unknown) =>
  Effect.as(
    Effect.logWarning(`Attachments: R2 ${method} ${id} failed`, cause),
    text("storage unavailable", 503)
  );

/** `path` without its trailing slashes (a loop, not a regex: a backtracking `/\/+$/` is quadratic). */
const withoutTrailingSlashes = (path: string): string =>
  Option.match(
    Array.findLastIndex(String.split(path, ""), (char) => char !== "/"),
    { onNone: () => "", onSome: (last) => path.slice(0, last + 1) }
  );

/**
 * Build the attachment route over an R2 bucket client (`yield* Cloudflare.R2.ReadWriteBucket` at
 * the Worker's init). The runtime context is captured here, so {@link Route.route} needs only the
 * request and what `authorize` needs.
 */
export const make = <R = never>(
  bucket: ReadWriteBucketClient,
  options: Options<R>
): Effect.Effect<Route<R>, never, RuntimeContext> =>
  Effect.map(Effect.service(RuntimeContext), (runtime) => {
    const base = withoutTrailingSlashes(options.basePath ?? "/attachments");
    const prefix = options.keyPrefix ?? "attachments/";
    const defaultLimit = limitOf(options.maxBodySize);
    const typeNamed = (name: string) =>
      Array.findFirst(options.types, (type) => type.name === name);

    const put = (request: HttpServerRequest.HttpServerRequest, id: Attachment.Id) =>
      Option.match(typeNamed(Attachment.typeOf(id)), {
        onNone: () => Effect.succeed(text("unknown attachment type", 404)),
        onSome: (type) => {
          const mediaType = Option.getOrElse(
            Option.filter(Option.fromNullishOr(request.headers["content-type"]), String.isNonEmpty),
            () => unknownType
          );
          if (
            !Option.exists(essenceOf(mediaType), (essence) => Attachment.accepts(type, essence))
          ) {
            return Effect.succeed(text("unsupported media type", 415));
          }
          const limit = type.maxBytes === undefined ? defaultLimit : ByteSize.bytes(type.maxBytes);
          if (declaresOver(request, limit)) return Effect.succeed(text("too large", 413));
          return request.arrayBuffer.pipe(
            // A body can come without a length, so what is read is counted too.
            Effect.provideService(HttpServerRequest.MaxBodySize, limit),
            Effect.matchEffect({
              onFailure: ({ reason }) =>
                Effect.succeed(
                  Predicate.isTagged(reason, "RequestParseError") &&
                    reason.reason === "BodyTooLarge"
                    ? text("too large", 413)
                    : text("unreadable body", 400)
                ),
              onSuccess: (buffer) =>
                bucket
                  .put(`${prefix}${id}`, new Uint8Array(buffer), {
                    httpMetadata: { contentType: mediaType },
                  })
                  .pipe(
                    Effect.as(Option.some(HttpServerResponse.empty({ status: 204 }))),
                    Effect.provideService(RuntimeContext, runtime),
                    Effect.catchCause(unavailable("put", id))
                  ),
            })
          );
        },
      });

    const get = (id: Attachment.Id) =>
      bucket.get(`${prefix}${id}`).pipe(
        Effect.map((object) => {
          if (object === null) return text("not found", 404);
          const stored = object.httpMetadata?.contentType ?? unknownType;
          const essence = essenceOf(stored);
          return Option.some(
            // Streamed: a few large files held whole at once would exhaust the isolate.
            HttpServerResponse.stream(object.body, {
              contentType: Option.isSome(essence) ? stored : unknownType,
              contentLength: object.size,
              headers: contentHeaders(essence),
            })
          );
        }),
        Effect.provideService(RuntimeContext, runtime),
        Effect.catchCause(unavailable("get", id))
      );

    const remove = (id: Attachment.Id) =>
      bucket
        .delete(`${prefix}${id}`)
        .pipe(
          Effect.as(Option.some(HttpServerResponse.empty({ status: 204 }))),
          Effect.provideService(RuntimeContext, runtime),
          Effect.catchCause(unavailable("delete", id))
        );

    const run = (request: HttpServerRequest.HttpServerRequest, access: Access) =>
      access.method === "PUT"
        ? put(request, access.id)
        : access.method === "GET"
          ? get(access.id)
          : remove(access.id);

    const handle = Effect.fn("legation-alchemy-cloudflare/Attachments.route")(function* (
      request: HttpServerRequest.HttpServerRequest
    ) {
      const pathname = new URL(request.url, "https://worker").pathname;
      if (!pathname.startsWith(`${base}/`)) return Option.none();
      const id = idIn(pathname.slice(base.length + 1));
      if (Option.isNone(id)) return text("not found", 404);
      const method = request.method;
      if (!isMethod(method)) return notAllowed;
      const access: Access = { method, id: id.value };
      if (!(yield* options.authorize(request, access))) return text("forbidden", 403);
      return yield* run(request, access);
    });

    return { route: Effect.flatMap(Effect.service(HttpServerRequest.HttpServerRequest), handle) };
  });
