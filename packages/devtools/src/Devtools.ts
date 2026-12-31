/**
 * Devtools
 *
 * The headless core over the introspection substrate: all data
 * acquisition and every action live here as plain `Effect`/`Stream` values —
 * the same surfaces `@thomasfosterau/legation-svelte` already exposes bindings over — so a
 * panel (this package's Effect UI `Overlay`) is a thin UI over
 * one shared, tested read model, never its own data-acquisition path.
 *
 * Fed exclusively by already-public substrate (the `@thomasfosterau/legation/internal`
 * entrypoint, the same one `@thomasfosterau/legation-svelte` itself depends on):
 * `Introspection` (subscriptions, cookie, collections),
 * `ClientEngine.mutationStates` (the journal/mutation timeline —
 * including the `"dropped"` phase paced compaction settles a compacted entry
 * to, so a devtools timeline never shows a phantom in-flight mutation),
 * `ClientEngine.engineEvents` (the sync activity log), and
 * `ClientEngine.recentSyncFailures`. Nothing here reaches into engine-private
 * state; a capability this core would need that isn't already exposed there
 * is substrate work, not a private hook.
 *
 * Two sources, one {@link DevtoolsCore}: {@link make} attaches to an
 * engine + store this process owns; {@link fromMirror} attaches from a tab
 * that reaches a service-worker-hosted engine only through its `Mirror`
 * (ADR-0010/0021), over the mirror protocol's host-request envelope. Its
 * reads are core's introspection kinds (`Introspection.fromMirror`, served by
 * a host given its store) and its row counts and actions are this package's
 * own kinds ({@link requests}), which the host serves once the app passes
 * {@link hostRequests} to it. Neither reaches into `Mirror` internals: the
 * envelope is public substrate.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ActivityLog,
  type Client,
  ClientStore,
  type Collection,
  type MutatorError,
  type StoreError,
  type SyncRejectedError,
  type TransportError,
  type VersionNotSupportedError,
} from "@thomasfosterau/legation";
import {
  HostRequest,
  Introspection,
  Protocol,
  Subset,
  type ClientEngine,
  type Mirror,
  type MutationState,
} from "@thomasfosterau/legation/internal";

/** One collection's name plus its confirmed row count, for the subscriptions
 * & collections panel's "rows in window" summary. */
export interface CollectionSummary {
  readonly name: string;
  readonly rowCount: number;
  /** A local-only collection (ADR-0038): its rows never sync. Absent for a synced one. */
  readonly local?: true;
}

/**
 * The optional simulated-offline control — the devtools actions panel's
 * offline toggle. Build it from `Transport.simulateOffline` around the app's
 * real transport, or, over the in-memory loopback, from `makeInMemory`'s
 * `setOnline` (`isOffline` reads its status as `"disconnected"`). Omitted when the app never wired a toggleable transport, in
 * which case the panel simply doesn't render that action.
 */
export interface OfflineControl {
  readonly setOffline: (offline: boolean) => Effect.Effect<void>;
  readonly isOffline: Effect.Effect<boolean>;
}

/**
 * One row of a collection, its value as JSON text: as the server last
 * confirmed it, and as reads see it now, with the pending mutations overlaid.
 * Either is none when the row is absent there.
 */
export interface RowView {
  readonly id: string;
  readonly confirmed: Option.Option<string>;
  readonly current: Option.Option<string>;
}

/** Options for {@link make} and {@link fromMirror}. */
/** A row an activity entry names, by collection and id. */
export interface RowRef {
  readonly collection: string;
  readonly id: string;
}

/** A row's values when the devtools read them for an entry: confirmed, and as reads see it. */
export interface RowAt extends RowRef {
  readonly confirmed: Option.Option<string>;
  readonly current: Option.Option<string>;
}

