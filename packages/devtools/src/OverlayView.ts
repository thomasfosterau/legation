/**
 * OverlayView: the devtools overlay as an Effect UI component, mounted by
 * `Overlay` in an iframe of its own. Its data arrives through Subscriptions
 * over a {@link Devtools.DevtoolsCore}, and its actions run as one Command.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import * as HtmlComponent from "effect/ui/html/Html";
import { ActivityLog } from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import type * as Devtools from "./Devtools.js";

// ─── Options ──────────────────────────────────────────────────────────

/** The corner of the page the overlay sits in. */
export const Position = Schema.Literals(["TopLeft", "TopRight", "BottomLeft", "BottomRight"]);

/** The corner of the page the overlay sits in. */
export type Position = typeof Position.Type;

/**
 * A rule that stops an entry being shown: every entry of a `_tag`, every
 * entry naming a `collection`, or both at once.
 */
export interface Exclusion {
  readonly tag?: string;
  readonly collection?: string;
}

/** What the view needs beside the core: settings fixed when the overlay mounts. */
export interface Settings {
  readonly size: number;
  readonly exclude: ReadonlyArray<string | Exclusion>;
  readonly isOpen: boolean;
  readonly position: Position;
}

// ─── Entries ──────────────────────────────────────────────────────────

type Entry = ActivityLog.Entry;

/** The kinds the timeline filters by, each a set of entry tags. */
const Kind = Schema.Literals(["all", "mutations", "sync", "reads", "problems"]);
type Kind = typeof Kind.Type;

const kindLabels: ReadonlyArray<readonly [Kind, string]> = [
  ["all", "Everything"],
  ["mutations", "Mutations"],
  ["sync", "Sync"],
  ["reads", "Reads"],
  ["problems", "Failures"],
];

/** The entries that count as failures: the launcher's badge and the Failures filter. */
const failureTags: ReadonlyArray<string> = [
  "SyncFailed",
  "MutationRejected",
  "ProblemReported",
  "UpdateNeeded",
];

/** The kind an entry belongs to, besides `all`. */
export const kindOf = (entry: Entry): Kind => {
  if (Arr.contains(failureTags, entry._tag)) return "problems";
  if (entry._tag.startsWith("Mutation")) return "mutations";
  if (entry._tag.startsWith("Read")) return "reads";
  return "sync";
};

/** The collections an entry names, for the collection filter and exclusions. */
export const collectionsOf = (entry: Entry): ReadonlyArray<string> => {
  if ("collection" in entry) return [entry.collection];
  if ("collections" in entry && entry.collections !== undefined) return entry.collections;
  if ("rows" in entry) return Arr.dedupe(Arr.map(entry.rows, (row) => row.collection));
  return [];
};

/** Whether `rule` stops `entry` being shown. */
const excludes = (rule: string | Exclusion, entry: Entry): boolean =>
  P.isString(rule)
    ? entry._tag === rule
    : (rule.tag === undefined || rule.tag === entry._tag) &&
      (rule.collection === undefined || collectionsOf(entry).includes(rule.collection)) &&
      (rule.tag !== undefined || rule.collection !== undefined);

/** Whether `entry` is shown under `exclude`. */
export const shown = (exclude: ReadonlyArray<string | Exclusion>, entry: Entry): boolean =>
  !Arr.some(exclude, (rule) => excludes(rule, entry));

/** A value as JSON, or none when it holds something JSON can't carry. */
const toJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The fields of an entry beside its tag, sequence number, time and cause, as one line. */
const detailOf = (entry: Entry): string => {
  const { _tag: _name, seq: _seq, at: _at, cause: _cause, ...rest } = entry;
  return Option.getOrElse(toJson(rest), () => "");
};

// ─── The core, as a service ───────────────────────────────────────────

/** The core the overlay's Command and Subscriptions read. */
export class Core extends Context.Service<Core, Devtools.DevtoolsCore>()(
  "@thomasfosterau/legation-devtools/OverlayView/Core"
) {}

