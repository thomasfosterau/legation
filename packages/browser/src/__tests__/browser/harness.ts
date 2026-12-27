/**
 * The probe page served by Vite's dev server and opened in the pre-installed Chromium, for
 * `opfs-sqlite-browser.test.ts` and `opfs-sqlite.bench.ts`. Fails rather than skips when Chromium
 * is missing (`vp run ci:chromium` installs it).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { chromium, type Page } from "playwright-core";
import { createServer } from "vite";
import { TestFailure } from "../test-failure.js";

const here = new URL(".", import.meta.url);
const repo = new URL("../../../../../", import.meta.url);
const source = (path: string) => new URL(path, repo).pathname;

/** The probe page, loaded and ready. */
export class ProbePage extends Context.Service<ProbePage, Page>()(
  "legation-browser/test/ProbePage"
) {
  static readonly layer = Layer.effect(ProbePage)(
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const vite = await createServer({
              configFile: false,
              root: here.pathname,
              logLevel: "error",
              server: { port: 0, host: "127.0.0.1", fs: { allow: [repo.pathname] } },
              optimizeDeps: { noDiscovery: true, include: [] },
              resolve: {
                alias: [
                  {
                    find: /^@thomasfosterau\/legation\/internal$/,
                    replacement: source("packages/effect/src/internal.ts"),
                  },
                  {
                    find: /^@thomasfosterau\/legation$/,
                    replacement: source("packages/effect/src/index.ts"),
                  },
                ],
              },
            });
            await vite.listen();
            return vite;
          },
          catch: (cause) => new TestFailure({ message: `Vite did not start: ${String(cause)}` }),
        }),
        (started) => Effect.ignore(Effect.tryPromise({ try: () => started.close(), catch: String }))
      );
      // A passkey needs a site with a name.
      const origin = server.resolvedUrls?.local[0]?.replace("127.0.0.1", "localhost");
      if (origin === undefined) {
        return yield* new TestFailure({ message: "Vite reported no local URL" });
      }
      const browser = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => chromium.launch(),
          catch: (cause) =>
            new TestFailure({
              message:
                "Chromium did not launch. Install it with `vp run ci:chromium` (or point " +
                `PLAYWRIGHT_BROWSERS_PATH at an existing Playwright browser directory): ${String(cause)}`,
            }),
        }),
        (launched) =>
          Effect.ignore(Effect.tryPromise({ try: () => launched.close(), catch: String }))
      );
      return yield* Effect.tryPromise({
        try: async () => {
          const page = await browser.newPage();
          await page.goto(origin);
          await page.waitForFunction("globalThis.legation !== undefined");
          return page;
        },
        catch: (cause) =>
          new TestFailure({ message: `The probe page did not load: ${String(cause)}` }),
      });
    })
  );
}

/** Evaluate `expression` in the probe page and decode what it resolves to with `schema`. */
export const probe = <A>(expression: string, schema: Schema.Decoder<A>) =>
  Effect.flatMap(ProbePage, (page) =>
    Effect.tryPromise({
      try: () => page.evaluate(expression),
      catch: (cause) => new TestFailure({ message: `${expression} failed: ${String(cause)}` }),
    }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)))
  );