export interface DevtoolsOptions {
  /**
   * The app's collections (`nodes.collections`), so {@link DevtoolsCore.rows}
   * shows each value decoded by its collection's Schema: a `Schema.Redacted`
   * field shows its placeholder. Without them a row shows its stored form.
   * Over a mirror, pass them to {@link hostRequests} instead.
   */
  readonly collections?: Collection.CollectionRegistry;
  readonly offline?: OfflineControl;
  /**
   * The `ActivityLog` memory sink the engine records to (`ActivityLog.layerMemory`'s
   * `MemoryLog`), for {@link DevtoolsCore.activity}. Over a mirror the host's log
   * is read instead, when the host was given one.
   */
  readonly log?: ActivityLog.Memory;
  /**
   * The app's `Client`, for {@link DevtoolsCore.reads}. Its window ledger is
   * its own, so over a mirror pass the tab's Client, not the host's.
   */
  readonly client?: Client.Client;
}

/**
 * The devtools headless core: one instance per engine, shared by every panel
 * mounted over it. Built by {@link make} (an owned engine) or
 * {@link fromMirror} (a host engine reached through a `Mirror`), whose reads
 * and actions can also fail with a `HostRequestError`.
 */
export interface DevtoolsCore {
  // ─── Journal & mutation timeline ──────────────────────────────
  /** The keyed, reactive mutation-state map: re-emits on every fold. */
  readonly mutationStates: Stream.Stream<MutationState.MutationStateMap>;

  // ─── Subscriptions & collections ──────────────────────────────
  /** Active subsets: collection, predicate, order, and window (limit/cursor). */
  readonly subscriptions: Effect.Effect<ReadonlyArray<Subset.Subset>, HostRequest.HostRequestError>;
  /** The current pull cookie, or `undefined` before the first pull. */
  readonly cookie: Effect.Effect<string | undefined, StoreError | HostRequest.HostRequestError>;
  /** Every collection currently holding confirmed rows, with its row count. */
  readonly collections: Effect.Effect<
    ReadonlyArray<CollectionSummary>,
    StoreError | HostRequest.HostRequestError
  >;
  /**
   * A collection's confirmed rows as stored: encoded values, so a reader
   * decodes them through the collection's Schema before showing them.
   */
  readonly storedRows: (
    collection: string
  ) => Effect.Effect<
    ReadonlyArray<ClientStore.StoredRow>,
    StoreError | HostRequest.HostRequestError
  >;

  /** The rows of `collection`, confirmed and as reads see them, ordered by id. */
  readonly rows: (
    collection: string
  ) => Effect.Effect<
    ReadonlyArray<RowView>,
    StoreError | MutatorError | HostRequest.HostRequestError
  >;

  /**
   * The values of some rows now, confirmed and as reads see them, as JSON text
   * decoded like {@link DevtoolsCore.rows}. The overlay reads them as each
   * entry naming rows arrives, so it can show a row as it was at that entry.
   */
  readonly rowsAt: (
    rows: ReadonlyArray<RowRef>
  ) => Effect.Effect<
    ReadonlyArray<RowAt>,
    StoreError | MutatorError | HostRequest.HostRequestError
  >;

  /**
   * The Client's live reads (its window ledger): each registered read, its
   * observers and pins, whether its rows are in, and when a released read's
   * idle time ends. Re-emits as reads move and pulls land; empty without a
   * {@link DevtoolsOptions.client}.
   */
  readonly reads: Stream.Stream<ReadonlyArray<Client.LedgerEntry>>;

  // ─── Sync activity ────────────────────────────────────────────
  /**
   * The unified sync-lifecycle event stream (push/pull/poke/mutation/rebuild).
   * Over a mirror it re-follows the host's stream after a host restart.
   */
  readonly events: Stream.Stream<ClientEngine.EngineEvent, HostRequest.HostRequestError>;
  /**
   * The most recent terminal sync failures (retry exhausted), oldest first —
   * the "last error" surface. A point-in-time read: re-read it as `events`
   * move.
   */
  readonly syncFailures: Effect.Effect<
    ReadonlyArray<ClientEngine.SyncFailure>,
    HostRequest.HostRequestError
  >;
  /**
   * The activity log's held entries, then each new one: numbered, timed and
   * linked by cause. Empty when no log was given. Over a mirror it re-follows
   * the host's log after the stream ends with the host, replaying the entries
   * the host then holds.
   */
  readonly activity: Stream.Stream<ActivityLog.Entry, HostRequest.HostRequestError>;

