/**
 * The bridge to WebMCP's `document.modelContext`: a browser API whose tools
 * take and return untyped JSON through promises, so this module adapts the
 * toolkit to it at that edge.
 */
import * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tools from "./tools.js";

/** A tool as WebMCP's `registerTool` takes it. */
export interface ModelContextTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: object | undefined;
  readonly annotations?:
    | {
        readonly readOnlyHint?: boolean | undefined;
        readonly consequentialHint?: boolean | undefined;
        readonly debugging?: boolean | undefined;
      }
    | undefined;
  readonly execute: (
    input: unknown,
    client?: { readonly signal?: AbortSignal | undefined }
  ) => Promise<unknown>;
}

/** The part of WebMCP's `document.modelContext` the tools use. */
export interface ModelContext {
  readonly registerTool: (
    tool: ModelContextTool,
    options?: { readonly signal?: AbortSignal | undefined }
  ) => unknown;
}

const hasRegisterTool = (value: unknown): value is ModelContext =>
  Predicate.hasProperty(value, "registerTool") && Predicate.isFunction(value.registerTool);

/** The page's `document.modelContext`, when the browser offers WebMCP. */
export const modelContext = (): Option.Option<ModelContext> =>
  Predicate.isUndefined(globalThis.document)
    ? Option.none()
    : Option.liftPredicate(
        Predicate.hasProperty(globalThis.document, "modelContext")
          ? globalThis.document.modelContext
          : undefined,
        hasRegisterTool
      );

const messageOf = (error: unknown): string =>
  Predicate.hasProperty(error, "message") ? String(error.message) : String(error);

const resultOf = (output: unknown): unknown =>
  Predicate.hasProperty(output, "result") ? output.result : undefined;

/** An abort, as WebMCP expects a cancelled `execute` to reject. */
const aborted = () => Promise.reject(new DOMException("The operation was aborted.", "AbortError"));

/** A tool's `execute`: runs its handler with `run`, cancelled with `closed` or the caller's signal. */
const executor =
  (
    toolkit: Toolkit.WithHandler<typeof Tools.Tools.tools>,
    name: string,
    run: <A, E>(
      effect: Effect.Effect<A, E>,
      options: { readonly signal: AbortSignal }
    ) => Promise<Exit.Exit<A, E>>,
    closed: AbortSignal
  ): ModelContextTool["execute"] =>
  async (input, client) => {
    const exit = await run(
      // SAFETY: `name` is a key of the toolkit, and the handler decodes `input` with its Schema.
      toolkit.handle(name as never, (input ?? {}) as never).pipe(Effect.flatMap(Stream.runLast)),
      { signal: client?.signal === undefined ? closed : AbortSignal.any([closed, client.signal]) }
    );
    if (Exit.isSuccess(exit)) {
      return Option.match(exit.value, {
        onNone: () => undefined,
        onSome: (last) => resultOf(last.result),
      });
    }
    if (Cause.hasInterruptsOnly(exit.cause)) return aborted();
    // Chromium replaces a rejected execute's error with a generic one, so failures go in the payload.
    return { isError: true, error: messageOf(Cause.squash(exit.cause)) };
  };

/**
 * Register each tool of a handled toolkit with `context`, prefixed
 * `legation_` and marked `debugging`, until the scope closes; the action
 * tools only when `actions` is on.
 */
export const register: (
  context: ModelContext,
  toolkit: Toolkit.WithHandler<typeof Tools.Tools.tools>,
  actions: boolean
) => Effect.Effect<void, never, Scope.Scope> = Effect.fnUntraced(function* (
  context: ModelContext,
  toolkit: Toolkit.WithHandler<typeof Tools.Tools.tools>,
  actions: boolean
): Effect.fn.Return<void, never, Scope.Scope> {
  const services = yield* Effect.context();
  const closed = yield* Effect.abortSignal;
  const run = Effect.runPromiseExitWith(services);
  const tools = Record.values(toolkit.tools).filter(
    (tool) => actions || !Tools.actionNames.includes(tool.name)
  );
  yield* Effect.forEach(
    tools,
    (tool) =>
      Effect.try({
        try: () =>
          context.registerTool(
            {
              name: `legation_${tool.name}`,
              description: Tool.getDescription(tool) ?? "",
              inputSchema: Tool.getJsonSchema(tool),
              annotations: {
                debugging: true,
                readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
                consequentialHint: Context.get(tool.annotations, Tool.Destructive),
              },
              execute: executor(toolkit, tool.name, run, closed),
            },
            { signal: closed }
          ),
        catch: messageOf,
      }).pipe(
        Effect.catch((error) =>
          Effect.logDebug(`legation-devtools: WebMCP refused ${tool.name}`, error)
        )
      ),
    { concurrency: 1, discard: true }
  );
});
