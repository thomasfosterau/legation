/**
 * The page's side of the devtools tools for agents: it answers the devtools
 * server's live requests over `/control`, and registers the same tools in
 * the page over WebMCP when the browser offers `document.modelContext`.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ActivityLog, Collection, Mutation } from "@thomasfosterau/legation";
import type * as Devtools from "./Devtools.js";
import * as Control from "./internal/control.js";
import * as Live from "./internal/live.js";
import * as Tools from "./internal/tools.js";
import * as WebMcp from "./internal/webmcp.js";

/** Options for {@link connect}, {@link registerWebMcp} and {@link layer}. */
export interface Options {
  /**
   * The app's collections (`nodes.collections`), so `get_rows` decodes rows
   * through their Schemas and keeps redacted values hidden. Without them
   * `get_rows` refuses.
   */
  readonly collections?: Collection.CollectionRegistry | undefined;
  /**
   * The app's mutators, so `list_mutations` shows journaled args decoded
   * through their Schemas. Without them args are left out.
   */
  readonly mutators?: Mutation.MutatorRegistry | undefined;
  /**
   * Whether agents may drive the engine: `force_pull`, `force_push`,
   * `set_offline` and `mutate`. Off by default: `mutate` runs the app's
   * real mutators and pushes them.
   */
  readonly actions?: boolean | undefined;
  /**
   * The devtools server, such as `"http://127.0.0.1:4775"`. Defaults to the
   * URL `DevtoolsVite.plugin` puts in the page; with neither, the page does
   * not connect.
   */
  readonly server?: string | undefined;
  /** The session ids the app's `ActivityLog` socket sink records under, if it names them. */
  readonly sessions?: ReadonlyArray<string> | undefined;
  /** The id the page's own WebMCP tools give its session, `"page"` by default. */
  readonly session?: string | undefined;
  /** The entries the WebMCP tools keep, 1,000 by default. */
  readonly size?: number | undefined;
}

const pageOf = (core: Devtools.DevtoolsCore, options: Options | undefined): Live.Page => ({
  core,
  collections: Option.fromNullishOr(options?.collections),
  mutators: Option.fromNullishOr(options?.mutators),
  actions: options?.actions === true,
});

/** The client ids the engines recorded in `entries` started with. */
const clientIdsOf = (entries: ReadonlyArray<ActivityLog.Entry>): ReadonlyArray<string> =>
  Array.dedupe(
    Array.flatMap(entries, (entry): ReadonlyArray<string> =>
      Predicate.isTagged(entry, "EngineStarted") ? [entry.clientId] : []
    )
  );

/** The core's activity log, followed into a bounded buffer, with a revision bumped per entry. */
const follow = Effect.fnUntraced(function* (core: Devtools.DevtoolsCore, size: number) {
  let held: Array<ActivityLog.Entry> = [];
  const revision = yield* SubscriptionRef.make(0);
  yield* core.activity.pipe(
    Stream.runForEach((entry) =>
      Effect.suspend(() => {
        held.push(entry);
        if (held.length > size) held = held.slice(-size);
        return SubscriptionRef.update(revision, (count) => count + 1);
      })
    ),
    Effect.catchCause((cause) =>
      Effect.logDebug("legation-devtools: the activity log ended", cause)
    ),
    Effect.forkScoped
  );

  return { entries: Effect.sync((): ReadonlyArray<ActivityLog.Entry> => held.slice()), revision };
});

/**
 * Answer the devtools server's live requests for this page over `/control`,
 * for the scope's lifetime, reconnecting with backoff. Does nothing when no
 * server is given and the page carries none.
 */
