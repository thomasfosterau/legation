/**
 * Worker
 *
 * The stateless entry of the reference topology: a helper for an Alchemy
 * Worker's `fetch` that resolves the caller's identity to their room and
 * forwards the sync routes there, through the room namespace's stub
 * (`rooms.getByName(roomId).fetch(request)`, WebSocket upgrades included).
 * Everything else about the Worker — the REST/JSON:API baseline, auth, static
 * assets — is the app's; this helper claims only the sync base path and
 * answers `Option.none()` for everything else, so it composes inside any
 * `fetch`:
 *
 * ```ts
 * const rooms = yield* LegationRoom;
 * return {
 *   fetch: Effect.gen(function* () {
 *     const routed = yield* Worker.routeSync({ rooms, roomIdOf });
 *     return Option.isSome(routed) ? routed.value : yield* app;
 *   }),
 * };
 * ```
 *
 * The request reaches the room unchanged, base path included; the room
 * answers a route by the path's last segment (`RoomProtocol.routeOf`).
 *
 * Anonymous callers get a 401 unless {@link RouterConfig.anonymousRoomOf}
 * routes them. Readers of public collections then share rooms named under
 * {@link anonymousRoomPrefix}, which no identified caller is routed to, and
 * {@link shardByClientGroup} spreads them over a fixed number of rooms by
 * their client-group cookie, so one Durable Object is not their ceiling.
 *
 * A shared anonymous pull (ADR-0032, `routes.sharedPull`) goes to one room,
 * {@link sharedRoomName}, whoever asks: its answer is the same for every
 * anonymous reader, so it is cacheable, and {@link RouterConfig.sharedCache}
 * keeps it at the edge.
 */

import type * as Workers from "@alchemy.run/cloudflare/Workers";
import type * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import type { HttpServerError } from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { Hash, RequestOrigin } from "@thomasfosterau/legation/internal";
import { bodyTooLarge, declaresOver, limitOf } from "./internal/BodyLimit.js";
import type * as Room from "./Room.js";
import { routeOf, routes } from "./RoomProtocol.js";

/** Configuration for {@link routeSync}. */
export interface RouterConfig<R = never> {
  /** The room namespace (`yield* LegationRoom` at the Worker's init). */
  readonly rooms: Workers.DurableObject<Room.RoomObject>;
  /**
   * Resolve the caller's room id — the per-user identity, typically from
   * the verified session. `Option.none()` is an anonymous caller: a 401,
   * unless {@link RouterConfig.anonymousRoomOf} routes it to an anonymous room.
   */
  readonly roomIdOf: (
    request: HttpServerRequest.HttpServerRequest
  ) => Effect.Effect<Option.Option<string>, never, R>;
  /** The base path the sync routes hang off. Default `/sync`. */
  readonly basePath?: string | undefined;
  /**
   * Route a caller {@link RouterConfig.roomIdOf} left anonymous: the key of
   * the anonymous room it shares (e.g. {@link shardByClientGroup}), or
   * `Option.none()` for a 401. The room is named `anonymousRoomPrefix + key`,
   * so an anonymous caller never reaches a user's room. Unset, every
   * anonymous caller gets a 401.
   */
  readonly anonymousRoomOf?: (
    request: HttpServerRequest.HttpServerRequest
  ) => Effect.Effect<Option.Option<string>, never, R>;
  /**
   * The web origins whose pages may push, pull, read and open the poke socket
   * beside the Worker's own (`https://app.example.com`). A request whose
   * `Origin` is another is a 403: the browser would send the user's cookies with
   * it. Name the page's origin when it differs from the URL this Worker sees,
   * as over a `BindingTransport` with an absolute `path`. `"any"` is only for
   * rooms that read no cookie. Default: none.
   */
  readonly allowedOrigins?: RequestOrigin.AllowedOrigins;
  /**
   * Let an anonymous caller write: a push {@link RouterConfig.anonymousRoomOf}
   * routes reaches the room, and its mutation handlers run with no identity.
   * Set it only when every handler refuses what a stranger may not do.
   * Default `false`: such a push is a 401.
   */
  readonly anonymousWrites?: boolean;
  /**
   * Answer shared pulls (ADR-0032), which reach the shared room **without
   * {@link RouterConfig.roomIdOf} being asked**: anyone may read every
   * collection whose auth filter is the same for all anonymous readers,
   * `Authorization.allowAll` included. The room needs its own `shared` too.
   * Default: whether {@link RouterConfig.sharedCache} is set; off, the route is a 404.
   */
  readonly sharedPulls?: boolean;
  /**
   * An edge cache for shared pulls, keyed by their URL, origin included: `caches.default` in a
   * Worker. Setting it turns {@link RouterConfig.sharedPulls} on. A cached answer is served without reaching the room; a fresh
   * `200` is stored for its `Cache-Control` `max-age`. Unset, every shared
   * pull reaches the room.
   */
  readonly sharedCache?: SharedPullCache;
  /**
   * Whose answers these are in {@link RouterConfig.sharedCache}, such as `"shop-staging"`. The key
   * already holds the request's origin; set this when two deployments answer on one origin and
   * share the cache, or one would serve the other's rows.
   */
  readonly sharedCacheNamespace?: string;
  /**
   * The largest request body to forward; one that declares more is a 413 and
   * reaches no room. Set it with the room's own `maxBodySize`. Default 10 MiB.
   */
  readonly maxBodySize?: ByteSize.Input;
}

