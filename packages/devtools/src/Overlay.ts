/**
 * Overlay: the devtools in a corner of the page, as Effect UI's devtools
 * overlay. An Effect UI component in an iframe of its own, so the page's
 * styles and listeners never reach it. Browser only; mount it in development.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as MessageLog from "effect/ui/MessageLog";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { ActivityLog, ClientStore } from "@thomasfosterau/legation";
import { ClientEngine } from "@thomasfosterau/legation/internal";
import * as Devtools from "./Devtools.js";
import * as OverlayView from "./OverlayView.js";
import { styles } from "./OverlayStyles.js";

/** The corner of the page the overlay sits in. */
export type Position = OverlayView.Position;

/** A rule that stops an entry being shown: see {@link Options.exclude}. */
export type Exclusion = OverlayView.Exclusion;

/** Options for {@link mount} and {@link layer}. */
export interface Options {
  /** The corner the launcher starts in, `"BottomRight"` by default; the panel remembers a later choice. */
  readonly position?: Position;
  /** How many activity entries the timeline keeps, 1,000 by default. */
  readonly size?: number;
  /**
   * Entries the timeline never shows: an entry `_tag` such as `"PokeReceived"`,
   * or a rule matching a `tag`, a `collection`, or both.
   */
  readonly exclude?: ReadonlyArray<string | Exclusion>;
}

const STORAGE_KEY = "@thomasfosterau/legation-devtools/overlay";

const Saved = Schema.fromJsonString(
  Schema.Struct({ isOpen: Schema.Boolean, position: OverlayView.Position })
);
const decodeSaved = Schema.decodeUnknownOption(Saved);
const encodeSaved = Schema.encodeOption(Saved);

/** The open state and corner saved by an earlier page load, if storage allows it. */
const loadPreferences = (): Option.Option<typeof Saved.Type> =>
  Option.flatMap(
    Result.getSuccess(Result.try(() => window.localStorage.getItem(STORAGE_KEY))),
    (raw) => (raw === null ? Option.none() : decodeSaved(raw))
  );

const savePreferences = (saved: typeof Saved.Type): void => {
  Option.map(encodeSaved(saved), (raw) =>
    Result.try(() => window.localStorage.setItem(STORAGE_KEY, raw))
  );
};

const corners: Record<Position, string> = {
  TopLeft: "top:12px;left:12px;",
  TopRight: "top:12px;right:12px;",
  BottomLeft: "bottom:12px;left:12px;",
  BottomRight: "bottom:12px;right:12px;",
};

/** The iframe's own style: fixed in a corner, sized to what it holds. */
const frameStyle = (position: Position): string =>
  "position:fixed;" +
  corners[position] +
  "z-index:2147483000;border:0;margin:0;padding:0;width:0;height:0;overflow:hidden;" +
  "background:transparent;color-scheme:light dark;border-radius:10px;" +
  "box-shadow:0 8px 28px light-dark(rgb(0 0 0 / .14), rgb(0 0 0 / .5))";

/** Add the overlay's iframe to the page for the scope's lifetime, and resolve its container. */
const openFrame = (position: Position): Effect.Effect<HTMLIFrameElement, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<HTMLIFrameElement>((resume) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("data-legation-devtools", "");
      frame.title = "Legation devtools";
      frame.setAttribute("style", frameStyle(position));
      // Written once the blank frame has loaded, rather than as `srcdoc`, so
      // the document is ready as soon as this resumes, in every DOM.
      frame.addEventListener(
        "load",
        () => {
          const inner = frame.contentDocument;
          inner?.open();
          inner?.write(
            '<!doctype html><html><head><meta charset="utf-8"><style>' +
              styles +
              '</style></head><body><div id="root"></div></body></html>'
          );
          inner?.close();
          resume(Effect.succeed(frame));
        },
        { once: true }
      );
      document.body.appendChild(frame);
    }),
    (frame) => Effect.sync(() => frame.remove())
  );

/**
 * Keep the iframe the size of the launcher or panel it holds, and tell the
 * panel the page's viewport size, which the iframe's own viewport is not.
 */
