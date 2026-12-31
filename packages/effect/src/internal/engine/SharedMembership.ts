/**
 * SharedMembership
 *
 * Which conversations hold each replica row when a client pulls some
 * subscriptions through shared conversations (ADR-0032, decision 3): a `Del`
 * from one conversation removes the row only when no other conversation still
 * holds it. Rows no shared conversation holds belong to the per-session
 * conversation; a row a shared conversation also holds carries an
 * `alsoSession` mark while the session holds it too.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { RowId } from "../../Collection.js";
import type { PatchOp } from "../../Protocol.js";

/** A row the membership names. */
interface RowRef {
  readonly collection: string;
  readonly id: RowId;
}

/** One shared conversation the client follows: its cookie and the rows it holds, by {@link rowKey}. */
interface Conversation {
  readonly cookie: Option.Option<string>;
  readonly members: HashMap.HashMap<string, RowRef>;
}

/** The membership state: shared conversations by subscription hash, and the rows the session also holds. */
export interface State {
  readonly conversations: HashMap.HashMap<string, Conversation>;
  /** Rows some shared conversation holds that the per-session conversation holds too. */
  readonly alsoSession: HashSet.HashSet<string>;
}

/** No shared conversations. */
export const empty: State = { conversations: HashMap.empty(), alsoSession: HashSet.empty() };

/** A row's membership key. */
export const rowKey = (collection: string, id: string): string => `${collection}\u0000${id}`;

const isClear = (op: PatchOp): op is Extract<PatchOp, { readonly _tag: "Clear" }> =>
  Predicate.isTagged(op, "Clear");
const isPut = (op: PatchOp): op is Extract<PatchOp, { readonly _tag: "Put" }> =>
  Predicate.isTagged(op, "Put");

const heldBy = (conversations: HashMap.HashMap<string, Conversation>, key: string): boolean =>
  HashMap.some(conversations, (conversation) => HashMap.has(conversation.members, key));

/** The cookie the client holds for a shared conversation. */
export const cookieOf = (state: State, conversation: string): Option.Option<string> =>
  Option.flatMap(HashMap.get(state.conversations, conversation), (held) => held.cookie);

/** The result of folding a patch in: the next state and the ops to write to the replica. */
interface Folded {
  readonly state: State;
  readonly ops: ReadonlyArray<PatchOp>;
}

const del = (row: RowRef): PatchOp => ({ _tag: "Del", collection: row.collection, id: row.id });

// Release rows no conversation in `others` holds: a row the session holds too
// loses its mark and stays; any other is deleted.
const release = (
  others: HashMap.HashMap<string, Conversation>,
  alsoSession: HashSet.HashSet<string>,
  rows: ReadonlyArray<readonly [string, RowRef]>
): { readonly alsoSession: HashSet.HashSet<string>; readonly ops: ReadonlyArray<PatchOp> } =>
  Array.reduce(rows, { alsoSession, ops: Array.empty<PatchOp>() }, (acc, [key, row]) => {
    if (heldBy(others, key)) return acc;
    return HashSet.has(acc.alsoSession, key)
      ? { alsoSession: HashSet.remove(acc.alsoSession, key), ops: acc.ops }
      : { alsoSession: acc.alsoSession, ops: Array.append(acc.ops, del(row)) };
  });

/**
 * Fold a shared conversation's patch in. `present` says whether a row is in
 * the replica now: a `Put` of a row that is present and held by no shared
 * conversation is a row the session holds, so it is marked `alsoSession`. A
 * `Clear` resets only this conversation: the rows it held and the patch does
 * not put again are released.
 */
