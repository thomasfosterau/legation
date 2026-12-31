/**
 * The devtools server end to end: a real engine streams its activity log to
 * `/log`, its page answers `/control`, and an agent calls the tools over
 * Streamable HTTP on `/mcp`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import {
  ActivityLog,
  Authorization,
  Backend,
  ClientStore,
  Collection,
  MemoryBackend,
  Mutation,
  Predicate,
  Transport,
} from "@thomasfosterau/legation";
import {
  ClientEngine,
  Cvr,
  InvalidationBus,
  Protocol,
  Subset,
  SyncServer,
} from "@thomasfosterau/legation/internal";
import * as Devtools from "@thomasfosterau/legation-devtools";
import { Agent } from "@thomasfosterau/legation-devtools";
import * as DevtoolsServer from "../DevtoolsServer.js";
import * as RawHttp from "./rawHttp.js";

const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  secret: Schema.RedactedFromValue(Schema.String),
});

const todos = Collection.make({
  name: "todos",
  schema: Todo,
  id: (todo) => Protocol.RowId.make(todo.id),
});

const decodeIdentified = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const mutators = Mutation.registry([
  {
    mutator: Mutation.make("todo/set", Todo),
    local: (args, writer) =>
      writer.put("todos", Protocol.RowId.make(args.id), Schema.encodeSync(Todo)(args)),
  },
]);

const backendHandlers = {
  "todo/set": (args, writer) =>
    Effect.asVoid(writer.put("todos", Protocol.RowId.make(decodeIdentified(args).id), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const allTodos = Subset.make({ collection: "todos" });

/** A real server and client engine recording to an activity log, and a devtools core over them. */
const engineStack = Effect.fn("engineStack")(function* (...sinks: ReadonlyArray<ActivityLog.Sink>) {
  const backend = yield* MemoryBackend.make(backendHandlers);
  const cvr = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend.Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvr),
    Effect.provideService(InvalidationBus.InvalidationBus, bus)
  );
  const transport = yield* Transport.makeInMemory(handler, Protocol.ClientGroupId.make("group-a"));
  const store = yield* ClientStore.makeMemory;
  const log = yield* ActivityLog.memory();
  const engine = yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: Protocol.ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(Transport.ClientTransport, transport),
    Effect.provideService(ActivityLog.ActivityLog, ActivityLog.make(log, ...sinks))
  );

  return { engine, core: Devtools.make(engine, store, { log }), log };
});

/** The devtools server on an ephemeral loopback port, and its URL. */
const startServer = Effect.fn("startServer")(function* (options?: DevtoolsServer.Options) {
  const { routes } = yield* DevtoolsServer.make(options);
  const context = yield* Layer.build(
    HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
      Layer.provideMerge(RawHttp.ephemeral)
    )
  );

  return NetAddress.formatUrlUnsafe(Context.get(context, HttpServer.HttpServer).address);
});

/** Run `effect` with the global \`WebSocket\`. */
const withWebSocket = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(
    effect,
    Socket.WebSocketConstructor,
    (url) => new globalThis.WebSocket(url)
  );

/** A running stack: engine, server, log stream and page agent, with an initialized MCP client. */
const connected = Effect.fn("connected")(function* (options: { readonly actions: boolean }) {
  const server = yield* startServer({ actions: options.actions });
  const socket = yield* ActivityLog.socket({ server, session: "s1", host: "test" }).pipe(
    withWebSocket
  );
  const stack = yield* engineStack(socket);
  yield* Agent.connect(stack.core, {
    server,
    sessions: ["s1"],
    collections: Collection.registry([todos]),
    mutators,
    actions: options.actions,
  }).pipe(withWebSocket);
  const mcp = RawHttp.mcpClient(server);
  yield* mcp.initialize;
  // Until the page has announced itself, list_sessions shows it uncontrollable.
  yield* mcp.call("list_sessions").pipe(
    Effect.filterOrFail((reply) => reply.value.sessions[0]?.controllable === true),
    Effect.retry({ times: 100, schedule: undefined }),
    Effect.orDie
  );

  return { ...stack, server, mcp };
});

const todo = { id: "1", title: "ship it", secret: "hunter2" };