  // ─── Actions ──────────────────────────────────────────────────
  /** Push the journal now. */
  readonly forcePush: Effect.Effect<
    void,
    | TransportError
    | SyncRejectedError
    | StoreError
    | VersionNotSupportedError
    | HostRequest.HostRequestError
  >;
  /** Pull a patch now and rebase. */
  readonly forcePull: Effect.Effect<
    void,
    ClientEngine.SyncFailure["error"] | VersionNotSupportedError | HostRequest.HostRequestError
  >;
  /** Drop an active subscription. */
  readonly dropSubscription: (
    subset: Subset.Subset
  ) => Effect.Effect<void, HostRequest.HostRequestError>;
  /** Destructive: clear every confirmed row from the store. Gate behind a confirm in the UI. */
  readonly clearStore: Effect.Effect<void, StoreError | HostRequest.HostRequestError>;
  /** Run a mutator with args in encoded (wire) form, as `ClientEngine.mutateEncoded` does. */
  readonly mutate: (
    mutator: string,
    args: unknown
  ) => Effect.Effect<void, MutatorError | StoreError | HostRequest.HostRequestError>;
  /** The simulated-offline toggle, if the app wired one — see {@link OfflineControl}. */
  readonly offline?: OfflineControl;
}

/** Every collection holding confirmed rows, with its row count, read off the store. */
const collectionSummaries = Effect.fnUntraced(function* (
  store: ClientStore.ClientStore
): Effect.fn.Return<ReadonlyArray<CollectionSummary>, StoreError> {
  const synced = yield* Effect.forEach(
    yield* store.listCollections,
    (name) =>
      store
        .listRows(name)
        .pipe(Effect.map((rows): CollectionSummary => ({ name, rowCount: rows.length }))),
    { concurrency: 1 }
  );
  const local = yield* Effect.forEach(
    yield* store.listLocalCollections,
    (name) =>
      store
        .listLocalRows(name)
        .pipe(
          Effect.map((rows): CollectionSummary => ({ name, rowCount: rows.length, local: true }))
        ),
    { concurrency: 1 }
  );

  return [...synced, ...local];
});

/** A collection's stored rows, its local rows when it is a local-only collection. */
const storedRowsOf =
  (store: ClientStore.ClientStore) =>
  (collection: string): Effect.Effect<ReadonlyArray<ClientStore.StoredRow>, StoreError> =>
    Effect.flatMap(store.listLocalCollections, (local) =>
      Array.contains(local, collection)
        ? store.listLocalRows(collection)
        : store.listRows(collection)
    );

/** A value as JSON text, or none when it holds something JSON can't carry. */
const toJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A stored value as JSON text, decoded by its collection's Schema when one is given. */
const displayOf = (
  registry: Option.Option<Collection.CollectionRegistry>,
  collection: string,
  row: ClientStore.StoredRow | ClientEngine.LocalRow
): Option.Option<string> =>
  toJson(
    Option.getOrElse(
      Option.flatMap(
        Option.flatMapNullishOr(registry, (collections) => collections.get(collection)),
        (definition) => Schema.decodeUnknownOption(definition.schema)(row.value)
      ),
      () => row.value
    )
  ).pipe(Option.orElse(() => Option.some(String(row.value))));

/** The rows of `collection`: confirmed, read off the store, and as the engine's reads see them. */
const rowsOf =
  (
    engine: ClientEngine.ClientEngine,
    store: ClientStore.ClientStore,
    registry: Option.Option<Collection.CollectionRegistry>
  ) =>
  (collection: string): Effect.Effect<ReadonlyArray<RowView>, StoreError | MutatorError> =>
    Effect.map(
      Effect.all([store.listRows(collection), engine.query(Subset.make({ collection }))], {
        concurrency: 1,
      }),
      ([confirmed, current]) => {
        const confirmedById = Record.fromIterableBy(confirmed, (row) => row.id);
        const currentById = Record.fromIterableBy(current, (row) => row.id);
        const ids = Array.sort(
          Array.dedupe([...Record.keys(confirmedById), ...Record.keys(currentById)]),
          Order.String
        );
        return Array.map(ids, (id): RowView => ({
          id,
          confirmed: Option.flatMap(Record.get(confirmedById, id), (row) =>
            displayOf(registry, collection, row)
          ),
          current: Option.flatMap(Record.get(currentById, id), (row) =>
            displayOf(registry, collection, row)
          ),
        }));
      }
    );