// ─── Model and messages ───────────────────────────────────────────────

const Tab = Schema.Literals(["timeline", "journal", "reads", "actions"]);
type Tab = typeof Tab.Type;

const tabLabels: ReadonlyArray<readonly [Tab, string]> = [
  ["timeline", "Timeline"],
  ["journal", "Journal"],
  ["reads", "Subscriptions"],
  ["actions", "Actions"],
];

const JournalRow = Schema.Struct({
  mutationId: Schema.Finite,
  phase: Schema.String,
  mutator: Schema.String,
  reason: Schema.NullOr(Schema.String),
});
type JournalRow = typeof JournalRow.Type;

const Snapshot = Schema.Struct({
  subscriptions: Schema.Array(Subset.Subset),
  collections: Schema.Array(Schema.Struct({ name: Schema.String, rowCount: Schema.Finite })),
  cookie: Schema.NullOr(Schema.String),
  offline: Schema.NullOr(Schema.Boolean),
});
type Snapshot = typeof Snapshot.Type;

const Model = Schema.Struct({
  isOpen: Schema.Boolean,
  position: Position,
  tab: Tab,
  entries: Schema.Array(ActivityLog.Entry),
  kind: Kind,
  collection: Schema.String,
  selected: Schema.NullOr(Schema.Finite),
  unseenFailures: Schema.Finite,
  journal: Schema.Array(JournalRow),
  snapshot: Snapshot,
  isConfirmingClear: Schema.Boolean,
  status: Schema.NullOr(Schema.String),
});
type Model = typeof Model.Type;

/** What the overlay's actions do. */
const Action = Schema.Union([
  Schema.TaggedStruct("ForcePull", {}),
  Schema.TaggedStruct("ForcePush", {}),
  Schema.TaggedStruct("SetOffline", { offline: Schema.Boolean }),
  Schema.TaggedStruct("DropSubscription", { subset: Subset.Subset }),
  Schema.TaggedStruct("ClearStore", {}),
]);
type Action = typeof Action.Type;

export const OverlayMessage = UiSchema.TaggedEnum({
  ClickedOpen: {},
  ClickedClose: {},
  ChosePosition: { position: Position },
  ChoseTab: { tab: Tab },
  ChoseKind: { kind: Kind },
  TypedCollection: { text: Schema.String },
  SelectedEntry: { seq: Schema.Finite },
  ClickedFollow: {},
  ClickedClear: {},
  Recorded: { entry: ActivityLog.Entry },
  Refreshed: { snapshot: Snapshot },
  JournalChanged: { journal: Schema.Array(JournalRow) },
  ClickedAction: { action: Action },
  ClickedClearStore: {},
  CancelledClearStore: {},
  ActionEnded: { status: Schema.String },
});
export type OverlayMessage = typeof OverlayMessage.Type;

// ─── Commands ─────────────────────────────────────────────────────────

const runAction = (core: Devtools.DevtoolsCore, action: Action): Effect.Effect<void, Error> =>
  Match.valueTags(action, {
    ForcePull: (): Effect.Effect<void, Error> => core.forcePull,
    ForcePush: () => core.forcePush,
    SetOffline: ({ offline }) =>
      core.offline === undefined ? Effect.void : core.offline.setOffline(offline),
    DropSubscription: ({ subset }) => core.dropSubscription(subset),
    ClearStore: () => core.clearStore,
  });

const actionLabels: Record<Action["_tag"], string> = {
  ForcePull: "Pulled",
  ForcePush: "Pushed",
  SetOffline: "Changed the connection",
  DropSubscription: "Dropped the subscription",
  ClearStore: "Cleared the store",
};