describe("DevtoolsServer", () => {
  it.live("serves each read tool from the log and the live page", () =>
    Effect.gen(function* () {
      const { engine, mcp } = yield* connected({ actions: false });
      yield* engine.subscribe(allTodos);
      yield* engine.mutateEncoded("todo/set", todo);

      // The journal settles once the push is acknowledged.
      yield* engine.push;
      const settled = yield* mcp.call("wait", { until: "settled", timeout: 2000 });
      expect(settled.value).toEqual({ done: true });
      yield* engine.pull;
      const pulled = yield* mcp.call("wait", { until: "pull", since: 0, timeout: 2000 });
      expect(pulled.value.done).toBe(true);

      const sessions = yield* mcp.call("list_sessions");
      expect(sessions.value.actions).toBe(false);
      expect(sessions.value.sessions).toEqual([
        expect.objectContaining({
          session: "s1",
          host: "test",
          connected: true,
          controllable: true,
        }),
      ]);

      const journaled = yield* mcp.call("list_entries", { kind: ["MutationJournaled"] });
      expect(journaled.value.entries).toEqual([
        expect.objectContaining({ _tag: "MutationJournaled", clientId: "client-a", mutationId: 1 }),
      ]);
      const byMutation = yield* mcp.call("list_entries", { mutation: 1 });
      expect(byMutation.value.entries.map((entry: { _tag: string }) => entry._tag)).toEqual(
        expect.arrayContaining(["MutationJournaled", "PushStarted", "MutationAcknowledged"])
      );
      const byCollection = yield* mcp.call("list_entries", { collection: "todos" });
      expect(byCollection.value.entries.length).toBeGreaterThan(0);

      const seq: number = journaled.value.entries[0].seq;
      const entry = yield* mcp.call("get_entry", { seq });
      expect(entry.value).toMatchObject({ _tag: "MutationJournaled", seq });

      const chain = yield* mcp.call("get_chain", { seq });
      const tags = [...chain.value.chain, ...chain.value.sameMutations].map(
        (linked: { _tag: string }) => linked._tag
      );
      expect(tags).toEqual(expect.arrayContaining(["MutationJournaled", "MutationAcknowledged"]));

      const mutations = yield* mcp.call("list_mutations");
      expect(mutations.value.mutations).toEqual([
        expect.objectContaining({
          mutationId: 1,
          mutator: "todo/set",
          phase: "acknowledged",
          args: { id: "1", title: "ship it", secret: { "~redacted": true } },
        }),
      ]);

      const reads = yield* mcp.call("list_reads");
      expect(reads.value.subscriptions).toEqual([expect.objectContaining({ collection: "todos" })]);
      expect(reads.value.collections).toEqual([{ name: "todos", rowCount: 1 }]);

      const rows = yield* mcp.call("get_rows", { collection: "todos" });
      expect(rows.value).toEqual({
        total: 1,
        rows: [
          expect.objectContaining({
            id: "1",
            value: { id: "1", title: "ship it", secret: { "~redacted": true } },
          }),
        ],
      });
      expect(rows.text).not.toContain("hunter2");
      expect(mutations.text).not.toContain("hunter2");

      const problems = yield* mcp.call("list_problems");
      expect(problems.value).toMatchObject({ session: "s1", total: 0, problems: [] });
    }).pipe(Effect.scoped)
  );

  it.live("shows a read's filter without the values its Schema redacts", () =>
    Effect.gen(function* () {
      const { engine, mcp } = yield* connected({ actions: false });
      yield* engine.subscribe(
        Subset.make({
          collection: "todos",
          where: Predicate.and(Predicate.eq("title", "ship it"), Predicate.eq("secret", "hunter2")),
        })
      );
      const reads = yield* mcp.call("list_reads");
      expect(reads.text).not.toContain("hunter2");
      expect(reads.text).toContain("ship it");
      expect(reads.text).toContain("~redacted");
    }).pipe(Effect.scoped)
  );

  it.live("serves no action tools unless they are on", () =>
    Effect.gen(function* () {
      const { mcp } = yield* connected({ actions: false });
      const names = yield* mcp.listTools;
      expect(names).toEqual(
        expect.arrayContaining(["list_sessions", "list_entries", "get_rows", "wait"])
      );
      expect(
        Array.intersection(names, ["force_pull", "force_push", "set_offline", "mutate"])
      ).toEqual([]);
    }).pipe(Effect.scoped)
  );

  it.live("with actions on, mutate runs a mutator on the page's engine", () =>
    Effect.gen(function* () {
      const { engine, mcp } = yield* connected({ actions: true });
      expect(yield* mcp.listTools).toEqual(expect.arrayContaining(["mutate", "force_push"]));
      yield* engine.subscribe(allTodos);

      const mutated = yield* mcp.call("mutate", { mutator: "todo/set", args: todo });
      expect(mutated.isError).toBe(false);
      yield* mcp.call("force_push");
      const settled = yield* mcp.call("wait", { until: "settled", timeout: 2000 });
      expect(settled.value).toEqual({ done: true });

      const refused = yield* mcp.call("mutate", { mutator: "todo/missing", args: {} });
      expect(refused.isError).toBe(true);
    }).pipe(Effect.scoped)
  );

  it.live("refuses /mcp requests with an Origin, and WebSockets from a non-loopback one", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      expect(yield* RawHttp.mcpStatusFrom(server, "https://evil.example")).toBe(403);
      expect(yield* RawHttp.upgradeStatusFrom(server, "/log", "https://evil.example")).toBe(403);
      expect(yield* RawHttp.upgradeStatusFrom(server, "/control", "https://evil.example")).toBe(
        403
      );
      expect(yield* RawHttp.upgradeStatusFrom(server, "/log", "http://localhost:5173")).toBe(101);

      expect(DevtoolsServer.isLoopbackOrigin(undefined)).toBe(true);
      expect(DevtoolsServer.isLoopbackOrigin("http://localhost:5173")).toBe(true);
      expect(DevtoolsServer.isLoopbackOrigin("http://app.localhost:5173")).toBe(true);
      expect(DevtoolsServer.isLoopbackOrigin("http://127.0.0.1.evil.example")).toBe(false);
      expect(DevtoolsServer.isLoopbackOrigin("not a url")).toBe(false);
    }).pipe(Effect.scoped)
  );

  it.live("tells its sessions to no page whose name resolves to loopback", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      expect(yield* RawHttp.homeStatus(server, "rebound.example:4400")).toBe(403);
      expect(yield* RawHttp.homeStatus(server, "localhost:4400")).toBe(200);
    }).pipe(Effect.scoped)
  );
});

