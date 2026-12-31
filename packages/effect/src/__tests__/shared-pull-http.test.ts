/**
 * The shared pull's cacheable `GET` (ADR-0032 decision 3): equal requests
 * make equal URLs, a patch is answered `public` for `maxAge`, and nothing else
 * is ever cached. The client half runs against `serve` through a fetch that
 * answers in-process.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import { SyncRejectedError, TransportError } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Predicate from "../Predicate.js";
import * as Protocol from "../Protocol.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";
import * as SharedPullHttp from "../SharedPullHttp.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ServerHandler } from "../Transport.js";

const put = Mutator.make("post/put", Schema.Struct({ id: Schema.String }));

const posts = Subset.make({ collection: "posts", where: Predicate.eq("published", true) });
const base = "https://sync.example.com/sync-shared";

/** A server sharing `posts`; a request with an `authorization` header is signed in. */
const server = Effect.fn("server")(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(put, (args, backendWriter) =>
        backendWriter.put("posts", RowId.make(args.id), { id: args.id, published: true })
      ),
    ])
  );
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        {
          posts: Authorization.allowAll,
          drafts: (context) =>
            Effect.succeed(
              context.identity === undefined ? Authorization.Deny : Predicate.eq("author", "ada")
            ),
        },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Authorization.IdentityResolver, {
      resolve: (credentials) =>
        Effect.succeed(
          Option.isNone(credentials.credentials.header("authorization")) ? undefined : "ada"
        ),
    }),
    Effect.provideServiceEffect(Cvr.CvrStore, Cvr.makeKeyValueStore()),
    Effect.provideServiceEffect(InvalidationBus.InvalidationBus, InvalidationBus.makeInProcess)
  );
  yield* handler.handlePush({
    clientGroupId: ClientGroupId.make("writer"),
    mutations: [
      {
        clientId: "w",
        mutationId: MutationId.make(1),
        mutator: put.name,
        args: { id: "p1" },
        createdAt: 0,
      },
    ],
  });

  return handler;
});

/** Answer one web request with `serve` over `handler`. */
const answer = (
  handler: ServerHandler,
  request: Request,
  options?: SharedPullHttp.ServeOptions
): Effect.Effect<Response> =>
  SharedPullHttp.serve(options).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.provideService(ServerHandler, handler),
    Effect.map((response) => HttpServerResponse.toWeb(response))
  );

/** The runtime the in-process fetch answers on. */
const runtime = ManagedRuntime.make(Layer.empty);

const patchTags = (response: Response) =>
  Effect.tryPromise({
    try: () => response.json(),
    catch: (cause) => new TransportError({ message: "the answer is not JSON", cause }),
  }).pipe(
    Effect.flatMap(Protocol.decodeSharedPullResponse),
    Effect.map((body) => body.patch.map((op) => op._tag))
  );

describe("SharedPullHttp.url", () => {
  it.effect("reads back the request it was made from", () =>
    Effect.gen(function* () {
      const request = { subscription: posts, cookie: "ns::shared::3", schemaVersion: "v2" };
      expect(yield* SharedPullHttp.requestOf(SharedPullHttp.url(base, request))).toEqual(request);
      expect(
        yield* SharedPullHttp.requestOf(SharedPullHttp.url(base, { subscription: posts }))
      ).toEqual({
        subscription: posts,
      });
    })
  );

  it("gives equal subscriptions one URL, whatever their key order", () => {
    const reordered = { orderBy: posts.orderBy, where: posts.where, collection: posts.collection };
    expect(SharedPullHttp.url(base, { subscription: reordered })).toBe(
      SharedPullHttp.url(base, { subscription: posts })
    );
  });

  it.effect("refuses a query without a subset", () =>
    Effect.gen(function* () {
      const exits = yield* Effect.forEach(
        [base, `${base}?s=***`, `${base}?s=${btoa("{}")}`],
        (bad) => Effect.exit(SharedPullHttp.requestOf(bad)),
        { concurrency: 1 }
      );
      expect(exits.map(Exit.isFailure)).toEqual([true, true, true]);
    })
  );
});

describe("SharedPullHttp.serve", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("answers a patch publicly for maxAge, and nothing else at all", () =>
      Effect.gen(function* () {
        const handler = yield* server();
        const ok = yield* answer(
          handler,
          new Request(SharedPullHttp.url(base, { subscription: posts })),
          { maxAge: "30 seconds" }
        );
        expect(ok.status).toBe(200);
        expect(ok.headers.get("cache-control")).toBe("public, max-age=30");
        expect(yield* patchTags(ok)).toEqual(["Put"]);

        const cases = [
          // A signed-in reader is refused: per credentials, so never shared.
          [
            new Request(SharedPullHttp.url(base, { subscription: posts }), {
              headers: { authorization: "Bearer ada" },
            }),
            403,
          ],
          // A collection the anonymous identity cannot read as a constant.
          [
            new Request(
              SharedPullHttp.url(base, { subscription: Subset.make({ collection: "drafts" }) })
            ),
            403,
          ],
          [new Request(`${base}?s=nope`), 400],
          [new Request(SharedPullHttp.url(base, { subscription: posts }), { method: "POST" }), 405],
        ] as const;
        const refused = yield* Effect.forEach(cases, ([request]) => answer(handler, request), {
          concurrency: 1,
        });
        expect(refused.map((response) => response.status)).toEqual(
          cases.map(([, status]) => status)
        );
        expect(refused.map((response) => response.headers.get("cache-control"))).toEqual(
          cases.map(() => "no-store")
        );

        const { handleSharedPull: _, ...unshared } = handler;
        const missing = yield* answer(
          unshared,
          new Request(SharedPullHttp.url(base, { subscription: posts }))
        );
        expect(missing.status).toBe(404);
      })
    );

    scoped.effect("the client pulls through it, and learns a refusal as itself", () =>
      Effect.gen(function* () {
        const handler = yield* server();
        const fetch: typeof globalThis.fetch = (input, init) =>
          runtime.runPromise(answer(handler, new Request(input, init)));
        const pull = SharedPullHttp.sharedPull({ url: base });
        const first = yield* pull({ subscription: posts }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetch)
        );
        expect(first.patch.map((op) => op._tag)).toEqual(["Put"]);
        const again = yield* pull({ subscription: posts, cookie: first.cookie }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetch)
        );
        expect(again.patch).toEqual([]);

        const refused = yield* pull({ subscription: Subset.make({ collection: "drafts" }) }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetch),
          Effect.flip
        );
        expect(refused).toBeInstanceOf(SyncRejectedError);
        expect(refused).toMatchObject({ reason: "Forbidden" });
      })
    );
  });
});