const fitFrame = (
  frame: HTMLIFrameElement,
  container: HTMLElement
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const root = container.ownerDocument.documentElement;
    const viewport = () => {
      root.style.setProperty("--vw", `${window.innerWidth}px`);
      root.style.setProperty("--vh", `${window.innerHeight}px`);
    };
    viewport();
    yield* Effect.acquireRelease(
      Effect.sync(() => window.addEventListener("resize", viewport)),
      () => Effect.sync(() => window.removeEventListener("resize", viewport))
    );
    // The frame's own `ResizeObserver`: one from the page does not observe
    // an element in another document.
    const Observer = Option.flatMapNullishOr(
      Option.fromNullishOr(container.ownerDocument.defaultView),
      (inner) => inner.ResizeObserver
    );
    if (Option.isNone(Observer)) return;
    const InnerObserver = Observer.value;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new InnerObserver(() => {
          frame.style.width = `${container.offsetWidth}px`;
          frame.style.height = `${container.offsetHeight}px`;
        });
        observer.observe(container);
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect())
    );
  });

/** Move the iframe to `position`, keeping its size. */
const place = (frame: HTMLIFrameElement, position: Position): void => {
  const { width, height } = frame.style;
  frame.setAttribute("style", frameStyle(position));
  frame.style.width = width;
  frame.style.height = height;
};

/**
 * Mount the overlay over `core` for the scope's lifetime: a launcher in a
 * corner that opens the panel. Its iframe is added to the end of
 * `document.body` and removed when the scope closes. Browser only.
 */
export const mount = (
  core: Devtools.DevtoolsCore,
  options?: Options
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const settings = settingsOf(loadPreferences(), options ?? {});
    const frame = yield* openFrame(settings.position);
    const container = Option.fromNullishOr(frame.contentDocument?.getElementById("root"));
    if (Option.isNone(container)) return;
    yield* mountIn(frame, container.value, core, settings);
  });

/** The view's settings: the options, with the open state and corner a page load saved. */
const settingsOf = (
  saved: Option.Option<typeof Saved.Type>,
  options: Options
): OverlayView.Settings => ({
  size: Math.max(1, options.size ?? ActivityLog.DEFAULT_SIZE),
  exclude: options.exclude ?? [],
  ...Option.getOrElse(saved, () => ({
    isOpen: false,
    position: options.position ?? "BottomRight",
  })),
});

/** Size the frame to its content and run the view in `container`. */
const mountIn = (
  frame: HTMLIFrameElement,
  container: HTMLElement,
  core: Devtools.DevtoolsCore,
  settings: OverlayView.Settings
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    yield* fitFrame(frame, container);
    yield* BrowserHost.mountEffect(OverlayView.Overlay, { core, settings }, container, {
      head: false,
    }).pipe(
      // The overlay never records its own updates to an app's Effect UI devtools.
      Effect.provideService(MessageLog.MessageLog, MessageLog.noop),
      Effect.provideService(OverlayView.Core, core),
      Effect.provideService(OverlayView.Preferences, {
        save: (preferences) => {
          place(frame, preferences.position);
          savePreferences(preferences);
        },
      })
    );
  });

/**
 * The overlay as a Layer over the engine and store in context, reading the
 * activity log's `MemoryLog` when one is provided (`ActivityLog.layerMemory`,
 * which must also reach the engine). Provide it only in development, such as
 * `import.meta.env.DEV ? Overlay.layer() : Layer.empty`. Browser only.
 */
export const layer = (
  options?: Options & Pick<Devtools.DevtoolsOptions, "offline">
): Layer.Layer<never, never, ClientEngine.ClientEngine | ClientStore.ClientStore> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const engine = yield* ClientEngine.ClientEngine;
      const store = yield* ClientStore.ClientStore;
      const log = yield* Effect.serviceOption(ActivityLog.MemoryLog);
      const core = Devtools.make(
        engine,
        store,
        Option.match(log, {
          onNone: () => options,
          onSome: (memory): Devtools.DevtoolsOptions => ({ ...options, log: memory }),
        })
      );
      yield* mount(core, options);
    })
  );
