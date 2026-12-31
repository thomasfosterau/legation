/**
 * A local server that lets an agent inspect and drive a running Legation
 * app over MCP, modelled on `@effect/ui-devtools/node`. Pages and processes
 * stream their `ActivityLog` to `/log`; pages answer live reads and actions
 * on `/control`; agents connect to `/mcp` (Streamable HTTP).
 */
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpServer from "effect/ai/McpServer";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ActivityLog } from "@thomasfosterau/legation";
import packageJson from "../package.json" with { type: "json" };
import { Sessions } from "@thomasfosterau/legation-devtools";
import {
  AgentControl as Control,
  AgentTools as Tools,
} from "@thomasfosterau/legation-devtools/internal";
import { loopback } from "./internal/listen.js";

/** The port the server listens on unless told otherwise; fixed, so a project can commit its MCP entry. */
export const defaultPort: number = ActivityLog.DEFAULT_PORT;

/** Options for {@link layer}. */
export interface Options {
  /** The port, {@link defaultPort} by default. */
  readonly port?: number | undefined;
  /** The entries kept per session, a positive integer; 1,000 by default. */
  readonly size?: number | undefined;
  /** How many closed sessions are kept, a non-negative integer; 5 by default. */
  readonly keep?: number | undefined;
  /**
   * Whether the action tools (`force_pull`, `force_push`, `set_offline`,
   * `mutate`) are served. Off by default; a page answers them only when its
   * agent was also given `actions: true`.
   */
  readonly actions?: boolean | undefined;
  /** How long a page has to answer a live request; 10 seconds by default. */
  readonly timeout?: Duration.Input | undefined;
}

/** The server URL for these options; add `/mcp` for the MCP endpoint. */
export const url = (options?: Pick<Options, "port">): string =>
  `http://127.0.0.1:${options?.port ?? defaultPort}`;

const loopbackHosts = HashSet.make("localhost", "127.0.0.1", "[::1]", "::1");

/** Whether a WebSocket's `Origin` may connect: absent (not a browser), or a loopback page. */
export const isLoopbackOrigin = (origin: string | undefined): boolean =>
  origin === undefined ||
  Option.exists(
    Option.liftThrowable((value: string) => new URL(value).hostname)(origin),
    (hostname) => HashSet.has(loopbackHosts, hostname) || hostname.endsWith(".localhost")
  );

/** A connected page: the sessions and clients it answers for, and how to ask it. */
interface Page {
  sessions: ReadonlyArray<string>;
  clientIds: ReadonlyArray<string>;
  readonly ask: Tools.Ask;
}

/** Upgrade a request from a loopback origin to a WebSocket and run `serve` on it; refuse others. */
const upgrade = <E>(serve: (socket: Socket.Socket) => Effect.Effect<void, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isLoopbackOrigin(request.headers["origin"])) {
      return HttpServerResponse.empty({ status: 403 });
    }
    const socket = yield* request.upgrade;
    yield* Effect.ignore(serve(socket));

    return HttpServerResponse.empty();
  }).pipe(Effect.scoped);

const reply = Schema.decodeUnknownOption(Schema.String);

/** The defect {@link make} dies with for a `size` or `keep` out of range. */
class InvalidOption extends Schema.TaggedError<InvalidOption, { readonly brand: unique symbol }>()(
  "InvalidOption",
  { message: Schema.String }
) {}

// `size` must be a positive integer and `keep` a non-negative one.
const checkCount = (name: string, value: number, least: number): Effect.Effect<number> =>
  Number.isInteger(value) && value >= least
    ? Effect.succeed(value)
    : Effect.die(
        new InvalidOption({
          message: `DevtoolsServer: ${name} must be an integer of at least ${least}, got ${value}`,
        })
      );

