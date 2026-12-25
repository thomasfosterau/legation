/**
 * The SSR snapshot's fallback: when the sync server dies handling the
 * snapshot's pull, `shellSnapshot` answers `undefined` (the page falls back
 * to its JSON:API seeds) rather than rejecting the load.
 */
import { createServer } from "node:http";
import { expect, it } from "@effect/vitest";
import type { Cookies } from "@sveltejs/kit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Transport } from "@thomasfosterau/legation";
import { carriers } from "../server/carriers.js";

const secret = "secret: SELECT * FROM users WHERE password = 'x'";

const dying: Transport.ServerHandler = {
  handlePush: () => Effect.die(new Error(secret)),
  handlePull: () => Effect.die(new Error(secret)),
  handleRead: () => Effect.die(new Error(secret)),
  pokes: () => Stream.never,
};

const cookies: Cookies = {
  get: () => undefined,
  getAll: () => [],
  set: () => undefined,
  delete: () => undefined,
  serialize: () => "",
  parse: () => ({ name: "", value: "" }),
};

it.live("falls back when the sync server dies handling the snapshot's pull", () =>
  Effect.gen(function* () {
    const server = yield* Layer.build(
      HttpRouter.serve(carriers, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(Layer.succeed(Transport.ServerHandler)(dying)),
        Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" }))
      )
    );
    const { address } = yield* HttpServer.HttpServer.pipe(Effect.provideContext(server));
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    // `server/client.ts` reads the origin when it loads.
    process.env.SYNC_ORIGIN = `http://127.0.0.1:${address.port}`;
    const { shellSnapshot } = yield* Effect.promise(() => import("../server/snapshot.js"));
    const snapshot = yield* Effect.promise(() => shellSnapshot(cookies, { userId: undefined, session: undefined }));
    expect(snapshot).toBeUndefined();
  }).pipe(Effect.scoped)
);
