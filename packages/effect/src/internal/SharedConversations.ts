/**
 * Shared anonymous conversations (ADR-0032): one CVR lineage per public
 * subscription, so every anonymous reader at a generation gets the same patch,
 * computed once.
 */
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { type Backend, evaluateCountedAll, type SyncContext } from "../Backend.js";
import type { RowId, RowVersion } from "../Collection.js";
import * as Cvr from "../Cvr.js";
import type { BackendError, StoreError } from "../Errors.js";
import type { Predicate } from "../Predicate.js";
import type { PatchOp } from "../Protocol.js";
import * as Subsets from "../Subset.js";
import type { Subset } from "../Subset.js";

/** Separator between a shared cookie's namespace and its generation. */
const SHARED_COOKIE_SEP = "::shared::";

/** What a cookie ends with when its answer left a row out: no stored generation has the name. */
const INCOMPLETE = "-incomplete";

/** How many generations of a conversation the CVR store keeps; a reader further behind resets. */
const KEPT_GENERATIONS = 8;

/**
 * How many conversations a server keeps. Every distinct filter an anonymous
 * caller sends starts one, so past this many the least recently pulled is dropped.
 */
const MAX_CONVERSATIONS = 1000;

/**
 * How many rows all the conversations hold together, in their generations and
 * cached answers. Past it, the least recently pulled conversations are dropped.
 */
const MAX_ROWS = 1_000_000;

/** The `lastPulled` of a conversation whose first pull is still starting. */
const UNPULLED = Number.POSITIVE_INFINITY;

/** What a shared pull answers: the patch to the conversation's generation, and its total. */
export interface SharedAnswer {
  readonly cookie: string;
  readonly patch: ReadonlyArray<PatchOp>;
  readonly total: Option.Option<number>;
}

/** One shared subscription's conversation, as this server knows it. */
interface Conversation {
  /** The cookie of the generation the conversation last computed. */
  readonly cookie: string;
  readonly rows: ReadonlyMap<string, ReadonlyMap<RowId, RowVersion>>;
  readonly total: Option.Option<number>;
  /** The collections whose writes can change the subscription's rows. */
  readonly reads: HashSet.HashSet<string>;
  /** When the generation was evaluated, for {@link SharedOptions.maxAge}. */
  readonly evaluatedAt: number;
  /** How many writes to {@link reads} this server has seen. */
  readonly writes: number;
  /** {@link writes} as it stood when the generation was evaluated: behind it, the generation may be stale. */
  readonly evaluatedWrites: number;
  /**
   * The answer to this generation from each stored one, from no cookie and from
   * an unknown cookie ({@link startOf}), computed once. Never keyed by the cookie
   * itself, which the caller chooses.
   */
  readonly answers: HashMap.HashMap<string, SharedAnswer>;
  /** The generations stored, oldest first. */
  readonly generations: ReadonlyArray<string>;
  readonly lastPulled: number;
  readonly lock: Semaphore.Semaphore;
}

/** Tuning for shared conversations. */
export interface SharedOptions {
  /** The fleet cookie namespace, as for per-session cookies. */
  readonly namespace: string;
  /**
   * How long a generation answers without re-evaluating when no write
   * reached this server. It bounds staleness for writes this server's
   * invalidation bus does not carry.
   */
  readonly maxAge: Duration.Duration;
  /** How long a conversation nobody pulls is kept in memory. */
  readonly idleTtl: Duration.Duration;
  /** The rows all conversations may hold together. Default 1,000,000. */
  readonly maxRows?: number;
}

/** The rows a conversation holds: its generation's, and its cached answers' operations. */
const weightOf = (conversation: Conversation): number =>
  Array.reduce(Array.fromIterable(conversation.rows.values()), 0, (sum, rows) => sum + rows.size) +
  HashMap.reduce(conversation.answers, 0, (sum, answer) => sum + answer.patch.length);

const byLastPulled = Order.mapInput(
  Order.Number,
  ([, conversation]: readonly [string, Conversation]) => conversation.lastPulled
);

/** The collections a predicate's `Exists` nodes read, recursively. */
const existsCollections = (predicate: Predicate): ReadonlyArray<string> =>
  Match.value(predicate).pipe(
    Match.tag("Exists", (node) => [node.collection, ...existsCollections(node.where)]),
    Match.tag("And", "Or", (node) => Array.flatMap(node.predicates, existsCollections)),
    Match.tag("Not", (node) => existsCollections(node.predicate)),
    Match.orElse(() => [])
  );

/** The collections a subset's rows depend on: its own, and every one an `Exists` joins. */
const readsOf = (subset: Subset): HashSet.HashSet<string> =>
  HashSet.fromIterable([subset.collection, ...existsCollections(subset.where)]);