/** Runs one of the overlay's actions on the core, and reports how it ended. */
export class RunAction extends Command.Service<RunAction>()(
  "@thomasfosterau/legation-devtools/RunAction",
  { args: { action: Action }, success: OverlayMessage }
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Core),
      (core) =>
        ({ action }: { readonly action: Action }) =>
          runAction(core, action).pipe(
            Effect.match({
              onSuccess: () => OverlayMessage.ActionEnded({ status: actionLabels[action._tag] }),
              onFailure: (error) =>
                OverlayMessage.ActionEnded({ status: `Failed: ${error.message}` }),
            })
          )
    )
  );
}

/** Where the overlay keeps its open state and corner between page loads. */
export class Preferences extends Context.Service<
  Preferences,
  {
    readonly save: (preferences: { readonly isOpen: boolean; readonly position: Position }) => void;
  }
>()("@thomasfosterau/legation-devtools/OverlayView/Preferences") {}

/** Saves the open state and corner. */
export class SavePreferences extends Command.Service<SavePreferences>()(
  "@thomasfosterau/legation-devtools/SavePreferences",
  { args: { isOpen: Schema.Boolean, position: Position } }
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Preferences),
      (preferences) => (args: { readonly isOpen: boolean; readonly position: Position }) =>
        Effect.sync(() => preferences.save(args))
    )
  );
}

// ─── Subscriptions' sources ───────────────────────────────────────────

const EMPTY_SNAPSHOT: Snapshot = {
  subscriptions: [],
  collections: [],
  cookie: null,
  offline: null,
};

/** How often the panel re-reads the point-in-time reads when nothing prompts it. */
const REFRESH = "3 seconds";

const snapshotOf = (core: Devtools.DevtoolsCore): Effect.Effect<Snapshot> =>
  Effect.all(
    {
      subscriptions: Effect.orElseSucceed(core.subscriptions, () => []),
      collections: Effect.orElseSucceed(core.collections, () => []),
      cookie: Effect.orElseSucceed(
        Effect.map(core.cookie, (cookie) => cookie ?? null),
        () => null
      ),
      offline:
        core.offline === undefined
          ? Effect.succeed(null)
          : Effect.orElseSucceed(core.offline.isOffline, () => null),
    },
    { concurrency: 1 }
  );

const journalOf = (core: Devtools.DevtoolsCore): Stream.Stream<ReadonlyArray<JournalRow>> =>
  Stream.map(core.mutationStates, (states) =>
    Arr.map(
      Arr.sort(
        [...HashMap.values(states)],
        (a: { mutationId: number }, b: { mutationId: number }) =>
          a.mutationId > b.mutationId ? -1 : a.mutationId < b.mutationId ? 1 : 0
      ),
      (state): JournalRow => ({
        mutationId: state.mutationId,
        phase: state.phase,
        mutator: state.mutator,
        reason: state.phase === "rejected" ? (state.reason ?? null) : null,
      })
    )
  );

// ─── The view ─────────────────────────────────────────────────────────

const Props = Schema.Struct({
  core: Schema.declare(
    (u: unknown): u is Devtools.DevtoolsCore =>
      P.hasProperty(u, "activity") && P.hasProperty(u, "mutationStates")
  ),
  settings: Schema.declare(
    (u: unknown): u is Settings => P.hasProperty(u, "size") && P.hasProperty(u, "exclude")
  ),
});
type Props = typeof Props.Type;

type H = View.Helper<OverlayMessage, Props> & View.Tags<Html.Elements, OverlayMessage>;

const corners: ReadonlyArray<readonly [Position, string]> = [
  ["TopLeft", "Top left"],
  ["TopRight", "Top right"],
  ["BottomLeft", "Bottom left"],
  ["BottomRight", "Bottom right"],
];

/** The entries the timeline shows under the model's filters, newest first. */
const visible = (model: Model): ReadonlyArray<Entry> =>
  Arr.reverse(
    Arr.filter(
      model.entries,
      (entry) =>
        (model.kind === "all" || kindOf(entry) === model.kind) &&
        (model.collection === "" ||
          Arr.some(collectionsOf(entry), (name) => name.includes(model.collection)))
    )
  );

