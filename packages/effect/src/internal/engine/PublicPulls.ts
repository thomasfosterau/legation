/**
 * PublicPulls
 *
 * Keeps the public replica of a device up to date from the engine of its active account, and says
 * which shared collections that account pulls for itself (ADR-0050): the ones the server says
 * differ for its user or will not share, the ones it has written to, and those until both copies
 * hold the same rows again.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import type { StoredRow } from "../../ClientStore.js";
import * as Defined from "../../Defined.js";
import type { StoreError } from "../../Errors.js";
import * as Hash from "../../Hash.js";
import * as RowPredicate from "../../Predicate.js";
import type { PatchOp, PullResponse } from "../../Protocol.js";
import * as Subset from "../../Subset.js";
import type { IdentityGate, Session, Superseded } from "../IdentityGate.js";
import * as SharedRows from "../SharedRows.js";
import * as SharedMembership from "./SharedMembership.js";

/** What the public pulls need from the engine around them. */
export interface PublicPullsDeps {
  readonly rows: SharedRows.SharedRows;
  readonly gate: IdentityGate;
  readonly schemaVersion?: string;
  /** The collections the journal and the tail write to; `None` where that cannot be told. */
  readonly written: Effect.Effect<Option.Option<HashSet.HashSet<string>>, StoreError>;
  /** Whether a watermark covers some mutation the overlay still shows. */
  readonly confirms: (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<boolean, StoreError>;
  /** Run a write of public rows and show what it changed. */
  readonly apply: (
    write: Effect.Effect<void, StoreError>,
    ops: ReadonlyArray<PatchOp>
  ) => Effect.Effect<void, StoreError>;
}

/** What a pull reads, as far as the shared collections go. */
export interface PublicReads {
  readonly subsets: ReadonlyArray<Subset.Subset>;
  /** The collections named queries read: the server evaluates those for the account. */
  readonly namedCollections: ReadonlyArray<string>;
}

/** What a pull does about the shared collections. */
export interface PublicPlan {
  /** The shared collections the pull reads, which it names to the server. */
  readonly asked: ReadonlyArray<string>;
  /** Those the account pulls for itself. */
  readonly own: HashSet.HashSet<string>;
  /** The subscriptions just pulled into the public replica, with their totals where it was told. */
  readonly pulled: ReadonlyArray<{
    readonly subset: Subset.Subset;
    readonly total: Option.Option<number>;
  }>;
}

/** The plan of a pull that reads nothing shared. */
export const nothingShared: PublicPlan = { asked: [], own: HashSet.empty(), pulled: [] };

/** `plan`, with only what it leaves to the public replica. */
export const publicPart = ({ own, pulled }: PublicPlan): PublicPlan["pulled"] =>
  Array.filter(pulled, ({ subset }) => !HashSet.has(own, subset.collection));

/** The public replica's conversations as last read, with the text they were read from. */
interface Known {
  readonly text: Option.Option<string>;
  readonly state: SharedMembership.State;
}

const isPut = (op: PatchOp): op is Extract<PatchOp, { readonly _tag: "Put" }> =>
  Predicate.isTagged(op, "Put");

const valuesById = (rows: ReadonlyArray<StoredRow>) =>
  HashMap.fromIterable(
    Array.map(rows, ({ id, value }) => [id, Hash.canonicalJson(value)] as const)
  );

/** The conversations a stored text holds; `None` where they cannot be read. */
const stateIn = (text: Option.Option<string>) =>
  Option.match(text, {
    onNone: () => Option.some(SharedMembership.empty),
    onSome: SharedRows.decodeState,
  });

/** Whether a conversation's rows are all of `collections`, as they are where it holds none. */
const isOf = (
  collections: HashSet.HashSet<string>,
  members: HashMap.HashMap<string, { readonly collection: string }>
): boolean => HashMap.every(members, ({ collection }) => HashSet.has(collections, collection));

/** Build the public pulls of one engine. */
export const make = Effect.fnUntraced(function* (deps: PublicPullsDeps) {
  const { rows, gate, schemaVersion, written, confirms, apply } = deps;
  const all = HashSet.fromIterable(rows.collections);
  const isShared = (collection: string) => HashSet.has(all, collection);
  // What the last pull was told, and the collections one carried rows of unasked.
  const differs = yield* Ref.make(HashSet.empty<string>());
  const unasked = yield* Ref.make(HashSet.empty<string>());

  const cookieNow = Effect.map(rows.store.getCookie, Option.fromUndefinedOr);
  // Read before any row is, so that a later change of it by another host is seen.
  const known = yield* cookieNow.pipe(
    Effect.map((text) => Option.map(stateIn(text), (state): Known => ({ text, state }))),
    Effect.orElseSucceed(() => Option.none<Known>()),
    Effect.flatMap(Ref.make)
  );
  const conversations = Effect.gen(function* () {
    const text = yield* cookieNow;
    const held = yield* Ref.get(known);
    if (Option.isSome(held) && Equal.equals(held.value.text, text)) return held.value.state;
    const read = stateIn(text);
    if (Option.isNone(read)) yield* SharedRows.clear(rows);
    const state = Option.getOrElse(read, () => SharedMembership.empty);
    yield* apply(Effect.void, [{ _tag: "Clear" }]);
    yield* Ref.set(known, Option.some({ text: yield* cookieNow, state }));

    return state;
  });

  const save = Effect.fnUntraced(function* (
    session: Session,
    { state, ops }: { readonly state: SharedMembership.State; readonly ops: ReadonlyArray<PatchOp> }
  ) {
    const text = SharedRows.encodeState(state);
    const before = Option.flatMap(yield* Ref.get(known), (held) => held.text);
    if (Array.isReadonlyArrayEmpty(ops) && Option.contains(before, text)) return;
    yield* gate.settle(
      session,
      Effect.andThen(
        apply(SharedRows.commit(rows, text, ops), ops),
        Ref.set(known, Option.some({ text: Option.some(text), state }))
      )
    );
  });

  // Pull one subscription into the public replica.
  const pullOne = Effect.fnUntraced(function* (session: Session, subset: Subset.Subset) {
    const key = Subset.hash(subset);
    const state = yield* conversations;
    const response = yield* gate.during(
      session,
      rows.pull({
        subscription: subset,
        ...Defined.fields({
          cookie: Option.getOrUndefined(SharedMembership.cookieOf(state, key)),
          schemaVersion,
        }),
      })
    );
    // Only shared conversations write there, so no row in it is a session's.
    yield* save(
      session,
      SharedMembership.foldShared(state, key, response.cookie, response.patch, () => false)
    );

    return { subset, total: Option.fromUndefinedOr(response.total) };
  });

  // The account can always pull for itself, so a failure here costs only that. After one that was
  // no answer the rest are not tried, as each may take as long to fail.
  const pullAll = Effect.fnUntraced(function* (
    session: Session,
    subsets: ReadonlyArray<Subset.Subset>
  ) {
    const isDown = yield* Ref.make(false);
    const attempts = yield* Effect.forEach(
      subsets,
      Effect.fnUntraced(function* (subset) {
        if (yield* Ref.get(isDown)) return Option.none();
        return yield* pullOne(session, subset).pipe(
          Effect.asSome,
          Effect.catchTag(
            ["TransportError", "SyncRejectedError", "VersionNotSupportedError"],
            (error) =>
              Effect.logDebug(
                `ClientEngine: "${subset.collection}" could not be pulled as shared, so the account pulls it`,
                error
              ).pipe(
                Effect.andThen(Ref.set(isDown, Predicate.isTagged(error, "TransportError"))),
                Effect.as(Option.none())
              )
          )
        );
      }),
      { concurrency: 1 }
    );

    return Array.getSomes(attempts);
  });

  // Drop what the replica held of `collections` for subscriptions nobody has now: their rows would
  // stay as they were. What it holds of other collections stays, for whoever reads them next.
  const release = Effect.fnUntraced(function* (
    session: Session,
    collections: HashSet.HashSet<string>,
    subsets: ReadonlyArray<Subset.Subset>
  ) {
    const state = yield* conversations;
    const asked = HashSet.fromIterable(Array.map(subsets, Subset.hash));
    const keep = HashMap.filter(
      state.conversations,
      ({ members }, key) => HashSet.has(asked, key) || !isOf(collections, members)
    );
    yield* save(session, SharedMembership.retain(state, HashSet.fromIterable(HashMap.keys(keep))));
  });

  /** Whether the account's rows of a collection are the public ones. */
  const agrees = (collection: string) =>
    Effect.map(
      Effect.all([rows.account.listRows(collection), rows.store.listRows(collection)], {
        concurrency: 1,
      }),
      ([own, everyone]) => Equal.equals(valuesById(own), valuesById(everyone))
    );

  // Refresh the public replica, then settle which collections the pull asks for itself.
  const plan = Effect.fnUntraced(function* (
    session: Session,
    { subsets, namedCollections }: PublicReads
  ): Effect.fn.Return<PublicPlan, StoreError | Superseded> {
    const read = Array.filter(subsets, ({ collection }) => isShared(collection));
    const asked = Array.dedupe([
      ...Array.map(read, ({ collection }) => collection),
      ...Array.filter(namedCollections, isShared),
    ]);
    const barred = HashSet.fromIterable([
      ...(yield* Ref.get(differs)),
      ...(yield* Ref.get(unasked)),
      ...namedCollections,
      ...Array.map(
        Array.filter(read, ({ where }) => RowPredicate.hasExists(where)),
        ({ collection }) => collection
      ),
    ]);
    const open = Array.filter(read, ({ collection }) => !HashSet.has(barred, collection));
    const pulled = rows.isKeeper ? yield* pullAll(session, open) : [];
    const unanswered = Array.filter(
      open,
      (subset) => rows.isKeeper && !Array.some(pulled, (one) => one.subset === subset)
    );
    const failed = HashSet.fromIterable(Array.map(unanswered, ({ collection }) => collection));
    const fresh = HashSet.difference(
      HashSet.fromIterable(Array.map(open, ({ collection }) => collection)),
      failed
    );
    if (rows.isKeeper) yield* release(session, fresh, open);
    const touched = Option.getOrElse(yield* written, () => all);
    const ownNow = yield* rows.own;
    const own = yield* Effect.filter(
      rows.collections,
      (collection) => {
        if (HashSet.has(touched, collection)) return Effect.succeed(true);
        if (!Array.contains(asked, collection)) return Effect.succeed(false);
        if (HashSet.has(barred, collection) || HashSet.has(failed, collection)) {
          return Effect.succeed(true);
        }
        if (!HashSet.has(ownNow, collection)) return Effect.succeed(false);
        return rows.isKeeper
          ? Effect.map(agrees(collection), (isSame) => !isSame)
          : Effect.succeed(true);
      },
      { concurrency: 1 }
    );

    return { asked, own: HashSet.fromIterable(own), pulled };
  });

  // What an answer shows the pull should have asked for: a collection that differs for this user,
  // one the answer confirms a write to, or one it carries rows of anyway. Applied without them, the
  // answer would show the public rows where the account's belong.
  const missing = Effect.fnUntraced(function* (
    { asked, own }: PublicPlan,
    { notShared, lastMutationIds, patch }: PullResponse
  ) {
    // A server that does not say cannot tell, so nothing is read as the public has it.
    yield* Ref.set(differs, HashSet.filter(HashSet.fromIterable(notShared ?? asked), isShared));
    const carried = Array.filter(
      Array.map(Array.filter(patch, isPut), ({ collection }) => collection),
      (collection) => isShared(collection) && !HashSet.has(own, collection)
    );
    yield* Ref.update(unasked, HashSet.union(HashSet.fromIterable(carried)));
    const touched = (yield* confirms(lastMutationIds))
      ? Option.getOrElse(yield* written, () => all)
      : HashSet.empty<string>();

    return HashSet.difference(
      HashSet.fromIterable([
        ...Array.filter(asked, (collection) => Array.contains(notShared ?? asked, collection)),
        ...carried,
        ...HashSet.filter(touched, isShared),
      ]),
      own
    );
  });

  return {
    /** Whether a pull for `reads` reads anything shared. */
    isConcerned: ({ subsets, namedCollections }: PublicReads): boolean =>
      Array.some(subsets, ({ collection }) => isShared(collection)) ||
      Array.some(namedCollections, isShared),
    plan,
    missing,
    /** Forget what was learned of one user's rows. */
    forget: Effect.andThen(
      Ref.set(differs, HashSet.empty<string>()),
      Ref.set(unasked, HashSet.empty<string>())
    ),
  };
});

/** The public pulls, derived from {@link make}'s returned record. */
export type PublicPulls = Effect.Success<ReturnType<typeof make>>;
