/**
 * Rune-based live queries (Svelte 5)
 *
 * The `use*` hooks speak **Query over the Client** (ADR-0022): reads are
 * declarative `Query.Read`s — collection, `where`, `include`d edges with
 * per-edge windows, `order`, cursor pagination — and where a read is
 * answered (replica, worker-hosted engine, server fallthrough) is the
 * Client's business, never the component's. Each hook returns an object
 * whose reactive `current` is an `AsyncResult` (the same result vocabulary
 * as the engine's reactivity atoms and the React binding), plus an
 * awaitable `promise` for Async Svelte. Inputs are thunks called inside
 * `$effect`, so a hook re-subscribes whenever the reactive state its thunk
 * reads changes — a read whose cursor lives in `$state` just works — while
 * the previous value stays visible as a waiting result
 * (stale-while-revalidate).
 *
 * Joins need no separate hook: `include` resolves edges onto each row
 * (`row.related`), windowed per the edge's declared order (ADR-0024), over
 * owned and worker-hosted engines alike.
 *
 * Re-exported from the package root (`@thomasfosterau/legation-svelte`), which is the only
 * read/write surface. Requires Svelte 5. Hooks must be called during
 * component initialisation — they read the Client runtime from context
 * ({@link setClientRuntime}) and register a `$effect`.
 */
