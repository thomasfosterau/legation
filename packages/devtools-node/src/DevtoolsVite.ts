/**
 * A Vite plugin that runs the devtools server beside `vite dev` and tells
 * the app's pages where it is. An agent then connects to
 * `http://127.0.0.1:4775/mcp`; in a `.mcp.json`:
 * `{ "mcpServers": { "legation": { "type": "http", "url": "http://127.0.0.1:4775/mcp" } } }`.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { AgentControl } from "@thomasfosterau/legation-devtools/internal";
import * as DevtoolsServer from "./DevtoolsServer.js";

/** Options for {@link plugin}: the server's. */
export type Options = DevtoolsServer.Options;

/** The parts of Vite's dev server {@link plugin} uses. */
export interface DevServer {
  readonly config: {
    readonly logger: {
      readonly info: (message: string) => void;
      readonly warn: (message: string) => void;
    };
  };
  readonly httpServer: {
    readonly once: (event: "close", listener: () => void) => void;
  } | null;
}

/** A tag `transformIndexHtml` adds to the page. */
export interface HtmlTag {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly injectTo: "head";
}

/** The parts of a Vite plugin {@link plugin} returns, typed without importing `vite`. */
export interface Plugin {
  readonly name: string;
  readonly apply: (
    config: unknown,
    env: { readonly command: string; readonly isPreview?: boolean }
  ) => boolean;
  readonly configureServer: (server: DevServer) => void;
  readonly transformIndexHtml: () => Promise<ReadonlyArray<HtmlTag>>;
}

/** Why the server could not start: the listener's own error message, when the failure carries one. */
const reasonOf = (error: unknown): string =>
  Predicate.hasProperty(error, "cause") && Predicate.hasProperty(error.cause, "message")
    ? String(error.cause.message)
    : String(error);

/**
 * Starts the devtools server when `vite dev` starts and stops it with the
 * dev server. It applies to `vite dev` only: not to builds, previews or
 * Vitest.
 *
 * Each HTML page Vite serves gets a `<meta name="legation-devtools">` tag
 * with the server's URL, which `Agent.connect` reads, so the page needs no
 * URL of its own. A framework that renders its own HTML (SvelteKit's
 * `app.html`) gets no tag: pass `server` to `Agent.connect` there. If the
 * port is taken, the plugin warns and omits the tag, so a page never
 * reaches another project's server.
 */
export const plugin = (options?: Options): Plugin => {
  const url = DevtoolsServer.url(options);
  let bound: Promise<boolean> = Promise.resolve(false);
  return {
    name: "legation-devtools",
    apply: (_, env) =>
      env.command === "serve" && env.isPreview !== true && !("VITEST" in process.env),
    configureServer: (server) => {
      const { logger } = server.config;
      bound = new Promise((settle) => {
        const fiber = Layer.build(DevtoolsServer.layer(options)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              settle(true);
              logger.info(`Legation devtools MCP server: ${url}/mcp`);
            })
          ),
          Effect.andThen(Effect.never),
          Effect.scoped,
          // The dev server goes on without devtools: a taken port only warns.
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              settle(false);
              if (Cause.hasInterruptsOnly(cause)) return;
              logger.warn(
                `Legation devtools could not start on ${url}: ${reasonOf(Cause.squash(cause))}. Give DevtoolsVite.plugin another port.`
              );
            })
          ),
          Effect.runFork
        );
        server.httpServer?.once("close", () => {
          Effect.runFork(Fiber.interrupt(fiber));
        });
      });
    },
    transformIndexHtml: async () =>
      (await bound)
        ? [
            {
              tag: "meta",
              attrs: { name: AgentControl.metaName, content: AgentControl.metaContent({ url }) },
              injectTo: "head",
            },
          ]
        : [],
  };
};
