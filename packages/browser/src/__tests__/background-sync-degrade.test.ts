/**
 * @vitest-environment jsdom
 *
 * BackgroundSync without Background Sync. The API is Chromium-only, so
 * on Safari and Firefox there is no `SyncManager` — and that is the common
 * case, not a fault. Registration reports `"Unsupported"` without logging
 * anything an app would read as an error, and the journal still flushes on
 * the next `BrowserConnectivity` signal.
 *
 * jsdom has no `navigator.serviceWorker` at all, which is itself one of the
 * absent shapes the page-side default must survive.
 */
import {
  Authorization,
  Backend,
  ClientStore,
  MemoryBackend,
  Mutation,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  InvalidationBus,
  Subset,
  SyncServer,
  Protocol,
} from "@thomasfosterau/legation/internal";
import { describe, expect, layer } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as BackgroundSync from "../BackgroundSync.js";
import * as BrowserConnectivity from "../BrowserConnectivity.js";

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

/**
 * What one test's logger recorded at every level (the minimum is lowered to `All`, so debug lines
 * reach it too), split into what an app would surface (`Warn` and above) and the quiet rest.
 */
class Logs extends Context.Service<
  Logs,
  { readonly loud: Array<string>; readonly quiet: Array<string> }
>()("test/BackgroundSync/Logs") {
  static readonly layer = Layer.unwrap(
    Effect.sync(() => {
      const loud: Array<string> = [];
      const quiet: Array<string> = [];
      const logger = Logger.make((options) => {
        const line = `${options.logLevel}: ${String(options.message)}`;
        (LogLevel.isGreaterThanOrEqualTo(options.logLevel, "Warn") ? loud : quiet).push(line);
      });
      return Layer.mergeAll(
        Layer.succeed(Logs)({ loud, quiet }),
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel)("All")
      );
    })
  );
}

describe("BackgroundSync without Background Sync", () => {
  layer(Logs.layer)((scoped) => {
    scoped.effect("registration degrades quietly wherever the API is missing or refused", () =>
      Effect.gen(function* () {
        const logs = yield* Logs;
        const outcomes = yield* Effect.all(
          [
            // No service worker at all (jsdom, like any page no worker controls).
            BackgroundSync.register(),
            // A registration with no `SyncManager` (Safari, Firefox).
            BackgroundSync.register({ registration: Effect.succeed({}) }),
            // The browser declined (permission withheld, no window, no active worker).
            BackgroundSync.register({
              registration: Effect.succeed({
                sync: {
                  register: () => Promise.reject(new DOMException("denied", "NotAllowedError")),
                },
              }),
            }),
          ],
          { concurrency: 1 }
        );
        expect(outcomes).toEqual(["Unsupported", "Unsupported", "Refused"]);
        // Said, but only at debug level: nothing an app would surface.
        expect(logs.quiet.length).toBeGreaterThan(0);
        expect(logs.loud).toEqual([]);
      })
    );
  });

  layer(Logs.layer, { excludeTestServices: true })((live) => {
    live.effect(
      "with no SyncManager, the journal still flushes on the next connectivity signal",
      () =>
        Effect.gen(function* () {
          const logs = yield* Logs;
          const setTodo = Mutation.make("todo/set", Schema.Unknown);
          const backend = yield* MemoryBackend.make({
            "todo/set": (args, writer) =>
              Effect.asVoid(
                writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args)
              ),
          });
          const handler = yield* SyncServer.make.pipe(
            Effect.provideService(Backend.Backend, backend),
            Effect.provideService(
              Authorization.AuthPolicy,
              Authorization.policy(
                { todos: Authorization.allowAll },
                { collections: Authorization.filtersUnchecked }
              )
            ),
            Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
            Effect.provideService(
              InvalidationBus.InvalidationBus,
              yield* InvalidationBus.makeInProcess
            )
          );
          const base = yield* Transport.makeInMemory(
            handler,
            Protocol.ClientGroupId.make("group-degrade")
          );
          const transport = yield* BrowserConnectivity.withBrowserConnectivity({
            ...base,
            pokes: Stream.empty,
          });
          const store = yield* ClientStore.makeMemory;
          const engine = yield* ClientEngine.make({
            clientId: "client-degrade",
            clientGroupId: Protocol.ClientGroupId.make("group-degrade"),
            mutators: Mutation.registry([
              {
                mutator: setTodo,
                local: (args, writer) =>
                  writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args),
              },
            ]),
          }).pipe(
            Effect.provideService(ClientStore.ClientStore, store),
            Effect.provideService(Transport.ClientTransport, transport)
          );
          yield* engine.subscribe(Subset.make({ collection: "todos" }));
          yield* engine.runSync;
          yield* Effect.sleep(Duration.millis(20));

          // Offline: the write is journaled, and the registration the app asks
          // for after it finds no SyncManager.
          window.dispatchEvent(new Event("offline"));
          yield* Effect.sleep(Duration.millis(20));
          yield* engine.mutate("todo/set", { id: "1", title: "offline edit" });
          const outcome = yield* BackgroundSync.register({ registration: Effect.succeed({}) });
          expect(outcome).toBe("Unsupported");
          expect(yield* store.pendingMutations).toHaveLength(1);

          // Back online, with the page open: the connectivity path drains it.
          window.dispatchEvent(new Event("online"));
          yield* Effect.sleep(Duration.millis(60));
          expect(yield* store.pendingMutations).toEqual([]);
          expect(logs.loud).toEqual([]);
        }).pipe(Effect.scoped)
    );
  });
});
