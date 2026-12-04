/**
 * The devtools server's HTTP listener: Node's `http` server on loopback.
 * `NodeHttpServer.layer` takes the server constructor, so this module
 * imports `node:http` itself.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { createServer } from "node:http";

/** Node's HTTP server on `127.0.0.1` at `port`. */
export const loopback = (port: number) =>
  NodeHttpServer.layer(createServer, { port, host: "127.0.0.1" });