/** A shared cookie's generation, if `cookie` is a shared cookie of `namespace`. */
const generationOf = (namespace: string, cookie: string): Option.Option<string> => {
  const at = cookie.indexOf(SHARED_COOKIE_SEP);
  return at < 0 || cookie.slice(0, at) !== namespace
    ? Option.none()
    : Option.some(cookie.slice(at + SHARED_COOKIE_SEP.length));
};

/** Where a pull's patch starts: the generation its cookie names, and the CVR stored for it. */
interface Start {
  /** The key of the answer: bounded by the generations stored, whatever cookies callers send. */
  readonly key: string;
  readonly previous: Option.Option<Cvr.Cvr>;
  /** Whether the reader holds rows this server has no record of, so its patch starts with a `Clear`. */
  readonly isReset: boolean;
}

const fromNothing: Start = { key: "nothing", previous: Option.none(), isReset: false };
const fromUnknown: Start = { key: "unknown", previous: Option.none(), isReset: true };

/** The shared conversations a sync server keeps, keyed by authorized subset. */
export interface SharedConversations {
  /**
   * Answer a pull of `subset` (already authorized for the anonymous identity)
   * from `cookie`. Readers at one cookie of one generation share one answer.
   */
  readonly pull: (
    backend: Backend,
    context: SyncContext,
    subset: Subset,
    cookie: Option.Option<string>
  ) => Effect.Effect<SharedAnswer, BackendError | StoreError>;
  /** Mark every conversation that reads one of `collections` dirty. */
  readonly touched: (collections: HashSet.HashSet<string>) => Effect.Effect<void>;
  /** How many patch computations ran, for tests and telemetry. */
  readonly computations: Effect.Effect<number>;
}

/** An answer, and whether a row was left out for having changed since it was evaluated. */
interface Computed {
  readonly answer: SharedAnswer;
  readonly moved: boolean;
}

/** How many times a pull evaluates while the rows it fetches keep changing under it. */
const PULL_ATTEMPTS = 3;

