/**
 * SharedPullHttp
 *
 * The edge-cacheable carrier of shared anonymous pulls (ADR-0032 decision 3):
 * a `GET` whose URL names the subscription and the shared cookie, answered
 * with `Cache-Control: public`, so a CDN or a Workers cache answers every
 * reader at that cookie after the first. {@link serve} answers it on the
 * server, and {@link sharedPull} sends it from the client.
 */

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Authorization from "./Authorization.js";
import * as Defined from "./Defined.js";
import { ProtocolError, TransportError } from "./Errors.js";
import * as Hash from "./Hash.js";
import * as HttpWire from "./HttpWire.js";
import { SharedPullRequest, SharedPullResponse } from "./Protocol.js";
import { Subset } from "./Subset.js";
import { type CallError, ServerHandler } from "./Transport.js";

/**
 * The query parameters a shared pull's URL carries: the subscription
 * (base64url of its canonical JSON, so equal subscriptions share one URL), the
 * cookie when the client holds one, and the schema version when it sends one.
 */
export const params = { subscription: "s", cookie: "c", schemaVersion: "v" } as const;

const encodeSubset = Schema.encodeUnknownSync(Subset);
const SubsetJson = Schema.fromJsonString(Subset);
const decodeSubsetJson = Schema.decodeUnknownEffect(SubsetJson);

/**
 * The URL of a shared pull: `base` (the route, e.g.
 * `https://sync.example.com/sync-shared`) with the request in its query. The
 * same request always gives the same URL, which is what lets a cache answer
 * it.
 */
export const url = (base: string, request: SharedPullRequest): string => {
  const query = new URLSearchParams();
  query.set(
    params.subscription,
    Base64Url.encode(
      Hash.canonicalJson(
        encodeSubset({
          collection: request.subscription.collection,
          where: request.subscription.where,
          orderBy: request.subscription.orderBy,
          // An absent field and an undefined one make one URL.
          ...Defined.fields({
            limit: request.subscription.limit,
            cursor: request.subscription.cursor,
            after: request.subscription.after,
          }),
        })
      )
    )
  );
  if (request.cookie !== undefined) query.set(params.cookie, request.cookie);
  if (request.schemaVersion !== undefined) query.set(params.schemaVersion, request.schemaVersion);
  return `${base}?${query.toString()}`;
};

const invalid = (message: string, cause?: unknown) =>
  new ProtocolError({ message, ...Defined.fields({ cause }) });

/** Read a shared pull request back from its URL; fails with `ProtocolError` when the query does not hold one. */
export const requestOf = (requestUrl: string): Effect.Effect<SharedPullRequest, ProtocolError> =>
  Effect.gen(function* () {
    const query = new URL(requestUrl, "http://legation.invalid").searchParams;
    const param = (name: string) => Option.fromNullishOr(query.get(name));
    const encoded = yield* Effect.fromOption(param(params.subscription), () =>
      invalid(`Invalid shared pull request: no "${params.subscription}" parameter`)
    );
    const json = yield* Effect.fromResult(Base64Url.decodeString(encoded)).pipe(
      Effect.mapError((cause) =>
        invalid("Invalid shared pull request: the subscription is not base64url", cause)
      )
    );
    const subscription = yield* decodeSubsetJson(json).pipe(
      Effect.mapError((cause) =>
        invalid("Invalid shared pull request: the subscription is not a subset", cause)
      )
    );

    return {
      subscription,
      ...Defined.fields({
        cookie: Option.getOrUndefined(param(params.cookie)),
        schemaVersion: Option.getOrUndefined(param(params.schemaVersion)),
      }),
    };
  });

/** Options for {@link serve}. */
export interface ServeOptions {
  /**
   * How long a cache may answer with a response: its `Cache-Control` `max-age`,
   * the declared staleness bound. A cached answer is still a valid patch to an
   * earlier generation, so this only delays convergence. Rounded down to whole
   * seconds. Default 1 second.
   */
  readonly maxAge?: Duration.Input;
  /** Send a refusal's own message instead of the fixed one for its reason. Default `false`. */
  readonly exposeErrorMessages?: boolean;
}

/** Only a successful answer is shared: a refusal can depend on the request's credentials. */
const noStore = HttpServerResponse.setHeader("cache-control", "no-store");

