/**
 * OverlayView: the devtools overlay as an Effect UI component, mounted by
 * `Overlay` in an iframe of its own. Its data arrives through Subscriptions
 * over a {@link Devtools.DevtoolsCore}, and its actions run as one Command.
 */
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import * as HtmlComponent from "effect/ui/html/Html";
import { ActivityLog, type Client } from "@thomasfosterau/legation";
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
  if (Array.contains(failureTags, entry._tag)) return "problems";
  if (entry._tag.startsWith("Mutation")) return "mutations";
  if (entry._tag.startsWith("Read")) return "reads";
  return "sync";
};

/** The collections an entry names, for the collection filter and exclusions. */
export const collectionsOf = (entry: Entry): ReadonlyArray<string> => {
  if ("collection" in entry) return [entry.collection];
  if ("collections" in entry && entry.collections !== undefined) return entry.collections;
  if ("rows" in entry) return Array.dedupe(Array.map(entry.rows, (row) => row.collection));
  return [];
};

/** Whether `rule` stops `entry` being shown. */
const excludes = (rule: string | Exclusion, entry: Entry): boolean =>
  Predicate.isString(rule)
    ? entry._tag === rule
    : (rule.tag === undefined || rule.tag === entry._tag) &&
      (rule.collection === undefined || collectionsOf(entry).includes(rule.collection)) &&
      (rule.tag !== undefined || rule.collection !== undefined);

/** Whether `entry` is shown under `exclude`. */
export const shown = (exclude: ReadonlyArray<string | Exclusion>, entry: Entry): boolean =>
  !Array.some(exclude, (rule) => excludes(rule, entry));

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

const Tab = Schema.Literals(["timeline", "journal", "reads", "rows", "actions"]);
type Tab = typeof Tab.Type;

const tabLabels: ReadonlyArray<readonly [Tab, string]> = [
  ["timeline", "Timeline"],
  ["journal", "Journal"],
  ["reads", "Reads"],
  ["rows", "Rows"],
  ["actions", "Actions"],
];

const RowView = Schema.Struct({
  id: Schema.String,
  confirmed: Schema.Option(Schema.String),
  current: Schema.Option(Schema.String),
});

/** The Rows tab: one collection's rows, the row opened from an entry, and why loading failed. */
const Rows = Schema.Struct({
  collection: Schema.String,
  rows: Schema.Array(RowView),
  focus: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
type Rows = typeof Rows.Type;

/** A row's values read as an entry arrived: confirmed, and as reads saw it. */
const RowAt = Schema.Struct({
  collection: Schema.String,
  id: Schema.String,
  confirmed: Schema.Option(Schema.String),
  current: Schema.Option(Schema.String),
});
type RowAt = typeof RowAt.Type;

/** The rows an entry named, with their values read as it arrived. */
const Kept = Schema.Struct({ seq: Schema.Finite, rows: Schema.Array(RowAt) });
type Kept = typeof Kept.Type;

/** One of the Client's live reads, as the Reads tab lists it. */
const ReadRow = Schema.Struct({
  key: Schema.String,
  collection: Schema.String,
  description: Schema.String,
  url: Schema.Option(Schema.String),
  observers: Schema.Finite,
  pins: Schema.Finite,
  heldUntil: Schema.Option(Schema.Finite),
  isPulled: Schema.Boolean,
  coveredBy: Schema.Option(Schema.String),
});
/** One of the Client's live reads, as the Reads tab keeps it. */
export type ReadRow = typeof ReadRow.Type;

/** The Reads tab: the Client's reads (none until the first arrive), the find text, and the open read. */
const Reads = Schema.Struct({
  rows: Schema.Option(Schema.Array(ReadRow)),
  query: Schema.String,
  isActiveOnly: Schema.Boolean,
  open: Schema.Option(Schema.String),
});

const JournalRow = Schema.Struct({
  mutationId: Schema.Finite,
  phase: Schema.String,
  mutator: Schema.String,
  reason: Schema.NullOr(Schema.String),
});
type JournalRow = typeof JournalRow.Type;

const Snapshot = Schema.Struct({
  subscriptions: Schema.Array(Subset.Subset),
  collections: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      rowCount: Schema.Finite,
      local: Schema.optionalKey(Schema.Literal(true)),
    })
  ),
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
  rows: Rows,
  reads: Reads,
  kept: Schema.Array(Kept),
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
  ChoseRowsCollection: { collection: Schema.String },
  OpenedRow: { collection: Schema.String, id: Schema.String },
  ClickedReloadRows: {},
  RowsLoaded: { collection: Schema.String, rows: Schema.Array(RowView) },
  RowsFailed: { collection: Schema.String, message: Schema.String },
  ReadsChanged: { reads: Schema.Array(ReadRow) },
  TypedReadQuery: { text: Schema.String },
  ClickedActiveOnly: {},
  OpenedRead: { key: Schema.String },
  OpenedEntry: { seq: Schema.Finite },
  Captured: { seq: Schema.Finite, rows: Schema.Array(RowAt) },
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

/**
 * Ends a Command with a message however its effect stops: a defect in a
 * Command would otherwise take the whole overlay down, so it is logged and
 * reported like a failure.
 */
export const endedBy =
  <A>(onSuccess: (value: A) => OverlayMessage, onFailure: (message: string) => OverlayMessage) =>
  <E extends { readonly message: string }, R>(
    self: Effect.Effect<A, E, R>
  ): Effect.Effect<OverlayMessage, never, R> =>
    Effect.matchCauseEffect(self, {
      onSuccess: (value) => Effect.succeed(onSuccess(value)),
      onFailure: (cause) =>
        Effect.as(
          Cause.hasDies(cause)
            ? Effect.logError("legation-devtools: a command died", cause)
            : Effect.void,
          onFailure(
            Option.match(Cause.findErrorOption(cause), {
              onSome: (error) => error.message,
              onNone: () => String.split(Cause.pretty(cause), "\n")[0] ?? "unexpected error",
            })
          )
        ),
    });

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
            endedBy(
              () => OverlayMessage.ActionEnded({ status: actionLabels[action._tag] }),
              (message) => OverlayMessage.ActionEnded({ status: `Failed: ${message}` })
            )
          )
    )
  );
}

