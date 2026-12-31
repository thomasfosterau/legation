/**
 * The Problems sink: its default writes `console.warn(message)`, `layer` and
 * `layerLog` replace it, and the core sites report through it with their
 * context and no row values.
 */
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngine from "../ClientEngine.js";
import * as ClientStore from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import * as EngineHost from "../EngineHost.js";
import * as HostRequest from "../HostRequest.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as MirrorChannel from "../MirrorChannel.js";
import * as Mutator from "../Mutator.js";
import * as Problems from "../Problems.js";
import { ClientGroupId, MutationId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import * as Transport from "../Transport.js";
import { withProblems } from "./problems.js";

const duplicate = new Problems.DuplicateName({ kind: "host request", name: "app/echo" });

/** Poll until `entries` holds at least one entry. */
const reported = (entries: ReadonlyArray<unknown>) =>
  Effect.sync(() => entries.length).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("5 millis"),
      until: (count) => count > 0,
      times: 400,
    })
  );

/** An engine host over an offline engine with an empty memory store, and the mirror side of its channel. */
const startHost = Effect.fn("startHost")(function* (
  options: Partial<Pick<EngineHost.EngineHostOptions, "requests">> = {}
) {
  const store = yield* ClientStore.makeMemory;
  const engine = yield* ClientEngine.make({
    clientId: "host",
    clientGroupId: ClientGroupId.make("group-1"),
    mutators: Mutator.registry([]),
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, Transport.offline)
  );
  const pair = yield* MirrorChannel.makeLoopbackPair;
  yield* EngineHost.run({ channel: pair.host, engine, store, ...options });

  return pair.mirror;
});

describe("Problems", () => {
  it.effect("defaults to console.warn of the problem's message", () =>
    Effect.gen(function* () {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      yield* Effect.addFinalizer(() => Effect.sync(() => warn.mockRestore()));
      yield* Problems.report(duplicate);
      expect(warn).toHaveBeenCalledExactlyOnceWith(duplicate.message);
    }).pipe(Effect.scoped)
  );

  it.effect("layer reports to the function it is given", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const problems: Array<Problems.Any> = [];
        const context = yield* Layer.build(Problems.layer((problem) => problems.push(problem)));
        yield* Problems.report(duplicate).pipe(Effect.provideContext(context));
        expect(problems).toEqual([duplicate]);
      })
    )
  );

  it.live("layerLog logs each problem at Warning, with the problem", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
        const logger = Logger.make((options) => {
          logs.push({ level: options.logLevel, message: options.message });
        });
        const context = yield* Layer.build(
          Problems.layerLog.pipe(Layer.provide(Logger.layer([logger])))
        );
        yield* Problems.report(duplicate).pipe(Effect.provideContext(context));
        // The log runs in a fiber of its own.
        yield* reported(logs);
        expect(logs).toEqual([{ level: "Warn", message: [duplicate.message, duplicate] }]);
      })
    )
  );
});

describe("problems reported by the engine host", () => {
  it.live("a request kind registered twice is a DuplicateName", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const echo = HostRequest.single("app/echo", {
          request: Schema.String,
          response: Schema.String,
        });
        yield* startHost({
          requests: [
            HostRequest.handler(echo, Effect.succeed),
            HostRequest.handler(echo, (input) => Effect.succeed(`${input}!`)),
          ],
        });
        expect(problems).toEqual([duplicate]);
      })
    )
  );

  it.live("a related subscription with no collection registry is RelatedWithoutRegistry", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const channel = yield* startHost();
        yield* channel.post({
          _tag: "SubscribeRelated",
          mirrorId: "page",
          collection: "todos",
          subset: Subset.make({ collection: "todos" }),
          edges: [{ name: "author" }],
        });
        yield* reported(problems);
        expect(problems).toEqual([new Problems.RelatedWithoutRegistry({ collection: "todos" })]);
      })
    )
  );
});

describe("problems reported by the sync server", () => {
  it.effect("a pull disturbed on every view pass is PullViewUnsettled", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const inner = yield* MemoryBackend.make(MemoryBackend.validatedHandlers([]));
        // Every watermark read differs from the one before, as if a push committed during each pass.
        const reads = yield* Ref.make(0);
        const backend: Backend = {
          ...inner,
          lastMutationIds: () =>
            Ref.updateAndGet(reads, (count) => count + 1).pipe(
              Effect.map((count) => ({ other: MutationId.make(count) }))
            ),
        };
        const server = yield* SyncServer.make.pipe(
          Effect.provideService(Backend, backend),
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
        yield* server.handlePull({
          clientGroupId: ClientGroupId.make("group-1"),
          cookie: undefined,
          subscriptions: [Subset.make({ collection: "todos" })],
        });
        expect(problems).toEqual([
          new Problems.PullViewUnsettled({ attempts: 3, clientGroupId: "group-1" }),
        ]);
      })
    )
  );
});
