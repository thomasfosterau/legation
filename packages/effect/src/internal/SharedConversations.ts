/**
 * Shared anonymous conversations (ADR-0032): one CVR lineage per public
 * subscription, so every anonymous reader at a generation gets the same patch,
 * computed once.
 */
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as R from "effect/Record";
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

/** How many generations of a conversation the CVR store keeps; a reader further behind resets. */
const KEPT_GENERATIONS = 8;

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
  /** Each presented cookie's answer to this generation, computed once. */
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
}

/** The collections a predicate's `Exists` nodes read, recursively. */
const existsCollections = (predicate: Predicate): ReadonlyArray<string> =>
  Match.value(predicate).pipe(
    Match.tag("Exists", (node) => [node.collection, ...existsCollections(node.where)]),
    Match.tag("And", "Or", (node) => Arr.flatMap(node.predicates, existsCollections)),
    Match.tag("Not", (node) => existsCollections(node.predicate)),
    Match.orElse(() => [])
  );

/** The collections a subset's rows depend on: its own, and every one an `Exists` joins. */
const readsOf = (subset: Subset): HashSet.HashSet<string> =>
  HashSet.fromIterable([subset.collection, ...existsCollections(subset.where)]);

/** The CVR store key of one generation of one conversation. */
const storeKey = (key: string, generation: string): string => `shared:${key}:${generation}`;

/** A shared cookie's generation, if `cookie` is a shared cookie of `namespace`. */
const generationOf = (namespace: string, cookie: string): Option.Option<string> => {
  const at = cookie.indexOf(SHARED_COOKIE_SEP);
  return at < 0 || cookie.slice(0, at) !== namespace
    ? Option.none()
    : Option.some(cookie.slice(at + SHARED_COOKIE_SEP.length));
};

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

/** Build the shared conversations over a CVR store. */
export const make = Effect.fnUntraced(function* (cvrStore: Cvr.CvrStore, options: SharedOptions) {
  const conversations = yield* Ref.make(HashMap.empty<string, Conversation>());
  const computed = yield* Ref.make(0);
  const counter = yield* Ref.make(0);
  const mint = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const seq = yield* Ref.updateAndGet(counter, (n) => n + 1);
    return `${options.namespace}${SHARED_COOKIE_SEP}g-${now}-${seq}`;
  });
  const maxAge = Duration.toMillis(options.maxAge);
  const idleTtl = Duration.toMillis(options.idleTtl);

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
        lastPulled: 0,
        lock,
      };
      // A conversation another fiber created meanwhile wins, with its lock.
      return yield* Ref.modify(conversations, (all) =>
        Option.match(HashMap.get(all, key), {
          onSome: (raced) => [raced, all] as const,
          onNone: () => [fresh, HashMap.set(all, key, fresh)] as const,
        })
      );
    });

  const update = (key: string, f: (conversation: Conversation) => Conversation) =>
    Ref.update(conversations, (all) => HashMap.modify(all, key, f));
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
        Arr.map(answer?.entries ?? [], (entry) => [entry.id, entry.version] as const),
      ],
    ]);
    const difference = Cvr.diff({ rows: conversation.rows }, { rows });
    const unchanged =
      conversation.cookie !== "" &&
      Arr.isReadonlyArrayEmpty(difference.puts) &&
      Arr.isReadonlyArrayEmpty(difference.dels);
    if (unchanged) {
      const settled = { ...conversation, evaluatedAt: now, evaluatedWrites: writes };
      yield* settle(key, settled);
      return settled;
    }
    const cookie = yield* mint;
    const generation = Option.getOrElse(generationOf(options.namespace, cookie), () => cookie);
    yield* cvrStore.set(storeKey(key, generation), { rows });
    const generations = [...conversation.generations, generation];
    const dropped = generations.slice(0, Math.max(0, generations.length - KEPT_GENERATIONS));
    yield* Effect.forEach(
      dropped,
      (old) =>
        cvrStore
          .remove(storeKey(key, old))
          .pipe(
            Effect.catchTag("StoreError", (error) =>
              Effect.logWarning("SyncServer: failed to remove a shared generation", error)
            )
          ),
      { concurrency: 1, discard: true }
    );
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
    return next;
  });

  // The patch from a presented cookie's generation to the conversation's.
  const answerFrom = Effect.fnUntraced(function* (
    backend: Backend,
    context: SyncContext,
    key: string,
    conversation: Conversation,
    presented: Option.Option<string>
  ) {
    yield* Ref.update(computed, (n) => n + 1);
    const generation = Option.flatMap(presented, (cookie) =>
      generationOf(options.namespace, cookie)
    );
    const previous = Option.isNone(generation)
      ? Option.none<Cvr.Cvr>()
      : Option.fromUndefinedOr(yield* cvrStore.get(storeKey(key, generation.value)));
    const isReset = Option.isSome(presented) && Option.isNone(previous);
    const difference = Cvr.diff(
      Option.getOrElse(previous, () => Cvr.empty),
      { rows: conversation.rows }
    );
    const puts = Arr.groupBy(difference.puts, (put) => put.collection);
    const fetched = yield* Effect.forEach(
      R.toEntries(puts),
      ([collection, refs]) =>
        backend
          .getRows(
            context,
            collection,
            Arr.map(refs, (ref) => ref.id)
          )
          .pipe(
            Effect.map((rows) =>
              Arr.map(rows, (row): PatchOp => ({
                _tag: "Put",
                collection,
                id: row.id,
                version: row.version,
                value: row.value,
              }))
            )
          ),
      { concurrency: 1 }
    );
    const patch: ReadonlyArray<PatchOp> = [
      ...(isReset ? [{ _tag: "Clear" } as const] : []),
      ...Arr.flatten(fetched),
      ...Arr.map(difference.dels, (del): PatchOp => ({ _tag: "Del", ...del })),
    ];
    return { cookie: conversation.cookie, patch, total: conversation.total };
  });

  const evictIdle = (now: number) =>
    Ref.update(conversations, (all) =>
      HashMap.filter(all, (conversation) => now - conversation.lastPulled < idleTtl)
    );

  const pull: SharedConversations["pull"] = (backend, context, subset, cookie) =>
    Effect.gen(function* () {
      const key = Subsets.hash(subset);
      const now = yield* Clock.currentTimeMillis;
      yield* evictIdle(now);
      const conversation = yield* conversationOf(key, subset);
      yield* update(key, (current) => ({ ...current, lastPulled: now }));
      const presented = Option.getOrElse(cookie, () => "");
      return yield* Semaphore.withPermit(
        conversation.lock,
        Effect.gen(function* () {
          const latest = Option.getOrElse(
            HashMap.get(yield* Ref.get(conversations), key),
            () => conversation
          );
          const current =
            latest.writes !== latest.evaluatedWrites || now - latest.evaluatedAt >= maxAge
              ? yield* advance(backend, context, key, subset, latest, now)
              : latest;
          const cached = HashMap.get(current.answers, presented);
          if (Option.isSome(cached)) return cached.value;
          const answer = yield* answerFrom(backend, context, key, current, cookie);
          yield* update(key, (held) =>
            held.cookie === current.cookie
              ? { ...held, answers: HashMap.set(held.answers, presented, answer) }
              : held
          );
          return answer;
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