import { useLiveStream } from "@thomasfosterau/effect-svelte";
import { untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { Aggregate, Client, Mutation, Query } from "@thomasfosterau/legation";
import {
  ClientEngine,
  type ClientView,
  type MutationState,
  type Undo,
} from "@thomasfosterau/legation/internal";
import { getClient, getClientRuntime, type ClientRuntime } from "./Runtime.js";
import { unavailable } from "./unavailable.js";

/**
 * A live result: `current` re-renders whatever reads it on every emission.
 *
 * A read hook's `E` is the {@link ReadError} its Client's view can fail
 * with: a refused registration or a failed read ends the stream, so
 * `current` becomes a `Failure` whose cause carries the error, and
 * `promise` rejects with the error itself. A defect (no Client in context,
 * a read the graph cannot plan) is a `Failure` over a die, and rejects
 * `promise` with the squashed cause.
 */
export interface Live<A, E = never> {
  /**
   * The current result. `Initial` until the first emission, then `Success`
   * per emission; while re-subscribing after an input change the previous
   * result is kept with `waiting: true` (stale-while-revalidate). An
   * `initial` seed starts as a non-waiting `Success` — "we have data", no
   * spinner over server-rendered content — until the first real emission.
   * A stream that fails ends at a `Failure`; the hook subscribes again when
   * its inputs next change.
   */
  readonly current: AsyncResult.AsyncResult<A, E>;
  /**
   * The awaitable view of the same result, for Async Svelte
   * (`experimental.async`): pending until the first data arrives — so
   * `await rows.promise` in a derived or template suspends the enclosing
   * `<svelte:boundary>`'s `pending` snippet — then an already-resolved
   * promise replaced on every emission (and on input change), so awaiting
   * expressions re-run with fresh rows while Svelte keeps the previous UI
   * on screen (stale-while-revalidate). A failed stream rejects it, which
   * the boundary's `failed` snippet catches.
   */
  readonly promise: Promise<A>;
}

/**
 * What a live read hook fails with: the Client view's typed error
 * (`ClientView.ClientViewError`), a `Schema.TaggedError` to match on `_tag`.
 */
export type ReadError = ClientView.ClientViewError;

/** Options shared by the live hooks. */
export interface LiveOptions<A> {
  /**
   * Seed `current` with a synchronous `Success` before the first emission —
   * during SSR (where `$effect` never runs) this is what renders, and on the
   * client it makes the first render match the server markup (no loading
   * flash). Compute it from the rows the page's load already fetched.
   */
  readonly initial?: A;
  /**
   * Drop the previous result while new inputs load: `current` is a waiting
   * `Initial` until the new inputs' first emission, rather than the previous
   * rows kept as a waiting `Success`. For reads whose old rows would mislead,
   * such as another customer's orders (Effect UI's `dropPrevious`).
   */
  readonly dropPrevious?: boolean;
  /**
   * Wait this long after the inputs change before subscribing with them, so
   * a search box typing a character at a time subscribes once it settles. A
   * change inside the wait restarts it; the previous result stays meanwhile.
   * The first subscription is not delayed.
   */
  readonly debounce?: Duration.Input;
}

/**
 * The rows a read resolves to: node values with their included edges, typed
 * by the app's registered graph (`Client.ResolvedRow`, `Register`) for a read
 * whose collection is a literal of it, and untyped otherwise.
 */
export type ResolvedRows<R extends Query.Read = Query.Read> = ReadonlyArray<Client.ResolvedRow<R>>;
const EMPTY_ROWS: ResolvedRows = [];

/** A `promise` that never settles — `.promise` while a read thunk opts out. */
const NEVER_PROMISE: Promise<never> = new Promise(() => {});

/**
 * Core plumbing — effect-svelte's `useLiveStream` does the work (thunk
 * tracked inside `$effect`, interrupt-and-resubscribe on input change with
 * the previous value kept as a waiting result, emissions in `$state.raw`,
 * teardown interruption never surfacing as a failure, `initial` seeding a
 * synchronous `Success`). This adapter resolves the Client from the
 * context runtime and keeps the SSR seam below.
 *
 * `makeStream` returning `undefined` is the read thunk's opt-out:
 * "nothing right now". No window is ever registered and no request is
 * issued, because the closure that would call `client.observe`/
 * `view.observeNamed` never runs — `Stream.never` stands in, so
 * `useLiveStream`'s own subscription does nothing. `optedOut` then forces
 * `current`/`promise` back to their pre-subscription state regardless of
 * what that never-emitting subscription leaves behind in `useLiveStream`'s
 * state (stale-while-revalidate would otherwise keep a prior success
 * visible, tagged "waiting", forever) — so an opted-out read stays
 * `Initial`, distinguishable from a `Success` over zero rows, whether the
 * thunk never ran or ran once and opted back out.
 */
const live = <A, E>(
  runtime: ClientRuntime,
  makeStream: () => ((client: Client.Client) => Stream.Stream<A, E>) | undefined,
  options?: LiveOptions<A>
): Live<A, E> => {
  let optedOut = $state(false);
  // Which subscription (one per input change) is current, and which last
  // emitted: they differ while new inputs load, which `dropPrevious` reads.
  let subscribed = $state(0);
  let emitted = $state(0);
  // Non-reactive: the count `subscribed` is set from, read where `$effect`
  // must not track it.
  let generation = 0;
  const debounce =
    options?.debounce === undefined ? undefined : Duration.fromInputUnsafe(options.debounce);
  // The thunk, read inside `$effect` for its reactive inputs; `undefined` opts out.
  const pick = () => {
    const toStream = makeStream();
    optedOut = toStream === undefined;
    if (toStream === undefined) return undefined;
    generation += 1;
    const current = generation;
    subscribed = current;
    return (client: Client.Client): Stream.Stream<A, E> => {
      const stream = toStream(client).pipe(
        Stream.tap(() => Effect.sync(() => (emitted = current)))
      );
      // An input change interrupts this stream and subscribes afresh, so a
      // wait at its start is a debounce: only the last change gets past it.
      return debounce === undefined || current === 1
        ? stream
        : Stream.unwrap(Effect.as(Effect.sleep(debounce), stream));
    };
  };
  const seed = options?.initial === undefined ? {} : { initial: options.initial };
  // With no Client set, a read that is not opted out fails at once with
  // `ClientUnavailable`, run where nothing needs the Client; one that renders
  // only from its seed (SSR, where no `$effect` runs) never gets this far.
  const result = Option.isNone(getClient())
    ? useLiveStream(() => (pick() === undefined ? Stream.never : Stream.die(unavailable())), {
        runtime: Context.empty(),
        ...seed,
      })
    : useLiveStream(
        () => {
          const toStream = pick();
          return toStream === undefined
            ? Stream.never
            : Stream.unwrap(Effect.map(Client.Client, (client) => toStream(client)));
        },
        { runtime, ...seed }
      );
  return {
    get current() {
      if (optedOut) return AsyncResult.initial();
      const current = result.current;
      return options?.dropPrevious === true &&
        emitted !== subscribed &&
        AsyncResult.isSuccess(current) &&
        current.waiting
        ? AsyncResult.initial(true)
        : current;
    },
    get promise() {
      // During SSR (no `$effect`, so no live stream) a seeded hook exposes
      // its value DIRECTLY: Svelte's server renderer defers real promises to
      // the boundary's `pending` snippet but renders awaited plain values
      // synchronously — so seeded pages fully server-render, and unseeded
      // ones legitimately show `pending`.
      if (P.isUndefined(globalThis.document) && options?.initial !== undefined) {
        // SAFETY: deliberately the plain value (see above): awaiting it yields
        // the value itself, as awaiting the promise would.
        return options.initial as Promise<A>;
      }
      return optedOut ? NEVER_PROMISE : result.promise;
    },
  };
};

/**
 * Live result of a declarative read, re-subscribing when the thunk's
 * reactive inputs change. `include`d edges resolve onto each row's
 * `related`, windowed per the edge's declared order (ADR-0024). Observing
 * IS subscribing: the read's windows are registered for the hook's
 * lifetime through the Client's ledger.
 *
 * The rows are typed from the read — declared `as const satisfies
 * Query.Read`, or written inline — and the app's registered graph
 * (`Register` on `@thomasfosterau/legation`): `row.value` is the node's row,
 * `row.related` carries exactly the included edges, and a misnamed
 * collection, edge or field fails to compile here (`Query.Validate`). With no
 * graph registered, or for a dynamic read, the rows are untyped.
 *
 * The thunk may return `undefined` to opt out — "nothing right now",
 * for a read keyed on a selection that starts empty. No window is
 * registered and no request is issued; `current` stays `Initial` rather
 * than becoming a `Success` over zero rows, so an opted-out read stays
 * distinguishable from one that legitimately matched nothing. The thunk
 * stays reactive either way: flipping the condition subscribes/unsubscribes
 * with the same stale-while-revalidate behaviour as any other input change.
 */
export function useQuery<S extends Query.AnyInfiniteService>(
  query: S,
  args: () => Query.ArgsOf<S> | undefined,
  options?: LiveOptions<Query.InfiniteData<Query.ItemOf<S>>>
): Infinite<Query.ItemOf<S>>;
/** A read class ({@link Query.Service}) with its args, from a thunk. */
export function useQuery<S extends Query.AnyService>(
  query: S,
  args: () => Query.ArgsOf<S> | undefined,
  options?: LiveOptions<Query.SuccessOf<S>>
): Live<Query.SuccessOf<S>, ReadError>;
/** The inline form: a declarative read, from a thunk. */
export function useQuery<const R extends Query.Read>(
  read: () => (R & Query.Validate<Client.Registered, R>) | undefined,
  options?: LiveOptions<ResolvedRows<R>>
): Live<ResolvedRows<R>, ReadError>;
export function useQuery(...hookInput: ReadHookInput<any>): Live<any, ReadError> {
  const [first, second, third] = hookInput;
  if (Query.isInfiniteService(first)) {
    return useInfinite(first, P.isFunction(second) ? second : () => undefined, third);
  }
  return liveRead(hookInput, (client, input, args) =>
    Query.isService(input) ? client.observe(input, args) : client.observe(input)
  );
}

/** A read class's args thunk: its args now, or `undefined` to opt out. */
type ArgsThunk = () => Query.ArgsOf<Query.AnyService> | undefined;

/** A read hook's arguments: a class, its args thunk and options, or a read thunk and options. */
type ReadHookInput<A> = [
  first: Query.AnyService | (() => Query.Read | undefined),
  second?: ArgsThunk | LiveOptions<A>,
  third?: LiveOptions<A>,
];

/**
 * The plumbing the class and inline forms of a read hook share: a class with
 * an args thunk, or a read thunk, either opting out with `undefined`. After a
 * class the options come third; after a read thunk, second.
 */
const liveRead = <A>(
  [first, second, third]: ReadHookInput<A>,
  observe: (
    client: Client.Client,
    input: Query.AnyService | Query.Read,
    args: Query.ArgsOf<Query.AnyService>
  ) => Stream.Stream<A, ReadError>
): Live<A, ReadError> => {
  if (Query.isService(first)) {
    const args = P.isFunction(second) ? second : () => undefined;
    return live(
      getClientRuntime(),
      () => {
        const value = args();
        if (value === undefined) return undefined;
        return (client) => observe(client, first, value);
      },
      third
    );
  }
  return live(
    getClientRuntime(),
    () => {
      const read = first();
      if (read === undefined) return undefined;
      return (client) => observe(client, read, undefined);
    },
    P.isFunction(second) ? undefined : second
  );
};

/**
 * Live answer of a declarative read: {@link useQuery}'s rows with their
 * completeness beside them (`Client.Answer`), from
 * `Client.observeAnswers`.
 *
 * `completeness` is `"partial"` while the read's windows are not pulled yet
 * (offline, or before the first pull), so the replica may hold fewer rows
 * than the server, and `"complete"` once a pull covers them. The rows are
 * typed and the read checked as {@link useQuery}'s are, against the app's
 * registered graph; the thunk may return `undefined` to opt out in the same
 * way. A seed from `initial` is an answer the page already holds, with the
 * completeness it was given.
 */
export function useAnswer<S extends Query.AnyService>(
  query: S,
  args: () => Query.ArgsOf<S> | undefined,
  options?: LiveOptions<Query.Answer<Query.SuccessOf<S>>>
): Live<Query.Answer<Query.SuccessOf<S>>, ReadError>;
/** The inline form: a declarative read, from a thunk. */
export function useAnswer<const R extends Query.Read>(
  read: () => (R & Query.Validate<Client.Registered, R>) | undefined,
  options?: LiveOptions<Client.Answer<R>>
): Live<Client.Answer<R>, ReadError>;
export function useAnswer(...hookInput: ReadHookInput<any>): Live<any, ReadError> {
  return liveRead(hookInput, (client, input, args) =>
    Query.isService(input) ? client.observeAnswers(input, args) : client.observeAnswers(input)
  );
}

/**
 * An infinite read class's live result (Effect UI's infinite query entry):
 * `current` is an `AsyncResult` of its {@link Query.InfiniteData}
 * (`{ items, pages, more }`), with `loadMore` and `reset` bound to its args.
 */
export interface Infinite<Item> extends Live<Query.InfiniteData<Item>, ReadError> {
  /**
   * Load the next page: widen the window by one (ADR-0024). A no-op while a
   * page is loading, at the `End`, or while the args thunk opts out; after a
   * failed load more it tries again.
   */
  readonly loadMore: () => void;
  /** Collapse the read back to its first page. */
  readonly reset: () => void;
}

const LOADING: More<never> = { _tag: "Loading" };

/**
 * {@link useQuery} of an infinite read class: the class's
 * `changesWithMore`, re-subscribed when the args change. A kept result,
 * while new args load, reports `more: Loading`, as Effect UI's does.
 */
const useInfinite = <S extends Query.AnyInfiniteService>(
  query: S,
  args: () => Query.ArgsOf<S> | undefined,
  options?: LiveOptions<Query.InfiniteData<Query.ItemOf<S>>>
): Infinite<Query.ItemOf<S>> => {
  const runtime = getClientRuntime();
  const result = live(
    runtime,
    () => {
      const value = args();
      if (value === undefined) return undefined;
      return (client) => Stream.provideService(query["~infinite"](value), Client.Client, client);
    },
    options
  );
  const current = $derived.by(() => {
    const now = result.current;
    return AsyncResult.isSuccess(now) && now.waiting
      ? AsyncResult.success<Query.InfiniteData<Query.ItemOf<S>>, ReadError>(
          { ...now.value, more: LOADING },
          { waiting: true }
        )
      : now;
  });
  // Run one of the class's paging effects at the args the thunk gives now.
  const page = <A, E>(op: (value: Query.ArgsOf<S>) => Effect.Effect<A, E, Client.Client>) => {
    const value = untrack(args);
    if (value !== undefined) runtime.runFork(Effect.ignore(op(value)));
  };
  return {
    get current() {
      return current;
    },
    get promise() {
      return result.promise;
    },
    loadMore: () => {
      const more = AsyncResult.isSuccess(current) ? current.value.more : undefined;
      if (more?._tag === "Available" || more?._tag === "Failed") {
        page((value) => query.loadMore(value));
      }
    },
    reset: () => page((value) => query.reset(value)),
  };
};

/** One args of a {@link useQueryMany} read: the args, and their result (Effect UI's `KeyedEntry`). */
export interface KeyedEntry<S extends Query.AnyService> {
  readonly args: Query.ArgsOf<S>;
  readonly result: AsyncResult.AsyncResult<Query.SuccessOf<S>, ReadError>;
}

/**
 * A {@link useQueryMany} read's results (Effect UI's `KeyedResults`): an
 * entry per unique args, in the thunk's order, and `get` to find one by its
 * args (`None` for args the thunk doesn't return now).
 */
export interface KeyedResults<S extends Query.AnyService> extends ReadonlyArray<KeyedEntry<S>> {
  readonly get: (args: Query.ArgsOf<S>) => Option.Option<KeyedEntry<S>>;
}

/** Options for {@link useQueryMany}. */
export interface ManyOptions {
  /**
   * Wait this long before observing args that join the list after the
   * first, each on its own; the args already observed are not disturbed.
   */
  readonly debounce?: Duration.Input;
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * One read class at many args (Effect UI's `queryMany` entry): `current` is
 * its {@link KeyedResults}. Each unique args is observed on its own, so args
 * joining or leaving the list start or stop only their own observation; an
 * args with no result yet is a waiting `Initial`. Args are told apart by their
 * encoding. An empty list observes nothing.
 */
export const useQueryMany = <S extends Query.AnyService>(
  query: S,
  args: () => ReadonlyArray<Query.ArgsOf<S>>,
  options?: ManyOptions
): { readonly current: KeyedResults<S> } => {
  const runtime = getClientRuntime();
  const keyOf = (value: unknown): string => encodeJson(Schema.encodeUnknownSync(query.args)(value));
  const debounce =
    options?.debounce === undefined ? undefined : Duration.fromInputUnsafe(options.debounce);
  type Result = AsyncResult.AsyncResult<Query.SuccessOf<S>, ReadError>;
  let listed = $state.raw<ReadonlyArray<{ readonly key: string; readonly args: Query.ArgsOf<S> }>>(
    []
  );
  const results = new SvelteMap<string, Result>();
  // The observed keys, each with its fiber once its fork returns: a fork can
  // emit before then, and an emission for a key that left is dropped.
  const fibers = new SvelteMap<string, Option.Option<Fiber.Fiber<void>>>();
  let started = false;
  const settle = (key: string, result: Result) =>
    Effect.sync(() => {
      if (fibers.has(key)) results.set(key, result);
    });
  const observe = (key: string, value: Query.ArgsOf<S>, wait: boolean) =>
    Stream.runForEach(query.changes(value), (result) => settle(key, result)).pipe(
      Effect.catchCause((cause) => settle(key, AsyncResult.failure(cause))),
      (observing) =>
        wait && debounce !== undefined
          ? Effect.andThen(Effect.sleep(debounce), observing)
          : observing
    );
  const stop = (key: string) => {
    Option.map(fibers.get(key) ?? Option.none(), (fiber) =>
      runtime.runFork(Fiber.interrupt(fiber))
    );
    fibers.delete(key);
    results.delete(key);
  };
  $effect(() => {
    const unique = Arr.dedupeWith(
      args().map((value) => ({ key: keyOf(value), args: value })),
      (a, b) => a.key === b.key
    );
    untrack(() => {
      Arr.forEach(
        [...fibers.keys()].filter((key) => !unique.some((entry) => entry.key === key)),
        stop
      );
      Arr.forEach(
        unique.filter((entry) => !fibers.has(entry.key)),
        (entry) => {
          fibers.set(entry.key, Option.none());
          results.set(entry.key, AsyncResult.initial(true));
          const fiber = runtime.runFork(observe(entry.key, entry.args, started));
          if (fibers.has(entry.key)) fibers.set(entry.key, Option.some(fiber));
        }
      );
      listed = unique;
      started = true;
    });
  });
  $effect(() => () => {
    Arr.forEach([...fibers.keys()], stop);
  });
  const current = $derived.by((): KeyedResults<S> => {
    const entries = listed.map((entry): KeyedEntry<S> => ({
      args: entry.args,
      result: results.get(entry.key) ?? AsyncResult.initial(true),
    }));
    return Object.assign(entries, {
      get: (value: Query.ArgsOf<S>) => {
        const key = keyOf(value);
        return Arr.findFirst(entries, (_, i) => listed[i]?.key === key);
      },
    });
  });
  return {
    get current() {
      return current;
    },
  };
};

/**
 * A paging state, Effect UI's `Query.More` (`Query.More`): `Available`
 * (another page may exist), `Loading` (a page is resolving), `End` (every row
 * is held) or `Failed` (the last load more failed with `error`; the pages held
 * before it stay, and the next load more or reset clears it).
 */
export type More<E = ReadError> = Query.More<E>;

const AVAILABLE: More<never> = { _tag: "Available" };
const END: More<never> = { _tag: "End" };

/** A live, growing connection over a read's root window (ADR-0024). */
export interface Connection<R extends Query.Read = Query.Read> extends Live<
  ResolvedRows<R>,
  ReadError
> {
  /**
   * Widen the window by one page. A no-op while a widen is still resolving
   * or at the {@link More | End} — call it freely from a click handler. After
   * a failed widen it clears the failure and tries again.
   */
  readonly loadMore: () => void;
  /**
   * The rows held so far, every page's in order: `current`'s rows, or none
   * before the first page arrives (Effect UI's `items`). Reactive.
   */
  readonly items: ResolvedRows<R>;
  /** How many pages the window asks for: 1, plus one per successful `loadMore` (Effect UI's `pages`). Reactive. */
  readonly pages: number;
  /** The paging state ({@link More}). Reactive. */
  readonly more: More;
  /**
   * Whether another page may exist: `true` while the current window is
   * saturated (it holds as many rows as it asked for), unless it holds exactly
   * the subscription's total, when the last pull reported one. Without a total, a dataset whose size is an exact multiple of the
   * page size keeps this `true` for one more `loadMore`, which then resolves
   * empty and flips it `false`. Reactive; derived from {@link more}'s inputs.
   */
  readonly hasMore: boolean;
  /** Whether a page (the first or a widen) is currently resolving. Reactive. */
  readonly loading: boolean;
  /** Collapse back to the first page. */
  readonly reset: () => void;
}

/** Options for {@link useConnection}. */
export interface ConnectionOptions<R extends Query.Read = Query.Read> extends LiveOptions<
  ResolvedRows<R>
> {
  /** Rows per page — the window grows by this on each `loadMore`. Default 20. */
  readonly pageSize?: number;
}

/** The base read minus its window — the hook owns `first`/`after`. */
const connectionKey = (read: Query.Read): string => {
  const { first: _first, after: _after, ...base } = read;
  return encodeJson(base);
};

/**
 * Connection-style paging over a read's root window: a live result that
 * *grows* rather than jumping between detached pages. `loadMore` widens the
 * one window by a page (ADR-0024 — "load more widens the subset"), so each
 * page's rows accumulate and the previous ones stay on screen through the
 * widen (stale-while-revalidate); the engine only ever syncs the current
 * window, never the whole collection.
 *
 * Per-parent paging falls out of instantiating the hook per parent: scope
 * the read's `where` to a parent id and give each parent its own
 * `useConnection` (one per `{#each parents}` row), and each parent's list
 * pages independently, with its own `hasMore` and window. The read thunk
 * stays reactive — when its base (collection/where/order/include) changes the
 * connection re-bases to the first page automatically; the window it owns
 * (`first`/`after`) is ignored on the passed read.
 *
 * ```svelte
 * const reviews = useConnection(() => productReviews(id), { pageSize: 10 });
 * // {#each await reviews.promise as row (row.value.id)} … {/each}
 * // <button onclick={reviews.loadMore} disabled={!reviews.hasMore}>More</button>
 * ```
 *
 * Rows are typed and the read checked as {@link useQuery}'s are.
 *
 * The read thunk may return `undefined` to opt out: no window is
 * registered and no request issued, `current` stays `Initial`, and paging
 * state (`hasMore`/`loading`) reads as idle until the thunk starts returning
 * a read again.
 *
 * **Engine-level retargeting.** When the read has no `include`d edges
 * and the view is engine-backed (`ClientView.observeWindow` present — a
 * `Mirror` has none, see `docs/observing-row-changes.md`), `loadMore`/`reset`
 * widen or shrink the SAME open observation's window via
 * `ClientEngine.observeWindow`'s `retarget` — reusing `LiveView`'s maintained
 * order instead of tearing the stream down and resubscribing wider each page.
 * The stream itself is still built once per *base* change (collection/where/
 * order/include), exactly as before; only `pages` no longer forces a rebuild.
 * A joined read, or a mirror-backed connection, falls back to the original
 * resubscribe-per-page behavior, unchanged.
 */
export const useConnection = <const R extends Query.Read>(
  read: () => (R & Query.Validate<Client.Registered, R>) | undefined,
  options?: ConnectionOptions<R>
): Connection<R> => {
  const pageSize = options?.pageSize ?? 20;
  const runtime = getClientRuntime();
  let pages = $state(1);
  // The last widen's failure, kept until the next `loadMore` or `reset`.
  let failure = $state<{ readonly error: ReadError } | undefined>(undefined);
  // The subscription's total as the last pull reported it, when it did.
  let total = $state<number | undefined>(undefined);
  // Non-reactive: tracks the base read so a reused hook re-bases to page 1
  // when its inputs change (a per-parent instance never trips this).
  // `undefined` also covers the opted-out state.
  let baseKey: string | undefined;

  $effect(() => {
    const value = read();
    const key = value === undefined ? undefined : connectionKey(value);
    if (key !== baseKey) {
      baseKey = key;
      pages = 1;
      failure = undefined;
      total = undefined;
    }
  });

  // A widen to `failedPages` failed: record it, and fall back to the pages
  // held before it.
  const widenFailed = (failedPages: number, error: ReadError) => {
    failure = { error };
    pages = Math.max(1, failedPages - 1);
  };

  // The current base's retarget handle, set once per base change from inside
  // the stream thunk below. `loadMore`/`reset` widen/shrink through it
  // instead of relying on `pages` to force a resubscribe — `pages` is
  // deliberately read only inside the thunk's *async* body below, which
  // Svelte's effect tracking never sees, so changing it alone no longer
  // retriggers `useLiveStream`'s interrupt-and-resubscribe. `undefined` when
  // the current base has no engine-level retarget available (falls back to
  // a resubscribe).
  let retargetHandle:
    | { readonly baseKey: string; readonly retarget: (limit: number) => void }
    | undefined;
  // Bumped to resubscribe where no engine-level retarget exists (a joined
  // read, a mirror): the thunk reads it, so a bump re-runs it at the new
  // `pages`.
  let resubscribes = $state(0);

  const windowed = live(
    runtime,
    () => {
      const value: Query.Read | undefined = read();
      void resubscribes;
      if (value === undefined) {
        retargetHandle = undefined;
        return undefined;
      }
      const { first: _first, after: _after, ...base } = value;
      const key = connectionKey(value);
      return (client) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const observeWindow = client.view.observeWindow;
            const hasEdges = !R.isEmptyReadonlyRecord(base.include ?? {});
            const compiled = Query.plan(client.nodes, { ...base, first: pageSize });
            // The total covers the read's `where` whatever its window, so the
            // first page's subset asks for it.
            const withTotal = <A, E>(stream: Stream.Stream<A, E>) =>
              stream.pipe(
                Stream.tap(() =>
                  client.totalOf(compiled.root).pipe(Effect.map((reported) => (total = reported)))
                )
              );
            if (hasEdges || observeWindow === undefined) {
              retargetHandle = {
                baseKey: key,
                retarget: () => {
                  resubscribes += 1;
                },
              };
              const asked = pages;
              const window = client.observe({ ...base, first: asked * pageSize });
              // A widened window that fails falls back to the pages held
              // before it, so the failure is the widen's, not the read's.
              return withTotal(
                asked === 1
                  ? window
                  : window.pipe(
                      Stream.catch((error) => {
                        widenFailed(asked, error);
                        return client.observe({ ...base, first: (asked - 1) * pageSize });
                      })
                    )
              );
            }
            const opened = yield* observeWindow(compiled.root);
            // The engine-level observation registers no subscription of its own,
            // so the window is held through the Client's ledger, as `observe` holds
            // one: the current window while the stream runs, released when it ends.
            const windowOf = (limit: number) => ({ ...base, first: limit });
            const held = Ref.makeUnsafe(pageSize);
            yield* client.subscribe(windowOf(pageSize));
            yield* Effect.addFinalizer(() =>
              Ref.get(held).pipe(
                Effect.flatMap((limit) => client.unsubscribe(windowOf(limit))),
                Effect.ignore
              )
            );
            // A resize retargets the observation (which rewrites the engine's entry
            // for the held window in place), holds the new window, then releases the
            // old one at once: its engine entry is already gone, so an idle hold
            // would keep a ledger entry with nothing behind it.
            const serial = Semaphore.makeUnsafe(1);
            const resize = (limit: number) =>
              Semaphore.withPermit(
                serial,
                Effect.gen(function* () {
                  const previous = yield* Ref.get(held);
                  if (limit === previous) return;
                  yield* opened.retarget({ limit });
                  yield* client.subscribe(windowOf(limit));
                  yield* Ref.set(held, limit);
                  yield* client.unsubscribe(windowOf(previous), { idleTimeToLive: 0 });
                })
              ).pipe(Effect.ignore);
            retargetHandle = {
              baseKey: key,
              retarget: (limit) => {
                runtime.runFork(resize(limit));
              },
            };
            // Defensive: `pages` is always freshly reset to 1 by the base-key
            // effect above before this thunk re-runs, but this keeps the
            // observation correct even if that ordering ever changes.
            if (pages > 1) retargetHandle.retarget(pages * pageSize);
            return withTotal(
              opened.rows.pipe(Stream.map((rows) => rows.map((row) => ({ ...row, related: {} }))))
            );
          })
        );
    },
    options
  );

  const rows = (): ResolvedRows<R> => AsyncResult.getOrElse(windowed.current, () => EMPTY_ROWS);

  const widenTo = (nextPages: number) => {
    failure = undefined;
    pages = nextPages;
    const handle = retargetHandle;
    if (handle !== undefined && handle.baseKey === baseKey) handle.retarget(pages * pageSize);
  };

  // Whether another page may exist: the window is saturated, and does not
  // hold exactly the reported total. More rows than the total means rows the
  // server has not confirmed yet, which says nothing about the end.
  const hasMore = () => {
    const held = rows().length;
    return held >= pages * pageSize && held !== total;
  };

  const more = (): More => {
    if (failure !== undefined) return { _tag: "Failed", error: failure.error };
    if (AsyncResult.isWaiting(windowed.current)) return LOADING;
    return hasMore() ? AVAILABLE : END;
  };

  return {
    get current() {
      return windowed.current;
    },
    get promise() {
      return windowed.promise;
    },
    get items() {
      return rows();
    },
    get pages() {
      return pages;
    },
    get more() {
      return more();
    },
    get hasMore() {
      return hasMore();
    },
    get loading() {
      return AsyncResult.isWaiting(windowed.current);
    },
    loadMore: () => {
      if (failure !== undefined || (!AsyncResult.isWaiting(windowed.current) && hasMore())) {
        widenTo(pages + 1);
      }
    },
    reset: () => widenTo(1),
  };
};