const time = (at: number): string => DateTime.formatIso(DateTime.makeUnsafe(at)).slice(11, 23);

const Launcher = (h: H, model: Model) =>
  h.div
    .class("launch")
    .children(
      h.button
        .class("launcher")
        .attr("aria-label", "Open the Legation devtools")
        .on("click", OverlayMessage.ClickedOpen())
        .children("Legation"),
      model.unseenFailures <= 0
        ? null
        : h.span
            .class("alert")
            .attr("title", `${model.unseenFailures} failures since the panel was closed`)
            .children(String(model.unseenFailures))
    );

const EntryRow = (h: H, model: Model, entry: Entry) =>
  h.li.children(
    h.button
      .class(`row ${kindOf(entry)}${model.selected === entry.seq ? " selected" : ""}`)
      .attr("aria-pressed", model.selected === entry.seq ? "true" : "false")
      .on("click", OverlayMessage.SelectedEntry({ seq: entry.seq }))
      .children(
        h.span.class("seq").children(`#${entry.seq}`),
        h.span.class("tag").children(entry._tag),
        h.span.class("detail").children(detailOf(entry))
      )
  );

const EntryDetail = (h: H, model: Model, entry: Entry) => {
  const chain = ActivityLog.chain(model.entries, entry.seq);
  return h.section
    .class("entry")
    .attr("aria-label", `Entry #${entry.seq}`)
    .children(
      h.h3.children(`#${entry.seq} ${entry._tag}`),
      h.p.children(`At ${time(entry.at)}`),
      entry.cause === undefined
        ? null
        : h.p.children(
            "From ",
            h.button
              .class("link")
              .on("click", OverlayMessage.SelectedEntry({ seq: entry.cause }))
              .children(`#${entry.cause}`)
          ),
      chain.length <= 1
        ? null
        : h.ol
            .class("chain")
            .attr("aria-label", "Chain")
            .children(
              ...Arr.map(chain, (other) =>
                h.li.children(
                  other.seq === entry.seq
                    ? h.strong.attr("aria-current", "true").children(`#${other.seq} ${other._tag}`)
                    : h.button
                        .class("link")
                        .on("click", OverlayMessage.SelectedEntry({ seq: other.seq }))
                        .children(`#${other.seq} ${other._tag}`)
                )
              )
            ),
      h.pre.children(Option.getOrElse(toJson(entry), () => ""))
    );
};

const Timeline = (h: H, model: Model) => {
  const rows = visible(model);
  const selected = Arr.findFirst(model.entries, (entry) => entry.seq === model.selected);
  return h.div.class("timeline").children(
    h.div.class("filters").children(
      h.select
        .attr("aria-label", "Kind")
        .value(model.kind)
        .on("change", ({ value }) =>
          Schema.is(Kind)(value) ? OverlayMessage.ChoseKind({ kind: value }) : undefined
        )
        .children(
          ...Arr.map(kindLabels, ([kind, label]) => h.option.attr("value", kind).children(label))
        ),
      h.input
        .attr("type", "search")
        .attr("aria-label", "Collection")
        .attr("placeholder", "Collection")
        .value(model.collection)
        .on("input", ({ value }) => OverlayMessage.TypedCollection({ text: value })),
      h.button
        .attr("aria-pressed", model.selected === null ? "true" : "false")
        .on("click", OverlayMessage.ClickedFollow())
        .children("Follow latest"),
      h.button.on("click", OverlayMessage.ClickedClear()).children("Clear")
    ),
    Arr.isReadonlyArrayEmpty(rows)
      ? h.p.class("note").children("No activity yet.")
      : h.ol
          .class("rows")
          .attr("aria-label", "Activity")
          .children(...Arr.map(rows, (entry) => EntryRow(h, model, entry))),
    Option.isSome(selected) ? EntryDetail(h, model, selected.value) : null
  );
};