export const connect: (
  core: Devtools.DevtoolsCore,
  options?: Options
) => Effect.Effect<void, never, Scope.Scope | Socket.WebSocketConstructor> = Effect.fn(
  "legation-devtools/Agent.connect"
)(function* (core, options) {
  const server = Option.orElse(Option.fromNullishOr(options?.server), Control.serverFromPage);
  const url = Option.flatMap(server, (base) => Control.socketUrl(base, "/control"));
  if (Option.isNone(url)) return;
  const page = pageOf(core, options);
  const log = yield* follow(core, options?.size ?? 1000);
  const session = Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(url.value);
    const writer = yield* socket.writer;
    const pull = yield* Socket.readerString(socket);
    const send = (frame: Control.ToServer) =>
      Effect.flatMap(Control.encodeToServer(frame), (text) => writer.write(text));
    let announced = "";
    const announce = Effect.fnUntraced(function* () {
      const state: Control.ToServer = {
        _tag: "State",
        sessions: options?.sessions ?? [],
        clientIds: clientIdsOf(yield* log.entries),
      };
      const text = yield* Control.encodeToServer(state);
      if (text === announced) return;
      announced = text;
      yield* writer.write(text);
    });
    yield* announce();
    yield* SubscriptionRef.changes(log.revision).pipe(
      Stream.runForEach(() => announce()),
      Effect.forkScoped
    );
    return yield* Effect.forever(
      Effect.flatMap(pull, (chunks) =>
        Effect.forEach(
          chunks,
          (chunk) =>
            Option.match(Control.decodeToPage(chunk), {
              onNone: () => Effect.void,
              onSome: ({ id, request }) =>
                Live.answer(page, request).pipe(
                  Effect.flatMap((value) => send({ _tag: "Reply", id, ok: true, value })),
                  Effect.catch((failure) =>
                    send({
                      _tag: "Reply",
                      id,
                      ok: false,
                      value: Predicate.isString(failure)
                        ? failure
                        : `The page could not send its answer: ${String(failure)}`,
                    })
                  ),
                  Effect.ignore,
                  Effect.forkScoped
                ),
            }),
          { concurrency: 1, discard: true }
        )
      )
    );
  }).pipe(Effect.scoped);
  yield* session.pipe(
    Effect.retry(Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("10 seconds")])),
    Effect.catchCause((cause) => Effect.logDebug("legation-devtools: /control stopped", cause)),
    Effect.forkScoped
  );
});

// ─── WebMCP ───────────────────────────────────────────────────────────

/** The part of WebMCP's `document.modelContext` the tools use. */
export type ModelContext = WebMcp.ModelContext;

/** The page's `document.modelContext`, when the browser offers WebMCP. */
export const modelContext: () => Option.Option<ModelContext> = WebMcp.modelContext;

/** The tools' backend over this page alone: one session, its own log and its own core. */
const pageBackend = Effect.fnUntraced(function* (
  core: Devtools.DevtoolsCore,
  options: Options | undefined
) {
  const page = pageOf(core, options);
  const log = yield* follow(core, options?.size ?? 1000);

  const session = options?.session ?? "page";
  return {
    actions: page.actions,
    sessions: Effect.map(log.entries, (entries): ReadonlyArray<Tools.SessionInfo> => {
      const info: Tools.SessionInfo = {
        session,
        host: "browser",
        connected: true,
        entries: entries.length,
        newestSeq: Option.match(Array.last(entries), {
          onNone: () => 0,
          onSome: (last) => last.seq,
        }),
      };
      return [
        Option.match(Array.head(clientIdsOf(entries)), {
          onNone: () => info,
          onSome: (clientId) => ({ ...info, clientId }),
        }),
      ];
    }),
    entries: (id) => (id === session ? log.entries : Effect.succeed([])),
    linked: () => Effect.succeed([]),
    page: (id) =>
      Effect.succeed(
        id === session
          ? Option.some<Tools.Ask>((request) => Live.answer(page, request))
          : Option.none()
      ),
    revision: SubscriptionRef.get(log.revision),
    changedSince: (after) =>
      SubscriptionRef.changes(log.revision).pipe(
        Stream.filter((count) => count > after),
        Stream.runHead,
        Effect.asVoid
      ),
  } satisfies Tools.Backend;
});

/**
 * Register the devtools tools in the page over WebMCP, prefixed `legation_`
 * and marked `debugging`, for the scope's lifetime. The action tools are
 * registered only with `actions: true`. Does nothing without WebMCP, or
 * with a `context` that is not given and not on `document`.
 */
export const registerWebMcp: (
  core: Devtools.DevtoolsCore,
  options?: Options & { readonly context?: ModelContext | undefined }
) => Effect.Effect<void, never, Scope.Scope> = Effect.fn("legation-devtools/Agent.registerWebMcp")(
  function* (core, options) {
    const context = Option.orElse(Option.fromNullishOr(options?.context), modelContext);
    if (Option.isNone(context)) return;
    const backend = yield* pageBackend(core, options);
    const handlers = yield* Layer.build(Tools.handlers(backend));
    const toolkit = yield* Effect.provideContext(Tools.Tools, handlers);
    yield* WebMcp.register(context.value, toolkit, backend.actions);
  }
);

/**
 * {@link connect} and {@link registerWebMcp} for the layer's lifetime, with
 * the global `WebSocket`. Add it in development only.
 */
export const layer = (core: Devtools.DevtoolsCore, options?: Options): Layer.Layer<never> =>
  Layer.effectDiscard(Effect.andThen(connect(core, options), registerWebMcp(core, options))).pipe(
    Layer.provide(Socket.layerWebSocketConstructorGlobal)
  );
