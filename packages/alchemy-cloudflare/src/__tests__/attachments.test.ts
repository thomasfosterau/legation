/**
 * The attachment route over a fake R2 bucket, driven through `Attachment.httpRemote` with an
 * `HttpClient` that answers in-process: bytes and media type round-trip, the type's limits and the
 * `authorize` hook refuse, and the status of each refusal decides whether the queue retries.
 */
import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Attachment } from "@thomasfosterau/legation";
import * as Attachments from "../Attachments.js";
import { fakeBinding, runtimeContext } from "./harness.js";

const images = Attachment.make("image", { maxBytes: 8, mediaTypes: ["image/*"] });
const id = Attachment.Id.make(`att:image:${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`);

interface Stored {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

const bucket = (failing: boolean) => {
  const objects = MutableHashMap.empty<string, Stored>();
  const down = Effect.die("R2 down");
  const client = fakeBinding<ReadWriteBucketClient>({
    put: (key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }) =>
      failing
        ? down
        : Effect.sync(() =>
            MutableHashMap.set(objects, key, {
              bytes: value,
              contentType: options?.httpMetadata?.contentType ?? "",
            })
          ),
    get: (key: string) =>
      failing
        ? down
        : Effect.succeed(
            Option.getOrNull(
              Option.map(MutableHashMap.get(objects, key), (stored) => ({
                httpMetadata: { contentType: stored.contentType },
                size: stored.bytes.byteLength,
                body: Stream.make(stored.bytes),
              }))
            )
          ),
    delete: (key: string) => Effect.sync(() => void MutableHashMap.remove(objects, key)),
  });
  return { client, objects };
};

/** A remote whose every request is answered by the route, with `allowed` deciding `authorize`. */
const remote = (options: { readonly failing?: boolean; readonly allowed?: boolean } = {}) =>
  Effect.gen(function* () {
    const fake = bucket(options.failing === true);
    const { route } = yield* Attachments.make(fake.client, {
      types: [images],
      authorize: () => Effect.succeed(options.allowed !== false),
    });
    const client = HttpClient.make((request) => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : undefined;
      const web = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: body === undefined ? null : new Uint8Array(body),
      });
      return route.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
        Effect.map((answer) =>
          HttpClientResponse.fromWeb(
            request,
            HttpServerResponse.toWeb(
              Option.getOrElse(answer, () => HttpServerResponse.text("unrouted", { status: 418 }))
            )
          )
        )
      );
    });
    const store = yield* Attachment.httpRemote({ url: "https://worker/attachments/" }).pipe(
      Effect.provideService(HttpClient.HttpClient, client)
    );

    return { store, objects: fake.objects };
  }).pipe(Effect.provideService(RuntimeContext, runtimeContext));

const failure = <A>(effect: Effect.Effect<A, Attachment.RemoteBlobError>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit) ? Option.getOrNull(Exit.findErrorOption(exit)) : null
  );

