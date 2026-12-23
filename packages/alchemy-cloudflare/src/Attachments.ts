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
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Attachment } from "@thomasfosterau/legation";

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

/**
 * The headers a file goes out with. Its media type is its uploader's claim and the route is on
 * the app's origin, so a browser must not sniff another type, and an HTML or SVG file opened by
 * its URL must neither run script nor read the app: it is sandboxed, and anything not known to be
 * inert is a download. `<img>`, `<video>` and `fetch` ignore both headers.
 */
const contentHeaders = (contentType: string) => {
  const essence = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return {
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "content-disposition": HashSet.has(inertTypes, essence) ? "inline" : "attachment",
  };
};

const unavailable = (method: string, id: string) => (cause: unknown) =>
  Effect.as(
    Effect.logWarning(`Attachments: R2 ${method} ${id} failed`, cause),
    text("storage unavailable", 503)
  );

/** `path` without its trailing slashes (a loop, not a regex: a backtracking `/\/+$/` is quadratic). */
const withoutTrailingSlashes = (path: string): string =>
  Option.match(
    Arr.findLastIndex(Str.split(path, ""), (char) => char !== "/"),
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
    const typeNamed = (name: string) => Arr.findFirst(options.types, (type) => type.name === name);

    const put = (request: HttpServerRequest.HttpServerRequest, id: Attachment.Id) =>
      Option.match(typeNamed(Attachment.typeOf(id)), {
        onNone: () => Effect.succeed(text("unknown attachment type", 404)),
        onSome: (type) => {
          const mediaType = Option.getOrElse(
            Option.fromNullishOr(request.headers["content-type"]),
            () => "application/octet-stream"
          );
          if (!Attachment.accepts(type, mediaType)) {
            return Effect.succeed(text("unsupported media type", 415));
          }
          const { maxBytes } = type;
          // The declared length, before the body is read into memory; the body's own is checked below.
          if (maxBytes !== undefined && Number(request.headers["content-length"] ?? 0) > maxBytes) {
            return Effect.succeed(text("too large", 413));
          }
          return Effect.flatMap(Effect.option(request.arrayBuffer), (body) =>
            Option.match(body, {
              onNone: () => Effect.succeed(text("unreadable body", 400)),
              onSome: (buffer) =>
                maxBytes !== undefined && buffer.byteLength > maxBytes
                  ? Effect.succeed(text("too large", 413))
                  : bucket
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
        Effect.flatMap((object) =>
          object === null
            ? Effect.succeed(text("not found", 404))
            : Effect.map(object.bytes(), (bytes) => {
                const contentType = object.httpMetadata?.contentType ?? "application/octet-stream";
                return Option.some(
                  HttpServerResponse.uint8Array(bytes, {
                    contentType,
                    headers: contentHeaders(contentType),
                  })
                );
              })
        ),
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