/**
 * Live result of a named query (server-resolved), with reactive name/args.
 * The thunk may return `undefined` to opt out: see {@link useQuery}.
 *
 * @deprecated Define a `Query.Service` and read it with `useQuery(Def, () => args)`.
 */
export const useNamedQuery = (
  query: () => { readonly name: string; readonly args: unknown } | undefined,
  options?: LiveOptions<ReadonlyArray<ClientEngine.LocalRow>>
): Live<ReadonlyArray<ClientEngine.LocalRow>, ReadError> =>
  live(
    getClientRuntime(),
    () => {
      const value = query();
      if (value === undefined) return undefined;
      const { name, args } = value;
      return (client) => client.view.observeNamed(name, args);
    },
    options
  );

/**
 * Live aggregate over a read's root window (count/sum/min/max/avg). Local
 * tier only — the aggregate sees the rows this client has synced. The read
 * thunk may return `undefined` to opt out: see {@link useQuery}.
 */
export const useAggregate = <const R extends Query.Read>(
  read: () => (R & Query.Validate<Client.Registered, R>) | undefined,
  aggregate: Aggregate.Aggregate,
  options?: LiveOptions<Aggregate.AggregateValue>
): Live<Aggregate.AggregateValue, ReadError> =>
  live(
    getClientRuntime(),
    () => {
      const value = read();
      if (value === undefined) return undefined;
      return (client) =>
        Aggregate.observe(client.view.observe(Query.plan(client.nodes, value).root), aggregate);
    },
    options
  );