describe("Attachments", () => {
  it.effect("round-trips bytes and their media type under the key prefix", () =>
    Effect.gen(function* () {
      const { store, objects } = yield* remote();
      const bytes = new Uint8Array([1, 2, 3]);
      yield* store.upload(id, { bytes, mediaType: "image/png" });
      expect(MutableHashMap.has(objects, `attachments/${id}`)).toBe(true);
      const blob = yield* store.download(id);
      expect([...blob.bytes]).toEqual([1, 2, 3]);
      expect(blob.mediaType).toBe("image/png");
      yield* store.delete(id);
      // A second delete finds nothing, which is still a success.
      yield* store.delete(id);
      expect((yield* failure(store.download(id)))?.transient).toBe(false);
    })
  );

  it.effect("refuses a file over the type's limits, finally", () =>
    Effect.gen(function* () {
      const { store } = yield* remote();
      const tooLarge = yield* failure(
        store.upload(id, { bytes: new Uint8Array(9), mediaType: "image/png" })
      );
      expect(tooLarge?.message).toContain("413");
      expect(tooLarge?.transient).toBe(false);
      const wrongType = yield* failure(
        store.upload(id, { bytes: new Uint8Array(1), mediaType: "text/plain" })
      );
      expect(wrongType?.message).toContain("415");
    })
  );

  it.effect("answers 403 when authorize refuses, and 503 (transient) when R2 fails", () =>
    Effect.gen(function* () {
      const denied = yield* remote({ allowed: false });
      const refused = yield* failure(denied.store.download(id));
      expect(refused?.message).toContain("403");
      expect(refused?.transient).toBe(false);
      const down = yield* remote({ failing: true });
      const unavailable = yield* failure(
        down.store.upload(id, { bytes: new Uint8Array(1), mediaType: "image/png" })
      );
      expect(unavailable?.message).toContain("503");
      expect(unavailable?.transient).toBe(true);
    })
  );

  it.effect("serves a file so that a browser opening its URL runs nothing in it", () =>
    Effect.gen(function* () {
      const { route } = yield* Attachments.make(bucket(false).client, {
        types: [images],
        authorize: () => Effect.succeed(true),
      }).pipe(Effect.provideService(RuntimeContext, runtimeContext));
      const answer = (init?: RequestInit) =>
        route.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(`https://worker/attachments/${id}`, init))
          ),
          Effect.map((response) =>
            HttpServerResponse.toWeb(
              Option.getOrElse(response, () => HttpServerResponse.empty({ status: 404 }))
            )
          )
        );
      const served = Effect.fnUntraced(function* (mediaType: string) {
        yield* answer({ method: "PUT", body: "<svg/>", headers: { "content-type": mediaType } });

        return (yield* answer()).headers;
      });
      // `image/*` admits SVG, which can carry script.
      const svg = yield* served("image/svg+xml");
      expect(svg.get("content-disposition")).toBe("attachment");
      expect(svg.get("content-security-policy")).toContain("sandbox");
      expect(svg.get("x-content-type-options")).toBe("nosniff");
      const png = yield* served("image/png");
      expect(png.get("content-disposition")).toBe("inline");
      expect(png.get("x-content-type-options")).toBe("nosniff");
    })
  );

  it.effect("stops reading a body that declares no length at the type's limit", () =>
    Effect.gen(function* () {
      const fake = bucket(false);
      const { route } = yield* Attachments.make(fake.client, {
        types: [images, Attachment.make("any")],
        authorize: () => Effect.succeed(true),
        maxBodySize: 12,
      }).pipe(Effect.provideService(RuntimeContext, runtimeContext));
      /** Uploads four-byte chunks without end, answering the status and how many were read. */
      const upload = Effect.fnUntraced(function* (attachment: string) {
        const read = { chunks: 0 };
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            read.chunks += 1;
            // Ended far past the limit, so a route that reads it all fails rather than hangs.
            if (read.chunks > 100) controller.close();
            else controller.enqueue(new Uint8Array(4));
          },
        });
        const init: RequestInit & { readonly duplex: "half" } = {
          method: "PUT",
          body,
          headers: { "content-type": "image/png" },
          duplex: "half",
        };
        const answer = yield* route.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(`https://worker/attachments/${attachment}`, init))
          )
        );

        return { status: Option.getOrUndefined(answer)?.status, chunks: read.chunks };
      });
      const limited = yield* upload(id);
      expect(limited.status).toBe(413);
      expect(limited.chunks).toBeLessThan(10);
      // A type with no `maxBytes` has the route's own limit.
      const unlimited = yield* upload(id.replace("image", "any"));
      expect(unlimited.status).toBe(413);
      expect(unlimited.chunks).toBeLessThan(10);
      expect(MutableHashMap.size(fake.objects)).toBe(0);
    })
  );

  it.effect("refuses a media type a browser could read as another", () =>
    Effect.gen(function* () {
      const { store, objects } = yield* remote();
      const upload = (mediaType: string) =>
        failure(store.upload(id, { bytes: new Uint8Array(1), mediaType }));
      const refused = [
        "image/png;, text/html",
        "image/png, text/html",
        'image/png; a=",text/html"',
        "image/png text/html",
        "image/",
      ];
      const answers = yield* Effect.forEach(refused, upload, { concurrency: 1 });
      expect(Array.map(answers, (answer) => answer?.message.includes("415"))).toEqual(
        Array.map(refused, () => true)
      );
      expect(yield* upload('IMAGE/PNG; name="a b"; q=1')).toBeNull();
      // A file stored before the check goes out as bytes to download.
      MutableHashMap.set(objects, `attachments/${id}`, {
        bytes: new Uint8Array(1),
        contentType: "image/png;, text/html",
      });
      expect((yield* store.download(id)).mediaType).toBe("application/octet-stream");
    })
  );

  it.effect("leaves other paths to the rest of the Worker", () =>
    Effect.gen(function* () {
      const { route } = yield* Attachments.make(bucket(false).client, {
        types: [images],
        authorize: () => Effect.succeed(true),
      }).pipe(Effect.provideService(RuntimeContext, runtimeContext));
      const answer = yield* route.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request("https://worker/sync/pull"))
        )
      );
      expect(Option.isNone(answer)).toBe(true);
    })
  );
});