/** The Cache API surface {@link RouterConfig.sharedCache} uses, which `caches.default` has. */
export interface SharedPullCache {
  /** The stored response, or nothing on a miss (`caches.default` resolves `undefined`). */
  readonly match: (request: Request) => Promise<Response | void>;
  readonly put: (request: Request, response: Response) => Promise<void>;
}

/**
 * The prefix of every anonymous room's name. `roomIdOf` must never answer an
 * id that starts with it: the router answers such a request with a 500
 * rather than route an identified caller into a shared anonymous room.
 */
export const anonymousRoomPrefix = "legation:anonymous:";

/** The room every shared pull is routed to. It is an anonymous room, so `roomIdOf` cannot name it. */
export const sharedRoomName = `${anonymousRoomPrefix}shared`;

/** Options for {@link shardByClientGroup}. */
export interface ClientGroupShardOptions {
  /** How many anonymous rooms to spread readers over: a positive integer (rounded down, at least 1). */
  readonly shards: number;
  /** The client-group cookie's name. Default `"legation-client-group"`, as the SvelteKit adapter sets it. */
  readonly cookie?: string;
}

/**
 * Shards anonymous callers over `shards` rooms by a hash of their client-group cookie, for
 * {@link RouterConfig.anonymousRoomOf}.
 *
 * A client group always lands in the same room, so its CVRs stay in one place; a caller with no
 * cookie gets `Option.none()` (a 401). The hash is FNV-1a over the cookie's JSON text (`Hash.fnv1a`),
 * stable across deploys, so changing `shards` moves most groups to another room, where their next
 * pull is a reset. The cookie is not a credential: a caller can pick its shard, never a user's room.
 */
export const shardByClientGroup = (
  options: ClientGroupShardOptions
): ((request: HttpServerRequest.HttpServerRequest) => Effect.Effect<Option.Option<string>>) => {
  const shards = Math.max(1, Math.floor(options.shards));
  const cookie = options.cookie ?? "legation-client-group";
  return (request) =>
    Effect.succeed(
      Option.map(Record.get(request.cookies, cookie), (group) =>
        String(Hash.fnv1a(Hash.canonicalJson(group)) % shards)
      )
    );
};

/** The shared pull cache failed; logged where it is caught, never surfaced. */
class SharedCacheFailed extends Schema.TaggedError<
  SharedCacheFailed,
  { readonly brand: unique symbol }
>()("SharedCacheFailed", {
  cause: Schema.optional(Schema.Defect()),
}) {}

const cacheFailed = (message: string) => (error: SharedCacheFailed) =>
  Effect.logWarning(`routeSync: the shared pull cache ${message}`, error.cause);

/** The search parameter of a cache key that holds {@link RouterConfig.sharedCacheNamespace}. */
const namespaceParam = "legation-cache";

/**
 * A shared pull's cache key: its path and query on the origin it was sent to. The router's
 * request URL has no host, and a path starting `//` would name one if resolved as it is. The
 * namespace is set even when empty, so a caller cannot name another deployment's.
 */
const cacheKey = <R>(
  config: RouterConfig<R>,
  request: HttpServerRequest.HttpServerRequest
): Request => {
  const { pathname, search } = new URL(request.url, "https://worker");
  const key = new URL(new URL(request.originalUrl, "https://worker").origin);
  key.pathname = pathname;
  key.search = search;
  key.searchParams.set(namespaceParam, config.sharedCacheNamespace ?? "");
  return new Request(key.href);
};

