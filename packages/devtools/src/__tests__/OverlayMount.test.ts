// @vitest-environment jsdom
/**
 * Overlay.mount in a DOM: the iframe it adds, the preferences it reads and
 * saves, and its removal when the scope closes.
 */
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Devtools from "../Devtools.js";
import * as Overlay from "../Overlay.js";

const STORAGE_KEY = "@thomasfosterau/legation-devtools/overlay";

const core: Devtools.DevtoolsCore = {
  mutationStates: Stream.never,
  subscriptions: Effect.succeed([]),
  cookie: Effect.undefined,
  collections: Effect.succeed([]),
  events: Stream.never,
  syncFailures: Effect.succeed([]),
  activity: Stream.never,
  forcePush: Effect.void,
  forcePull: Effect.void,
  dropSubscription: () => Effect.void,
  clearStore: Effect.void,
  rows: () => Effect.succeed([]),
  storedRows: () => Effect.succeed([]),
  mutate: () => Effect.void,
  rowsAt: () => Effect.succeed([]),
  reads: Stream.empty,
};

const frame = (): Option.Option<HTMLIFrameElement> =>
  Option.fromNullishOr(document.querySelector<HTMLIFrameElement>("iframe[data-legation-devtools]"));

const styleOf = (): string =>
  Option.getOrElse(
    Option.flatMapNullishOr(frame(), (element) => element.getAttribute("style")),
    () => ""
  );

const inFrame = (selector: string): Option.Option<Element> =>
  Option.flatMapNullishOr(frame(), (element) => element.contentDocument?.querySelector(selector));

const Saved = Schema.fromJsonString(
  Schema.Struct({ isOpen: Schema.Boolean, position: Schema.String })
);

/** Wait for the view to render: the host draws on the next frames. */
const rendered = (check: () => boolean) =>
  Effect.suspend(() => (check() ? Effect.void : Effect.fail("not rendered yet"))).pipe(
    Effect.retry({ schedule: Schedule.spaced("5 millis"), times: 400 }),
    Effect.orDie
  );

afterEach(() => {
  window.localStorage.clear();
});

describe("Overlay.mount", () => {
  it.live("adds the launcher in an iframe and removes it with the scope", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Overlay.mount(core, { position: "TopLeft" });
          expect(styleOf()).toContain("top:12px;left:12px;");
          yield* rendered(() => Option.isSome(inFrame(".launcher")));
          expect(Option.map(inFrame(".launcher"), (launcher) => launcher.textContent)).toEqual(
            Option.some("Legation")
          );
        })
      );
      expect(Option.isNone(frame())).toBe(true);
    })
  );

  it.live("opens where an earlier page load left it, and saves a new corner", () =>
    Effect.scoped(
      Effect.gen(function* () {
        window.localStorage.setItem(
          STORAGE_KEY,
          yield* Schema.encodeEffect(Saved)({ isOpen: true, position: "BottomLeft" })
        );
        yield* Overlay.mount(core, { position: "TopRight" });
        expect(styleOf()).toContain("bottom:12px;left:12px;");
        yield* rendered(() => Option.isSome(inFrame("select[aria-label='Corner']")));
        const corner = inFrame("select[aria-label='Corner']");
        expect(Option.isSome(corner)).toBe(true);
        Option.map(corner, (select) => {
          Reflect.set(select, "value", "TopRight");
          select.dispatchEvent(
            new (select.ownerDocument.defaultView?.Event ?? Event)("change", { bubbles: true })
          );
        });
        yield* rendered(() => styleOf().includes("top:12px;right:12px;"));
        expect(styleOf()).toContain("top:12px;right:12px;");
        expect(
          yield* Schema.decodeUnknownEffect(Saved)(window.localStorage.getItem(STORAGE_KEY))
        ).toEqual({
          isOpen: true,
          position: "TopRight",
        });
      })
    )
  );

  it.live("ignores saved preferences it can't read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        window.localStorage.setItem(STORAGE_KEY, "{not json");
        yield* Overlay.mount(core);
        expect(styleOf()).toContain("bottom:12px;right:12px;");
      })
    )
  );
});
