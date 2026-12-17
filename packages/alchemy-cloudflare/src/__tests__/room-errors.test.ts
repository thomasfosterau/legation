/**
 * How a room answers a failed request, and how its transports read the answer
 * back: a refusal and a version verdict cross as themselves, with their own
 * statuses, a refusal's message redacted unless the room exposes it, and
 * neither marks the room unreachable. Each fetch answers with the room's own
 * `answer`, so the wire both sides read is the room's.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Ref from "effect/Ref";
import {
  ClientStore,
  Mutation,
  ProtocolError,
  SyncRejectedError,
  Transport,
  TransportError,
  VersionNotSupportedError,
} from "@thomasfosterau/legation";
import { ClientEngine, Protocol } from "@thomasfosterau/legation/internal";
import * as BindingTransport from "../BindingTransport.js";
import { answer, type AnswerError } from "../internal/Answer.js";
import * as RoomTransport from "../RoomTransport.js";
import { TestFailure } from "./test-failure.js";

/** A failure whose message names SQL, which a client must not see. */
const unavailable = new SyncRejectedError({
  reason: "Unavailable",
  message: "query failed: SELECT password FROM users",
});
const verdict = new VersionNotSupportedError({ schemaVersion: "v1", message: "update to v2" });

/** The room's answer to `error`, as the response a client receives. */
const answered = (error: AnswerError, exposeErrorMessages = false) =>
  answer(Effect.fail(error), { exposeErrorMessages }).pipe(
    Effect.map((response) => HttpServerResponse.toWeb(response))
  );

/** A fetch every request of which is answered with a copy of `response`. */
const answering =
  (response: Response): typeof globalThis.fetch =>
  async () =>
    response.clone();

/** A fetch every request of which the room answers with `error`. */
const failingWith = (error: AnswerError) => Effect.map(answered(error), answering);

/** The status and JSON body of the room's answer to `error`. */
const bodyOf = (error: AnswerError, exposeErrorMessages = false) =>
  Effect.flatMap(answered(error, exposeErrorMessages), (response) =>
    Effect.tryPromise({
      try: async () => {
        const body: unknown = await response.json();
        return { status: response.status, body };
      },
      catch: (cause) => new TestFailure({ message: String(cause) }),
    })
  );

describe("Room's answer to a failed request", () => {
  it.effect("answers each refusal with its reason's status and a fixed message", () =>
    Effect.gen(function* () {
      const answers = yield* Effect.forEach(
        ["Unauthorized", "Forbidden", "Invalid", "Unavailable", "Internal"] as const,
        (reason) => bodyOf(new SyncRejectedError({ reason, message: "SELECT secret" })),
        { concurrency: 1 }
      );
      expect(answers.map(({ status }) => status)).toEqual([401, 403, 400, 503, 500]);
      expect(answers[3]?.body).toEqual({
        _tag: "SyncRejectedError",
        reason: "Unavailable",
        error: "the sync server could not reach its backend",
      });
      expect(answers.map(({ body }) => body)).not.toContainEqual(
        expect.objectContaining({ error: "SELECT secret" })
      );
    })
  );

  it.effect("sends the refusal's own message when the room exposes it", () =>
    Effect.gen(function* () {
      const { body } = yield* bodyOf(unavailable, true);
      expect(body).toMatchObject({ error: unavailable.message });
    })
  );

  it.effect(
    "answers a version verdict with 409, a bad body with 400, a relay's failure with 502",
    () =>
      Effect.gen(function* () {
        expect(yield* bodyOf(verdict)).toEqual({
          status: 409,
          body: { _tag: "VersionNotSupportedError", schemaVersion: "v1", error: "update to v2" },
        });
        expect(yield* bodyOf(new ProtocolError({ message: "not a pull request" }))).toEqual({
          status: 400,
          body: { error: "not a pull request" },
        });
        expect(
          yield* bodyOf(new TransportError({ message: "upstream at 10.0.0.7 refused" }))
        ).toEqual({
          status: 502,
          body: { error: "the sync server could not reach an upstream service" },
        });
      })
  );
});

const pullRequest = { clientGroupId: Protocol.ClientGroupId.make("g1"), subscriptions: [] };

describe("RoomTransport reading a room's failure", () => {
  it.effect("delivers a refusal as itself, and the room still reads as reachable", () =>
    Effect.gen(function* () {
      const room = RoomTransport.make({ url: "https://rooms.example.com/sync" });
      const failure = yield* room
        .pull(pullRequest)
        .pipe(
          Effect.provideService(FetchHttpClient.Fetch, yield* failingWith(unavailable)),
          Effect.flip
        );
      expect(failure).toEqual(
        new SyncRejectedError({
          reason: "Unavailable",
          message: "the sync server could not reach its backend",
        })
      );
      expect(yield* room.status).toBe("connected");
    })
  );

  it.effect("delivers a version verdict as itself, so onUpdateNeeded fires", () =>
    Effect.gen(function* () {
      const room = RoomTransport.make({ url: "https://rooms.example.com/sync" });
      const updates = yield* Ref.make<ReadonlyArray<string>>([]);
      const engine = yield* ClientEngine.make({
        clientId: "c1",
        clientGroupId: Protocol.ClientGroupId.make("g1"),
        mutators: Mutation.registry([]),
        schemaVersion: "v1",
        onUpdateNeeded: (info) => Ref.update(updates, (seen) => [...seen, info.message]),
      }).pipe(
        Effect.provideService(ClientStore.ClientStore, yield* ClientStore.makeMemory),
        Effect.provideService(Transport.ClientTransport, room)
      );
      const failure = yield* engine.pull.pipe(
        Effect.provideService(FetchHttpClient.Fetch, yield* failingWith(verdict)),
        Effect.flip
      );
      expect(failure).toBeInstanceOf(VersionNotSupportedError);
      expect(yield* Ref.get(updates)).toEqual(["update to v2"]);
      expect(yield* room.status).toBe("connected");
    })
  );
});

describe("BindingTransport reading a room's failure", () => {
  const request = new Request("https://shop.example.com/page");

  it.effect("delivers a version verdict and a refusal as themselves", () =>
    Effect.gen(function* () {
      const versioned = BindingTransport.make({
        binding: { fetch: yield* failingWith(verdict) },
        request,
      });
      const refused = BindingTransport.make({
        binding: { fetch: yield* failingWith(unavailable) },
        request,
      });
      expect(yield* Effect.flip(versioned.pull(pullRequest))).toEqual(
        new VersionNotSupportedError({ schemaVersion: "v1", message: "update to v2" })
      );
      expect(yield* Effect.flip(refused.pull(pullRequest))).toMatchObject({
        _tag: "SyncRejectedError",
        reason: "Unavailable",
      });
    })
  );
});