/**
 * Some rows' values now: confirmed off the store, and as the engine's reads
 * see them, reading each named collection once.
 */
const rowsAtOf =
  (
    engine: ClientEngine.ClientEngine,
    store: ClientStore.ClientStore,
    registry: Option.Option<Collection.CollectionRegistry>
  ) =>
  (rows: ReadonlyArray<RowRef>): Effect.Effect<ReadonlyArray<RowAt>, StoreError | MutatorError> =>
    Effect.forEach(
      Array.dedupe(Array.map(rows, (row) => row.collection)),
      (collection) =>
        Effect.map(engine.query(Subset.make({ collection })), (current) =>
          Array.map(current, (row): readonly [string, ClientEngine.LocalRow] => [
            `${collection}\u0000${row.id}`,
            row,
          ])
        ),
      { concurrency: 1 }
    ).pipe(
      Effect.map((lists) => Record.fromEntries(Array.flatten(lists))),
      Effect.flatMap((currentByKey) =>
        Effect.forEach(
          rows,
          (row) =>
            Effect.map(
              store.getRow(row.collection, Protocol.RowId.make(row.id)),
              (confirmed): RowAt => ({
                collection: row.collection,
                id: row.id,
                confirmed: Option.flatMap(Option.fromUndefinedOr(confirmed), (stored) =>
                  displayOf(registry, row.collection, stored)
                ),
                current: Option.flatMap(
                  Record.get(currentByKey, `${row.collection}\u0000${row.id}`),
                  (local) => displayOf(registry, row.collection, local)
                ),
              })
            ),
          { concurrency: 1 }
        )
      )
    );

/** A core with the app's offline control, when it wired one. */
const withOffline = (
  core: Omit<DevtoolsCore, "offline">,
  options?: DevtoolsOptions
): DevtoolsCore => (options?.offline === undefined ? core : { ...core, offline: options.offline });

/** The Client's ledger, or nothing when there is no Client. */
const readsOf = (options?: DevtoolsOptions): Stream.Stream<ReadonlyArray<Client.LedgerEntry>> =>
  Option.match(Option.fromUndefinedOr(options?.client), {
    onNone: () => Stream.empty,
    onSome: (client) => client.ledger,
  });

/** A log's history, or nothing when there is no log. */
const historyOf = (log: ActivityLog.Memory | undefined): Stream.Stream<ActivityLog.Entry> =>
  log === undefined ? Stream.empty : log.history;

/** Build the devtools core over a running engine + its store. */
export const make = (
  engine: ClientEngine.ClientEngine,
  store: ClientStore.ClientStore,
  options?: DevtoolsOptions
): DevtoolsCore => {
  const introspection = Introspection.make(engine, store);
  return withOffline(
    {
      mutationStates: engine.mutationStates,
      subscriptions: introspection.subscriptions,
      cookie: introspection.cookie,
      collections: collectionSummaries(store),
      rows: rowsOf(engine, store, Option.fromUndefinedOr(options?.collections)),
      rowsAt: rowsAtOf(engine, store, Option.fromUndefinedOr(options?.collections)),
      reads: readsOf(options),
      storedRows: storedRowsOf(store),
      events: introspection.events,
      syncFailures: introspection.syncFailures,
      activity: historyOf(options?.log),
      forcePush: engine.push,
      forcePull: engine.pull,
      dropSubscription: engine.unsubscribe,
      clearStore: engine.clearRows,
      mutate: engine.mutateEncoded,
    },
    options
  );
};

// ─── Over the mirror seam ─────────────────────────────────────────────

const PACKAGE = "@thomasfosterau/legation-devtools";