/** Answer a shared pull from the cache, or from the shared room and store a fresh `200`. */
const sharedPull = <R>(
  config: RouterConfig<R>,
  request: HttpServerRequest.HttpServerRequest
): Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError> => {
  const room = config.rooms.getByName(sharedRoomName).fetch(request);
  const cache = config.sharedCache;
  if (cache === undefined || request.method !== "GET") return room;
  const key = cacheKey(config, request);
  return Effect.gen(function* () {
    const hit = yield* Effect.tryPromise({
      try: () => cache.match(key),
      catch: (cause) => new SharedCacheFailed({ cause }),
    }).pipe(
      Effect.map((found) => (found instanceof Response ? Option.some(found) : Option.none())),
      Effect.catch((cause) => Effect.as(cacheFailed("lookup failed")(cause), Option.none()))
    );
    if (Option.isSome(hit)) return HttpServerResponse.fromWeb(hit.value);
    const answer = yield* room;
    if (answer.status !== 200) return answer;
    // One web response, cloned for the cache, so a streamed body is read once by each.
    const web = HttpServerResponse.toWeb(answer);
    yield* Effect.tryPromise({
      try: () => cache.put(key, web.clone()),
      catch: (cause) => new SharedCacheFailed({ cause }),
    }).pipe(Effect.catch(cacheFailed("store failed")));

    return HttpServerResponse.fromWeb(web);
  });
};

/**
 * Route one request: `Option.none()` for a path outside the base, a 404 for an
 * unknown route under it, a 401 for an anonymous caller that
 * {@link RouterConfig.anonymousRoomOf} does not route, otherwise the room's own
 * response.
 */
export const routeSync: <R = never>(
  config: RouterConfig<R>
) => Effect.Effect<
  Option.Option<HttpServerResponse.HttpServerResponse>,
  HttpServerError,
  HttpServerRequest.HttpServerRequest | R
> = Effect.fn("legation-alchemy-cloudflare/Worker.routeSync")(function* <R = never>(
  config: RouterConfig<R>
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const base = config.basePath ?? "/sync";
  const pathname = new URL(request.url, "https://worker").pathname;
  if (!pathname.startsWith(`${base}/`)) return Option.none();
  if (routeOf(pathname) === undefined || pathname.lastIndexOf("/") !== base.length) {
    return Option.some(HttpServerResponse.text("not found", { status: 404 }));
  }

  if (declaresOver(request, limitOf(config.maxBodySize))) {
    return Option.some(bodyTooLarge);
  }

  if (routeOf(pathname) === routes.sharedPull) {
    return Option.some(
      (config.sharedPulls ?? config.sharedCache !== undefined)
        ? yield* sharedPull(config, request)
        : HttpServerResponse.text("not found", { status: 404 })
    );
  }

  if (!isOwnOrigin(config, request)) {
    return Option.some(HttpServerResponse.text("origin not allowed", { status: 403 }));
  }

  return Option.some(yield* callerRoom(config, request, routeOf(pathname) === routes.push));
});

/** Whether the page a request comes from, if any, may use the caller's cookies. */
const isOwnOrigin = <R>(
  config: RouterConfig<R>,
  { headers, originalUrl }: HttpServerRequest.HttpServerRequest
): boolean => {
  const { host } = new URL(originalUrl, "https://worker.invalid");
  return RequestOrigin.isAllowed(
    {
      origin: Headers.get(headers, "origin"),
      host: host === "worker.invalid" ? Headers.get(headers, "host") : Option.some(host),
    },
    config.allowedOrigins
  );
};

/**
 * Forward a request to the caller's room: its own, or the anonymous room
 * {@link RouterConfig.anonymousRoomOf} names, else a 401. An anonymous write
 * needs {@link RouterConfig.anonymousWrites}.
 */
const callerRoom = <R>(
  config: RouterConfig<R>,
  request: HttpServerRequest.HttpServerRequest,
  isWrite: boolean
): Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError, R> =>
  Effect.gen(function* () {
    const identified = yield* config.roomIdOf(request);
    if (Option.isSome(identified)) {
      if (identified.value.startsWith(anonymousRoomPrefix)) {
        yield* Effect.logError(
          `routeSync: roomIdOf answered "${identified.value}", which is reserved for anonymous rooms`
        );
        return HttpServerResponse.text("internal error", { status: 500 });
      }
      return yield* config.rooms.getByName(identified.value).fetch(request);
    }
    const anonymous =
      config.anonymousRoomOf === undefined || (isWrite && config.anonymousWrites !== true)
        ? Option.none<string>()
        : yield* config.anonymousRoomOf(request);
    if (Option.isNone(anonymous)) {
      return HttpServerResponse.text("unauthorized", { status: 401 });
    }
    return yield* config.rooms.getByName(`${anonymousRoomPrefix}${anonymous.value}`).fetch(request);
  });