describe("Agent.registerWebMcp", () => {
  it.live("registers the read tools, prefixed and marked debugging, answering from the page", () =>
    Effect.gen(function* () {
      const { engine, core } = yield* engineStack();
      const registered = new Map<string, Parameters<Agent.ModelContext["registerTool"]>[0]>();
      yield* Agent.registerWebMcp(core, {
        collections: Collection.registry([todos]),
        context: { registerTool: (tool) => registered.set(tool.name, tool) },
      });
      expect([...registered.keys()]).toContain("legation_list_sessions");
      expect([...registered.keys()]).not.toContain("legation_mutate");
      expect(registered.get("legation_get_rows")?.annotations).toMatchObject({
        debugging: true,
        readOnlyHint: true,
      });
      const execute = (name: string, input: Readonly<Record<string, string>>) =>
        Effect.flatMap(Effect.fromNullishOr(registered.get(name)), (tool) =>
          Effect.tryPromise({ try: () => tool.execute(input), catch: String })
        ).pipe(Effect.orDie);

      yield* engine.subscribe(allTodos);
      yield* engine.mutateEncoded("todo/set", todo);
      yield* engine.push;
      yield* engine.pull;
      const rows = yield* execute("legation_get_rows", { collection: "todos" });
      expect(rows).toMatchObject({
        rows: [{ id: "1", value: { secret: { "~redacted": true } } }],
      });
      const refused = yield* execute("legation_get_rows", { collection: "nope" });
      expect(refused).toMatchObject({ isError: true });
    }).pipe(Effect.scoped)
  );

  it.effect("refuses a size or keep out of range instead of clamping it", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<DevtoolsServer.Options> = [
        { size: 0 },
        { size: Number.NaN },
        { size: 1.5 },
        { keep: -1 },
        { keep: Number.NaN },
      ];
      const exits = yield* Effect.forEach(
        cases,
        (options) => Effect.exit(Effect.scoped(DevtoolsServer.make(options))),
        { concurrency: 1 }
      );
      expect(exits.map((exit) => Exit.hasDies(exit))).toEqual([true, true, true, true, true]);
      const first = yield* Effect.exit(Effect.scoped(DevtoolsServer.make({ size: 0 })));
      expect(Exit.findDefect(first)).toMatchObject({
        _tag: "Success",
        success: { _tag: "InvalidOption", message: expect.stringContaining("size") },
      });
      expect(
        Exit.isSuccess(yield* Effect.exit(Effect.scoped(DevtoolsServer.make({ keep: 0 }))))
      ).toBe(true);
    })
  );

  it.effect("does nothing without WebMCP", () =>
    Effect.gen(function* () {
      const { core } = yield* engineStack();
      yield* Agent.registerWebMcp(core);
    }).pipe(Effect.scoped)
  );
});