/** Loads one collection's rows from the core. */
export class LoadRows extends Command.Service<LoadRows>()(
  "@thomasfosterau/legation-devtools/LoadRows",
  { args: { collection: Schema.String }, success: OverlayMessage }
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Core),
      (core) =>
        ({ collection }: { readonly collection: string }) =>
          core.rows(collection).pipe(
            endedBy(
              (rows) => OverlayMessage.RowsLoaded({ collection, rows }),
              (message) => OverlayMessage.RowsFailed({ collection, message })
            )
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

/**
 * The rows an entry names, read as it arrives, for an entry whose rows the
 * overlay keeps. A read that fails keeps nothing.
 */
const capturesOf = (core: Devtools.DevtoolsCore, entry: Entry): Stream.Stream<OverlayMessage> =>
  Option.isSome(measureOf(entry)) && "rows" in entry
    ? Stream.fromEffect(Effect.option(core.rowsAt(Array.take(entry.rows, KEPT_ROWS)))).pipe(
        Stream.flatMap(
          Option.match({
            onNone: () => Stream.empty,
            onSome: (rows) => Stream.make(OverlayMessage.Captured({ seq: entry.seq, rows })),
          })
        )
      )
    : Stream.empty;

const journalOf = (core: Devtools.DevtoolsCore): Stream.Stream<ReadonlyArray<JournalRow>> =>
  Stream.map(core.mutationStates, (states) =>
    Array.map(
      Array.sort(
        [...HashMap.values(states)],
        (left: { mutationId: number }, right: { mutationId: number }) =>
          left.mutationId > right.mutationId ? -1 : left.mutationId < right.mutationId ? 1 : 0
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
    (input: unknown): input is Devtools.DevtoolsCore =>
      Predicate.hasProperty(input, "activity") && Predicate.hasProperty(input, "mutationStates")
  ),
  settings: Schema.declare(
    (input: unknown): input is Settings =>
      Predicate.hasProperty(input, "size") && Predicate.hasProperty(input, "exclude")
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
  Array.reverse(
    Array.filter(
      model.entries,
      (entry) =>
        (model.kind === "all" || kindOf(entry) === model.kind) &&
        (model.collection === "" ||
          Array.some(collectionsOf(entry), (name) => name.includes(model.collection)))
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
      model.unseenFailures > 0 &&
        h.span
          .class("alert")
          .attr("title", `${model.unseenFailures} failures since the panel was closed`)
          .children(globalThis.String(model.unseenFailures))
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

/** The rows an entry names, each opening the Rows tab on it. */
const EntryRows = (h: H, entry: Entry) =>
  "rows" in entry && Array.isReadonlyArrayNonEmpty(entry.rows)
    ? h.p.children(
        "Rows: ",
        ...Array.map(entry.rows, (row) =>
          h.button
            .class("link")
            .on("click", OverlayMessage.OpenedRow({ collection: row.collection, id: row.id }))
            .children(`${row.collection}/${row.id}`)
        )
      )
    : null;

const EntryDetail = (h: H, model: Model, entry: Entry) => {
  const chain = ActivityLog.chain(model.entries, entry.seq);
  return h.section
    .class("entry")
    .attr("aria-label", `Entry #${entry.seq}`)
    .children(
      h.h3.children(`#${entry.seq} ${entry._tag}`),
      h.p.children(`At ${time(entry.at)}`),
      entry.cause !== undefined &&
        h.p.children(
          "From ",
          h.button
            .class("link")
            .on("click", OverlayMessage.SelectedEntry({ seq: entry.cause }))
            .children(`#${entry.cause}`)
        ),
      chain.length > 1 &&
        h.ol
          .class("chain")
          .attr("aria-label", "Chain")
          .children(
            ...Array.map(chain, (other) =>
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
      EntryRows(h, entry),
      EntryValues(h, model, entry),
      h.pre.children(Option.getOrElse(toJson(entry), () => ""))
    );
};

const Timeline = (h: H, model: Model) => {
  const rows = visible(model);
  const selected = Array.findFirst(model.entries, (entry) => entry.seq === model.selected);
  return h.div.class("timeline").children(
    h.div.class("filters").children(
      h.select
        .attr("aria-label", "Kind")
        .value(model.kind)
        .on("change", ({ value }) =>
          Schema.is(Kind)(value) ? OverlayMessage.ChoseKind({ kind: value }) : undefined
        )
        .children(
          ...Array.map(kindLabels, ([kind, label]) => h.option.attr("value", kind).children(label))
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
    Array.isReadonlyArrayEmpty(rows)
      ? h.p.class("note").children("No activity yet.")
      : h.ol
          .class("rows")
          .attr("aria-label", "Activity")
          .children(...Array.map(rows, (entry) => EntryRow(h, model, entry))),
    Option.isSome(selected) && EntryDetail(h, model, selected.value)
  );
};

/** The collection the Rows tab shows: the one chosen, or else the first holding rows. */
const rowsCollectionOf = (model: Model): string =>
  model.rows.collection !== ""
    ? model.rows.collection
    : Option.getOrElse(
        Option.map(Array.head(model.snapshot.collections), (collection) => collection.name),
        () => ""
      );

/** A key for one row of one collection. */
const rowKey = (collection: string, id: string): string => `${collection}\u0000${id}`;

/** The mutations an entry settles: rejected, dropped, or confirmed by a pull. */
const settledBy = (entries: ReadonlyArray<Entry>, entry: Entry): ReadonlyArray<number> =>
  Match.value(entry).pipe(
    Match.tag("MutationRejected", "MutationDropped", (settled) => [settled.mutationId]),
    Match.tag("PullCompleted", (pull) => pull.confirmed ?? []),
    // An acknowledgement in a pull confirms at once: the pull carried its effects.
    Match.tag("MutationAcknowledged", (ack) =>
      Array.some(
        entries,
        (other) => other.seq === ack.cause && Predicate.isTagged(other, "PullStarted")
      )
        ? [ack.mutationId]
        : []
    ),
    Match.orElse((): ReadonlyArray<number> => [])
  );

/** The rows a mutation's journal entry revealed, keyed for {@link pendingByRow}. */
const touchesOf = (entries: ReadonlyArray<Entry>, journaled: Entry, id: number) =>
  Array.flatMap(entries, (other): ReadonlyArray<Touch> =>
    "rows" in other && Predicate.isTagged(other, "RowsRevealed") && other.cause === journaled.seq
      ? Array.map(other.rows, (row) => ({ key: rowKey(row.collection, row.id), id }))
      : []
  );

/**
 * The mutations still overlaid on each row, by {@link rowKey}: a mutation's
 * rows are those its journal entry revealed, until it is rejected, dropped or
 * confirmed by a pull. Read off the entries the panel holds, so a mutation
 * journaled before the oldest of them is not named.
 */
interface Touch {
  readonly key: string;
  readonly id: number;
}

const pendingByRow = (
  entries: ReadonlyArray<Entry>
): Readonly<Record<string, ReadonlyArray<number>>> => {
  const settled = HashSet.fromIterable(
    Array.flatMap(entries, (entry) => settledBy(entries, entry))
  );
  const touched = Array.flatMap(entries, (entry): ReadonlyArray<Touch> =>
    "mutationId" in entry &&
    Predicate.isTagged(entry, "MutationJournaled") &&
    !HashSet.has(settled, entry.mutationId)
      ? touchesOf(entries, entry, entry.mutationId)
      : []
  );
  return Record.map(
    Array.groupBy(touched, (touch) => touch.key),
    (touches) => Array.map(touches, (touch) => touch.id)
  );
};

// ─── Rows as of an entry ──────────────────────────────────────────────

/** How many of an entry's rows the overlay reads and keeps. */
const KEPT_ROWS = 100;

/** Which of a row's values an entry speaks for: a pull's confirmed rows, or what reads saw. */
type Measure = "confirmed" | "current";

/** The entries whose rows the overlay keeps values for, and which value each shows. */
const measureOf = (entry: Entry): Option.Option<Measure> =>
  "rows" in entry && Array.isReadonlyArrayNonEmpty(entry.rows)
    ? Predicate.isTagged(entry, "PullCompleted")
      ? Option.some("confirmed")
      : Predicate.isTagged(entry, "RowsRevealed")
        ? Option.some("current")
        : Option.none()
    : Option.none();

const keptAt = (model: Model, seq: number): Option.Option<Kept> =>
  Array.findFirst(model.kept, (kept) => kept.seq === seq);

const sameRow = (first: RowAt, second: { readonly collection: string; readonly id: string }) =>
  first.collection === second.collection && first.id === second.id;

/** A row's value at the latest kept entry before `seq` that shows the same measure. */
const previousOf = (
  model: Model,
  seq: number,
  row: RowAt,
  measure: Measure
): Option.Option<{ readonly seq: number; readonly value: Option.Option<string> }> =>
  Array.findLast(model.kept, (kept) => {
    const entry = Array.findFirst(model.entries, (other) => other.seq === kept.seq);
    return (
      kept.seq < seq &&
      Option.contains(Option.flatMap(entry, measureOf), measure) &&
      Array.some(kept.rows, (other) => sameRow(other, row))
    );
  }).pipe(
    Option.flatMap((kept) =>
      Option.map(
        Array.findFirst(kept.rows, (other) => sameRow(other, row)),
        (other) => ({ seq: kept.seq, value: other[measure] })
      )
    )
  );

const asFields = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

/** What changed between two values as JSON text: by field when both are objects. */
export const changesOf = (before: string, after: string): ReadonlyArray<string> =>
  Option.match(Option.all([asFields(before), asFields(after)]), {
    onNone: () => (before === after ? [] : [`${before} → ${after}`]),
    onSome: ([was, now]) =>
      Array.filterMap(
        Array.sort(Array.dedupe([...Record.keys(was), ...Record.keys(now)]), Order.String),
        (field) => {
          const from = Option.flatMap(Record.get(was, field), toJson);
          const to = Option.flatMap(Record.get(now, field), toJson);
          return sameValue(from, to)
            ? Result.failVoid
            : Result.succeed(
                `${field}: ${Option.getOrElse(from, () => "—")} → ${Option.getOrElse(to, () => "—")}`
              );
        }
      ),
  });

const ChangeNote = (
  h: H,
  value: Option.Option<string>,
  previous: Option.Option<{ readonly seq: number; readonly value: Option.Option<string> }>
) =>
  Option.match(previous, {
    onNone: () => h.p.class("note").children("No earlier value kept."),
    onSome: (before) => {
      const since = `#${before.seq}`;
      if (Option.isNone(before.value) && Option.isNone(value))
        return h.p.class("note").children(`Absent, as at ${since}.`);
      if (Option.isNone(before.value)) return h.p.class("note").children(`New since ${since}.`);
      if (Option.isNone(value)) return h.p.class("note").children(`Removed since ${since}.`);
      const changes = changesOf(before.value.value, value.value);
      return Array.isReadonlyArrayEmpty(changes)
        ? h.p.class("note").children(`Unchanged since ${since}.`)
        : h.div.children(
            h.p.class("note").children(`Changed since ${since}:`),
            h.ul
              .class("plain changes")
              .children(...Array.map(changes, (change) => h.li.children(change)))
          );
    },
  });

/** An entry's rows as they were when it arrived, each with what changed since the last kept entry. */
const EntryValues = (h: H, model: Model, entry: Entry) =>
  Option.match(Option.all([measureOf(entry), keptAt(model, entry.seq)]), {
    onNone: () => null,
    onSome: ([measure, kept]) =>
      h.section.attr("aria-label", `Rows at #${entry.seq}`).children(
        h.h4.children(
          measure === "confirmed" ? "Confirmed values at this entry" : "Values reads saw here"
        ),
        h.ul.class("plain").children(
          ...Array.map(kept.rows, (row) =>
            h.li
              .class("row-value")
              .attr("aria-label", `${row.collection}/${row.id} at #${entry.seq}`)
              .children(
                h.code.children(`${row.collection}/${row.id}`),
                " ",
                Option.match(row[measure], {
                  onNone: () => h.em.children("absent"),
                  onSome: (value) => h.span.class("value").children(value),
                }),
                ChangeNote(h, row[measure], previousOf(model, entry.seq, row, measure))
              )
          )
        )
      ),
  });

/** A row's kept values, oldest first, each with the entry it was read at. */
const historyOf = (
  model: Model,
  row: { readonly collection: string; readonly id: string }
): ReadonlyArray<{
  readonly seq: number;
  readonly tag: string;
  readonly value: Option.Option<string>;
}> =>
  Array.filterMap(model.kept, (kept) =>
    Option.match(
      Option.all([
        Array.findFirst(model.entries, (entry) => entry.seq === kept.seq),
        Array.findFirst(kept.rows, (other) => sameRow(other, row)),
      ]),
      {
        onNone: () => Result.failVoid,
        onSome: ([entry, at]) =>
          Option.match(measureOf(entry), {
            onNone: () => Result.failVoid,
            onSome: (measure) =>
              Result.succeed({ seq: entry.seq, tag: entry._tag, value: at[measure] }),
          }),
      }
    )
  );

const RowsTab = (h: H, model: Model) => {
  const pending = pendingByRow(model.entries);
  const names = Array.dedupe([
    ...Array.map(model.snapshot.collections, (collection) => collection.name),
    ...(model.rows.collection === "" ? [] : [model.rows.collection]),
  ]);
  return h.div.class("rows-tab").children(
    h.div.class("filters").children(
      h.select
        .attr("aria-label", "Rows of")
        .value(model.rows.collection)
        .on("change", ({ value }) => OverlayMessage.ChoseRowsCollection({ collection: value }))
        .children(...Array.map(names, (name) => h.option.attr("value", name).children(name))),
      h.button.on("click", OverlayMessage.ClickedReloadRows()).children("Reload")
    ),
    model.rows.error !== null &&
      h.p.attr("role", "alert").children(`Could not read the rows: ${model.rows.error}`),
    Array.isReadonlyArrayEmpty(model.rows.rows)
      ? h.p.class("note").children("No rows.")
      : h.ul
          .class("plain")
          .attr("aria-label", "Rows")
          .children(
            ...Array.map(model.rows.rows, (row) =>
              RowItem(
                h,
                row,
                model.rows.focus === row.id,
                Option.getOrElse(
                  Record.get(pending, rowKey(model.rows.collection, row.id)),
                  () => []
                ),
                model.rows.focus === row.id
                  ? historyOf(model, { collection: model.rows.collection, id: row.id })
                  : []
              )
            )
          )
  );
};

const sameValue = Option.makeEquivalence(String.Equivalence);

const RowItem = (
  h: H,
  row: typeof RowView.Type,
  isFocused: boolean,
  pending: ReadonlyArray<number>,
  history: ReadonlyArray<{
    readonly seq: number;
    readonly tag: string;
    readonly value: Option.Option<string>;
  }>
) =>
  h.li
    .class(isFocused ? "row-value focused" : "row-value")
    .attr("aria-label", `Row ${row.id}`)
    .children(
      h.code.children(row.id),
      " ",
      Option.match(row.current, {
        onNone: () => h.em.children("deleted locally"),
        onSome: (value) => h.span.class("value").children(value),
      }),
      !sameValue(row.confirmed, row.current) &&
        h.p.class("note").children(
          Option.match(row.confirmed, {
            onNone: () => "Not on the server yet",
            onSome: (value) => `Server: ${value}`,
          })
        ),
      !Array.isReadonlyArrayEmpty(pending) &&
        h.p.class("note").children(`Pending: ${Array.map(pending, (id) => `#${id}`).join(", ")}`),
      !Array.isReadonlyArrayEmpty(history) &&
        h.ol
          .class("plain")
          .attr("aria-label", "History")
          .children(
            ...Array.map(history, (at) =>
              h.li.children(
                h.button
                  .class("link")
                  .on("click", OverlayMessage.OpenedEntry({ seq: at.seq }))
                  .children(`#${at.seq} ${at.tag}`),
                " ",
                Option.getOrElse(at.value, () => "absent")
              )
            )
          )
    );

const Journal = (h: H, model: Model) =>
  Array.isReadonlyArrayEmpty(model.journal)
    ? h.p.class("note").children("The journal is empty.")
    : h.ol
        .class("plain")
        .attr("aria-label", "Journal")
        .children(
          ...Array.map(model.journal, (row) =>
            h.li.children(
              h.strong.children(row.phase),
              ` #${row.mutationId} ${row.mutator}`,
              row.reason !== null && ` (${row.reason})`
            )
          )
        );

const describeSubset = (subset: Subset.Subset): string =>
  [
    subset.collection,
    Predicate.isTagged(subset.where, "True")
      ? ""
      : `where ${Option.getOrElse(toJson(subset.where), () => "?")}`,
    subset.limit === undefined ? "" : `limit ${subset.limit}`,
  ]
    .filter(String.isNonEmpty)
    .join(" ");

/** A read as the Reads tab lists it: its window, with what it includes. */
const describeRead = (entry: Client.LedgerEntry): string =>
  Array.isReadonlyArrayEmpty(entry.edges)
    ? describeSubset(entry.root)
    : `${describeSubset(entry.root)} include ${Array.map(entry.edges, (edge) => edge.name).join(", ")}`;

/** A ledger entry as the Reads tab keeps it. */
const readRowOf = (entry: Client.LedgerEntry): ReadRow => ({
  key: entry.key,
  collection: entry.root.collection,
  description: describeRead(entry),
  url: entry.url,
  observers: entry.observers,
  pins: entry.pins,
  heldUntil: entry.heldUntil,
  isPulled: entry.isPulled,
  coveredBy: entry.coveredBy,
});

/** Waiting on its rows: neither pulled nor covered by another read. */
const isLoading = (read: ReadRow): boolean => !read.isPulled && Option.isNone(read.coveredBy);

/** Worth a look: loading, or released and held for its idle time. */
const isActive = (read: ReadRow): boolean => isLoading(read) || Option.isSome(read.heldUntil);

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const statusOf = (read: ReadRow, reads: ReadonlyArray<ReadRow>): string =>
  Option.match(read.heldUntil, {
    onSome: (at) => `Held until ${time(at)}`,
    onNone: () =>
      read.isPulled
        ? "Synced"
        : Option.match(read.coveredBy, {
            onNone: () => "Loading",
            onSome: (key) =>
              `Covered by ${Option.getOrElse(
                Option.map(
                  Array.findFirst(reads, (other) => other.key === key),
                  (other) => other.description
                ),
                () => key
              )}`,
          }),
  });

/** The reads the find text and "Show active" leave, grouped by collection in name order. */
const readGroups = (
  model: Model,
  reads: ReadonlyArray<ReadRow>
): ReadonlyArray<readonly [string, ReadonlyArray<ReadRow>]> => {
  const query = String.toLowerCase(model.reads.query);
  const kept = Array.filter(
    reads,
    (read) =>
      (!model.reads.isActiveOnly || isActive(read)) &&
      (query === "" ||
        String.includes(query)(String.toLowerCase(read.description)) ||
        Option.exists(read.url, (url) => String.includes(query)(String.toLowerCase(url))))
  );
  return Array.sort(
    Record.toEntries(Array.groupBy(kept, (read) => read.collection)),
    Order.mapInput(Order.String, ([collection]: readonly [string, unknown]) => collection)
  );
};

/** A read's lifecycle in the activity log: its registrations, holds and releases. */
const lifecycleOf = (model: Model, ledgerKey: string): ReadonlyArray<Entry> => {
  const key = ActivityLog.readKey(ledgerKey);
  return Array.filter(model.entries, (entry) => "key" in entry && entry.key === key);
};

const ReadItem = (h: H, model: Model, reads: ReadonlyArray<ReadRow>, read: ReadRow) => {
  const isOpen = Option.contains(model.reads.open, read.key);
  const lifecycle = lifecycleOf(model, read.key);
  return h.li.attr("aria-label", `Read ${read.description}`).children(
    h.button
      .class(isOpen ? "row selected" : "row")
      .attr("aria-expanded", isOpen ? "true" : "false")
      .on("click", OverlayMessage.OpenedRead({ key: read.key }))
      .children(read.description),
    h.p
      .class(isLoading(read) ? "note loading" : "note")
      .children(
        `${statusOf(read, reads)} · ${plural(read.observers, "observer")} · ${plural(read.pins, "pin")}`
      ),
    Option.match(read.url, {
      onNone: () => null,
      onSome: (url) => h.p.class("note").children(url),
    }),
    isOpen &&
      (Array.isReadonlyArrayEmpty(lifecycle)
        ? h.p.class("note").children("Nothing about this read in the activity log.")
        : h.ol
            .class("plain")
            .attr("aria-label", "Lifecycle")
            .children(
              ...Array.map(lifecycle, (entry) =>
                h.li.children(
                  h.button
                    .on("click", OverlayMessage.OpenedEntry({ seq: entry.seq }))
                    .children(`#${entry.seq} ${entry._tag}`),
                  ` ${time(entry.at)}`
                )
              )
            ))
  );
};

const ClientReads = (h: H, model: Model) =>
  Option.match(model.reads.rows, {
    onNone: () =>
      h.p
        .class("note")
        .children("Pass the app's Client to the devtools (`client`) to list its reads."),
    onSome: (reads) => {
      const groups = readGroups(model, reads);
      return h.div.children(
        h.div.class("filters").children(
          h.input
            .attr("type", "search")
            .attr("aria-label", "Find a read")
            .attr("placeholder", "Find a read")
            .value(model.reads.query)
            .on("input", ({ value }) => OverlayMessage.TypedReadQuery({ text: value })),
          h.button
            .attr("aria-pressed", model.reads.isActiveOnly ? "true" : "false")
            .on("click", OverlayMessage.ClickedActiveOnly())
            .children("Show active")
        ),
        Array.isReadonlyArrayEmpty(groups)
          ? h.p
              .class("note")
              .children(Array.isReadonlyArrayEmpty(reads) ? "No live reads." : "No read matches.")
          : h.div.children(
              ...Array.map(groups, ([collection, rows]) => {
                const loading = Array.filter(rows, isLoading).length;
                const held = Array.filter(rows, (read) => Option.isSome(read.heldUntil)).length;
                return h.section
                  .attr("aria-label", collection)
                  .children(
                    h.h3.children(
                      collection,
                      " ",
                      h.span
                        .class("note")
                        .children(
                          [
                            plural(rows.length, "read"),
                            loading > 0 ? `${loading} loading` : "",
                            held > 0 ? `${held} held` : "",
                          ]
                            .filter(String.isNonEmpty)
                            .join(" · ")
                        )
                    ),
                    h.ul
                      .class("plain")
                      .children(...Array.map(rows, (read) => ReadItem(h, model, reads, read)))
                  );
              })
            )
      );
    },
  });

const ReadsTab = (h: H, model: Model) =>
  h.div.children(
    ClientReads(h, model),
    h.h3.children("Engine subscriptions"),
    h.p.class("note").children(`Cookie: ${model.snapshot.cookie ?? "none yet"}`),
    Array.isReadonlyArrayEmpty(model.snapshot.subscriptions)
      ? h.p.class("note").children("None.")
      : h.ul.class("plain").children(
          ...Array.map(model.snapshot.subscriptions, (subset) =>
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
    Array.isReadonlyArrayEmpty(model.snapshot.collections)
      ? h.p.class("note").children("None synced yet.")
      : h.ul
          .class("plain")
          .children(
            ...Array.map(model.snapshot.collections, (collection) =>
              h.li.children(
                `${collection.name}: ${collection.rowCount} rows${collection.local === true ? " (local only)" : ""}`
              )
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
    model.snapshot.offline !== null &&
      h.button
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
    model.status !== null && h.p.attr("role", "status").children(model.status)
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
          ...Array.map(tabLabels, ([tab, label]) =>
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
            ...Array.map(corners, ([position, label]) =>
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
                ? ReadsTab(h, model)
                : model.tab === "rows"
                  ? RowsTab(h, model)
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
      rows: { collection: "", rows: [], focus: null, error: null },
      reads: { rows: Option.none(), query: "", isActiveOnly: false, open: Option.none() },
      kept: [],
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

      ChoseTab: ($, { tab }) => {
        const collection = rowsCollectionOf($.model);
        const next = $.evolve({ tab, rows: (rows) => ({ ...rows, collection }) });
        return tab === "rows" && collection !== "" ? next.run(LoadRows.make({ collection })) : next;
      },

      ChoseKind: ($, { kind }) => $.evolve({ kind }),

      TypedCollection: ($, { text }) => $.evolve({ collection: text }),

      SelectedEntry: ($, { seq }) => $.evolve({ selected: seq }),

      ClickedFollow: ($) => $.evolve({ selected: null }),

      ClickedClear: ($) => $.evolve({ entries: [], selected: null, kept: [] }),

      Recorded: ($, { entry }) => {
        if (!shown($.props.settings.exclude, entry)) return $.model;
        const entries = Array.takeRight([...$.model.entries, entry], $.props.settings.size);
        const oldest = Option.getOrElse(
          Option.map(Array.head(entries), (first) => first.seq),
          () => entry.seq
        );
        return $.evolve({
          entries,
          // Values go with their entry once it leaves the buffer.
          kept: (kept) => Array.filter(kept, (at) => at.seq >= oldest),
          unseenFailures: (count) =>
            !$.model.isOpen && kindOf(entry) === "problems" ? count + 1 : count,
        });
      },

      Captured: ($, { seq, rows }) =>
        Array.some($.model.entries, (entry) => entry.seq === seq)
          ? $.evolve({ kept: (kept) => [...kept, { seq, rows }] })
          : $.model,

      Refreshed: ($, { snapshot }) => $.evolve({ snapshot }),

      JournalChanged: ($, { journal }) => $.evolve({ journal }),

      ClickedAction: ($, { action }) =>
        $.evolve({ isConfirmingClear: false, status: null }).run(RunAction.make({ action })),

      ClickedClearStore: ($) => $.evolve({ isConfirmingClear: true }),

      CancelledClearStore: ($) => $.evolve({ isConfirmingClear: false }),

      ActionEnded: ($, { status }) => $.evolve({ status }),

      ChoseRowsCollection: ($, { collection }) =>
        $.evolve({ rows: { collection, rows: [], focus: null, error: null } }).run(
          LoadRows.make({ collection })
        ),

      OpenedRow: ($, { collection, id }) =>
        $.evolve({ tab: "rows", rows: { collection, rows: [], focus: id, error: null } }).run(
          LoadRows.make({ collection })
        ),

      ClickedReloadRows: ($) =>
        $.evolve({ rows: (rows) => ({ ...rows, error: null }) }).run(
          LoadRows.make({ collection: $.model.rows.collection })
        ),

      RowsLoaded: ($, { collection, rows }) =>
        collection === $.model.rows.collection
          ? $.evolve({ rows: (current) => ({ ...current, rows, error: null }) })
          : $.model,

      RowsFailed: ($, { collection, message }) =>
        collection === $.model.rows.collection
          ? $.evolve({ rows: (current) => ({ ...current, error: message }) })
          : $.model,

      ReadsChanged: ($, { reads }) =>
        $.evolve({ reads: (current) => ({ ...current, rows: Option.some(reads) }) }),

      TypedReadQuery: ($, { text }) =>
        $.evolve({ reads: (current) => ({ ...current, query: text }) }),

      ClickedActiveOnly: ($) =>
        $.evolve({ reads: (current) => ({ ...current, isActiveOnly: !current.isActiveOnly }) }),

      OpenedRead: ($, { key }) =>
        $.evolve({
          reads: (current) => ({
            ...current,
            open: Option.contains(current.open, key) ? Option.none() : Option.some(key),
          }),
        }),

      OpenedEntry: ($, { seq }) => $.evolve({ tab: "timeline", selected: seq }),
    },
    subscriptions: ({ props }) => [
      Subscription.make(
        "legation/activity",
        props.core.activity.pipe(
          Stream.catch(() => Stream.empty),
          Stream.flatMap((entry) =>
            Stream.concat(
              Stream.make(OverlayMessage.Recorded({ entry })),
              capturesOf(props.core, entry)
            )
          )
        )
      ),
      Subscription.make(
        "legation/reads",
        props.core.reads.pipe(
          Stream.map((entries) =>
            OverlayMessage.ReadsChanged({ reads: Array.map(entries, readRowOf) })
          )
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
  .pipe(Component.provide(Layer.mergeAll(RunAction.layer, LoadRows.layer, SavePreferences.layer)));