/** The kinds {@link requests} declares, each typed by the core member it serves. */
export interface DevtoolsRequests {
  /** `collections`: every collection holding confirmed rows, with its row count. */
  readonly collections: HostRequest.Single<HostRequest.NoInput, ReadonlyArray<CollectionSummary>>;
  /** `rows`: one collection's rows, confirmed and as reads see them. */
  readonly rows: HostRequest.Single<string, ReadonlyArray<RowView>>;
  /** `rowsAt`: some rows' values now, confirmed and as reads see them. */
  readonly rowsAt: HostRequest.Single<ReadonlyArray<RowRef>, ReadonlyArray<RowAt>>;
  /** `forcePush`: push the host's journal now. */
  readonly forcePush: HostRequest.Single<HostRequest.NoInput, HostRequest.Done>;
  /** `forcePull`: pull now on the host. */
  readonly forcePull: HostRequest.Single<HostRequest.NoInput, HostRequest.Done>;
  /** `dropSubscription`: drop one of the host engine's subscriptions. */
  readonly dropSubscription: HostRequest.Single<Subset.Subset, HostRequest.Done>;
  /** `clearStore`: clear every confirmed row from the host's store. */
  readonly clearStore: HostRequest.Single<HostRequest.NoInput, HostRequest.Done>;
  /** `activity`: the host's activity log, its held entries then each new one. */
  readonly activity: HostRequest.Streaming<HostRequest.NoInput, ActivityLog.Entry>;
  /** `storedRows`: one collection's confirmed rows in the host's store, as stored. */
  readonly storedRows: HostRequest.Single<
    { readonly collection: string },
    ReadonlyArray<ClientStore.StoredRow>
  >;
  /** `mutate`: run a mutator on the host engine with encoded args. */
  readonly mutate: HostRequest.Single<
    { readonly mutator: string; readonly args: unknown },
    HostRequest.Done
  >;
}

/** Wire codec for one {@link CollectionSummary}. */
const CollectionSummary = Schema.Struct({
  name: Schema.String,
  rowCount: Schema.Finite,
  local: Schema.optionalKey(Schema.Literal(true)),
});

/** Wire codec for one {@link RowView}. */
const RowViewCodec = Schema.Struct({
  id: Schema.String,
  confirmed: Schema.OptionFromNullOr(Schema.String),
  current: Schema.OptionFromNullOr(Schema.String),
});

/** Wire codec for one {@link RowRef}. */
const RowRefCodec = Schema.Struct({ collection: Schema.String, id: Schema.String });

/** Wire codec for one {@link RowAt}. */
const RowAtCodec = Schema.Struct({
  collection: Schema.String,
  id: Schema.String,
  confirmed: Schema.OptionFromNullOr(Schema.String),
  current: Schema.OptionFromNullOr(Schema.String),
});

/**
 * This package's host-request kinds, named under its package: the
 * collections' row counts and the four actions, which core's introspection
 * kinds do not carry. A host serves them once given {@link hostRequests}.
 */
export const requests: DevtoolsRequests = {
  collections: HostRequest.single(`${PACKAGE}/collections`, {
    request: HostRequest.NoInput,
    response: Schema.Array(CollectionSummary),
  }),
  rows: HostRequest.single(`${PACKAGE}/rows`, {
    request: Schema.String,
    response: Schema.Array(RowViewCodec),
  }),
  rowsAt: HostRequest.single(`${PACKAGE}/rowsAt`, {
    request: Schema.Array(RowRefCodec),
    response: Schema.Array(RowAtCodec),
  }),
  forcePush: HostRequest.single(`${PACKAGE}/forcePush`, {
    request: HostRequest.NoInput,
    response: HostRequest.Done,
  }),
  forcePull: HostRequest.single(`${PACKAGE}/forcePull`, {
    request: HostRequest.NoInput,
    response: HostRequest.Done,
  }),
  dropSubscription: HostRequest.single(`${PACKAGE}/dropSubscription`, {
    request: Subset.Subset,
    response: HostRequest.Done,
  }),
  clearStore: HostRequest.single(`${PACKAGE}/clearStore`, {
    request: HostRequest.NoInput,
    response: HostRequest.Done,
  }),
  activity: HostRequest.streaming(`${PACKAGE}/activity`, {
    request: HostRequest.NoInput,
    response: ActivityLog.Entry,
  }),
  storedRows: HostRequest.single(`${PACKAGE}/storedRows`, {
    request: Schema.Struct({ collection: Schema.String }),
    response: Schema.Array(ClientStore.StoredRow),
  }),
  mutate: HostRequest.single(`${PACKAGE}/mutate`, {
    request: Schema.Struct({ mutator: Schema.String, args: Schema.Unknown }),
    response: HostRequest.Done,
  }),
};