/**
 * Live grouped aggregate over a read's root window, keyed by
 * `String(row.value[groupBy])`. The read thunk may return `undefined` to
 * opt out: see {@link useQuery}.
 */
export const useAggregateGrouped = <const R extends Query.Read>(
  read: () => (R & Query.Validate<Client.Registered, R>) | undefined,
  aggregate: Aggregate.Aggregate,
  groupBy: string,
  options?: LiveOptions<Record<string, Aggregate.AggregateValue>>
): Live<Record<string, Aggregate.AggregateValue>, ReadError> =>
  live(
    getClientRuntime(),
    () => {
      const value = read();
      if (value === undefined) return undefined;
      return (client) =>
        Aggregate.observeGrouped(
          client.view.observe(Query.plan(client.nodes, value).root),
          aggregate,
          groupBy
        );
    },
    options
  );

/**
 * A mutation class's call bound to the context Client: `(args) => Promise`,
 * plus `isRunning`, true while any call it made is unsettled (Effect UI's
 * `h.isRunning`).
 */
export interface MutationCall<Args, A> {
  (...args: Mutation.MakeArgs<Args>): Promise<A>;
  /** Whether a call is still running. Reactive. */
  readonly isRunning: boolean;
}

/** Bind a class's issue to the context Client, counting the calls still running. */
const useCall = <S extends Mutation.AnyService, A>(
  mutation: S,
  run: (client: Client.Client, issued: Mutation.AnyIssued) => Effect.Effect<A, ReadError>
): MutationCall<Mutation.ArgsOf<S>, A> => {
  const runtime = getClientRuntime();
  let running = $state(0);
  const call = Object.assign(
    (...args: Mutation.MakeArgs<Mutation.ArgsOf<S>>): Promise<A> => {
      running += 1;
      const issued = mutation.make(...args);
      return runtime
        .runPromise(Effect.flatMap(Client.Client, (client) => run(client, issued)))
        .finally(() => {
          running -= 1;
        });
    },
    { isRunning: false }
  );
  // Replace the placeholder with a getter, so a read of `isRunning` tracks `running`.
  return Object.defineProperty(call, "isRunning", { get: () => running > 0 });
};