const Journal = (h: H, model: Model) =>
  Arr.isReadonlyArrayEmpty(model.journal)
    ? h.p.class("note").children("The journal is empty.")
    : h.ol
        .class("plain")
        .attr("aria-label", "Journal")
        .children(
          ...Arr.map(model.journal, (row) =>
            h.li.children(
              h.strong.children(row.phase),
              ` #${row.mutationId} ${row.mutator}`,
              row.reason === null ? null : ` (${row.reason})`
            )
          )
        );

const describeSubset = (subset: Subset.Subset): string =>
  [
    subset.collection,
    `where ${Option.getOrElse(toJson(subset.where), () => "?")}`,
    subset.limit === undefined ? "" : `limit ${subset.limit}`,
  ].join(" ");

const Reads = (h: H, model: Model) =>
  h.div.children(
    h.p.children(`Cookie: ${model.snapshot.cookie ?? "none yet"}`),
    h.h3.children("Subscriptions"),
    Arr.isReadonlyArrayEmpty(model.snapshot.subscriptions)
      ? h.p.class("note").children("None.")
      : h.ul.class("plain").children(
          ...Arr.map(model.snapshot.subscriptions, (subset) =>
            h.li.children(
              describeSubset(subset),
              " ",
              h.button
                .on(
                  "click",
                  OverlayMessage.ClickedAction({
                    action: { _tag: "DropSubscription", subset },
                  })
                )
                .children("Drop")
            )
          )
        ),
    h.h3.children("Collections"),
    Arr.isReadonlyArrayEmpty(model.snapshot.collections)
      ? h.p.class("note").children("None synced yet.")
      : h.ul
          .class("plain")
          .children(
            ...Arr.map(model.snapshot.collections, (collection) =>
              h.li.children(`${collection.name}: ${collection.rowCount} rows`)
            )
          )
  );

const Actions = (h: H, model: Model) =>
  h.div.class("actions").children(
    h.button
      .on("click", OverlayMessage.ClickedAction({ action: { _tag: "ForcePull" } }))
      .children("Pull now"),
    h.button
      .on("click", OverlayMessage.ClickedAction({ action: { _tag: "ForcePush" } }))
      .children("Push now"),
    model.snapshot.offline === null
      ? null
      : h.button
          .on(
            "click",
            OverlayMessage.ClickedAction({
              action: { _tag: "SetOffline", offline: !model.snapshot.offline },
            })
          )
          .children(model.snapshot.offline ? "Go online" : "Simulate offline"),
    model.isConfirmingClear
      ? h.span.class("confirm").children(
          "Clear every confirmed row? ",
          h.button
            .class("danger")
            .on("click", OverlayMessage.ClickedAction({ action: { _tag: "ClearStore" } }))
            .children("Clear the store"),
          h.button.on("click", OverlayMessage.CancelledClearStore()).children("Cancel")
        )
      : h.button.on("click", OverlayMessage.ClickedClearStore()).children("Clear the store…"),
    model.status === null ? null : h.p.attr("role", "status").children(model.status)
  );

const Panel = (h: H, model: Model) =>
  h.div
    .class("panel")
    .attr("role", "dialog")
    .attr("aria-label", "Legation devtools")
    .children(
      h.header.children(
        h.h2.children("Legation"),
        h.nav.attr("aria-label", "Sections").children(
          ...Arr.map(tabLabels, ([tab, label]) =>
            h.button
              .class(model.tab === tab ? "tab current" : "tab")
              .attr("aria-current", model.tab === tab ? "page" : "false")
              .on("click", OverlayMessage.ChoseTab({ tab }))
              .children(label)
          )
        ),
        h.select
          .attr("aria-label", "Corner")
          .value(model.position)
          .on("change", ({ value }) =>
            Schema.is(Position)(value)
              ? OverlayMessage.ChosePosition({ position: value })
              : undefined
          )
          .children(
            ...Arr.map(corners, ([position, label]) =>
              h.option.attr("value", position).children(label)
            )
          ),
        h.button
          .attr("aria-label", "Close the devtools")
          .on("click", OverlayMessage.ClickedClose())
          .children("×")
      ),
      h.div
        .class("body")
        .children(
          model.tab === "timeline"
            ? Timeline(h, model)
            : model.tab === "journal"
              ? Journal(h, model)
              : model.tab === "reads"
                ? Reads(h, model)
                : Actions(h, model)
        )
    );

