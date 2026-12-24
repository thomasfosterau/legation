/**
 * MaintainedView
 *
 * A server-side materialized view of a collection (ADR-0037): the first
 * `capacity` rows matching a `Predicate`, in a `Subset` order, optionally one
 * window per group (a backlinks list per target). Committed changes update the
 * stored window in place through `LiveView`, the same ordered-tree machinery
 * the client replica runs, instead of dropping it, so a list or a backlinks
 * group stays current without a full recompute.
 *
 * State lives in a `KeyValueStore`, beside `ReadThroughCache`'s entries. Each
 * group's window records the view's generation and the group's token; a change
 * without row values bumps the generation (every group misses and is reloaded),
 * and a load that raced a change stores under a token the change already
 * replaced. Updates are exact when one writer applies a view's changes at a
 * time, or the store's writes are serial (a Durable Object); over Workers KV
 * two concurrent writers can lose an update, which the entry's TTL bounds.
 *
 * Like `ReadThroughCache`, a view is shared by every reader: declare it only
 * over a predicate every viewer may see (ADR-0032's anonymous eligibility).
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { ChangeHint } from "./Backend.js";
import * as Ids from "./internal/Ids.js";
import * as LiveView from "./LiveView.js";
import * as Predicate from "./Predicate.js";
import * as Subset from "./Subset.js";

/** A view's row: its id and value. */
export interface Row<A> {
  readonly id: string;
  readonly value: A;
}

/** A view's declaration. */
export interface Definition<A, I> {
  /** Names the view's keys in the store; unique per store. Change it to orphan every stored window. */
  readonly name: string;
  /** The collection whose changes the view follows. */
  readonly collection: string;
  /** Which rows belong. Default: every row. */
  readonly where?: Predicate.Predicate;
  /** The window's order (`Subset`'s, with its id tie-break). */
  readonly orderBy: ReadonlyArray<Subset.OrderBy>;
  /**
   * The most rows a window holds: the largest page served from it plus some
   * slack, so deletes rarely empty it below a page and force a reload.
   */
  readonly capacity: number;
  /** A row value's schema: how it is stored, and what a change's value must be to be applied. */
  readonly schema: Schema.Codec<A, I>;
  /** One window per group key (a backlink's target); omitted, the view is one window. */
  readonly groupBy?: (value: A) => string;
}

/** Options for {@link MaintainedView.read}. */
export interface ReadOptions {
  /** The group to read; omit for an ungrouped view. */
  readonly group?: string;
  /** Rows to skip. Default 0. */
  readonly offset?: number;
  /** Rows to return. */
  readonly limit: number;
}

/** A view bound to its store. */
export interface MaintainedView<A> {
  /**
   * The rows at `offset` to `offset + limit` of a window: from the store when
   * the window is current and holds them, else from `load`, which returns the
   * first `count` rows of the window (ordered and filtered as the view is)
   * and seeds it. `count` is the larger of `capacity` and `offset + limit`.
   */
  readonly read: <E, R>(
    options: ReadOptions,
    load: (count: number) => Effect.Effect<ReadonlyArray<Row<A>>, E, R>
  ) => Effect.Effect<ReadonlyArray<Row<A>>, E, R>;
  /**
   * Fold committed changes into the stored windows: the hints of the view's
   * collection, with their values. Never fails: a store failure is logged, and
   * leaves the windows it touched to miss.
   */
  readonly apply: (hints: ReadonlyArray<ChangeHint>) => Effect.Effect<void>;
}

/** The stored form of a window. */
const windowCodec = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.fromJsonString(
    Schema.toCodecJson(
      Schema.Struct({
        generation: Schema.Option(Schema.String),
        token: Schema.Option(Schema.String),
        isComplete: Schema.Boolean,
        rows: Schema.Array(Schema.Struct({ id: Schema.String, value: schema })),
      })
    )
  );

/** A group's stored window: the tokens it was stored under, whether it holds every matching row, and its rows. */
interface Window<A> {
  readonly generation: Option.Option<string>;
  readonly token: Option.Option<string>;
  readonly isComplete: boolean;
  readonly rows: ReadonlyArray<Row<A>>;
}

/** A change's row with a value the view's schema accepts. */
interface Valued<A> {
  readonly id: string;
  readonly value: A;
}

