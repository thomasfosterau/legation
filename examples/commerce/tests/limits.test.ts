/**
 * The sync server's size bounds over a real Node server: a body or a WebSocket
 * message over the limit is refused before it reaches the sync handlers, and
 * the server goes on answering.
 */
import { createServer } from "node:http";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Transport } from "@thomasfosterau/legation";
import { carriers } from "../server/carriers.js";
import { bodyLimit, websocket } from "../server/limits.js";

const untouched = Effect.die(new Error("no request here should be decoded"));

const handler: Transport.ServerHandler = {
  handlePush: () => untouched,
  handlePull: () => untouched,
  handleRead: () => untouched,
  pokes: () => Stream.never,
};

const tooLarge = "x".repeat(5 * 1024 * 1024);

it.live("refuses a body and a WebSocket message over the limit", () =>
  Effect.gen(function* () {
    const server = yield* Layer.build(
      HttpRouter.serve(carriers, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(bodyLimit),
        Layer.provide(Layer.succeed(Transport.ServerHandler)(handler)),
        Layer.provideMerge(
          NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1", websocket })
        )
      )
    );
    const { address } = yield* HttpServer.HttpServer.pipe(Effect.provideContext(server));
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    const host = `127.0.0.1:${address.port}`;

    const post = (body: string) =>
      Effect.tryPromise(() =>
        fetch(`http://${host}/sync`, {
          method: "POST",
          headers: { "content-type": "application/x-ndjson" },
          body,
        }).then((response) => response.status)
      ).pipe(Effect.option);
    // Either an error status, or the connection cut while the body was still being sent.
    const status = yield* post(tooLarge);
    expect(Option.getOrElse(status, () => 500)).toBeGreaterThanOrEqual(400);

    const closed = yield* Effect.callback<number>((resume) => {
      const socket = new WebSocket(`ws://${host}/sync-ws`);
      socket.addEventListener("open", () => socket.send(tooLarge));
      socket.addEventListener("close", ({ code }) => resume(Effect.succeed(code)));
    });
    expect(closed).toBe(1009);

    expect(Option.isSome(yield* post("\n"))).toBe(true);
  }).pipe(Effect.scoped)
);