const done = Effect.as({});

/**
 * The host-side handlers for {@link requests}, over the engine the host runs,
 * its store and, in `options`, its activity log's memory sink when it records
 * one and the app's collections for decoding rows. Pass them to the host (`EngineHost.run`'s `requests`, or `ServiceWorkerHost`'s),
 * with the store, so {@link fromMirror} can attach.
 */
export const hostRequests = (
  engine: ClientEngine.ClientEngine,
  store: ClientStore.ClientStore,
  options?: Pick<DevtoolsOptions, "log" | "collections">
): ReadonlyArray<HostRequest.Handler> => [
  HostRequest.streamHandler(requests.activity, () => historyOf(options?.log)),
  HostRequest.handler(requests.collections, () => collectionSummaries(store)),
  HostRequest.handler(
    requests.rows,
    rowsOf(engine, store, Option.fromUndefinedOr(options?.collections))
  ),
  HostRequest.handler(
    requests.rowsAt,
    rowsAtOf(engine, store, Option.fromUndefinedOr(options?.collections))
  ),
  HostRequest.handler(requests.forcePush, () => done(engine.push)),
  HostRequest.handler(requests.forcePull, () => done(engine.pull)),
  HostRequest.handler(requests.dropSubscription, (subset) => done(engine.unsubscribe(subset))),
  HostRequest.handler(requests.clearStore, () => done(engine.clearRows)),
  HostRequest.handler(requests.storedRows, ({ collection }) => storedRowsOf(store)(collection)),
  HostRequest.handler(requests.mutate, ({ mutator, args }) =>
    done(engine.mutateEncoded(mutator, args))
  ),
];

/** What {@link fromMirror} needs of a `Mirror`: its host requests and mirrored mutation states. */
export type MirrorSource = Pick<Mirror.Mirror, "request" | "stream" | "mutationStates">;

/**
 * Build the devtools core over the engine a mirror's host runs. The
 * host serves the reads when given its store, and the row counts and actions
 * when given {@link hostRequests}; whatever it does not serve fails with a
 * `HostRequestError` of reason `UnknownKind`. `events` follows the host's
 * event stream again, a second later, after it ends with the host.
 */
export const fromMirror = (mirror: MirrorSource, options?: DevtoolsOptions): DevtoolsCore => {
  const introspection = Introspection.fromMirror(mirror);
  return withOffline(
    {
      mutationStates: mirror.mutationStates,
      subscriptions: introspection.subscriptions,
      cookie: introspection.cookie,
      collections: mirror.request(requests.collections, {}),
      rows: (collection) => mirror.request(requests.rows, collection),
      rowsAt: (rows) => mirror.request(requests.rowsAt, rows),
      reads: readsOf(options),
      events: introspection.events.pipe(Stream.retry(Schedule.spaced("1 second"))),
      syncFailures: introspection.syncFailures,
      activity: mirror
        .stream(requests.activity, {})
        .pipe(Stream.retry(Schedule.spaced("1 second"))),
      forcePush: Effect.asVoid(mirror.request(requests.forcePush, {})),
      forcePull: Effect.asVoid(mirror.request(requests.forcePull, {})),
      dropSubscription: (subset) =>
        Effect.asVoid(mirror.request(requests.dropSubscription, subset)),
      clearStore: Effect.asVoid(mirror.request(requests.clearStore, {})),
      storedRows: (collection) => mirror.request(requests.storedRows, { collection }),
      mutate: (mutator, args) => Effect.asVoid(mirror.request(requests.mutate, { mutator, args })),
    },
    options
  );
};
