/**
 * Window paging (ADR-0024): one observation of a read's root window at
 * `pages × pageSize` rows that follows a page count, shared by
 * `Query.InfiniteService` and the framework hooks' connections.
 */
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Client from "./Client.js";
import type * as ClientView from "./ClientView.js";
import type * as Query from "./Query.js";
import type * as Related from "./Related.js";
import type * as Subset from "./Subset.js";

/** A paged read's page count, and the last widen's failure until the next widen or reset clears it. */
export interface State {
  readonly pages: number;
  readonly failure: { readonly error: ClientView.ClientViewError } | undefined;
}

/** A paged read's state, and a lock its loads more can take in turn. */
export interface Paging {
  readonly state: SubscriptionRef.SubscriptionRef<State>;
  readonly lock: Semaphore.Semaphore;
}

/** A fresh paging state at the first page. */
export const make: Effect.Effect<Paging> = Effect.map(
  SubscriptionRef.make<State>({ pages: 1, failure: undefined }),
  (state) => ({ state, lock: Semaphore.makeUnsafe(1) })
);

/** Ask for `pages` pages, clearing the last widen's failure. */
export const setPages = (paging: Paging, pages: number): Effect.Effect<void> =>
  SubscriptionRef.set(paging.state, { pages, failure: undefined });

/**
 * A widen to `pages` failed: keep the error, and fall back to the pages held
 * before it, unless a reset or another widen moved on.
 */
export const widenFailed = (
  paging: Paging,
  pages: number,
  error: ClientView.ClientViewError
): Effect.Effect<void> =>
  SubscriptionRef.update(paging.state, (state) =>
    state.pages === pages ? { pages: Math.max(1, pages - 1), failure: { error } } : state
  );

/** A paged read's page count, as it changes. */
export const pagesOf = (paging: Paging): Stream.Stream<number> =>
  SubscriptionRef.changes(paging.state).pipe(
    Stream.map((state) => state.pages),
    Stream.changes
  );

/** What a paged observation emits: the rows its window holds, and the paging state beside them. */
export interface Window<A> {
  /** The window's rows, in the read's order. */
  readonly rows: ReadonlyArray<A>;
  /** The pages `rows` hold. While it differs from `state.pages`, a resize is resolving. */
  readonly pages: number;
  /** The read's total, as the last pull reported it. */
  readonly total: number | undefined;
  readonly state: State;
}

/**
 * Whether another page may exist: the window is saturated, and does not hold
 * exactly the reported total. More rows than the total means rows the server
 * has not confirmed yet, which says nothing about the end.
 */
export const hasMore = (
  window: Pick<Window<unknown>, "rows" | "pages" | "total">,
  pageSize: number
): boolean => window.rows.length >= window.pages * pageSize && window.rows.length !== window.total;

/** The options {@link observe} takes. */
export interface ObserveOptions<A> {
  /** The read; its window (`first`, `after`, `offset`) is the page count's to set. */
  readonly read: Query.Read;
  /** The read's first page compiled (`Query.plan(nodes, { ...read, first: pageSize }).root`). */
  readonly root: Subset.Subset;
  readonly pageSize: number;
  /** Decode the window's rows; a failure is the read's. */
  readonly decode: (
    rows: ReadonlyArray<Related.RelatedRow>
  ) => Effect.Effect<ReadonlyArray<A>, ClientView.ClientViewError>;
  /** How long the windows are held once the observation ends. */
  readonly readOptions?: Client.ReadOptions;
}

/**
 * Observe a read's root window at `pages × pageSize` rows, following the
 * paging state's page count.
 *
 * A read with no `include` over an engine-backed view (`observeWindow`)
 * resizes one open observation in place (`ClientEngine.observeWindow`'s
 * `retarget`), reusing its maintained order. A resize is serialised: it holds
 * the new window through the Client's ledger and releases the old one at
 * once, as the engine's entry for it is already gone. Any other read, and a
 * mirror-backed view, resubscribes at each new page count.
 *
 * A widen that fails falls back to the pages held before it and records the
 * failure in the paging state. A failure of the first page ends the stream.
 */