/** Build the shared conversations over a CVR store. */
export const make = Effect.fnUntraced(function* (cvrStore: Cvr.CvrStore, options: SharedOptions) {
  const conversations = yield* Ref.make(HashMap.empty<string, Conversation>());
  const computed = yield* Ref.make(0);
  // Random, since servers sharing the CVR store mint for one subscription: two generations with one
  // name would diff a reader against rows it was never sent.
  const mint = Effect.sync(() => `g-${crypto.randomUUID()}`);
  /** The CVR store key of one generation of one conversation. */
  const storeKey = (key: string, generation: string): string =>
    `shared:${options.namespace}:${key}:${generation}`;
  const maxAge = Duration.toMillis(options.maxAge);
  const idleTtl = Duration.toMillis(options.idleTtl);
  const maxRows = options.maxRows ?? MAX_ROWS;

  // Forget stored generations. Best-effort: one left behind costs storage only.
  const removeGenerations = (key: string, generations: ReadonlyArray<string>) =>
    Effect.forEach(
      generations,
      (generation) =>
        cvrStore
          .remove(storeKey(key, generation))
          .pipe(
            Effect.catchTag("StoreError", (error) =>
              Effect.logWarning("SyncServer: failed to remove a shared generation", error)
            )
          ),
      { concurrency: 1, discard: true }
    );

  // Drop conversations with their stored generations: a reader that comes back
  // to one gets a reset patch.
  const drop = (
    pick: (all: HashMap.HashMap<string, Conversation>) => HashMap.HashMap<string, Conversation>
  ) =>
    Ref.modify(conversations, (all) => {
      const dropped = pick(all);
      return [dropped, HashMap.removeMany(all, HashMap.keys(dropped))] as const;
    }).pipe(
      Effect.flatMap((dropped) =>
        Effect.forEach(
          HashMap.toEntries(dropped),
          ([key, conversation]) => removeGenerations(key, conversation.generations),
          { concurrency: 1, discard: true }
        )
      )
    );

  const evictIdle = (now: number) =>
    drop(HashMap.filter((conversation) => now - conversation.lastPulled >= idleTtl));

  // The one just started has not been pulled yet, so it is never the one dropped.
  const evictExcess = drop((all) => {
    if (HashMap.size(all) <= MAX_CONVERSATIONS) return HashMap.empty();
    const pulled = HashMap.toEntries(all).filter(
      ([, conversation]) => conversation.lastPulled !== UNPULLED
    );
    return Array.match(pulled, {
      onEmpty: () => HashMap.empty<string, Conversation>(),
      onNonEmpty: (some) => HashMap.fromIterable([Array.min(some, byLastPulled)]),
    });
  });

  // Drop the least recently pulled until the rest hold no more than `maxRows`; the
  // one just answered, `current`, always stays.
  const evictHeavy = (current: string) =>
    drop((all) => {
      const weighed = HashMap.toEntries(all).map(
        ([key, conversation]) => [key, conversation, weightOf(conversation)] as const
      );
      let excess = Array.reduce(weighed, 0, (sum, [, , weight]) => sum + weight) - maxRows;
      if (excess <= 0) return HashMap.empty();
      const oldest = weighed
        .filter(([key]) => key !== current)
        .toSorted(
          ([, firstConversation], [, secondConversation]) =>
            firstConversation.lastPulled - secondConversation.lastPulled
        );
      return HashMap.fromIterable(
        Array.takeWhile(oldest, ([, , weight]) => {
          const take = excess > 0;
          excess -= weight;
          return take;
        }).map(([key, conversation]) => [key, conversation] as const)
      );
    });

  const conversationOf = (key: string, subset: Subset) =>
    Effect.gen(function* () {
      const existing = HashMap.get(yield* Ref.get(conversations), key);
      if (Option.isSome(existing)) return existing.value;
      const lock = yield* Semaphore.make(1);
      const fresh: Conversation = {
        cookie: "",
        rows: Cvr.empty.rows,
        total: Option.none(),
        reads: readsOf(subset),
        evaluatedAt: Number.NEGATIVE_INFINITY,
        writes: 1,
        evaluatedWrites: 0,
        answers: HashMap.empty(),
        generations: [],
        lastPulled: UNPULLED,
        lock,
      };
      // A conversation another fiber created meanwhile wins, with its lock.
      return yield* Ref.modify(conversations, (all) =>
        Option.match(HashMap.get(all, key), {
          onSome: (raced) => [raced, all] as const,
          onNone: () => [fresh, HashMap.set(all, key, fresh)] as const,
        })
      ).pipe(Effect.tap(evictExcess));
    });

  const update = (key: string, transform: (conversation: Conversation) => Conversation) =>
    Ref.update(conversations, (all) => HashMap.modify(all, key, transform));
  // Store an evaluation's outcome, keeping what other fibers moved meanwhile:
  // the writes counted since it started, and the last pull.
  const settle = (key: string, next: Conversation) =>
    update(key, (held) => ({ ...next, writes: held.writes, lastPulled: held.lastPulled }));

  // Bring the conversation to a current generation: evaluate the subset, and
  // mint a generation when the rows moved. Runs under the conversation's lock.
  const advance = Effect.fnUntraced(function* (
    backend: Backend,
    context: SyncContext,
    key: string,
    subset: Subset,
    conversation: Conversation,
    now: number
  ) {
    // Writes counted from here on may postdate the evaluation: they leave the generation dirty.
    const writes = conversation.writes;
    const [answer] = yield* evaluateCountedAll(backend, context, [subset]);
    const rows = Cvr.rowsOf([
      [
        subset.collection,
        Array.map(answer?.entries ?? [], (entry) => [entry.id, entry.version] as const),
      ],
    ]);
    const difference = Cvr.diff({ rows: conversation.rows }, { rows });
    const unchanged =
      conversation.cookie !== "" &&
      Array.isReadonlyArrayEmpty(difference.puts) &&
      Array.isReadonlyArrayEmpty(difference.dels);
    if (unchanged) {
      const settled = { ...conversation, evaluatedAt: now, evaluatedWrites: writes };
      yield* settle(key, settled);
      return settled;
    }
    const generation = yield* mint;
    const cookie = `${options.namespace}${SHARED_COOKIE_SEP}${generation}`;
    yield* cvrStore.set(storeKey(key, generation), { rows });
    const generations = [...conversation.generations, generation];
    const dropped = generations.slice(0, Math.max(0, generations.length - KEPT_GENERATIONS));
    yield* removeGenerations(key, dropped);
    const next: Conversation = {
      ...conversation,
      cookie,
      rows,
      total: Option.fromUndefinedOr(answer?.total),
      evaluatedAt: now,
      evaluatedWrites: writes,
      answers: HashMap.empty(),
      generations: generations.slice(dropped.length),
    };
    yield* settle(key, next);
    // Dropped while it was evaluated: nothing else names the generation, so it goes too, and the
    // reader's next pull starts over.
    if (!HashMap.has(yield* Ref.get(conversations), key)) {
      yield* removeGenerations(key, next.generations);
    }

    return next;
  });

  const startOf = Effect.fnUntraced(function* (key: string, presented: Option.Option<string>) {
    if (Option.isNone(presented)) return fromNothing;
    const generation = generationOf(options.namespace, presented.value);
    if (Option.isNone(generation)) return fromUnknown;
    const stored = yield* cvrStore.get(storeKey(key, generation.value));

    return stored === undefined
      ? fromUnknown
      : { key: `from:${generation.value}`, previous: Option.some(stored), isReset: false };
  });

  // The patch from a presented cookie's generation to the conversation's.
  const answerFrom = Effect.fnUntraced(function* (
    backend: Backend,
    context: SyncContext,
    conversation: Conversation,
    { previous, isReset }: Start
  ) {
    yield* Ref.update(computed, (count) => count + 1);
    const difference = Cvr.diff(
      Option.getOrElse(previous, () => Cvr.empty),
      { rows: conversation.rows }
    );
    const puts = Array.groupBy(difference.puts, (put) => put.collection);
    const evaluated = (collection: string, id: RowId) => conversation.rows.get(collection)?.get(id);
    const fetched = yield* Effect.forEach(
      Record.toEntries(puts),
      ([collection, refs]) =>
        backend
          .getRows(
            context,
            collection,
            Array.map(refs, (ref) => ref.id)
          )
          .pipe(
            Effect.map((rows) =>
              Array.map(rows, (row) => ({
                put: {
                  _tag: "Put",
                  collection,
                  id: row.id,
                  version: row.version,
                  value: row.value,
                } satisfies PatchOp,
                // Only the evaluated version was found readable: another may be hidden.
                isCurrent: row.version === evaluated(collection, row.id),
              }))
            )
          ),
      { concurrency: 1 }
    );

    const patch: ReadonlyArray<PatchOp> = [
      ...(isReset ? [{ _tag: "Clear" } as const] : []),
      ...Array.flatMap(Array.flatten(fetched), ({ put, isCurrent }) => (isCurrent ? [put] : [])),
      ...Array.map(difference.dels, (del): PatchOp => ({ _tag: "Del", ...del })),
    ];
    const moved = Array.some(Array.flatten(fetched), ({ isCurrent }) => !isCurrent);
    const answer: SharedAnswer = {
      // An incomplete answer names no generation, so the reader's next pull starts over.
      cookie: moved ? `${conversation.cookie}${INCOMPLETE}` : conversation.cookie,
      patch,
      total: conversation.total,
    };
    return { answer, moved } satisfies Computed;
  });

  /** One pull of a conversation, under its lock. */
  interface Pull {
    readonly backend: Backend;
    readonly context: SyncContext;
    readonly subset: Subset;
    readonly key: string;
    readonly cookie: Option.Option<string>;
    readonly now: number;
  }

  // Answer from `held`, evaluated again first when `isDue`, and again while a row
  // changes between the evaluation and the fetch.
  const answerAt = (
    pulled: Pull,
    held: Conversation,
    isDue: boolean,
    attempt: number
  ): Effect.Effect<SharedAnswer, BackendError | StoreError> =>
    Effect.gen(function* () {
      const { backend, context, key, subset, cookie, now } = pulled;
      const current = isDue ? yield* advance(backend, context, key, subset, held, now) : held;
      const start = yield* startOf(key, cookie);
      const cached = HashMap.get(current.answers, start.key);
      if (Option.isSome(cached)) return cached.value;
      const { answer, moved } = yield* answerFrom(backend, context, current, start);
      if (moved) {
        return attempt < PULL_ATTEMPTS
          ? yield* answerAt(pulled, current, true, attempt + 1)
          : answer;
      }
      yield* update(key, (entry) =>
        entry.cookie === current.cookie
          ? { ...entry, answers: HashMap.set(entry.answers, start.key, answer) }
          : entry
      );

      return answer;
    });

  const pull: SharedConversations["pull"] = (backend, context, subset, cookie) =>
    Effect.gen(function* () {
      const key = Subsets.hash(subset);
      const now = yield* Clock.currentTimeMillis;
      yield* evictIdle(now);
      const conversation = yield* conversationOf(key, subset);
      yield* update(key, (current) => ({ ...current, lastPulled: now }));
      return yield* Semaphore.withPermit(
        conversation.lock,
        Effect.gen(function* () {
          const latest = Option.getOrElse(
            HashMap.get(yield* Ref.get(conversations), key),
            () => conversation
          );
          const isDue =
            latest.writes !== latest.evaluatedWrites || now - latest.evaluatedAt >= maxAge;
          const pulled: Pull = { backend, context, subset, key, cookie, now };
          return yield* Effect.tap(answerAt(pulled, latest, isDue, 1), () => evictHeavy(key));
        })
      );
    });

  const touched: SharedConversations["touched"] = (collections) =>
    Ref.update(conversations, (all) =>
      HashMap.map(all, (conversation) =>
        HashSet.some(conversation.reads, (collection) => HashSet.has(collections, collection))
          ? { ...conversation, writes: conversation.writes + 1 }
          : conversation
      )
    );

  const shared: SharedConversations = {
    pull,
    touched,
    computations: Ref.get(computed),
  };
  return shared;
});