/**
 * A mutation class's call bound to the context Client, resolving on journal
 * (the write is applied optimistically before the promise settles), or once
 * the pull that covers it lands when issued with `Mutation.afterRefetch`.
 */
export function useMutation<S extends Mutation.AnyService>(
  mutation: S
): MutationCall<Mutation.ArgsOf<S>, void>;
/**
 * A `mutate(mutation, args)` bound to the context Client.
 *
 * @deprecated Pass a `Mutation.Service`: `useMutation(SetTodo)`.
 */
export function useMutation(): (mutation: string, args: unknown) => Promise<void>;
export function useMutation(
  mutation?: Mutation.AnyService
): MutationCall<any, void> | ((mutation: string, args: unknown) => Promise<void>) {
  if (mutation !== undefined) return useCall(mutation, (client, issued) => client.mutate(issued));
  const runtime = getClientRuntime();
  return (name: string, args: unknown) =>
    runtime.runPromise(Effect.flatMap(Client.Client, (client) => client.mutate(name, args)));
}

/**
 * Like {@link useMutation}, but resolving with the mutation's authoritative
 * outcome once the backend settles it.
 */
export function useMutationWithAck<S extends Mutation.AnyService>(
  mutation: S
): MutationCall<Mutation.ArgsOf<S>, ClientEngine.MutationOutcome>;
/**
 * A `mutateWithAck(mutation, args)` bound to the context Client.
 *
 * @deprecated Pass a `Mutation.Service`: `useMutationWithAck(SetTodo)`.
 */