export const observe = <A>(
  client: Client.Client,
  paging: Paging,
  options: ObserveOptions<A>
): Stream.Stream<Window<A>, ClientView.ClientViewError> => {
  const { first: _first, after: _after, offset: _offset, ...base } = options.read;
  const windowOf = (pages: number): Query.Read => ({ ...base, first: pages * options.pageSize });
  const observeWindow = client.view.observeWindow;
  const held =
    observeWindow !== undefined && Record.isEmptyReadonlyRecord(base.include ?? {})
      ? retargeted(client, paging, options, windowOf, observeWindow)
      : resubscribed(client, paging, options, windowOf);
  return Stream.zipLatest(held, SubscriptionRef.changes(paging.state)).pipe(
    Stream.map(([window, state]) => ({ ...window, state }))
  );
};

type Held<A> = Omit<Window<A>, "state">;

const withTotal =
  <A>(client: Client.Client, options: ObserveOptions<A>, pages: Effect.Effect<number>) =>
  (rows: ReadonlyArray<Related.RelatedRow>) =>
    Effect.gen(function* () {
      const decoded = yield* options.decode(rows);
      // The total covers the read's `where` whatever its window, so the
      // first page's subset asks for it.
      const total = yield* client.totalOf(options.root);

      return { rows: decoded, pages: yield* pages, total };
    });

const resubscribed = <A>(
  client: Client.Client,
  paging: Paging,
  options: ObserveOptions<A>,
  windowOf: (pages: number) => Query.Read
): Stream.Stream<Held<A>, ClientView.ClientViewError> =>
  pagesOf(paging).pipe(
    Stream.switchMap((pages) =>
      client.observe(windowOf(pages), options.readOptions).pipe(
        Stream.mapEffect(withTotal(client, options, Effect.succeed(pages))),
        // A widened window that fails falls back to the pages held before
        // it, so the failure is the widen's, not the read's.
        Stream.catch((error) =>
          pages === 1
            ? Stream.fail(error)
            : Stream.fromEffectDrain(widenFailed(paging, pages, error))
        )
      )
    )
  );

const retargeted = <A>(
  client: Client.Client,
  paging: Paging,
  options: ObserveOptions<A>,
  windowOf: (pages: number) => Query.Read,
  observeWindow: NonNullable<ClientView.ClientView["observeWindow"]>
): Stream.Stream<Held<A>, ClientView.ClientViewError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const initial = (yield* SubscriptionRef.get(paging.state)).pages;
      const opened = yield* observeWindow({ ...options.root, limit: initial * options.pageSize });
      // The pages the observation was last asked for: set before a retarget,
      // which reslices at once, so the emission after it carries the new count.
      const asked = yield* Ref.make(initial);
      // The engine-level observation registers no subscription of its own, so
      // the window is held through the Client's ledger, as `observe` holds one:
      // the current window while the stream runs, released when it ends.
      const pinned = yield* Ref.make(initial);
      yield* client.subscribe(windowOf(initial));
      yield* Effect.addFinalizer(() =>
        Ref.get(pinned).pipe(
          Effect.flatMap((pages) => client.unsubscribe(windowOf(pages), options.readOptions)),
          Effect.ignore
        )
      );

      const resize = Effect.fnUntraced(function* (pages: number) {
        if (pages === (yield* Ref.get(asked))) return;
        yield* Ref.set(asked, pages);
        yield* opened.retarget({ limit: pages * options.pageSize });
        const previous = yield* Ref.get(pinned);
        if (pages === previous) return;
        const subscribed = yield* Effect.result(client.subscribe(windowOf(pages)));
        if (Result.isFailure(subscribed)) {
          // The page count falls back, and the next resize shrinks the window.
          yield* widenFailed(paging, pages, subscribed.failure);
          return;
        }
        yield* Ref.set(pinned, pages);
        // Its engine entry is already rewritten, so an idle hold would keep a
        // ledger entry with nothing behind it.
        yield* Effect.ignore(client.unsubscribe(windowOf(previous), { idleTimeToLive: 0 }));
      });
      const rows = opened.rows.pipe(
        Stream.map((window) => window.map((row): Related.RelatedRow => ({ ...row, related: {} }))),
        Stream.mapEffect(withTotal(client, options, Ref.get(asked)))
      );
      // Resizes run one at a time, in the order the page count moved.
      const follow = pagesOf(paging).pipe(Stream.mapEffect(resize), Stream.drain);
      return Stream.merge(rows, follow, { haltStrategy: "left" });
    })
  );