export const foldShared = (
  state: State,
  conversation: string,
  cookie: string,
  patch: ReadonlyArray<PatchOp>,
  present: (key: string) => boolean
): Folded => {
  const before = Option.match(HashMap.get(state.conversations, conversation), {
    onNone: () => HashMap.empty<string, RowRef>(),
    onSome: (held) => held.members,
  });
  const cleared = Array.some(patch, isClear);
  const others = HashMap.remove(state.conversations, conversation);
  const folded = Array.reduce(
    patch,
    {
      members: cleared ? HashMap.empty<string, RowRef>() : before,
      alsoSession: state.alsoSession,
      ops: Array.empty<PatchOp>(),
      released: Array.empty<readonly [string, RowRef]>(),
    },
    (acc, op) => {
      if (isClear(op)) return acc;
      const key = rowKey(op.collection, op.id);
      const row: RowRef = { collection: op.collection, id: op.id };
      if (isPut(op)) {
        const held = HashMap.has(acc.members, key) || heldBy(others, key);
        const mark = !held && !HashSet.has(acc.alsoSession, key) && present(key);
        return {
          members: HashMap.set(acc.members, key, row),
          alsoSession: mark ? HashSet.add(acc.alsoSession, key) : acc.alsoSession,
          ops: Array.append(acc.ops, op),
          released: acc.released,
        };
      }
      return HashMap.has(acc.members, key)
        ? {
            ...acc,
            members: HashMap.remove(acc.members, key),
            released: Array.append(acc.released, [key, row] as const),
          }
        : acc;
    }
  );
  const dropped = cleared
    ? Array.filter(Array.fromIterable(before), ([key]) => !HashMap.has(folded.members, key))
    : [];
  const released = release(others, folded.alsoSession, [...folded.released, ...dropped]);
  return {
    state: {
      conversations: HashMap.set(others, conversation, {
        cookie: Option.some(cookie),
        members: folded.members,
      }),
      alsoSession: released.alsoSession,
    },
    ops: [...folded.ops, ...released.ops],
  };
};

/**
 * Fold the per-session conversation's patch in. A `Del` of a row a shared
 * conversation holds only drops the session's mark; a `Put` of one marks it.
 * A `Clear` empties the replica, so every shared conversation is forgotten
 * and pulls again from no cookie.
 */
export const foldSession = (state: State, patch: ReadonlyArray<PatchOp>): Folded => {
  if (HashMap.isEmpty(state.conversations)) return { state, ops: patch };
  if (Array.some(patch, isClear)) return { state: empty, ops: patch };
  const folded = Array.reduce(
    patch,
    { alsoSession: state.alsoSession, ops: Array.empty<PatchOp>() },
    (acc, op) => {
      if (isClear(op)) return acc;
      const key = rowKey(op.collection, op.id);
      if (!heldBy(state.conversations, key)) return { ...acc, ops: Array.append(acc.ops, op) };
      return isPut(op)
        ? { alsoSession: HashSet.add(acc.alsoSession, key), ops: Array.append(acc.ops, op) }
        : { alsoSession: HashSet.remove(acc.alsoSession, key), ops: acc.ops };
    }
  );
  return {
    state: { conversations: state.conversations, alsoSession: folded.alsoSession },
    ops: folded.ops,
  };
};

/**
 * Stop following the conversations not in `keep`. Their rows the session
 * holds stay; the rest are deleted, since the session's next pull sends no
 * `Del` for a row it never held. A subscription that moves to the session
 * gets its rows back from that pull.
 */
export const retain = (state: State, keep: HashSet.HashSet<string>): Folded => {
  const entries = Array.fromIterable(state.conversations);
  const leaving = Array.filter(entries, ([key]) => !HashSet.has(keep, key));
  const staying = Array.filter(entries, ([key]) => HashSet.has(keep, key));
  if (Array.isReadonlyArrayEmpty(leaving)) return { state, ops: [] };
  const conversations = HashMap.fromIterable(staying);
  const rows = Array.reduce(leaving, HashMap.empty<string, RowRef>(), (acc, [, conversation]) =>
    HashMap.union(acc, conversation.members)
  );
  const released = release(conversations, state.alsoSession, Array.fromIterable(rows));
  return { state: { conversations, alsoSession: released.alsoSession }, ops: released.ops };
};