export function useMutationWithAck(): (
  mutation: string,
  args: unknown
) => Promise<ClientEngine.MutationOutcome>;
export function useMutationWithAck(
  mutation?: Mutation.AnyService
):
  | MutationCall<any, ClientEngine.MutationOutcome>
  | ((mutation: string, args: unknown) => Promise<ClientEngine.MutationOutcome>) {
  if (mutation !== undefined) {
    return useCall(mutation, (client, issued) => client.mutateWithAck(issued));
  }
  const runtime = getClientRuntime();
  return (name: string, args: unknown) =>
    runtime.runPromise(Effect.flatMap(Client.Client, (client) => client.mutateWithAck(name, args)));
}

/**
 * Reactive mutation-state list — TanStack Query's `useMutationState`
 * analogue: every journaled mutation's current lifecycle state (`pending` →
 * `acknowledged` | `rejected`), oldest-journaled first. Pass a `mutator`
 * thunk to scope to one mutator (reactive, like {@link useQuery}'s `read`);
 * omit it (or return `undefined`) for every mutation. Works identically over
 * an owned engine and a connected host (ADR-0021) — the same states either
 * way.
 */
export const useMutationState = (
  mutator?: Mutation.AnyService | (() => string | undefined)
): Live<ReadonlyArray<MutationState.MutationState>> =>
  live(
    getClientRuntime(),
    () => {
      const scope = Mutation.isService(mutator) ? mutator.key : mutator?.();
      return (client) =>
        client.mutationStates.pipe(
          Stream.map((states) =>
            [...HashMap.values(states)]
              .filter((state) => scope === undefined || state.mutator === scope)
              .toSorted((a, b) => a.mutationId - b.mutationId)
          )
        );
    },
    { initial: [] }
  );