/** The server's state and routes, without the HTTP listener: what {@link layer} serves. */
export const make = Effect.fnUntraced(function* (options?: Options) {
  const sessions = yield* Sessions.make({
    size: yield* checkCount("size", options?.size ?? 1000, 1),
    keepClosed: yield* checkCount("keep", options?.keep ?? 5, 0),
  });
  const pages = new Set<Page>();
  const pageRevision = yield* SubscriptionRef.make(0);
  const timeout = Duration.fromInputUnsafe(options?.timeout ?? Duration.seconds(10));
  const pagesChanged = SubscriptionRef.update(pageRevision, (count) => count + 1);

  const log = HttpRouter.add(
    "GET",
    "/log",
    upgrade((socket) => {
      const seen = new Set<string>();
      return Effect.gen(function* () {
        const pull = yield* Socket.readerString(socket);
        return yield* Effect.forever(
          Effect.map(pull, (chunks) =>
            Array.forEach(chunks, (chunk) =>
              Option.match(ActivityLog.decodeWire(chunk), {
                onNone: () => undefined,
                onSome: (wire) => {
                  seen.add(wire.session);
                  sessions.ingest(wire);
                },
              })
            )
          )
        );
      }).pipe(
        Effect.ensuring(Effect.sync(() => seen.forEach((session) => sessions.disconnect(session))))
      );
    })
  );

  const control = HttpRouter.add(
    "GET",
    "/control",
    upgrade((socket) =>
      Effect.gen(function* () {
        const pending = new Map<number, Deferred.Deferred<Schema.Json, string>>();
        let next = 0;
        const writer = yield* socket.writer;
        const pull = yield* Socket.readerString(socket);
        const ask: Tools.Ask = (request) =>
          Effect.suspend(() => {
            next += 1;
            const id = next;
            return Effect.gen(function* () {
              const answer = yield* Deferred.make<Schema.Json, string>();
              pending.set(id, answer);
              const text = yield* Effect.orDie(Control.encodeToPage({ id, request }));
              yield* writer
                .write(text)
                .pipe(Effect.mapError(() => "The page's control connection is closed."));
              return yield* Deferred.await(answer).pipe(
                Effect.timeoutOrElse({
                  duration: timeout,
                  orElse: () =>
                    Effect.fail(`The page did not answer within ${Duration.format(timeout)}.`),
                })
              );
            }).pipe(Effect.ensuring(Effect.sync(() => pending.delete(id))));
          });
        const page: Page = { sessions: [], clientIds: [], ask };
        pages.add(page);
        yield* Effect.addFinalizer(() =>
          Effect.forEach(pending.values(), (answer) => Deferred.fail(answer, "The page closed."), {
            concurrency: 1,
            discard: true,
          }).pipe(
            Effect.andThen(Effect.sync(() => pages.delete(page))),
            Effect.andThen(pagesChanged)
          )
        );
        const received = (frame: Control.ToServer) =>
          Match.valueTags(frame, {
            State: (state) => {
              page.sessions = state.sessions;
              page.clientIds = state.clientIds;
              return pagesChanged;
            },
            Reply: (answered) =>
              Option.match(Option.fromNullishOr(pending.get(answered.id)), {
                onNone: () => Effect.void,
                onSome: (answer) =>
                  answered.ok
                    ? Deferred.succeed(answer, answered.value)
                    : Deferred.fail(
                        answer,
                        Option.getOrElse(reply(answered.value), () => "The page failed.")
                      ),
              }),
          });
        return yield* Effect.forever(
          Effect.flatMap(pull, (chunks) =>
            Effect.forEach(
              chunks,
              (chunk) =>
                Option.match(Control.decodeToServer(chunk), {
                  onNone: () => Effect.void,
                  onSome: received,
                }),
              { concurrency: 1, discard: true }
            )
          )
        );
      })
    )
  );

  const pageOf = (session: string) =>
    Effect.map(sessions.list, (list) => {
      const clientId = Array.findFirst(list, (info) => info.session === session).pipe(
        Option.flatMap((info) => Option.fromNullishOr(info.clientId))
      );
      return Array.findLast(
        Array.fromIterable(pages),
        (page) =>
          page.sessions.includes(session) ||
          Option.exists(clientId, (id) => page.clientIds.includes(id))
      ).pipe(Option.map((page) => page.ask));
    });

  const revision = Effect.zipWith(
    sessions.revision,
    SubscriptionRef.get(pageRevision),
    (left, right) => left + right
  );

  const backend: Tools.Backend = {
    actions: options?.actions === true,
    sessions: sessions.list,
    entries: sessions.entries,
    linked: (session, seq) =>
      Effect.map(
        Effect.all([sessions.handledBy(session, seq), sessions.pushOf(session, seq)], {
          concurrency: 1,
        }),
        Array.flatten
      ),
    page: pageOf,
    revision,
    changedSince: (after) =>
      Stream.merge(sessions.changes, SubscriptionRef.changes(pageRevision)).pipe(
        Stream.mapEffect(() => revision),
        Stream.filter((count) => count > after),
        Stream.runHead,
        Effect.asVoid
      ),
  };

  const registrations = (
    backend.actions ? McpServer.toolkit(Tools.Tools) : McpServer.toolkit(Tools.ReadTools)
  ).pipe(Layer.provide(Tools.handlers(backend)));

  const mcp = McpServer.layerHttp({
    name: "legation-devtools",
    version: packageJson.version,
    instructions: Tools.instructions,
    path: "/mcp",
    protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26],
    registrations,
    // `layerHttp` fails only on an invalid `path` or protocol list, both fixed here.
  }).pipe(Layer.orDie);

  const home = HttpRouter.add(
    "GET",
    "/",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // A page whose own domain resolves to loopback (DNS rebinding) sends no `Origin`
      // here, but its `Host` is that domain.
      if (!isLoopbackOrigin(`http://${request.headers["host"] ?? "localhost"}`)) {
        return HttpServerResponse.empty({ status: 403 });
      }
      const list = yield* sessions.list;

      return HttpServerResponse.text(
        [
          "Legation devtools server.",
          "MCP (Streamable HTTP): /mcp",
          `Sessions: ${Array.match(list, {
            onEmpty: () => "none yet",
            onNonEmpty: (held) =>
              Array.map(
                held,
                (info) =>
                  `${info.session} (${info.host ?? "unknown"}${info.connected ? "" : ", closed"})`
              ).join(", "),
          })}`,
          "",
        ].join("\n")
      );
    })
  );

  return { sessions, backend, routes: Layer.mergeAll(log, control, home, mcp) };
});

/**
 * Serves `/mcp`, `/log`, `/control` and a plain status page on `127.0.0.1`
 * at `port`, for the layer's lifetime.
 *
 * It listens on loopback only and has no option to listen elsewhere. `/mcp`
 * refuses requests that carry an `Origin` header, and the WebSocket routes
 * accept only loopback origins, so a web page can neither reach the tools
 * nor pose as an app. There is no token: any local user can connect, as
 * they can to a Vite dev server.
 */
export const layer = (options?: Options): Layer.Layer<never, HttpServerError.ServeError> =>
  Layer.unwrap(
    Effect.map(make(options), ({ routes }) =>
      HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provide(loopback(options?.port ?? defaultPort))
      )
    )
  );