/**
 * Answer the shared pull `GET` in context with the in-context handler's
 * `handleSharedPull`, passing the request's headers as its credentials. A
 * patch is answered `200` with `Cache-Control: public, max-age=…`; anything
 * else is not cached (`no-store`): `405` for another method, `404` when the
 * handler serves no shared pulls, and a refusal (`403` when the server will
 * not share the subscription with this caller) or a malformed request as
 * `HttpWire` answers them.
 */
export const serve = (
  options?: ServeOptions
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest | ServerHandler
> => {
  const maxAge = Math.floor(
    Duration.toSeconds(Duration.fromInputUnsafe(options?.maxAge ?? Duration.seconds(1)))
  );
  const failure = HttpWire.failure({
    exposeErrorMessages: options?.exposeErrorMessages ?? false,
    label: "legation/SharedPullHttp",
  });
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== "GET" && request.method !== "HEAD") {
      return HttpServerResponse.text("method not allowed", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }
    const handler = yield* ServerHandler;
    if (handler.handleSharedPull === undefined) {
      return HttpServerResponse.text("not found", { status: 404 });
    }
    const handleSharedPull = handler.handleSharedPull;
    return yield* requestOf(request.url).pipe(
      Effect.flatMap((pull) =>
        handleSharedPull(pull, {
          credentials: Option.some(Authorization.credentialsFromHeaders(request.headers)),
        })
      ),
      Effect.map((response) =>
        HttpServerResponse.jsonUnsafe(response, {
          headers: { "cache-control": `public, max-age=${maxAge}` },
        })
      ),
      Effect.catch(failure)
    );
  }).pipe(
    Effect.map((response) => (response.status === 200 ? response : noStore(response))),
    Effect.catchDefect((defect) =>
      Effect.logError("legation/SharedPullHttp: the shared pull handler died", defect).pipe(
        Effect.as(
          noStore(HttpServerResponse.jsonUnsafe({ error: "internal error" }, { status: 500 }))
        )
      )
    )
  );
};

/** Options for {@link sharedPull}. */
export interface SharedPullOptions {
  /** The shared pull route's URL, e.g. `https://sync.example.com/sync-shared`. */
  readonly url: string;
  /**
   * Whether to send the browser's cookies for that origin. `"omit"` sends none, whoever is signed
   * in, and is what the replica of public rows is filled with (`Accounts.open({ shared })`). Unset,
   * they are sent to the app's own origin, as `fetch` does by itself, and the server then refuses
   * a signed-in reader.
   */
  readonly credentials?: "omit";
  /** How long one pull may take, from sending it to decoding its answer. Default 30 seconds. */
  readonly timeout?: Duration.Input;
}

const decodeResponse = HttpClientResponse.schemaBodyJson(SharedPullResponse);

const failed = (cause: unknown) =>
  new TransportError({ message: "the shared pull request failed", cause });

/** The Fetch-backed client, built per request so the call stays requirement-free. */
const fetchClient = Effect.map(Layer.build(FetchHttpClient.layer), (built) =>
  Context.get(built, HttpClient.HttpClient)
);

const withoutCredentials = Effect.provideService(FetchHttpClient.RequestInit, {
  credentials: "omit",
});

/**
 * A `ClientTransport.sharedPull` over the `GET` {@link serve} answers, sent
 * with the global `fetch` (provide `FetchHttpClient.Fetch` to the call to use
 * another). A refusal or a version verdict fails as itself, which is how the
 * engine learns to pull a subscription per session; anything else fails as a
 * `TransportError`. No trace headers are sent, so a cross-origin server needs
 * no CORS allowance for them, and the request stays a simple one.
 */
export const sharedPull = (
  options: SharedPullOptions
): ((request: SharedPullRequest) => Effect.Effect<SharedPullResponse, CallError>) => {
  const timeout = Duration.fromInputUnsafe(options.timeout ?? Duration.seconds(30));
  return (request) =>
    Effect.gen(function* () {
      const client = yield* fetchClient;
      const sent = client
        .execute(HttpClientRequest.get(url(options.url, request)))
        .pipe(Effect.mapError(failed));
      const answer = yield* options.credentials === "omit" ? withoutCredentials(sent) : sent;
      if (answer.status < 200 || answer.status >= 300) {
        return yield* HttpWire.failWithResponse(
          answer,
          `the shared pull answered ${answer.status}`
        );
      }
      return yield* decodeResponse(answer).pipe(
        Effect.mapError(
          (cause) => new TransportError({ message: "the shared pull answer is invalid", cause })
        )
      );
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new TransportError({
              message: `the shared pull timed out after ${Duration.format(timeout)}`,
            })
          ),
      }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false)
    );
};
