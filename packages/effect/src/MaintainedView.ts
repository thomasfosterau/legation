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
 * replaced. A generation that could not be moved leaves no window usable until
 * one can be. Updates are exact when one writer applies a view's changes at a
 * time, or the store's writes are serial (a Durable Object); over Workers KV
 * two concurrent writers can lose an update, which the entry's TTL bounds.
 *
 * Like `ReadThroughCache`, a view is shared by every reader: declare it only
 * over a predicate every viewer may see (ADR-0032's anonymous eligibility).
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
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
  // Moved by a change to a row of no known group: a load it overlaps may hold that row.
  const unindexedKey = `${base}:t:unindexed`;
  // Set while the generation is behind a change: every read loads, and stores nothing.
  const isBehind = Ref.makeUnsafe(false);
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
  // Every window misses from here on. Workers KV takes about one write a second per key, so a bump
  // that fails is tried again after that; one that still fails leaves this instance reading through
  // the view, and the next change or read tries again.
  const bumpGeneration = Effect.fnUntraced(function* () {
    yield* Ref.set(isBehind, true);
    const first = yield* bump(generationKey);
    const moved = Option.isSome(first)
      ? first
      : yield* Effect.andThen(Effect.sleep("1 second"), bump(generationKey));
    if (Option.isSome(moved)) yield* Ref.set(isBehind, false);
  });
  const indexRow = (id: string, group: Option.Option<string>): Effect.Effect<boolean> =>
    Option.match(group, {
      onNone: () => store.remove(groupOfRowKey(id)),
      onSome: (key) => store.set(groupOfRowKey(id), key),
    }).pipe(Effect.as(true), quietly(`indexing "${id}" failed`, false));
  /** Record each row's group; whether every one was recorded. */
  const indexRows = (
    entries: ReadonlyArray<readonly [string, Option.Option<string>]>
  ): Effect.Effect<boolean> =>
    Option.isSome(groupBy)
      ? Effect.map(
          Effect.forEach(entries, ([id, group]) => indexRow(id, group), { concurrency: 8 }),
          Array.every((done) => done)
        )
      : Effect.succeed(true);

  const sameToken = Option.makeEquivalence(String.Equivalence);
  /** Whether two reads of one token both succeeded and agree. */
  const isSameToken = (
    before: Option.Option<Option.Option<string>>,
    after: Option.Option<Option.Option<string>>
  ): boolean =>
    Option.isSome(before) && Option.isSome(after) && sameToken(before.value, after.value);

  const isCurrent = (
    window: Window<A>,
    generation: Option.Option<string>,
    token: Option.Option<string>,
    end: number
  ): boolean =>
    sameToken(window.generation, generation) &&
    sameToken(window.token, token) &&
    (window.isComplete || window.rows.length >= end);

  const read: MaintainedView<A>["read"] = (options, load) => {
    const group = options.group ?? "";
    const offset = Math.max(0, options.offset ?? 0);
    const end = offset + Math.max(0, options.limit);
    const slice = (rows: ReadonlyArray<Row<A>>) => rows.slice(offset, end);
    return Effect.gen(function* () {
      if (yield* Ref.get(isBehind)) {
        if (Option.isNone(yield* bump(generationKey))) return slice(yield* load(end));
        yield* Ref.set(isBehind, false);
      }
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
      const unindexed = yield* get(unindexedKey);
      const loaded = yield* load(count);
      // A reader names the group, so one with no rows is not kept: it would be there for good.
      const isKept = Option.isNone(groupBy) || Array.isReadonlyArrayNonEmpty(loaded);
      if (Option.isSome(generation) && Option.isSome(token) && isKept) {
        const rows = loaded.slice(0, definition.capacity);
        // Indexed first, so a change from here on finds the group of every row the window holds; one
        // before that moved the unindexed token.
        const isIndexed = yield* indexRows(
          rows.map((row) => [row.id, Option.some(group)] as const)
        );
        if (isIndexed && isSameToken(unindexed, yield* get(unindexedKey))) {
          yield* writeWindow(group, {
            generation: generation.value,
            token: token.value,
            isComplete: loaded.length < count && loaded.length <= definition.capacity,
            rows,
          });
        }
      }

      return slice(loaded);
    });
  };

  /** The rows of `view` that an incomplete window can vouch for: none past its last stored row. */
  const heldBy =
    (window: Window<A>) =>
    (row: Row<A>): boolean =>
      window.isComplete ||
      Option.exists(
        Array.last(window.rows),
        (last) =>
          compare(
            { id: Ids.rowId(row.id), value: row.value },
            { id: Ids.rowId(last.id), value: last.value }
          ) <= 0
      );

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
      const withoutRemoved = Array.reduce(removedIds, start, (view, id) =>
        LiveView.del(view, Ids.rowId(id))
      );
      const updated = Array.reduce(added, withoutRemoved, (view, row) =>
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

  /** A change's row before it, when the view's schema accepts that value. */
  const oldValue = (id: string, hints: ReadonlyArray<ChangeHint>): Option.Option<A> =>
    Option.filter(
      Option.map(
        Array.findFirst(
          hints.flatMap((hint) => hint.oldValues ?? []),
          (row) => row.id === id
        ),
        ({ value }) => value
      ),
      isValue
    );

  /** The groups the index gives `ids`, without those it lacks; `None` when it could not be read. */
  const groupsIndexed = (ids: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(
        ids,
        (id) =>
          Effect.map(
            get(groupOfRowKey(id)),
            Option.map(Option.map((group) => [group, id] as const))
          ),
        { concurrency: 8 }
      ),
      (found) => Option.map(Option.all(found), Array.getSomes)
    );

  /**
   * The groups the changed rows were in, with their ids: from their old values, else from the index.
   * `None` when a row's group could not be read, or may be in a window without the index saying so.
   */
  const groupsBefore = Effect.fnUntraced(function* (
    ids: ReadonlyArray<string>,
    hints: ReadonlyArray<ChangeHint>
  ): Effect.fn.Return<Option.Option<ReadonlyArray<readonly [string, string]>>> {
    if (Option.isNone(groupBy)) return Option.some(ids.map((id) => ["", id] as const));
    const [named, unknown] = Array.partition(ids, (id) =>
      Result.fromOption(
        Option.map(oldValue(id, hints), (value) => [groupOf(value), id] as const),
        () => id
      )
    );
    const indexed = yield* groupsIndexed(unknown);
    if (Option.isNone(indexed) || indexed.value.length === unknown.length) {
      return Option.map(indexed, (found) => [...named, ...found]);
    }
    // A row the index lacks is new, or in a load still running: that load sees the token move and
    // stores nothing, or stored its window meanwhile and the index has the row by now.
    if (Option.isNone(yield* bump(unindexedKey))) return Option.none();

    return Option.map(yield* groupsIndexed(unknown), (found) => [...named, ...found]);
  });

  /** Each changed id with the group it is in now: none for a deleted row. */
  const movedTo = (ids: ReadonlyArray<string>, current: ReadonlyArray<Row<A>>) =>
    ids.map(
      (id) =>
        [
          id,
          Option.map(
            Array.findFirst(current, (row) => row.id === id),
            (row) => groupOf(row.value)
          ),
        ] as const
    );

  const apply: MaintainedView<A>["apply"] = (hints) =>
    Effect.gen(function* () {
      const mine = hints.filter((hint) => hint.collection === definition.collection);
      if (Array.isReadonlyArrayEmpty(mine)) return;
      const values = mine.flatMap((hint) => hint.values ?? []);
      const valued = values.filter((row): row is Valued<A> & typeof row => isValue(row.value));
      // A change the view can't follow row by row: every window misses.
      if (mine.some((hint) => hint.values === undefined) || valued.length !== values.length) {
        yield* bumpGeneration();
        return;
      }
      const ids = Array.dedupe(mine.flatMap((hint) => hint.ids.map(globalThis.String)));
      const current = Array.map(valued, (row): Row<A> => ({ id: row.id, value: row.value }));
      const known = yield* groupsBefore(ids, mine);
      // Indexed before any window holds the rows, as a load does.
      const isIndexed = yield* indexRows(movedTo(ids, current));
      if (Option.isNone(known) || !isIndexed) {
        yield* bumpGeneration();
        return;
      }
      const previous = known.value;
      const additions = current.map((row) => [groupOf(row.value), row] as const);
      const groups = Array.dedupe([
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
    });

  return { read, apply };
};

/** Fold `hints` into every view, one after another. */
export const applyAll = (
  views: ReadonlyArray<Pick<MaintainedView<never>, "apply">>,
  hints: ReadonlyArray<ChangeHint>
): Effect.Effect<void> =>
  Effect.forEach(views, (view) => view.apply(hints), { concurrency: 1, discard: true });