/** Live undo/redo availability plus the two commands. */
export interface UndoControls {
  /** Whether an undo is currently possible. Reactive. */
  readonly canUndo: boolean;
  /** Whether a redo is currently possible. Reactive. */
  readonly canRedo: boolean;
  /** Run the manager's `undo` (a no-op when nothing is undoable). */
  readonly undo: () => Promise<void>;
  /** Run the manager's `redo` (a no-op when nothing is redoable). */
  readonly redo: () => Promise<void>;
}

// The adapter's own runtime for the undo hooks: the manager's streams and effects close over the
// engine (no `R`), so there is no service to supply and no Client to find in context.
const edge = ManagedRuntime.make(Layer.empty);

/** Drain a boolean stream into `$state`, interrupting on teardown. */
const useFlag = (changes: Stream.Stream<boolean>) => {
  let value = $state(false);
  $effect(() => {
    // The manager's streams close over the engine (no `R`), so they run on the
    // default runtime — `useUndo` needs no Client in context.
    const fiber = edge.runFork(
      Stream.runForEach(changes, (next) => Effect.sync(() => (value = next)))
    );
    return () => {
      edge.runFork(Fiber.interrupt(fiber));
    };
  });
  return {
    get current() {
      return value;
    },
  };
};

/**
 * Undo/redo over a manager's history as runes. Build one manager per client
 * with `Undo.make(handle)` — a `Client` or a `ClientEngine` both work
 * — and call this during component initialisation.
 */
export const useUndo = <E>(manager: Undo.UndoManager<E>): UndoControls => {
  const canUndo = useFlag(manager.canUndoChanges);
  const canRedo = useFlag(manager.canRedoChanges);
  return {
    get canUndo() {
      return canUndo.current;
    },
    get canRedo() {
      return canRedo.current;
    },
    undo: () => edge.runPromise(Effect.ignore(manager.undo)),
    redo: () => edge.runPromise(Effect.ignore(manager.redo)),
  };
};
