/**
 * SharedRows
 *
 * The public rows a device keeps once, for every account on it (ADR-0050). Each shared collection
 * is read from one replica at a time: the public one, or the account's **own** where the account
 * may see other rows than the public or has written to it.
 *
 * Which are own is stored with the account's pull, among the windows it sent, so that it always
 * agrees with the rows. An engine that does not know these marks passes over them.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { ClientStore } from "../ClientStore.js";
import * as Defined from "../Defined.js";
import type { StoreError } from "../Errors.js";
import {
  type PatchOp,
  RowId,
  type SharedPullRequest,
  type SharedPullResponse,
} from "../Protocol.js";
import type { CallError } from "../Transport.js";
import * as SharedMembership from "./engine/SharedMembership.js";

/** The one replica of public rows on a device. */
export interface PublicReplica {
  readonly collections: ReadonlyArray<string>;
  readonly store: ClientStore;
  /** A shared pull that carries no credentials. */
  readonly pull: (request: SharedPullRequest) => Effect.Effect<SharedPullResponse, CallError>;
}

/** The public rows beside one account's replica. */
export interface SharedRows extends PublicReplica {
  /** Whether this account's engine is the one that keeps the public replica up to date. */
  readonly isKeeper: boolean;
  /** The account's replica alone. */
  readonly account: ClientStore;
  /** The account's replica, with each shared collection read from wherever it now is. */
  readonly routed: ClientStore;
  /** The shared collections read from the account's replica. */
  readonly own: Effect.Effect<HashSet.HashSet<string>>;
  /** Whether a collection is read from the public replica now. */
  readonly isPublic: (collection: string) => boolean;
  /** Read `own` from the account's replica now, and give the shared collections that moves. */
  readonly take: (own: HashSet.HashSet<string>) => Effect.Effect<ReadonlyArray<string>>;
  /** Work out again which are own, from what the replica in place holds. */
  readonly adopt: Effect.Effect<void>;
}

const mark = (collection: string) => `own:${collection}`;

/** What is stored among a pull's windows to say which collections are own. */
export const marksOf = (own: HashSet.HashSet<string>): ReadonlyArray<string> =>
  Array.map(Array.fromIterable(own), mark);

/** Put the public replica beside `account`. */
export const beside = (
  replica: PublicReplica,
  account: ClientStore,
  isKeeper: boolean
): SharedRows => {
  const all = HashSet.fromIterable(replica.collections);
  const current = MutableRef.make(HashSet.empty<string>());
  const isPublic = (collection: string) =>
    HashSet.has(all, collection) && !HashSet.has(MutableRef.get(current), collection);
  const read = <A>(
    collection: string,
    from: (store: ClientStore) => Effect.Effect<A, StoreError>
  ) => Effect.suspend(() => from(isPublic(collection) ? replica.store : account));
  // Rows the account already holds are its own whatever was marked: from before the collection was
  // shared, from a server's render, or from an engine that keeps no marks.
  const held = Effect.fnUntraced(function* () {
    const windows = HashSet.fromIterable(yield* account.getPulledWindows ?? Effect.succeed([]));
    const own = yield* Effect.filter(
      replica.collections,
      (collection) =>
        HashSet.has(windows, mark(collection))
          ? Effect.succeed(true)
          : Effect.map(account.listRows(collection), Array.isReadonlyArrayNonEmpty),
      { concurrency: 1 }
    );

    return HashSet.fromIterable(own);
  });
  return {
    ...replica,
    isKeeper,
    account,
    routed: {
      ...account,
      getRow: (collection, id) => read(collection, (store) => store.getRow(collection, id)),
      listRows: (collection) => read(collection, (store) => store.listRows(collection)),
    },
    own: Effect.sync(() => MutableRef.get(current)),
    isPublic,
    take: (own) =>
      Effect.sync(() => {
        const before = MutableRef.getAndSet(current, own);
        return Array.filter(
          replica.collections,
          (collection) => HashSet.has(before, collection) !== HashSet.has(own, collection)
        );
      }),
    adopt: held().pipe(
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(
            "ClientEngine: could not read which shared rows are the account's own; none are read " +
              "from the public replica until a pull lands",
            error
          ),
          all
        )
      ),
      Effect.map((own) => void MutableRef.set(current, own))
    ),
  };
};

// The public replica's cookie is what the shared conversations hold: written with their rows.
const Conversations = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      cookie: Schema.optional(Schema.String),
      rows: Schema.Array(Schema.Tuple([Schema.String, RowId])),
    })
  )
);
const decodeConversations = Schema.decodeUnknownOption(Conversations);
const encodeConversations = Schema.encodeSync(Conversations);

/** The shared conversations the public replica holds, as they are kept beside its rows. */
export const encodeState = ({ conversations }: SharedMembership.State): string =>
  encodeConversations(
    Record.fromEntries(
      Array.map(
        HashMap.toEntries(conversations),
        ([key, { cookie, members }]) =>
          [
            key,
            {
              ...Defined.fields({ cookie: Option.getOrUndefined(cookie) }),
              rows: Array.map(
                HashMap.toValues(members),
                ({ collection, id }) => [collection, id] as const
              ),
            },
          ] as const
      )
    )
  );

/** The conversations {@link encodeState} wrote; `None` where they cannot be read. */
export const decodeState = (text: string): Option.Option<SharedMembership.State> =>
  Option.map(decodeConversations(text), (held) => ({
    ...SharedMembership.empty,
    conversations: HashMap.fromIterable(
      Array.map(Record.toEntries(held), ([key, { cookie, rows }]) => [
        key,
        {
          cookie: Option.fromUndefinedOr(cookie),
          members: HashMap.fromIterable(
            Array.map(rows, ([collection, id]) => [
              SharedMembership.rowKey(collection, id),
              { collection, id },
            ])
          ),
        },
      ])
    ),
  }));

/** Write rows to the public replica with the conversations that then hold them, as one step. */
export const commit = (
  { store }: PublicReplica,
  state: string,
  patch: ReadonlyArray<PatchOp>
): Effect.Effect<void, StoreError> => {
  const release = { lastMutationIds: {}, cookie: state, windows: [], patch };
  return store.commitPull === undefined
    ? Effect.andThen(store.beginRelease(release), store.finishRelease)
    : store.commitPull(release);
};

/** Delete every public row on the device. */
export const clear = (replica: PublicReplica): Effect.Effect<void, StoreError> =>
  commit(replica, encodeState(SharedMembership.empty), [{ _tag: "Clear" }]);