/** Bind a view to `store`. */
export const make = <A, I>(
  store: KeyValueStore.KeyValueStore,
  definition: Definition<A, I>
): MaintainedView<A> => {
  const base = `legation:view:${definition.name}`;
  const generationKey = `${base}:t:generation`;
  const tokenKey = (group: string) => `${base}:t:group:${group}`;
  const windowKey = (group: string) => `${base}:w:${group}`;
  const groupOfRowKey = (id: string) => `${base}:i:${id}`;
  const codec = windowCodec(definition.schema);
  const isValue = Schema.is(definition.schema);
  const subset = Subset.make({
    collection: definition.collection,
    where: definition.where ?? Predicate.always,
    orderBy: definition.orderBy,
  });
  const compare = Subset.comparator(definition.orderBy);
  const groupBy = Option.fromUndefinedOr(definition.groupBy);
  const groupOf = (value: A): string =>
    Option.match(groupBy, { onNone: () => "", onSome: (key) => key(value) });

  /** `self`, with a failure logged and replaced by `fallback`: the view never fails its caller. */
  const quietly =
    <B>(message: string, fallback: B) =>
    <E>(self: Effect.Effect<B, E>): Effect.Effect<B> =>
      Effect.catchCause(self, (cause) =>
        Effect.as(
          Effect.logWarning(`MaintainedView "${definition.name}": ${message}`, cause),
          fallback
        )
      );

  /** A key's value, or `None` when the store failed: not provably unchanged. */
  const get = (key: string): Effect.Effect<Option.Option<Option.Option<string>>> =>
    Effect.map(store.get(key), (value) => Option.some(Option.fromUndefinedOr(value))).pipe(
      quietly(`reading "${key}" failed`, Option.none())
    );
  const readWindow = (group: string): Effect.Effect<Option.Option<Window<A>>> =>
    store.get(windowKey(group)).pipe(
      Effect.flatMap((raw) =>
        raw === undefined ? Effect.succeedNone : Effect.asSome(Schema.decodeEffect(codec)(raw))
      ),
      quietly(`reading the window of "${group}" failed`, Option.none())
    );
  const writeWindow = (group: string, window: Window<A>): Effect.Effect<void> =>
    Schema.encodeEffect(codec)(window).pipe(
      Effect.flatMap((raw) => store.set(windowKey(group), raw)),
      quietly<void>(`writing the window of "${group}" failed`, undefined)
    );
  const dropWindow = (group: string): Effect.Effect<void> =>
    store.remove(windowKey(group)).pipe(quietly<void>(`dropping "${group}" failed`, undefined));
  const bump = (key: string): Effect.Effect<Option.Option<string>> => {
    const token = crypto.randomUUID();
    return store
      .set(key, token)
      .pipe(Effect.as(Option.some(token)), quietly(`bumping "${key}" failed`, Option.none()));
  };
  const indexRow = (id: string, group: Option.Option<string>): Effect.Effect<void> =>
    Option.match(group, {
      onNone: () => store.remove(groupOfRowKey(id)),
      onSome: (key) => store.set(groupOfRowKey(id), key),
    }).pipe(quietly<void>(`indexing "${id}" failed`, undefined));
  const indexRows = (entries: ReadonlyArray<readonly [string, Option.Option<string>]>) =>
    Option.isSome(groupBy)
      ? Effect.forEach(entries, ([id, group]) => indexRow(id, group), {
          concurrency: 8,
          discard: true,
        })
      : Effect.void;

  const isCurrent = (
    window: Window<A>,
    generation: Option.Option<string>,
    token: Option.Option<string>,
    end: number
  ): boolean =>
    Option.makeEquivalence(Str.Equivalence)(window.generation, generation) &&
    Option.makeEquivalence(Str.Equivalence)(window.token, token) &&
    (window.isComplete || window.rows.length >= end);

  const read: MaintainedView<A>["read"] = (options, load) => {
    const group = options.group ?? "";
    const offset = Math.max(0, options.offset ?? 0);
    const end = offset + Math.max(0, options.limit);
    const slice = (rows: ReadonlyArray<Row<A>>) => rows.slice(offset, end);
    return Effect.gen(function* () {
      const [generation, token, window] = yield* Effect.all(
        [get(generationKey), get(tokenKey(group)), readWindow(group)],
        { concurrency: "unbounded" }
      );
      if (
        Option.isSome(window) &&
        Option.isSome(generation) &&
        Option.isSome(token) &&
        isCurrent(window.value, generation.value, token.value, end)
      ) {
        return slice(window.value.rows);
      }
      const count = Math.max(definition.capacity, end);
      const loaded = yield* load(count);
      if (Option.isSome(generation) && Option.isSome(token)) {
        const rows = loaded.slice(0, definition.capacity);
        yield* writeWindow(group, {
          generation: generation.value,
          token: token.value,
          isComplete: loaded.length < count,
          rows,
        });
        yield* indexRows(rows.map((row) => [row.id, Option.some(group)] as const));
      }
      return slice(loaded);
    });
  };

  /** The rows of `view` that an incomplete window can vouch for: none past its last stored row. */
  const heldBy =
    (window: Window<A>) =>
    (row: Row<A>): boolean =>
      window.isComplete ||
      Option.match(Arr.last(window.rows), {
        onNone: () => false,
        onSome: (last) =>
          compare(
            { id: Ids.rowId(row.id), value: row.value },
            { id: Ids.rowId(last.id), value: last.value }
          ) <= 0,
      });

  /** Fold one group's removed ids and new rows into its stored window. */
  const update = (
    group: string,
    removedIds: ReadonlyArray<string>,
    added: ReadonlyArray<Row<A>>
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const previous = yield* Effect.all([get(generationKey), get(tokenKey(group))], {
        concurrency: "unbounded",
      });
      const token = yield* bump(tokenKey(group));
      const stored = yield* readWindow(group);
      if (Option.isNone(stored)) return;
      const window = stored.value;
      // A window a racing load stored holds rows from before a change it never saw: folding
      // this one in would make it current. It goes, and the next read loads.
      const [generation, last] = previous;
      const isFoldable =
        Option.isSome(token) &&
        Option.isSome(generation) &&
        Option.isSome(last) &&
        isCurrent(window, generation.value, last.value, 0);
      if (!isFoldable) {
        yield* dropWindow(group);
        return;
      }
      const start = LiveView.make<A>(
        subset,
        window.rows.map((row) => ({ id: Ids.rowId(row.id), value: row.value }))
      );
      const withoutRemoved = Arr.reduce(removedIds, start, (view, id) =>
        LiveView.del(view, Ids.rowId(id))
      );
      const updated = Arr.reduce(added, withoutRemoved, (view, row) =>
        LiveView.put(view, { id: Ids.rowId(row.id), value: row.value })
      );
      // An incomplete window holds a prefix of the order: a row that sorts after
      // its last row might have unheld rows before it, so it stays out.
      const all = LiveView.result(updated)
        .map((row): Row<A> => ({ id: row.id, value: row.value }))
        .filter(heldBy(window));
      const hasOverflowed = all.length > definition.capacity;
      yield* writeWindow(group, {
        generation: window.generation,
        token,
        isComplete: window.isComplete && !hasOverflowed,
        rows: all.slice(0, definition.capacity),
      });
    });

  const apply: MaintainedView<A>["apply"] = (hints) =>
    Effect.gen(function* () {
      const mine = hints.filter((hint) => hint.collection === definition.collection);
      if (Arr.isReadonlyArrayEmpty(mine)) return;
      const values = mine.flatMap((hint) => hint.values ?? []);
      const valued = values.filter((row): row is Valued<A> & typeof row => isValue(row.value));
      // A change the view can't follow row by row: every window misses.
      if (mine.some((hint) => hint.values === undefined) || valued.length !== values.length) {
        yield* bump(generationKey);
        return;
      }
      const ids = Arr.dedupe(mine.flatMap((hint) => hint.ids.map(String)));
      const current = Arr.map(valued, (row): Row<A> => ({ id: row.id, value: row.value }));
      const previous: ReadonlyArray<readonly [string, string]> = Option.isSome(groupBy)
        ? Arr.getSomes(
            yield* Effect.forEach(
              ids,
              (id) =>
                Effect.map(get(groupOfRowKey(id)), (group) =>
                  Option.map(Option.flatten(group), (key) => [key, id] as const)
                ),
              { concurrency: 8 }
            )
          )
        : ids.map((id) => ["", id] as const);
      const additions = current.map((row) => [groupOf(row.value), row] as const);
      const groups = Arr.dedupe([
        ...previous.map(([group]) => group),
        ...additions.map(([group]) => group),
      ]);
      yield* Effect.forEach(
        groups,
        (group) =>
          update(
            group,
            previous.filter(([key]) => key === group).map(([, id]) => id),
            additions.filter(([key]) => key === group).map(([, row]) => row)
          ),
        { concurrency: 1, discard: true }
      );
      yield* indexRows(
        ids.map(
          (id) =>
            [
              id,
              Option.map(
                Arr.findFirst(current, (row) => row.id === id),
                (row) => groupOf(row.value)
              ),
            ] as const
        )
      );
    });

  return { read, apply };
};

/** Fold `hints` into every view, one after another. */
export const applyAll = (
  views: ReadonlyArray<Pick<MaintainedView<never>, "apply">>,
  hints: ReadonlyArray<ChangeHint>
): Effect.Effect<void> =>
  Effect.forEach(views, (view) => view.apply(hints), { concurrency: 1, discard: true });