const save = (model: Model) =>
  SavePreferences.make({ isOpen: model.isOpen, position: model.position });

/** The overlay: a launcher in a corner that opens the devtools panel. */
export const Overlay = HtmlComponent.component({
  name: "LegationDevtools",
  props: Props,
  model: Model,
  message: OverlayMessage,
})
  .make({
    init: ($) => ({
      isOpen: $.props.settings.isOpen,
      position: $.props.settings.position,
      tab: "timeline",
      entries: [],
      kind: "all",
      collection: "",
      selected: null,
      unseenFailures: 0,
      journal: [],
      snapshot: EMPTY_SNAPSHOT,
      isConfirmingClear: false,
      status: null,
    }),
    update: {
      ClickedOpen: ($) => {
        const next = $.evolve({ isOpen: true, unseenFailures: 0 });
        return next.run(save(next.model));
      },
      ClickedClose: ($) => {
        const next = $.evolve({ isOpen: false, unseenFailures: 0 });
        return next.run(save(next.model));
      },
      ChosePosition: ($, { position }) => {
        const next = $.evolve({ position });
        return next.run(save(next.model));
      },
      ChoseTab: ($, { tab }) => $.evolve({ tab }),
      ChoseKind: ($, { kind }) => $.evolve({ kind }),
      TypedCollection: ($, { text }) => $.evolve({ collection: text }),
      SelectedEntry: ($, { seq }) => $.evolve({ selected: seq }),
      ClickedFollow: ($) => $.evolve({ selected: null }),
      ClickedClear: ($) => $.evolve({ entries: [], selected: null }),
      Recorded: ($, { entry }) =>
        shown($.props.settings.exclude, entry)
          ? $.evolve({
              entries: (entries) => Arr.takeRight([...entries, entry], $.props.settings.size),
              unseenFailures: (n) => (!$.model.isOpen && kindOf(entry) === "problems" ? n + 1 : n),
            })
          : $.model,
      Refreshed: ($, { snapshot }) => $.evolve({ snapshot }),
      JournalChanged: ($, { journal }) => $.evolve({ journal }),
      ClickedAction: ($, { action }) =>
        $.evolve({ isConfirmingClear: false, status: null }).run(RunAction.make({ action })),
      ClickedClearStore: ($) => $.evolve({ isConfirmingClear: true }),
      CancelledClearStore: ($) => $.evolve({ isConfirmingClear: false }),
      ActionEnded: ($, { status }) => $.evolve({ status }),
    },
    subscriptions: ({ props }) => [
      Subscription.make(
        "legation/activity",
        props.core.activity.pipe(
          Stream.catch(() => Stream.empty),
          Stream.map((entry) => OverlayMessage.Recorded({ entry }))
        )
      ),
      Subscription.make(
        "legation/journal",
        journalOf(props.core).pipe(
          Stream.map((journal) => OverlayMessage.JournalChanged({ journal }))
        )
      ),
      Subscription.make(
        "legation/snapshot",
        Stream.merge(
          Stream.make(undefined),
          Stream.merge(
            props.core.events.pipe(Stream.catch(() => Stream.empty)),
            Stream.fromSchedule(Schedule.spaced(REFRESH))
          )
        ).pipe(
          Stream.mapEffect(() => snapshotOf(props.core)),
          Stream.map((snapshot) => OverlayMessage.Refreshed({ snapshot }))
        )
      ),
    ],
    view: (h, model) =>
      h.div.class("overlay").children(model.isOpen ? Panel(h, model) : Launcher(h, model)),
  })
  .pipe(Component.provide(Layer.mergeAll(RunAction.layer, SavePreferences.layer)));
