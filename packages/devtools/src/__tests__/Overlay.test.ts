/**
 * The overlay's component, driven headlessly: HtmlScene runs `update` and the
 * view but no Subscription or Command, so a step stands in for each.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import * as Component from "effect/ui/Component";
import { Locator } from "effect/ui/testing";
import type { ActivityLog } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import type * as Devtools from "../Devtools.js";
import * as OverlayView from "../OverlayView.js";

const { LoadRows, OverlayMessage, RunAction, SavePreferences } = OverlayView;

// A scene runs no Subscription or Command, so nothing reads the core.
const core: Devtools.DevtoolsCore = {
  mutationStates: Stream.empty,
  subscriptions: Effect.succeed([]),
  cookie: Effect.undefined,
  collections: Effect.succeed([]),
  events: Stream.empty,
  syncFailures: Effect.succeed([]),
  activity: Stream.empty,
  forcePush: Effect.void,
  forcePull: Effect.void,
  dropSubscription: () => Effect.void,
  clearStore: Effect.void,
  rows: () => Effect.succeed([]),
};

const settings = (overrides: Partial<OverlayView.Settings> = {}): OverlayView.Settings => ({
  size: 100,
  exclude: [],
  isOpen: false,
  position: "BottomRight",
  ...overrides,
});

const journaled = (seq: number): ActivityLog.Entry => ({
  _tag: "MutationJournaled",
  seq,
  at: 0,
  clientId: "client-a",
  mutationId: seq,
});

const pulled = (seq: number, collection: string, cause = 0): ActivityLog.Entry => ({
  _tag: "PullCompleted",
  seq,
  at: 0,
  cause,
  ops: 1,
  collections: [collection],
  rows: [{ collection, id: Protocol.RowId.make("1") }],
});

const failed = (seq: number): ActivityLog.Entry => ({
  _tag: "SyncFailed",
  seq,
  at: 0,
  operation: "pull",
  error: { _tag: "TransportError", message: "offline" },
});

const recorded = (entry: ActivityLog.Entry) => OverlayMessage.Recorded({ entry });

const button = (name: string) => HtmlLocator.role("button", { name });
const rows = HtmlLocator.role("listitem");

describe("OverlayView", () => {
  it("files entries by kind and names their collections", () => {
    expect(OverlayView.kindOf(failed(1))).toBe("problems");
    expect(OverlayView.kindOf(journaled(1))).toBe("mutations");
    expect(OverlayView.kindOf(pulled(1, "todos"))).toBe("sync");
    expect(OverlayView.collectionsOf(pulled(1, "todos"))).toEqual(["todos"]);
    expect(OverlayView.collectionsOf(journaled(1))).toEqual([]);
  });

  it("excludes by tag, by collection, or both, and an empty rule excludes nothing", () => {
    expect(OverlayView.shown(["PullCompleted"], pulled(1, "todos"))).toBe(false);
    expect(OverlayView.shown([{ collection: "todos" }], pulled(1, "todos"))).toBe(false);
    expect(OverlayView.shown([{ collection: "lists" }], pulled(1, "todos"))).toBe(true);
    expect(
      OverlayView.shown([{ tag: "PullCompleted", collection: "lists" }], pulled(1, "todos"))
    ).toBe(true);
    expect(OverlayView.shown([{}], pulled(1, "todos"))).toBe(true);
  });

  it.effect("opening the launcher shows the panel and saves the open state", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, { core, settings: settings() });
      s.expect(HtmlLocator.role("dialog")).toBeAbsent();
      s.click(button("Open the Legation devtools"))
        .expectExact(SavePreferences.make({ isOpen: true, position: "BottomRight" }))
        .resolve(SavePreferences, Component.noop)
        .expect(HtmlLocator.role("dialog", { name: "Legation devtools" }))
        .toExist();
      s.change(HtmlLocator.role("combobox", { name: "Corner" }), "TopLeft")
        .expectExact(SavePreferences.make({ isOpen: true, position: "TopLeft" }))
        .resolve(SavePreferences, Component.noop);
    }).pipe(Effect.scoped)
  );

  it.effect("counts failures on the launcher while the panel is closed", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, { core, settings: settings() });
      s.subscription("legation/activity", recorded(journaled(1)))
        .subscription("legation/activity", recorded(failed(2)))
        .subscription("legation/activity", recorded(failed(3)))
        .expect(Locator.className("alert"))
        .toHaveText("2");
      s.click(button("Open the Legation devtools")).resolve(SavePreferences, Component.noop);
      s.click(button("Close the devtools"))
        .resolve(SavePreferences, Component.noop)
        .expect(Locator.className("alert"))
        .toBeAbsent();
    }).pipe(Effect.scoped)
  );

  it.effect("filters the timeline by kind and collection, newest first", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, {
        core,
        settings: settings({ isOpen: true }),
      });
      s.subscription("legation/activity", recorded(journaled(1)))
        .subscription("legation/activity", recorded(pulled(2, "todos")))
        .subscription("legation/activity", recorded(pulled(3, "lists")))
        .expect(rows)
        .toHaveCount(3);
      expect(s.all(rows).map(Locator.textOf)[0]).toContain("#3");
      s.change(HtmlLocator.role("combobox", { name: "Kind" }), "sync")
        .expect(rows)
        .toHaveCount(2);
      s.type(HtmlLocator.role("searchbox", { name: "Collection" }), "todo")
        .expect(rows)
        .toHaveCount(1);
    }).pipe(Effect.scoped)
  );

  it.effect("drops excluded entries and keeps only the newest `size`", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, {
        core,
        settings: settings({ isOpen: true, size: 2, exclude: ["MutationJournaled"] }),
      });
      s.subscription("legation/activity", recorded(journaled(1)))
        .subscription("legation/activity", recorded(pulled(2, "todos")))
        .subscription("legation/activity", recorded(pulled(3, "todos")))
        .subscription("legation/activity", recorded(pulled(4, "todos")))
        .expect(rows)
        .toHaveCount(2)
        .check(() => {
          expect(s.all(rows).map(Locator.textOf)).toEqual([
            expect.stringContaining("#4"),
            expect.stringContaining("#3"),
          ]);
        });
    }).pipe(Effect.scoped)
  );

  it.effect("an entry's detail links to its cause and lists its chain", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, {
        core,
        settings: settings({ isOpen: true }),
      });
      s.subscription("legation/activity", recorded(journaled(1)))
        .subscription("legation/activity", recorded(pulled(2, "todos", 1)))
        .subscription("legation/activity", recorded(pulled(3, "lists")))
        .click(HtmlLocator.role("button", { name: /^#1\s*MutationJournaled/ }))
        .expect(button("#2 PullCompleted"))
        .toExist()
        .expect(button("#3 PullCompleted"))
        .toBeAbsent();
      s.click(button("#2 PullCompleted"))
        .expect(HtmlLocator.role("region", { name: "Entry #2" }))
        .toExist()
        .click(button("#1"))
        .expect(HtmlLocator.role("region", { name: "Entry #1" }))
        .toExist();
    }).pipe(Effect.scoped)
  );

  it.effect("clearing the store waits for a confirm, then reports how it ended", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, {
        core,
        settings: settings({ isOpen: true }),
      });
      s.click(button("Actions"))
        .click(button("Clear the store…"))
        .expectNone()
        .click(button("Cancel"))
        .expect(button("Clear the store"))
        .toBeAbsent();
      s.click(button("Clear the store…"))
        .click(button("Clear the store"))
        .expectExact(RunAction.make({ action: { _tag: "ClearStore" } }))
        .resolve(RunAction, OverlayMessage.ActionEnded({ status: "Cleared the store" }))
        .expect(HtmlLocator.role("status"))
        .toHaveText("Cleared the store");
    }).pipe(Effect.scoped)
  );

  it.effect("the Rows tab shows each row, its server value and the mutations still on it", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, {
        core,
        settings: settings({ isOpen: true }),
      });
      s.subscription(
        "legation/snapshot",
        OverlayMessage.Refreshed({
          snapshot: {
            subscriptions: [],
            collections: [{ name: "todos", rowCount: 1 }],
            cookie: null,
            offline: null,
          },
        })
      )
        .subscription("legation/activity", recorded(journaled(1)))
        .subscription(
          "legation/activity",
          recorded({
            _tag: "RowsRevealed",
            seq: 2,
            at: 0,
            cause: 1,
            rows: [{ collection: "todos", id: Protocol.RowId.make("a") }],
          })
        )
        .click(button("Rows"))
        .expectExact(LoadRows.make({ collection: "todos" }))
        .resolve(
          LoadRows,
          OverlayMessage.RowsLoaded({
            collection: "todos",
            rows: [
              { id: "a", confirmed: Option.none(), current: Option.some('{"id":"a"}') },
              { id: "b", confirmed: Option.some('{"id":"b"}'), current: Option.some('{"id":"b"}') },
            ],
          })
        )
        .expect(HtmlLocator.role("listitem", { name: "Row a" }))
        .toHaveText(/Not on the server yet.*Pending: #1/)
        .expect(HtmlLocator.role("listitem", { name: "Row b" }))
        .toHaveText('b {"id":"b"}');
      s.subscription("legation/activity", recorded(pulled(3, "todos")))
        .subscription(
          "legation/activity",
          recorded({
            _tag: "PullCompleted",
            seq: 4,
            at: 0,
            ops: 1,
            collections: ["todos"],
            rows: [{ collection: "todos", id: Protocol.RowId.make("a") }],
            confirmed: [1],
          })
        )
        .click(button("Reload"))
        .resolve(
          LoadRows,
          OverlayMessage.RowsLoaded({
            collection: "todos",
            rows: [
              { id: "a", confirmed: Option.some('{"id":"a"}'), current: Option.some('{"id":"a"}') },
            ],
          })
        )
        .expect(HtmlLocator.role("listitem", { name: "Row a" }))
        .toHaveText('a {"id":"a"}');
    }).pipe(Effect.scoped)
  );

  it.effect("an entry's rows open the Rows tab on that row, and a failed read says so", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OverlayView.Overlay, {
        core,
        settings: settings({ isOpen: true }),
      });
      s.subscription("legation/activity", recorded(pulled(1, "todos")))
        .click(HtmlLocator.role("button", { name: /^#1\s*PullCompleted/ }))
        .click(button("todos/1"))
        .expectExact(LoadRows.make({ collection: "todos" }))
        .resolve(LoadRows, OverlayMessage.RowsFailed({ collection: "todos", message: "offline" }))
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Could not read the rows: offline");
      s.click(button("Reload"))
        .resolve(
          LoadRows,
          OverlayMessage.RowsLoaded({
            collection: "todos",
            rows: [{ id: "1", confirmed: Option.some("{}"), current: Option.some("{}") }],
          })
        )
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent()
        .expect(Locator.className("focused"))
        .toHaveText("1 {}");
    }).pipe(Effect.scoped)
  );
});

describe("OverlayView.endedBy", () => {
  it.effect("reports a defect as a failure, so a Command never takes the overlay down", () =>
    Effect.gen(function* () {
      const ended = OverlayView.endedBy(
        () => OverlayMessage.ActionEnded({ status: "done" }),
        (message) => OverlayMessage.ActionEnded({ status: `Failed: ${message}` })
      );
      expect(yield* ended(Effect.fail({ message: "offline" }))).toEqual(
        OverlayMessage.ActionEnded({ status: "Failed: offline" })
      );
      const died = yield* ended(Effect.die("boom"));
      expect(died).toEqual(
        OverlayMessage.ActionEnded({ status: expect.stringMatching(/^Failed: .*boom/) })
      );
    })
  );
});
