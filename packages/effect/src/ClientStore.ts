/**
 * ClientStore
 *
 * The client's durable state: confirmed rows per collection, the journal of
 * pending mutations, and the pull cookie. Every engine state transition is
 * persisted here so a killed host (notably a service worker, ADR-0010)
 * rehydrates losslessly.
 *
 * Rows stored here are *confirmed* (authoritative) state only; optimistic
 * effects live in the overlay and are recomputed by replay, never persisted
 * as rows.
 *
 * The store is also where the **identity boundary** lives (CONTEXT.md): it
 * stamps the {@link Identity.Fingerprint} whose session authorised the rows
 * it holds, compares that stamp on open, and owns the **quarantine** — the
 * keyspace a superseded identity's unpushed journal entries move to, so they
 * are neither discarded nor adopted by the next principal.
 */

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { KeyValueStore } from "effect/persistence";
import { AtomicKeyValue, type KeyValueEntry, type KeyValueOp } from "./AtomicKeyValue.js";
import * as Defined from "./Defined.js";
import { StoreError } from "./Errors.js";
import * as Identity from "./Identity.js";
import * as Json from "./internal/Json.js";
import * as Ids from "./internal/Ids.js";
import * as Quarantine from "./internal/Quarantine.js";
import * as JournalIndex from "./internal/JournalIndex.js";
import * as RowIndex from "./internal/RowIndex.js";
import {
  LastMutationIds,
  Mutation,
  type MutationId,
  NamedSubscription,
  PatchOp,
  RowId,
} from "./Protocol.js";
import { Subset } from "./Subset.js";

/** Narrows a patch op to `Clear`, the one variant that names no row. */
const isClear = (op: PatchOp): op is Extract<PatchOp, { readonly _tag: "Clear" }> =>
  Predicate.isTagged(op, "Clear");

/** A confirmed row as persisted: its encoded value, carried through untouched, and its version. */
export const StoredRow = Quarantine.StoredRow;

/** The type {@link StoredRow} decodes to. */
export type StoredRow = typeof StoredRow.Type;

/** A local mutation's write (ADR-0038): a row put or deleted. A `Clear` has no local meaning. */
export type LocalOp = Exclude<PatchOp, { readonly _tag: "Clear" }>;

/**
 * What a {@link ClientStore.compactPending} call did: the ids dropped, and the
 * surviving entries it moved (`from` is the id before, `to` the id after).
 * Both empty when nothing was eligible.
 */
export interface CompactionResult {
  readonly dropped: ReadonlyArray<number>;
  readonly renumbered: ReadonlyArray<{ readonly from: number; readonly to: number }>;
}

/** The empty {@link CompactionResult}: nothing was dropped or moved. */
export const NO_COMPACTION: CompactionResult = { dropped: [], renumbered: [] };

/** The index of a journal with nothing in it. */
const NO_JOURNAL: JournalIndex.Loaded = { buckets: [], tail: [] };

/** What a journal entry must expose for {@link planCompaction}: its owner and id. */
interface Numbered {
  readonly clientId: string;
  readonly mutationId: number;
}

/** A computed compaction: its result plus the journal and counter it leaves behind. */
interface CompactionPlan<T extends Numbered> {
  readonly result: CompactionResult;
  /** The whole journal after the compaction, in order (other clients untouched). */
  readonly journal: ReadonlyArray<T>;
  /** The id `clientId`'s counter must hold afterwards, so the next id continues the run. */
  readonly counter: number;
}

/**
 * Plan a compaction over the whole `journal` for `clientId`. Pure and generic
 * over the entry shape, so the memory store plans over full mutations while
 * the durable store plans over its compact index (ids only: a paced flush
 * must not read every body in the journal). Shared so both
 * agree on the rule.
 *
 * Eligible ids: pending, `clientId`'s own, above `sentUpTo`. Survivors above
 * `sentUpTo` take consecutive ids after the anchor, in journal order; the
 * anchor is the highest frozen id still pending, or the lowest pending id
 * minus one when nothing is frozen (the journal is contiguous from the last
 * acknowledged id, so that is `lastAcknowledged`). Frozen entries are never
 * touched.
 */
const planCompaction = <T extends Numbered>(
  journal: ReadonlyArray<T>,
  clientId: string,
  mutationIds: ReadonlyArray<number>,
  sentUpTo: number
): Option.Option<CompactionPlan<T>> => {
  const wanted = HashSet.fromIterable(mutationIds);
  const mine = journal.filter((value) => value.clientId === clientId);
  const dropped = mine
    .filter((value) => value.mutationId > sentUpTo && HashSet.has(wanted, value.mutationId))
    .map((value) => value.mutationId);
  if (Array.isReadonlyArrayEmpty(dropped)) return Option.none();
  const droppedSet = HashSet.fromIterable(dropped);
  const frozen = mine.filter((value) => value.mutationId <= sentUpTo);
  const anchor = Array.isReadonlyArrayNonEmpty(frozen)
    ? Math.max(...frozen.map((value) => value.mutationId))
    : Math.min(...mine.map((value) => value.mutationId)) - 1;
  const renumbered: Array<{ from: number; to: number }> = [];
  const after: Array<T> = [];
  let next = anchor;
  for (const value of journal) {
    if (value.clientId !== clientId || value.mutationId <= sentUpTo) {
      after.push(value);
      continue;
    }
    if (HashSet.has(droppedSet, value.mutationId)) continue;
    next += 1;
    if (next === value.mutationId) {
      after.push(value);
      continue;
    }
    renumbered.push({ from: value.mutationId, to: next });
    after.push({ ...value, mutationId: next });
  }
  return Option.some({ result: { dropped, renumbered }, journal: after, counter: next });
};

/**
 * A replica read as one state: the rows, the cookie, the journal, the unpulled tail and the mutation
 * counters (see {@link ClientStore.snapshot}).
 */
export interface ReplicaState {
  /** Every confirmed row, tagged with the collection it belongs to. */
  readonly rows: ReadonlyArray<{ readonly collection: string; readonly row: StoredRow }>;
  /** The pull cookie, or `undefined` when none is stored. */
  readonly cookie: string | undefined;
  /** The pending-mutation journal, in order. */
  readonly journal: ReadonlyArray<Mutation>;
  /** The acknowledged-but-unpulled tail, oldest first. */
  readonly unpulled: ReadonlyArray<Mutation>;
  /** Each client's mutation id counter, as {@link ClientStore.mutationCounters} reads it. */
  readonly counters: Readonly<Record<string, number>>;
}

/** What a replica is pulled for: its subscriptions, the named ones with their args encoded. */
export const Reads = Schema.Struct({
  subsets: Schema.Array(Subset),
  named: Schema.Array(NamedSubscription),
});

/** The type {@link Reads} decodes to. */
export type Reads = typeof Reads.Type;

/** A client's durable state: confirmed rows, the pending-mutation journal and the sync cookie. */
export interface ClientStore {
  // Confirmed rows
  readonly getRow: (
    collection: string,
    id: RowId
  ) => Effect.Effect<StoredRow | undefined, StoreError>;
  readonly listRows: (collection: string) => Effect.Effect<ReadonlyArray<StoredRow>, StoreError>;
  /** Every collection that currently holds confirmed rows — the enumeration `dehydrate` walks. */
  readonly listCollections: Effect.Effect<ReadonlyArray<string>, StoreError>;
  readonly putRow: (collection: string, row: StoredRow) => Effect.Effect<void, StoreError>;
  readonly delRow: (collection: string, id: RowId) => Effect.Effect<void, StoreError>;
  readonly clearRows: Effect.Effect<void, StoreError>;
  /**
   * Apply a batch of patch ops (`Put`/`Del`/`Clear`) in one pass. Additive
   * bulk write for the pull path: grouping ops by collection lets the durable
   * store rewrite each touched collection's id-index at most once per batch —
   * so a K-op patch on a large collection writes K row values plus ~1 index per
   * collection, not the whole collection K times. A `Clear` resets rows.
   */
  readonly applyRowOps: (ops: ReadonlyArray<PatchOp>) => Effect.Effect<void, StoreError>;

  // Local rows (ADR-0038): a local node's rows, which never leave the device.
  // They sit apart from the synced rows above: `clearRows` and a `Clear` op
  // leave them, and an identity change sets them aside (`quarantinePending`).
  /** A local collection's row, if it has one. */
  readonly getLocalRow: (
    collection: string,
    id: RowId
  ) => Effect.Effect<Option.Option<StoredRow>, StoreError>;
  /** A local collection's rows. */
  readonly listLocalRows: (
    collection: string
  ) => Effect.Effect<ReadonlyArray<StoredRow>, StoreError>;
  /** The local collections that have held a row. */
  readonly listLocalCollections: Effect.Effect<ReadonlyArray<string>, StoreError>;
  /** Write a local mutation's puts and deletes, grouped by collection as `applyRowOps` groups them. */
  readonly applyLocalOps: (ops: ReadonlyArray<LocalOp>) => Effect.Effect<void, StoreError>;
  /**
   * Drop every local row in place, but none that is set aside. A reset runs it after
   * {@link ClientStore.quarantinePending}, so no local row reaches the next identity.
   */
  readonly clearLocalRows: Effect.Effect<void, StoreError>;

  // Journal
  /**
   * Append `mutation` to the journal. Its precondition is that the unpulled tail does not hold the
   * entry: a journal copy of a parked entry would be double-counted by reads and pushed again. So an
   * append for an id the tail holds fails with a `StoreError` and writes nothing. A caller that
   * replays entries from elsewhere, such as `Hydration.hydrate`, skips the ids the tail holds first.
   */
  readonly appendMutation: (mutation: Mutation) => Effect.Effect<void, StoreError>;
  /**
   * Allocate the client's next mutation id **and** append the entry as one
   * store step, returning the journaled mutation (id included).
   *
   * This is how the engine journals. Allocating with
   * {@link ClientStore.nextMutationId} and then calling
   * {@link ClientStore.appendMutation} burns the id whenever the append is
   * refused (`journalHighWater`) or fails (quota, an aborted transaction), and
   * the next mutation then carries `lastId + 2`, a gap every backend rejects
   * (ADR-0008) so the journal never drains. Here a refused or failed append
   * leaves the counter exactly where it was: no id is consumed unless the
   * entry is journaled.
   *
   * Atomic with respect to every operation that writes the journal, the
   * quarantine or the counters (`appendMutation`, `acknowledge`,
   * `compactPending`, `nextMutationId`, `raiseMutationCounters`, `quarantinePending`,
   * `releaseQuarantine`, `discardQuarantine`): none can land between this
   * call's read and its write, so concurrent callers get distinct,
   * consecutive ids in the order they are served and no concurrent write is
   * lost.
   */
  readonly appendNext: (draft: Omit<Mutation, "mutationId">) => Effect.Effect<Mutation, StoreError>;
  readonly pendingMutations: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /**
   * How many entries the journal holds, without reading them.
   *
   * What the engine samples the journal-depth gauge from, on every append,
   * acknowledgement and paced compaction, so it must stay cheap on a long
   * journal: an implementation counts from whatever it already keeps (the
   * memory store's array, the key-value store's journal index), never by
   * loading each pending body. Equal to `pendingMutations`' length, except
   * that the key-value store counts an index entry whose body is missing,
   * which `pendingMutations` skips. A crash or failed write mid-acknowledge
   * can leave one; the key-value store drops such entries the next time it
   * opens.
   */
  readonly pendingCount: Effect.Effect<number, StoreError>;
  /** Drop journal entries with `mutationId <= upTo` for the client. */
  readonly acknowledge: (clientId: string, upTo: number) => Effect.Effect<void, StoreError>;
  /**
   * Compact the unpushed tail of `clientId`'s journal (pacing
   * strategies: debounce/throttle/coalesce drop a superseded entry) **and
   * renumber the survivors**, as one atomic step.
   *
   * The backend's exactly-once ledger (ADR-0008) requires a client's mutation
   * ids to arrive gap-free: `id <= lastMutationId` is skipped, `id ===
   * lastMutationId + 1` is applied, anything above is rejected. Dropping an
   * entry and leaving the rest alone therefore strands the journal behind a
   * gap no backend will accept. So after dropping, the client's unpushed
   * survivors are renumbered contiguously — in journal order, continuing on
   * from the last entry that is frozen (or from the first pending id when
   * nothing is) — and the id counter is rewound so the next
   * {@link ClientStore.nextMutationId} continues the run.
   *
   * Only entries **above the {@link ClientStore.markSent} watermark** are
   * ever dropped or renumbered: anything a push attempt may have put on the
   * wire keeps its id forever (a renumbered, already-applied write would be
   * applied twice). Ids in `mutationIds` that are not pending, are frozen, or
   * belong to another client are silently skipped.
   *
   * Atomic and restartable: a durable implementation must finish or roll
   * forward an interrupted compaction on the next open, so a crash never
   * leaves a gap, a duplicate id, or a counter that disagrees with the
   * journal. The mutations dropped here were never sent, so no
   * acknowledgement is implied.
   */
  readonly compactPending: (
    clientId: string,
    mutationIds: ReadonlyArray<number>
  ) => Effect.Effect<CompactionResult, StoreError>;
  /**
   * Record that a push attempt may have sent `clientId`'s entries with
   * `mutationId <= upTo` (monotonic: a lower value is ignored). Written
   * *before* the request leaves, because a failed round trip does not prove
   * the backend did not apply it. The watermark is what
   * {@link ClientStore.compactPending} treats as frozen, and it is persisted
   * so the boundary survives a restart and is shared by every engine
   * instance over the same store.
   */
  readonly markSent: (clientId: string, upTo: number) => Effect.Effect<void, StoreError>;
  /**
   * Reserve the next mutation id without journaling anything. Low-level:
   * prefer {@link ClientStore.appendNext}, since an id reserved here and never
   * appended is a gap.
   */
  readonly nextMutationId: (clientId: string) => Effect.Effect<MutationId, StoreError>;
  /**
   * Each client's mutation id counter: the highest id the store has issued, journaled or seen leave
   * the journal for that client. A client with no counter is absent. The next id the store issues for
   * a client is above both its counter and the highest id its journal holds.
   */
  readonly mutationCounters: Effect.Effect<Readonly<Record<string, number>>, StoreError>;
  /**
   * Raise each client's counter to at least its value in `counters`, never lowering one.
   * What `Hydration.hydrate` restores a snapshot's counters with, so a client id reused across the
   * hydration boundary continues above the ids it has already had acknowledged, which the backend
   * would skip as duplicates.
   */
  readonly raiseMutationCounters: (
    counters: Readonly<Record<string, number>>
  ) => Effect.Effect<void, StoreError>;

  // Unpulled tail (ADR-0008)
  /**
   * The acknowledged-but-unpulled tail (CONTEXT.md, "Unpulled tail"): applied
   * mutations the journal no longer holds, oldest first. The overlay keeps
   * their effects until a pull's `lastMutationIds` covers them. Empty when
   * none. Never part of {@link ClientStore.pendingMutations}, so a tail entry
   * is never pushed again.
   */
  readonly unpulled: Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /**
   * Park applied mutations at the end of the tail, at a push acknowledgement.
   * Idempotent per `(clientId, mutationId)`. The caller then trims the same
   * entries from the journal with {@link ClientStore.acknowledge}. A crash
   * between the two leaves each entry in both places; the next open keeps the
   * tail copy and drops the journal copy, so the entry is neither lost nor
   * pushed twice. Raises each client's id counter to cover the parked ids.
   */
  readonly parkUnpulled: (mutations: ReadonlyArray<Mutation>) => Effect.Effect<void, StoreError>;
  /**
   * Record, before a release writes anything, the whole release: its watermark
   * and, for a pull, the cookie and patch its rows come from. The durable half
   * of the release: an open that finds the record finishes the release rather
   * than reverting it. It re-applies the patch (idempotent, since every
   * operation sets a row or removes it), writes the cookie, trims the journal
   * and releases the tail to the watermark. So a crash at any point after this
   * call shows the pull's effects, never the rows without them. A release
   * still outstanding is finished first, whichever engine on this store began it,
   * so a record is only overwritten once its own finish has run (the finish
   * applies the whole recorded patch, so the other engine's release is completed,
   * not lost). If that finish, or the read of the record, fails, this call fails and the outstanding
   * record stays for the next call or pull to finish (or, after a failure past its
   * read, the store seals). A call that fails may still have written the record, so
   * the caller finishes the release either way.
   */
  readonly beginRelease: (release: PullRelease) => Effect.Effect<void, StoreError>;
  /**
   * Release the tail entries `lastMutationIds` covers, and end the release
   * {@link ClientStore.beginRelease} started. Covered means the entry's id is
   * at or below its client's watermark. The entries leave the store, so no
   * open re-applies their effects over rows that already hold them.
   */
  readonly releaseUnpulled: (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<void, StoreError>;
  /**
   * Finish the release {@link ClientStore.beginRelease} recorded and that has not
   * ended: the roll-forward an open runs, in this process. It re-applies the
   * patch, writes the cookie, trims the journal and releases the tail, so the
   * store is in the state the release describes. With no release outstanding it
   * only settles the tail as an open does: a journal copy of a parked entry is
   * dropped. A failed read of the record fails this call alone, with
   * nothing written. A failure after that read, in the roll-forward or the
   * journal trim, seals the store: every later call fails until it is reopened,
   * and the next open finishes the release from the same record.
   */
  readonly finishRelease: Effect.Effect<void, StoreError>;
  /**
   * Drop the whole tail and any release in progress: the identity reset's
   * step, since the tail's effects belong to the rows the reset clears.
   */
  readonly clearUnpulled: Effect.Effect<void, StoreError>;

  // Atomic batches. Present on the in-memory store, and on the key-value store when it has
  // an {@link AtomicKeyValue} in context; the engine takes its release-record path, through the members
  // above, when they are absent. A push acknowledgement's park and trim are the batch; the tail never
  // takes an overflow release, so there is no batch for one.
  /**
   * Write a pull's whole release as one atomic batch: its rows, its cookie, the journal trim and the
   * tail release that {@link ClientStore.beginRelease}, the patch, the cookie, the acknowledgement and
   * {@link ClientStore.releaseUnpulled} would make in turn. Nothing is recorded, so a crash or a
   * batch that fails before its commit point leaves the store at its state before the pull, and the
   * tail still shows the effects the pull would have released. A failure reported after the commit
   * point may still have committed: the caller re-reads the store.
   */
  readonly commitPull?: ((release: PullRelease) => Effect.Effect<void, StoreError>) | undefined;
  /**
   * Park `parked` at the end of the tail and trim the journal to `lastMutationIds`, as one atomic
   * batch. The batch form of {@link ClientStore.parkUnpulled} followed by
   * {@link ClientStore.acknowledge} for each client.
   */
  readonly commitAcknowledgement?:
    | ((
        parked: ReadonlyArray<Mutation>,
        lastMutationIds: Readonly<Record<string, number>>
      ) => Effect.Effect<void, StoreError>)
    | undefined;

  // Whole-replica read
  /**
   * The replica read as one state: the confirmed rows, the pull cookie, the journal and the unpulled
   * tail, with nothing landing between the reads, so the result is the state at one moment. A pull or a
   * push acknowledgement is either wholly before it or wholly after it. Optional: a store without it is
   * read member by member, and that read can straddle a pull or an acknowledgement.
   *
   * The memory store reads under its lock. The key-value store reads under its lock as well, and in one
   * read transaction when its {@link AtomicKeyValue} offers `readAll`, as the browser's IndexedDB binding does.
   */
  readonly snapshot?: Effect.Effect<ReplicaState, StoreError> | undefined;

  // Sync bookkeeping
  readonly getCookie: Effect.Effect<string | undefined, StoreError>;
  /**
   * Write the pull cookie, with the windows the pull it came from sent (by `Subset.hash`; none when
   * omitted). They replace the windows held, so the windows always belong to the stored cookie.
   */
  readonly setCookie: (
    cookie: string,
    windows?: ReadonlyArray<string>
  ) => Effect.Effect<void, StoreError>;
  /**
   * The windows (by `Subset.hash`) that the pull the stored cookie came from sent, so a restarted
   * engine counts each as pulled as of that cookie (ADR-0029 amendment). Written with the
   * cookie; cleared with it, with the rows and by a patch's `Clear`. Empty when none are stored, or
   * when the stored ones were written beside another cookie (a cookie an older engine wrote).
   * Optional: an engine over a store without it starts with nothing pulled.
   */
  readonly getPulledWindows?: Effect.Effect<ReadonlyArray<string>, StoreError> | undefined;
  /**
   * What the replica was last pulled for ({@link Reads}), which an engine with nothing subscribed
   * pulls for: a pull for no reads would have the server drop every row. `None` where it never was,
   * and once the cookie is cleared. Optional: an engine over a store without it pulls for nothing.
   */
  readonly getReads?: Effect.Effect<Option.Option<Reads>, StoreError> | undefined;
  /** Keep what the replica was just pulled for. Writes nothing where that has not changed. */
  readonly setReads?: ((reads: Reads) => Effect.Effect<void, StoreError>) | undefined;
  /**
   * Forget the pull cookie, its windows and its {@link Reads}, so the next pull is a full reset (`Cvr` sends
   * `Clear` + full puts for an absent cookie). Part of dropping a replica on
   * an identity change — a cookie kept past its rows would ask the server for
   * a *diff* against rows this client no longer has.
   */
  readonly clearCookie: Effect.Effect<void, StoreError>;

  // Identity boundary
  /**
   * The fingerprint whose session authorised the rows this store holds, or
   * `undefined` when the store has never been stamped (see
   * {@link Identity.unstamped}).
   */
  readonly getIdentity: Effect.Effect<Identity.Fingerprint | undefined, StoreError>;
  /** Stamp the replica as belonging to `fingerprint`. */
  readonly setIdentity: (fingerprint: Identity.Fingerprint) => Effect.Effect<void, StoreError>;

  // Quarantine
  /**
   * Move every pending journal entry and every local row into the quarantine
   * keyed by `fingerprint`, emptying the journal and the local collections.
   * Returns how many journal entries moved. A local row already held under the
   * same collection and id is replaced.
   *
   * This is the answer to the one question an identity change has no safe
   * default for: discarding a user's unsynced writes on sign-out is data
   * loss, and adopting them into the next session is a security bug. A
   * quarantined entry is **outside the journal**, so `pendingMutations` — and
   * therefore every push — cannot see it: it is unpushable under any identity
   * but the one it is keyed by.
   *
   * Mutation ids are preserved exactly. A quarantined entry may have been
   * in flight when the reset happened, and the backend's exactly-once ledger
   * (ADR-0008) is keyed by mutation id: renumbering could apply a write
   * twice, where keeping the id at worst has it acknowledged and skipped.
   * Re-quarantining under a fingerprint that already holds one appends,
   * preserving causal order within each batch.
   */
  readonly quarantinePending: (
    fingerprint: Identity.Fingerprint
  ) => Effect.Effect<number, StoreError>;
  /** The entries held under `fingerprint`, in causal order; empty when none. */
  readonly quarantinedMutations: (
    fingerprint: Identity.Fingerprint
  ) => Effect.Effect<ReadonlyArray<Mutation>, StoreError>;
  /**
   * Every fingerprint currently holding a quarantine, of journal entries, local rows or both:
   * what an app lists to offer a discard.
   */
  readonly quarantines: Effect.Effect<ReadonlyArray<Identity.Fingerprint>, StoreError>;
  /**
   * Move `fingerprint`'s quarantined entries back into the journal, making
   * them pushable again, and its local rows back into place — what re-signing
   * in as that identity does. Returns how many journal entries were released.
   * Appends to whatever is already pending.
   *
   * Only a sign-in that keeps the signed-out replica finds local rows in
   * place. Where one of those has the collection and id of a row being
   * released, the released row takes its place and the signed-out one is set
   * aside under {@link Identity.anonymous}, back at the next sign-out.
   */
  readonly releaseQuarantine: (
    fingerprint: Identity.Fingerprint
  ) => Effect.Effect<number, StoreError>;
  /**
   * Delete `fingerprint`'s quarantine outright, its local rows included. **The
   * only path that destroys what was set aside**, and deliberately an explicit call: no reset
   * and no boot may trigger it, because the alternative is an engine that
   * quietly throws away a departed user's unsynced work.
   */
  readonly discardQuarantine: (
    fingerprint: Identity.Fingerprint
  ) => Effect.Effect<void, StoreError>;
}

/** The {@link ClientStore} service a Client or engine persists through. */
export const ClientStore = Context.Service<ClientStore>("@thomasfosterau/legation/ClientStore");

/** A journal or tail entry's identity: its client and mutation id. */
const entryKey = (entry: { readonly clientId: string; readonly mutationId: number }): string =>
  `${entry.clientId}\u0000${entry.mutationId}`;

/** `held` followed by whatever of `incoming` it does not already hold, in order. */
const appendMissing = <T extends { readonly clientId: string; readonly mutationId: number }>(
  held: ReadonlyArray<T>,
  incoming: ReadonlyArray<T>
): ReadonlyArray<T> => {
  const seen = new Set(held.map(entryKey));
  const added = Array.filter(incoming, (entry) => {
    const key = entryKey(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...held, ...added];
};

/**
 * Whether a `lastMutationIds` watermark covers `mutation`: its client's
 * watermark is at or above the mutation's id. The same rule as the engine's
 * pull release, kept here so the store releases exactly what the engine does.
 */
const coveredBy = (
  lastMutationIds: Readonly<Record<string, number>>,
  entry: { readonly clientId: string; readonly mutationId: number }
): boolean => {
  return Option.exists(
    Option.fromUndefinedOr(lastMutationIds[entry.clientId]),
    (upTo) => entry.mutationId <= upTo
  );
};

/** The highest of `floor` and the mutation ids `entries` hold for `clientId`. */
const highestFor = (
  entries: ReadonlyArray<{ readonly clientId: string; readonly mutationId: number }>,
  clientId: string,
  floor: number
): number =>
  Array.reduce(entries, floor, (last, entry) =>
    entry.clientId === clientId && entry.mutationId > last ? entry.mutationId : last
  );

/**
 * Freeze everything currently pending: raise each client's sent watermark to
 * its highest pending id, so {@link ClientStore.compactPending} treats it as
 * possibly-sent and leaves it alone. Used wherever entries arrive whose
 * push history this process cannot see: engine boot (a journal persisted by an
 * earlier session, or by a release that predates the watermark, may have been
 * pushed) and snapshot hydration (the entries came from another context). The
 * cost is only that such entries are never compacted, which is what a paced
 * caller, tracking ids in memory, would not have attempted anyway.
 */
export const freezePending: (store: ClientStore) => Effect.Effect<void, StoreError> = Effect.fn(
  "legation/ClientStore.freezePending"
)(function* (store) {
  const highest = raisedCounterMap(new Map(), yield* store.pendingMutations);
  yield* Effect.forEach(highest, ([clientId, upTo]) => store.markSent(clientId, upTo), {
    concurrency: 1,
    discard: true,
  });
});

/**
 * What a release will do, recorded by {@link ClientStore.beginRelease} before it writes.
 */
export interface PullRelease {
  /** The watermark the release covers: the entries at or below it leave the tail. */
  readonly lastMutationIds: Readonly<Record<string, number>>;
  /**
   * The pull's cookie, written when the release finishes. Absent for a release
   * that carries no rows.
   */
  readonly cookie?: string | undefined;
  /**
   * The windows the pull sent (by `Subset.hash`), written with its cookie. With a cookie and without
   * windows (a record an older engine wrote), the stored windows are cleared.
   */
  readonly windows?: ReadonlyArray<string> | undefined;
  /**
   * The pull's patch, re-applied when the release finishes. Empty for a release
   * that carries no rows.
   */
  readonly patch: ReadonlyArray<PatchOp>;
}

/**
 * `current` with each client raised to the highest id among `entries`, never lowered. The
 * pure form of the counter raise the record path makes one entry at a time, over the memory store's
 * `Map` counters.
 */
const raisedCounterMap = (
  current: ReadonlyMap<string, number>,
  entries: ReadonlyArray<Mutation>
): Map<string, number> => {
  return Array.reduce(entries, new Map(current), (next, entry) =>
    entry.mutationId > (next.get(entry.clientId) ?? 0)
      ? next.set(entry.clientId, entry.mutationId)
      : next
  );
};

/** A local row with its collection, as a quarantine holds it. */
type LocalRow = Quarantine.LocalRow;

const { localRowKey } = Quarantine;

/** `held` with `incoming` added, each replacing the row held under its collection and id. */
const withHeld = (
  held: ReadonlyArray<LocalRow>,
  incoming: ReadonlyArray<LocalRow>
): ReadonlyArray<LocalRow> => {
  const replaced = new Set(Array.map(incoming, localRowKey));
  return [...Array.filter(held, (entry) => !replaced.has(localRowKey(entry))), ...incoming];
};

/** The rows in place that putting `released` back would overwrite with something else. */
const displacedBy = (
  released: ReadonlyArray<LocalRow>,
  inPlace: (entry: LocalRow) => Option.Option<StoredRow>
): ReadonlyArray<LocalRow> =>
  Array.getSomes(
    Array.map(released, (entry) =>
      inPlace(entry).pipe(
        Option.filter((row) => !Equal.equals(row, entry.row)),
        Option.map((row) => ({ collection: entry.collection, row }))
      )
    )
  );

const putsOf = (held: ReadonlyArray<LocalRow>): ReadonlyArray<LocalOp> =>
  Array.map(held, ({ collection, row }) => ({ _tag: "Put", collection, ...row }));

/** In-memory implementation (tests, SSR, ephemeral clients). */
export const makeMemory: Effect.Effect<ClientStore> = Effect.gen(function* () {
  const rows = yield* Ref.make(new Map<string, Map<RowId, StoredRow>>());
  // Local rows (ADR-0038), apart from the synced ones: no `Clear` reaches them.
  const localRows = yield* Ref.make(new Map<string, Map<RowId, StoredRow>>());
  const journal = yield* Ref.make<ReadonlyArray<Mutation>>([]);
  const counters = yield* Ref.make(new Map<string, number>());
  const sentUpTo = yield* Ref.make(HashMap.empty<string, number>());
  const cookie = yield* Ref.make(Option.none<string>());
  // The windows the stored cookie's pull sent; always written and cleared with `cookie`.
  const pulledWindows = yield* Ref.make<ReadonlyArray<string>>([]);
  const writeCookie = (value: string, windows: ReadonlyArray<string> | undefined) =>
    Ref.set(cookie, Option.some(value)).pipe(Effect.andThen(Ref.set(pulledWindows, windows ?? [])));
  const reads = yield* Ref.make(Option.none<Reads>());
  const identity = yield* Ref.make(Option.none<Identity.Fingerprint>());
  const quarantine = yield* Ref.make(new Map<Identity.Fingerprint, ReadonlyArray<Mutation>>());
  // The local rows set aside with each quarantine.
  const heldRows = yield* Ref.make(new Map<Identity.Fingerprint, ReadonlyArray<LocalRow>>());
  // The acknowledged-but-unpulled tail, oldest first.
  const tail = yield* Ref.make<ReadonlyArray<Mutation>>([]);
  // The release in progress, if any. A memory store does not outlive the process, so the
  // record only serves a roll-forward in this process.
  const outstanding = yield* Ref.make(Option.none<PullRelease>());
  // The journal, the quarantine and the counters are separate Refs, and several
  // operations read one and then write it back. Every operation that WRITES
  // any of the three therefore holds this permit for its whole body:
  // `appendMutation`, `appendNext`, `acknowledge`, `compactPending`,
  // `nextMutationId`, `raiseMutationCounters`, `quarantinePending`, `releaseQuarantine`,
  // `discardQuarantine`, and the tail writers `parkUnpulled`,
  // `releaseUnpulled`, `clearUnpulled` and the atomic batch members. A read-then-write
  // holder is only safe if every other writer is also excluded; a writer that skipped the permit
  // could land between the read and the set and be overwritten (the lost-append and
  // lost-release races). Pure reads stay unlocked: each is one `Ref.get`.
  // Chosen over folding all three into one Ref because the existing
  // operations stay readable and `compactPending`'s two-step commit keeps its
  // shape. No permit holder calls another, so the (non-reentrant) permit
  // cannot deadlock; keep it that way.
  const lock = yield* Semaphore.make(1);
  const locked = <A, E>(effect: Effect.Effect<A, E>) => Semaphore.withPermit(lock, effect);

  /** Raise a client's counter to at least `id`, never lowering it. */
  const raiseCounter = (clientId: string, id: number) =>
    Ref.update(counters, (lookup) =>
      (lookup.get(clientId) ?? 0) >= id ? lookup : new Map(lookup).set(clientId, id)
    );
  /** Raise each client's counter to the highest id among `entries`. */
  const raiseCountersTo = (entries: ReadonlyArray<Mutation>) => {
    const highest = raisedCounterMap(new Map(), entries);
    return Effect.forEach(highest, ([clientId, id]) => raiseCounter(clientId, id), {
      concurrency: 1,
      discard: true,
    });
  };

  const collectionMap = (map: Map<string, Map<RowId, StoredRow>>, collection: string) =>
    map.get(collection) ?? new Map<RowId, StoredRow>();

  // The rows after `ops`: the body of `applyRowOps`, shared with the roll-forward below. Each
  // touched collection is copied once, however many ops name it.
  const applyOpsTo = (map: Map<string, Map<RowId, StoredRow>>, ops: ReadonlyArray<PatchOp>) => {
    let next = new Map(map);
    let copies = new Map<string, Map<RowId, StoredRow>>();
    for (const op of ops) {
      if (isClear(op)) {
        next = new Map();
        copies = new Map();
        continue;
      }
      const written = copies.get(op.collection) ?? new Map(collectionMap(next, op.collection));
      copies.set(op.collection, written);
      next.set(op.collection, written);
      if (Predicate.isTagged(op, "Put")) {
        written.set(op.id, { id: op.id, version: op.version, value: op.value });
      } else written.delete(op.id);
    }
    return next;
  };

  const holdRows = (fingerprint: Identity.Fingerprint, rowsToHold: ReadonlyArray<LocalRow>) =>
    Ref.update(heldRows, (held) =>
      new Map(held).set(fingerprint, withHeld(held.get(fingerprint) ?? [], rowsToHold))
    );
  const dropQuarantine = (fingerprint: Identity.Fingerprint) => {
    const without = <A>(held: ReadonlyMap<Identity.Fingerprint, A>) => {
      const next = new Map(held);
      next.delete(fingerprint);
      return next;
    };
    return Ref.update(quarantine, without).pipe(Effect.andThen(Ref.update(heldRows, without)));
  };

  // Finish the release in progress, if any: the same steps the key-value store's open runs.
  // Then settle the tail the way the key-value store's open does: a journal copy of a
  // parked entry is dropped, so the entry is neither replayed twice nor pushed again. Runs under
  // the lock, and is a no-op on the journal when the tail holds no parked copy.
  const finishInner = Effect.fnUntraced(function* () {
    const outstandingRelease = yield* Ref.get(outstanding);
    if (Option.isSome(outstandingRelease)) {
      const pending = outstandingRelease.value;
      yield* Ref.update(rows, (map) => applyOpsTo(map, pending.patch));
      if (pending.patch.some(isClear)) yield* Ref.set(pulledWindows, []);
      if (pending.cookie !== undefined) yield* writeCookie(pending.cookie, pending.windows);
      const covered = (match: Mutation) => coveredBy(pending.lastMutationIds, match);
      yield* raiseCountersTo((yield* Ref.get(journal)).filter(covered));
      yield* Ref.update(journal, (entries) => entries.filter((entry) => !covered(entry)));
      yield* Ref.update(tail, (held) => held.filter((match) => !covered(match)));
      yield* Ref.set(outstanding, Option.none());
    }
    const parked = new Set((yield* Ref.get(tail)).map(entryKey));
    if (parked.size === 0) return;
    const dropped = (yield* Ref.get(journal)).filter((match) => parked.has(entryKey(match)));
    if (Array.isReadonlyArrayEmpty(dropped)) return;
    yield* raiseCountersTo(dropped);
    yield* Ref.update(journal, (entries) =>
      entries.filter((entry) => !parked.has(entryKey(entry)))
    );
  });

  // ─── Atomic batch members ─────────────────────────────────────────
  // The batch form of each record-path step, so the engine takes the batch path on this store as it
  // does on the key-value store. Each member is one step under `lock`: it finishes an outstanding
  // record first, as a row write does, computes every new value from the current state, then
  // writes them together. Nothing is recorded, so the memory store cannot be left mid-release. The
  // writes run uninterruptible, so an interrupt cannot land between them.
  const finishOutstanding = Effect.fnUntraced(function* () {
    if (Option.isSome(yield* Ref.get(outstanding))) yield* finishInner();
  });

  const commitPull = (release: PullRelease) =>
    locked(
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* finishOutstanding();
          const currentJournal = yield* Ref.get(journal);
          const nextRows = applyOpsTo(yield* Ref.get(rows), release.patch);
          const nextCounters = raisedCounterMap(
            yield* Ref.get(counters),
            currentJournal.filter((match) => coveredBy(release.lastMutationIds, match))
          );
          const nextJournal = currentJournal.filter(
            (match) => !coveredBy(release.lastMutationIds, match)
          );
          const nextTail = (yield* Ref.get(tail)).filter(
            (match) => !coveredBy(release.lastMutationIds, match)
          );
          yield* Ref.set(rows, nextRows);
          if (release.patch.some(isClear)) yield* Ref.set(pulledWindows, []);
          if (release.cookie !== undefined) yield* writeCookie(release.cookie, release.windows);
          yield* Ref.set(counters, nextCounters);
          yield* Ref.set(journal, nextJournal);
          yield* Ref.set(tail, nextTail);
        })
      )
    );

  const commitAcknowledgement = (
    parked: ReadonlyArray<Mutation>,
    lastMutationIds: Readonly<Record<string, number>>
  ) =>
    locked(
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* finishOutstanding();
          const currentJournal = yield* Ref.get(journal);
          const nextTail = appendMissing(yield* Ref.get(tail), parked);
          // The parked entries and the trimmed ones both keep the counters at their high-water mark.
          const nextCounters = raisedCounterMap(
            raisedCounterMap(yield* Ref.get(counters), parked),
            currentJournal.filter((match) => coveredBy(lastMutationIds, match))
          );
          const nextJournal = currentJournal.filter((match) => !coveredBy(lastMutationIds, match));
          yield* Ref.set(tail, nextTail);
          yield* Ref.set(counters, nextCounters);
          yield* Ref.set(journal, nextJournal);
        })
      )
    );

  return ClientStore.of({
    commitPull,
    commitAcknowledgement,
    getLocalRow: (collection, id) =>
      Ref.get(localRows).pipe(
        Effect.map((lookup) => Option.fromUndefinedOr(lookup.get(collection)?.get(id)))
      ),
    listLocalRows: (collection) =>
      Ref.get(localRows).pipe(
        Effect.map((lookup) => globalThis.Array.from(collectionMap(lookup, collection).values()))
      ),
    listLocalCollections: Ref.get(localRows).pipe(
      Effect.map((lookup) => globalThis.Array.from(lookup.keys()))
    ),
    applyLocalOps: (ops) => locked(Ref.update(localRows, (map) => applyOpsTo(map, ops))),
    clearLocalRows: locked(Ref.set(localRows, new Map())),
    getRow: (collection, id) =>
      Ref.get(rows).pipe(Effect.map((lookup) => lookup.get(collection)?.get(id))),
    listRows: (collection) =>
      Ref.get(rows).pipe(
        Effect.map((lookup) => globalThis.Array.from(collectionMap(lookup, collection).values()))
      ),
    listCollections: Ref.get(rows).pipe(
      Effect.map((lookup) => globalThis.Array.from(lookup.keys()))
    ),
    // A row write finishes an outstanding release first, in the same permit hold, so the release's
    // patch cannot land over it on a later finish. The release's own patch goes through
    // `applyRowOps`, which does not finish.
    putRow: (collection, row) =>
      locked(
        finishInner().pipe(
          Effect.andThen(
            Ref.update(rows, (lookup) => {
              const next = new Map(lookup);
              const current = new Map(collectionMap(lookup, collection));
              current.set(row.id, row);
              next.set(collection, current);
              return next;
            })
          )
        )
      ),
    delRow: (collection, id) =>
      locked(
        finishInner().pipe(
          Effect.andThen(
            Ref.update(rows, (lookup) => {
              const next = new Map(lookup);
              const current = new Map(collectionMap(lookup, collection));
              current.delete(id);
              next.set(collection, current);
              return next;
            })
          )
        )
      ),
    // An outstanding release is finished first, so its patch cannot land over the cleared rows.
    // The windows go with the rows: they name rows the store no longer holds.
    clearRows: locked(
      finishInner().pipe(
        Effect.andThen(Ref.set(rows, new Map())),
        Effect.andThen(Ref.set(pulledWindows, []))
      )
    ),
    applyRowOps: (ops) =>
      locked(
        Ref.update(rows, (map) => applyOpsTo(map, ops)).pipe(
          Effect.andThen(ops.some(isClear) ? Ref.set(pulledWindows, []) : Effect.void)
        )
      ),

    // Refused for an id the tail holds (see `ClientStore.appendMutation`), as the key-value store refuses it.
    appendMutation: (mutation) =>
      locked(
        Effect.gen(function* () {
          if ((yield* Ref.get(tail)).some((held) => entryKey(held) === entryKey(mutation))) {
            return yield* alreadyParked(mutation);
          }
          return yield* Ref.update(journal, (entries) => entries.concat(mutation));
        })
      ),
    // Uninterruptible and under the store lock: the counter and the journal
    // change together, and no other operation interleaves. The id is
    // the larger of the counter and the highest id the journal already holds
    // for the client, the same healing the KeyValueStore store applies, so the
    // two implementations agree when an entry arrived by `appendMutation`.
    appendNext: (draft) =>
      locked(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const entries = yield* Ref.get(journal);
            const last = highestFor(
              entries,
              draft.clientId,
              (yield* Ref.get(counters)).get(draft.clientId) ?? 0
            );
            const mutation: Mutation = { ...draft, mutationId: Ids.mutationId(last + 1) };
            yield* Ref.set(journal, entries.concat(mutation));
            yield* raiseCounter(draft.clientId, mutation.mutationId);

            return mutation;
          })
        )
      ),
    pendingMutations: Ref.get(journal),
    pendingCount: Ref.get(journal).pipe(Effect.map((entries) => entries.length)),
    // Raises the counter to the highest id it removes first, so an id that has
    // been acknowledged is never issued again once its entry is gone.
    acknowledge: (clientId, upTo) =>
      locked(
        Effect.gen(function* () {
          const entries = yield* Ref.get(journal);
          const removed = entries.filter(
            (entry) => entry.clientId === clientId && entry.mutationId <= upTo
          );
          yield* raiseCountersTo(removed);
          yield* Ref.set(
            journal,
            entries.filter((entry) => entry.clientId !== clientId || entry.mutationId > upTo)
          );
        })
      ),
    // Uninterruptible: the journal and the counter must change together. An
    // interrupt between the two writes would leave a renumbered journal with a
    // counter that still hands out the old numbering, i.e. a gap.
    compactPending: (clientId, mutationIds) =>
      locked(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const watermark = Option.getOrElse(
              HashMap.get(yield* Ref.get(sentUpTo), clientId),
              () => 0
            );
            // Journal and plan move together in one `Ref.modify`, so a concurrent
            // append cannot slip between the read and the write.
            const plan = yield* Ref.modify(journal, (entries) => {
              const planned = planCompaction(entries, clientId, mutationIds, watermark);
              return [
                planned,
                Option.match(planned, {
                  onNone: () => entries,
                  onSome: (compactionPlan) => compactionPlan.journal,
                }),
              ] as const;
            });
            if (Option.isNone(plan)) return NO_COMPACTION;
            // A yield point between the two writes: harmless here, and what lets
            // a test (and a real preemption) interrupt exactly in the window the
            // uninterruptible wrapper exists to close.
            yield* Effect.yieldNow;
            yield* Ref.update(counters, (lookup) =>
              new Map(lookup).set(clientId, plan.value.counter)
            );

            return plan.value.result;
          })
        )
      ),
    markSent: (clientId, upTo) =>
      Ref.update(sentUpTo, (hashMap) =>
        Option.getOrElse(HashMap.get(hashMap, clientId), () => 0) >= upTo
          ? hashMap
          : HashMap.set(hashMap, clientId, upTo)
      ),
    // Heals from the journal like `appendNext`, so it can never return an id a
    // live entry already holds (for example after a counter that lagged).
    nextMutationId: (clientId) =>
      locked(
        Effect.gen(function* () {
          const entries = yield* Ref.get(journal);
          const last = highestFor(entries, clientId, (yield* Ref.get(counters)).get(clientId) ?? 0);
          const next = Ids.mutationId(last + 1);
          yield* raiseCounter(clientId, next);

          return next;
        })
      ),
    mutationCounters: Ref.get(counters).pipe(Effect.map(Record.fromEntries)),
    raiseMutationCounters: (raise) =>
      locked(
        Effect.forEach(Record.toEntries(raise), ([clientId, id]) => raiseCounter(clientId, id), {
          concurrency: 1,
          discard: true,
        })
      ),

    unpulled: Ref.get(tail),
    parkUnpulled: (mutations) =>
      locked(
        Ref.update(tail, (held) => appendMissing(held, mutations)).pipe(
          Effect.andThen(raiseCountersTo(mutations))
        )
      ),
    // The record-path methods (`beginRelease`, `releaseUnpulled`) stay on this store for the
    // interface and the record-path contract tests, which run over both stores. The engine never
    // reaches them here now that the batch members are present: the key-value store over a
    // plain KeyValueStore, with no AtomicKeyValue in context, is the store that still needs them.
    //
    // An outstanding release is finished first, as an open would finish it, so a second
    // release begins rather than being refused. The finish cannot fail here: nothing is stored.
    beginRelease: (release) =>
      locked(
        Ref.get(outstanding).pipe(
          Effect.flatMap((pending) => (Option.isNone(pending) ? Effect.void : finishInner())),
          Effect.andThen(Ref.set(outstanding, Option.some(release)))
        )
      ),
    releaseUnpulled: (lastMutationIds) =>
      locked(
        Ref.update(tail, (held) => held.filter((match) => !coveredBy(lastMutationIds, match))).pipe(
          Effect.andThen(Ref.set(outstanding, Option.none()))
        )
      ),
    finishRelease: locked(finishInner()),
    // Drops the release record with the tail, as the key-value store removes its record.
    clearUnpulled: locked(
      Ref.set(tail, []).pipe(Effect.andThen(Ref.set(outstanding, Option.none())))
    ),

    // One read under the lock: every writer of the snapshot's state below takes the same lock, so the four reads see one state.
    snapshot: locked(
      Effect.gen(function* () {
        const byCollection = yield* Ref.get(rows);

        const flat = Array.flatMap(
          Array.fromIterable(byCollection),
          ([collection, collectionRows]) =>
            Array.map(Array.fromIterable(collectionRows.values()), (row) => ({ collection, row }))
        );
        return {
          rows: flat,
          cookie: Option.getOrUndefined(yield* Ref.get(cookie)),
          journal: yield* Ref.get(journal),
          unpulled: yield* Ref.get(tail),
          counters: Record.fromEntries(yield* Ref.get(counters)),
        };
      })
    ),

    getCookie: Ref.get(cookie).pipe(Effect.map(Option.getOrUndefined)),
    // Locked so every writer of the snapshot's state takes the lock and the snapshot rule holds without case analysis.
    setCookie: (value, windows) => locked(writeCookie(value, windows)),
    getPulledWindows: Ref.get(pulledWindows),
    getReads: Ref.get(reads),
    setReads: (next) => Ref.set(reads, Option.some(next)),
    clearCookie: locked(
      Ref.set(cookie, Option.none()).pipe(
        Effect.andThen(Ref.set(pulledWindows, [])),
        Effect.andThen(Ref.set(reads, Option.none()))
      )
    ),

    getIdentity: Ref.get(identity).pipe(Effect.map(Option.getOrUndefined)),
    setIdentity: (fingerprint) => Ref.set(identity, Option.some(fingerprint)),

    quarantinePending: (fingerprint) =>
      locked(
        Effect.gen(function* () {
          const inPlace = yield* Ref.getAndSet(localRows, new Map<string, Map<RowId, StoredRow>>());
          const local = Array.flatMap(Array.fromIterable(inPlace), ([collection, inCollection]) =>
            Array.map(Array.fromIterable(inCollection.values()), (row) => ({ collection, row }))
          );
          if (Array.isReadonlyArrayNonEmpty(local)) yield* holdRows(fingerprint, local);
          const entries = yield* Ref.get(journal);
          if (Array.isReadonlyArrayEmpty(entries)) return 0;
          // The counters keep the high-water mark of what leaves the journal.
          yield* raiseCountersTo(entries);
          yield* Ref.set(journal, []);
          yield* Ref.update(quarantine, (held) =>
            new Map(held).set(fingerprint, [...(held.get(fingerprint) ?? []), ...entries])
          );

          return entries.length;
        })
      ),
    quarantinedMutations: (fingerprint) =>
      Ref.get(quarantine).pipe(Effect.map((held) => held.get(fingerprint) ?? [])),
    quarantines: Effect.gen(function* () {
      return Array.dedupe([
        ...(yield* Ref.get(quarantine)).keys(),
        ...(yield* Ref.get(heldRows)).keys(),
      ]);
    }),
    releaseQuarantine: (fingerprint) =>
      locked(
        Effect.gen(function* () {
          const local = (yield* Ref.get(heldRows)).get(fingerprint) ?? [];
          if (Array.isReadonlyArrayNonEmpty(local)) {
            const current = yield* Ref.get(localRows);
            const displaced = displacedBy(local, ({ collection, row }) =>
              Option.fromUndefinedOr(current.get(collection)?.get(row.id))
            );
            if (Array.isReadonlyArrayNonEmpty(displaced)) {
              yield* holdRows(Identity.anonymous, displaced);
            }
            yield* Ref.set(localRows, applyOpsTo(current, putsOf(local)));
          }
          const entries = (yield* Ref.get(quarantine)).get(fingerprint) ?? [];
          yield* Ref.update(journal, (pending) => [...pending, ...entries]);
          yield* dropQuarantine(fingerprint);

          return entries.length;
        })
      ),
    discardQuarantine: (fingerprint) => locked(dropQuarantine(fingerprint)),
  });
}).pipe(Effect.withSpan("legation/ClientStore.makeMemory"));

/** Layer providing the in-memory store. */
export const layerMemory: Layer.Layer<ClientStore> = Layer.effect(ClientStore)(makeMemory);

/**
 * A store that refuses every operation with `cause`.
 *
 * The fail-closed end of the identity boundary. If the open-time
 * identity transition cannot be completed — a corrupt journal blob, a KVS
 * that errors mid-reset — the replica's rows may still belong to the
 * superseded principal and its journal may still hold that principal's
 * unpushed intents. Serving either is the exact bug the boundary exists to
 * prevent, and neither clearing (data loss) nor continuing (a security bug)
 * is acceptable, so the store is sealed instead: reads and writes fail
 * loudly, nothing is pushed, and nothing is destroyed. The durable state is
 * untouched and the next open retries the whole transition.
 */
const sealed = (cause: StoreError): ClientStore => {
  // The reason is named in the message itself, so a backend's specific failure (a missing object
  // store, say) is not lost behind the generic wording.
  const detail = causeDetail(cause);
  const refuse = <A>(): Effect.Effect<A, StoreError> =>
    Effect.fail(
      new StoreError({
        message:
          "ClientStore is sealed: the identity boundary could not be established on open" +
          (detail === "" ? "" : ` (${detail})`) +
          ", so this replica cannot safely be read or written. The durable state is intact; " +
          "retry by reopening the store.",
        cause,
      })
    );
  return ClientStore.of({
    getRow: () => refuse(),
    listRows: () => refuse(),
    listCollections: refuse(),
    putRow: () => refuse(),
    delRow: () => refuse(),
    clearRows: refuse(),
    applyRowOps: () => refuse(),
    getLocalRow: () => refuse(),
    listLocalRows: () => refuse(),
    listLocalCollections: refuse(),
    applyLocalOps: () => refuse(),
    clearLocalRows: refuse(),
    appendMutation: () => refuse(),
    appendNext: () => refuse(),
    pendingMutations: refuse(),
    pendingCount: refuse(),
    acknowledge: () => refuse(),
    compactPending: () => refuse(),
    markSent: () => refuse(),
    nextMutationId: () => refuse(),
    mutationCounters: refuse(),
    raiseMutationCounters: () => refuse(),
    unpulled: refuse(),
    parkUnpulled: () => refuse(),
    beginRelease: () => refuse(),
    releaseUnpulled: () => refuse(),
    finishRelease: refuse(),
    clearUnpulled: refuse(),
    getCookie: refuse(),
    setCookie: () => refuse(),
    getPulledWindows: refuse(),
    getReads: refuse(),
    setReads: () => refuse(),
    clearCookie: refuse(),
    getIdentity: refuse(),
    setIdentity: () => refuse(),
    quarantinePending: () => refuse(),
    quarantinedMutations: () => refuse(),
    quarantines: refuse(),
    releaseQuarantine: () => refuse(),
    discardQuarantine: () => refuse(),
  });
};

/**
 * The messages down a cause chain, outermost first, joined with `: `: the reason a store failure
 * carries, for a sealed store's message. The walk stops at a non-object or after a few links.
 */
const causeDetail = (error: unknown): string =>
  Array.unfold({ current: error, depth: 0 }, ({ current, depth }) => {
    if (depth >= 8 || !Predicate.isObjectOrArray(current)) return Option.none();
    const message = Predicate.hasProperty(current, "message") ? current.message : undefined;
    const cause = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
    return Option.some([
      Predicate.isString(message) ? message : "",
      { current: cause, depth: depth + 1 },
    ] as const);
  })
    .filter((message) => message !== "")
    .join(": ");

/**
 * The refusal an append gets for an entry the unpulled tail already holds. A journal copy of a
 * parked entry would be double-counted by reads, and pushed again.
 */
const alreadyParked = (mutation: Mutation): StoreError =>
  new StoreError({
    message: `Mutation ${mutation.clientId}#${mutation.mutationId} is already in the unpulled tail, so it cannot also be journaled`,
  });

/**
 * The error every member fails with once a release could not be finished in this process.
 * Reopening the store finishes the release from its durable record.
 */
const sealedByRelease = (cause: StoreError): StoreError =>
  new StoreError({
    message:
      "ClientStore is sealed: a pull release could not be finished in this process, " +
      "so the replica cannot safely be read or written. The durable record is intact; " +
      "reopen the store to finish the release.",
    cause,
  });

// ─── KeyValueStore-backed implementation ─────────────────────────────────────

/** Options for a {@link ClientStore} over an Effect `KeyValueStore`. */
export interface KeyValueOptions {
  /** Key namespace inside the KeyValueStore. Defaults to `"legation/"`. */
  readonly prefix?: string;
  /**
   * Maximum number of pending mutations the journal will hold. When an
   * `appendMutation` would exceed it, the append fails with a `StoreError`
   * rather than silently dropping the intent — the failure surfaces
   * through `mutate` so the app can block writes or warn. KVS-only: the memory
   * store is ephemeral and imposes no bound. Unset means unbounded.
   */
  readonly journalHighWater?: number;
  /**
   * Local store-version buster. On open, if the persisted store-version
   * key differs from this value, the confirmed rows and the pull cookie are
   * cleared — so the next pull is a full reset ({@link Cvr} sends `Clear` + full
   * puts for the now-absent cookie) — and the new version is persisted. The
   * **pending journal is preserved**: a store-version bump is a local cache
   * buster, not a reason to drop the user's unsynced intents, so they still
   * push once the fresh rows land. Unset means no buster (today's behaviour).
   */
  readonly storeVersion?: string;
  /**
   * The identity this replica belongs to (CONTEXT.md, "Identity boundary").
   * Supplying it turns the boundary on: the store compares this fingerprint
   * with its stamp on open and applies {@link Identity.transitionOf} —
   *
   * - **Unchanged**: the same principal, so nothing happens.
   * - **Upgrade** ({@link Identity.anonymous} → signed in): the warm replica
   *   and the journal survive; only the stamp changes. Public rows are a
   *   subset of what the new identity may read, and the pending writes are
   *   the same person's, made on this device moments earlier.
   * - **Reset**: every other change, sign-out included. Unpushed journal
   *   entries are quarantined under the **superseded** fingerprint (never
   *   discarded, never inherited), then confirmed rows and the pull cookie
   *   are dropped, so the next pull rehydrates from scratch under the new
   *   identity. A replica that has never been stamped counts as
   *   {@link Identity.unstamped} and therefore always resets — one full
   *   re-pull the first time an app turns the boundary on, which is the safe
   *   direction.
   *
   * Either way, a quarantine already held under the adopted fingerprint is
   * released back into the journal: re-signing in makes that identity's own
   * unpushed writes pushable again. Nothing here ever *discards* a
   * quarantine — that is {@link ClientStore.discardQuarantine} alone.
   *
   * Unset leaves the store unstamped and unchecked (today's behaviour). The
   * alternative to resetting is namespacing: derive {@link KeyValueOptions.prefix}
   * (or the IndexedDB database) from the fingerprint so each principal has
   * its own replica — see `IndexedDbClientStore.layerNamespaced`.
   */
  readonly identity?: Identity.Fingerprint;
  /** {@link Identity.TransitionOptions.keepAnonymous}, for the transition an open applies. */
  readonly keepAnonymous?: boolean;
}

/**
 * The current durable layout version. Stamped at `__layout` on first open; a
 * store found at an earlier (or absent) version is migrated forward once.
 */
const CURRENT_LAYOUT = "3";
const LAYOUT_KEY = "__layout";
/** Where the app-supplied {@link KeyValueOptions.storeVersion} is persisted. */
const STORE_VERSION_KEY = "__storeVersion";
/** The in-progress compaction's write-ahead intent; present only mid-compaction. */
const COMPACTION_KEY = "compactionIntent";
/** Per-client highest mutation id a push attempt may have sent. */
const SENT_KEY = "sentUpTo";
/** The index of the acknowledged-but-unpulled tail, oldest first. */
const UNPULLED_INDEX_KEY = "unpulledIndex";
/**
 * The pull release in progress, present only mid-release: its
 * watermark, cookie and patch, so an open can finish it.
 */
const RELEASE_KEY = "releaseIntent";
/** The windows the stored cookie's pull sent, beside that cookie (`ClientStore.getPulledWindows`). */
const PULLED_WINDOWS_KEY = "pulledWindows";
/** What the replica was last pulled for (`ClientStore.getReads`). */
const READS_KEY = "reads";

/** How many rows a clear removes in one batch, few enough not to hold the page up. */
const REMOVED_AT_ONCE = 1000;

/** Per-row / per-mutation key builders (layout 2 and 3; the row id index is `RowIndex`'s). */
const rowKey = (collection: string, id: string) => `row/${collection}/${id}`;
const journalBodyKey = (clientId: string, mutationId: number) =>
  `journal/${clientId}/${mutationId}`;
const unpulledBodyKey = (clientId: string, mutationId: number) =>
  `unpulled/${clientId}/${mutationId}`;
/** Legacy (layout 1) whole-collection / whole-journal blob keys. */
const legacyRowsKey = (collection: string) => `rows/${collection}`;
const LEGACY_JOURNAL_KEY = "journal";

type JournalIndexEntry = JournalIndex.Entry;

/** JSON codecs for the persisted values (envelope-validated on read). */
const RowFromJson = Schema.fromJsonString(StoredRow);
const CollectionsFromJson = Schema.fromJsonString(Schema.Array(Schema.String));
const MutationFromJson = Schema.fromJsonString(Mutation);
/** The unpulled tail's index. */
const UnpulledIndexFromJson = Schema.fromJsonString(Schema.Array(JournalIndex.Entry));
const CountersFromJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite));
const ReleaseIntentFromJson = Schema.fromJsonString(
  Schema.Struct({
    lastMutationIds: LastMutationIds,
    cookie: Schema.optional(Schema.String),
    windows: Schema.optional(Schema.Array(Schema.String)),
    patch: Schema.Array(PatchOp),
  })
);
/**
 * The windows a pull sent, with the cookie it returned: read back only while that cookie is the one
 * stored, so a cookie written without them (by an engine that predates them) disowns them.
 */
const PulledWindowsFromJson = Schema.fromJsonString(
  Schema.Struct({ cookie: Schema.String, windows: Schema.Array(Schema.String) })
);
const ReadsFromJson = Schema.fromJsonString(Reads);
/**
 * The write-ahead record of an in-progress compaction: everything
 * needed to finish it from scratch, so replaying it is idempotent.
 */
const CompactionIntentFromJson = Schema.fromJsonString(
  Schema.Struct({
    clientId: Schema.String,
    /** Body keys to clear first: every dropped id and every old id of a moved entry. */
    staleIds: Schema.Array(Schema.Finite),
    /** The renumbered bodies, at their new ids. */
    moved: Schema.Array(Mutation),
    /** The complete journal index once the compaction has applied. */
    index: Schema.Array(JournalIndex.Entry),
    /** The value `clientId`'s counter takes once it has applied. */
    counter: Schema.Finite,
  })
);
/** A quarantine body, and the index of fingerprints holding one. */
/** Legacy whole-blob codecs, read only on the migration / fallback path. */
const RowMapFromJson = Schema.fromJsonString(Schema.Record(Schema.String, StoredRow));
const JournalFromJson = Quarantine.MutationsFromJson;

/** The highest mutation id per client among `ids` (empty when none is positive). */
const highestIds = (ids: ReadonlyArray<JournalIndexEntry>) => {
  const highest: Record<string, number> = {};
  return Array.reduce(ids, highest, (acc, { clientId, mutationId }) => {
    if (mutationId > (acc[clientId] ?? 0)) acc[clientId] = mutationId;
    return acc;
  });
};

/**
 * `counters` with each client raised to at least its id in `highest`, or `undefined` when no counter
 * rises. The one rule both the record path and the atomic batch apply.
 */
const raisedCounters = (
  counters: Readonly<Record<string, number>>,
  highest: Readonly<Record<string, number>>
): Option.Option<Record<string, number>> => {
  const rising = Array.filter(
    Record.toEntries(highest),
    ([clientId, id]) => (counters[clientId] ?? 0) < id
  );
  return Array.isReadonlyArrayEmpty(rising)
    ? Option.none()
    : Option.some({ ...counters, ...Record.fromEntries(rising) });
};

/** A batch of row ops grouped by collection: `null` marks a deletion. */
type RowChanges = Map<RowId, StoredRow | null>;
interface RowOpPlan {
  readonly clear: boolean;
  readonly groups: Map<string, RowChanges>;
}

/**
 * Fold a patch into a per-collection plan, so the durable path can rewrite each
 * touched collection once (a K-op patch → K row-value writes + ~1 index write
 * per collection, never the whole collection K times). A `Clear` wipes the plan
 * so far and marks the store for a reset before the surviving ops apply.
 */
const planRowOps = (ops: ReadonlyArray<PatchOp>): RowOpPlan => {
  const groups = new Map<string, RowChanges>();
  let clear = false;
  for (const op of ops) {
    if (isClear(op)) {
      clear = true;
      groups.clear();
      continue;
    }
    const changes = groups.get(op.collection) ?? new Map();
    groups.set(op.collection, changes);
    changes.set(
      op.id,
      Predicate.isTagged(op, "Put") ? { id: op.id, version: op.version, value: op.value } : null
    );
  }
  return { clear, groups };
};

type KeyReader = RowIndex.KeyReader;

/** A {@link KeyReader} over one read of the entries, decoding each value as the store reads it. */
const readerOver =
  (entries: ReadonlyMap<string, string>): KeyReader =>
  <A>(key: string, codec: Schema.Codec<A, string>) => {
    const raw = entries.get(key);
    return raw === undefined
      ? Effect.undefined
      : Schema.decodeEffect(codec)(raw).pipe(
          Effect.mapError(
            (cause) => new StoreError({ message: `Corrupt persisted state at "${key}"`, cause })
          )
        );
  };

/** The entries under `namespace`, keyed without it, as the store's own keys read. */
const unprefixed = (
  entries: ReadonlyArray<KeyValueEntry>,
  namespace: string
): ReadonlyMap<string, string> =>
  new Map(
    entries
      .filter((entry) => entry.key.startsWith(namespace))
      .map((entry) => [entry.key.slice(namespace.length), entry.value] as const)
  );

// The reads of a replica's state, through `read`: the store's own keys, or one read of every entry.
const collectionsWith = (read: KeyReader) =>
  read("collections", CollectionsFromJson).pipe(Effect.map((list) => list ?? []));

/**
 * A reader of the bodies under one key prefix (`row/{collection}/`, `journal/`, `unpulled/`): one read
 * of every entry under it where the store can, or the per-key reader where it cannot. The index stays
 * the authority on which bodies exist, so an entry under the prefix that the index omits is never read.
 */
type BodiesReader = (prefix: string) => Effect.Effect<KeyReader, StoreError>;

const perKey =
  (read: KeyReader): BodiesReader =>
  () =>
    Effect.succeed(read);

const listRowsWith = Effect.fnUntraced(function* (
  read: KeyReader,
  collection: string,
  bodies: BodiesReader = perKey(read)
): Effect.fn.Return<ReadonlyArray<StoredRow>, StoreError> {
  const ids = yield* RowIndex.readIds(read, collection, bodies);
  if (ids === undefined) {
    const legacy = yield* read(legacyRowsKey(collection), RowMapFromJson);
    return legacy === undefined ? [] : Record.values(legacy);
  }
  if (Array.isReadonlyArrayEmpty(ids)) return [];
  const readRow = yield* bodies(rowKey(collection, ""));
  const rows = yield* Effect.forEach(ids, (id) => readRow(rowKey(collection, id), RowFromJson), {
    concurrency: 1,
  });

  return Array.filter(rows, Predicate.isNotUndefined);
});

/** The bodies an index lists, read through one {@link BodiesReader} call; a missing body is skipped. */
const indexedBodies = Effect.fnUntraced(function* (
  index: ReadonlyArray<JournalIndexEntry>,
  prefix: string,
  bodyKey: (clientId: string, mutationId: number) => string,
  bodies: BodiesReader
): Effect.fn.Return<ReadonlyArray<Mutation>, StoreError> {
  if (Array.isReadonlyArrayEmpty(index)) return [];
  const readBody = yield* bodies(prefix);
  const read = yield* Effect.forEach(
    index,
    (entry) => readBody(bodyKey(entry.clientId, entry.mutationId), MutationFromJson),
    { concurrency: 1 }
  );

  return Array.filter(read, Predicate.isNotUndefined);
});

const pendingMutationsWith = Effect.fnUntraced(function* (
  read: KeyReader,
  bodies: BodiesReader = perKey(read)
): Effect.fn.Return<ReadonlyArray<Mutation>, StoreError> {
  const head = yield* JournalIndex.readHead(read);
  if (Option.isNone(head)) {
    const legacy = yield* read(LEGACY_JOURNAL_KEY, JournalFromJson);
    return legacy ?? [];
  }
  const index = JournalIndex.entriesOf(yield* JournalIndex.load(read, head.value, bodies));
  return yield* indexedBodies(index, "journal/", journalBodyKey, bodies);
});

const unpulledWith = Effect.fnUntraced(function* (
  read: KeyReader,
  bodies: BodiesReader = perKey(read)
): Effect.fn.Return<ReadonlyArray<Mutation>, StoreError> {
  const index = (yield* read(UNPULLED_INDEX_KEY, UnpulledIndexFromJson)) ?? [];
  return yield* indexedBodies(index, "unpulled/", unpulledBodyKey, bodies);
});

// The whole replica, read through `read`: the same reads the members make, in one order.
const replicaStateWith = Effect.fnUntraced(function* (
  read: KeyReader
): Effect.fn.Return<ReplicaState, StoreError> {
  const perCollection = yield* Effect.forEach(
    yield* collectionsWith(read),
    (collection) =>
      Effect.map(
        listRowsWith(read, collection),
        Array.map((row) => ({ collection, row }))
      ),
    { concurrency: 1 }
  );

  const rows = Array.flatten(perCollection);
  return {
    rows,
    cookie: yield* read("cookie", Schema.String),
    journal: yield* pendingMutationsWith(read),
    unpulled: yield* unpulledWith(read),
    counters: (yield* read("counters", CountersFromJson)) ?? {},
  };
});

/**
 * Local rows (ADR-0038) are laid out as the synced ones are, under their own
 * prefixes: `local/{collection}/{id}`, the id index in
 * `localBucket/{collection}/{n}` and `localDir/{collection}`, the collection
 * list in `localCollections`. The synced row code runs over these keys
 * through {@link localKeys}, so neither layout can reach the other's keys.
 */
const localPrefixes: ReadonlyArray<readonly [string, string]> = [
  ["rowBucket/", "localBucket/"],
  ["rowDir/", "localDir/"],
  ["rowIndex/", "localIndex/"],
  ["rows/", "localRows/"],
  ["row/", "local/"],
];

/** The local key for a synced row key; any other key gets a `local:` prefix. */
const localKey = (key: string): string => {
  if (key === "collections") return "localCollections";
  const prefix = Array.findFirst(localPrefixes, ([synced]) => key.startsWith(synced));
  return Option.match(prefix, {
    onNone: () => `local:${key}`,
    onSome: ([synced, local]) => `${local}${key.slice(synced.length)}`,
  });
};

/** `io` over the local keys. */
const localKeys = (io: RowIndex.KeyIo): RowIndex.KeyIo => ({
  read: (key, codec) => io.read(localKey(key), codec),
  put: (key, value) => io.put(localKey(key), value),
  drop: (key) => io.drop(localKey(key)),
});

const storeError = (message: string) => (cause: unknown) => new StoreError({ message, cause });

// The row writes, through `io`: the store's own keys, one write at a time, or a staged batch.
const trackCollectionWith = Effect.fnUntraced(function* (io: RowIndex.KeyIo, collection: string) {
  const list = yield* collectionsWith(io.read);
  if (!list.includes(collection)) yield* io.put("collections", [...list, collection]);
});

// Every tracked collection's rows and row index, and the collection list.
type LocalRowMethods = Pick<
  ClientStore,
  "getLocalRow" | "listLocalRows" | "listLocalCollections" | "applyLocalOps" | "clearLocalRows"
>;

/** The key-value store's local-row members, over the `local/` key space. */
const localRowsOver = (
  local: RowIndex.KeyIo,
  guard: {
    readonly unsealed: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E | StoreError>;
    readonly locked: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E | StoreError>;
  }
): LocalRowMethods => ({
  getLocalRow: (collection, id) =>
    guard
      .unsealed(local.read(rowKey(collection, id), RowFromJson))
      .pipe(Effect.map(Option.fromUndefinedOr)),
  listLocalRows: (collection) => guard.unsealed(listRowsWith(local.read, collection)),
  listLocalCollections: guard.unsealed(collectionsWith(local.read)),
  applyLocalOps: (ops) => guard.locked(applyRowOpsWith(local, ops)),
  clearLocalRows: guard.locked(clearRowsWith(local)),
});

const dropEach =
  (io: RowIndex.KeyIo) =>
  (keys: ReadonlyArray<string>): Effect.Effect<void, StoreError> =>
    Effect.forEach(keys, io.drop, { concurrency: 1, discard: true });

const clearRowsWith = Effect.fnUntraced(function* (
  io: RowIndex.KeyIo,
  dropAll: (keys: ReadonlyArray<string>) => Effect.Effect<void, StoreError> = dropEach(io)
): Effect.fn.Return<void, StoreError> {
  yield* Effect.forEach(
    yield* collectionsWith(io.read),
    Effect.fnUntraced(function* (collection) {
      const ids = (yield* RowIndex.readIds(io.read, collection)) ?? [];
      yield* dropAll(Array.map(ids, (id) => rowKey(collection, id)));
      yield* RowIndex.drop(io, collection);
      yield* io.drop(legacyRowsKey(collection));
    }),
    { concurrency: 1, discard: true }
  );
  yield* io.put("collections", []);
  // The windows go with the rows: they name rows the store no longer holds.
  yield* io.drop(PULLED_WINDOWS_KEY);
});

// One collection's grouped changes. A row is listed before its value is written, and dropped from
// the index after its value is removed, so a crash in between leaves an id with no value, which
// reads skip, and never a value that a clear would not find. The index rewrites only the buckets
// whose membership changed.
const flushCollectionWith = Effect.fnUntraced(function* (
  io: RowIndex.KeyIo,
  collection: string,
  changes: Iterable<readonly [RowId, StoredRow | null]>
) {
  const list = Array.fromIterable(changes);
  const listed = Array.map(list, ([id, row]) => [id, row !== null] as const);
  yield* trackCollectionWith(io, collection);
  const added = Array.filter(listed, ([, present]) => present);
  if (Array.isReadonlyArrayNonEmpty(added)) yield* RowIndex.update(io, collection, added);
  yield* Effect.forEach(
    list,
    ([id, row]) =>
      row === null ? io.drop(rowKey(collection, id)) : io.put(rowKey(collection, id), row),
    { concurrency: 1, discard: true }
  );
  const removed = Array.filter(listed, ([, present]) => !present);
  if (Array.isReadonlyArrayNonEmpty(removed)) yield* RowIndex.update(io, collection, removed);
});

const applyRowOpsWith = Effect.fnUntraced(function* (
  io: RowIndex.KeyIo,
  ops: ReadonlyArray<PatchOp>
) {
  const plan = planRowOps(ops);
  if (plan.clear) yield* clearRowsWith(io);
  yield* Effect.forEach(
    plan.groups,
    ([collection, changes]) => flushCollectionWith(io, collection, changes),
    { concurrency: 1, discard: true }
  );
});

// Split a layout-1 whole-collection blob into per-row keys and a row index, or move a layout-2 id
// array into the layout-3 buckets.
const migrateCollectionWith = Effect.fnUntraced(function* (io: RowIndex.KeyIo, collection: string) {
  const map = yield* io.read(legacyRowsKey(collection), RowMapFromJson);
  if (map === undefined) {
    yield* RowIndex.adoptLayout2(io, collection);
    return;
  }
  const ids = Record.keys(map);
  yield* Effect.forEach(ids, (id) => io.put(rowKey(collection, id), map[id]), {
    concurrency: 1,
    discard: true,
  });
  yield* RowIndex.update(
    io,
    collection,
    Array.map(ids, (id) => [RowId.make(id), true] as const)
  );
  yield* io.drop(legacyRowsKey(collection));
});

// Split the layout-1 whole-journal array into per-mutation bodies and an index.
const migrateJournalWith = Effect.fnUntraced(function* (io: RowIndex.KeyIo) {
  const legacy = yield* io.read(LEGACY_JOURNAL_KEY, JournalFromJson);
  if (legacy === undefined) return;
  yield* Effect.forEach(
    legacy,
    (match) => io.put(journalBodyKey(match.clientId, match.mutationId), match),
    {
      concurrency: 1,
      discard: true,
    }
  );
  yield* io.put(
    "journalIndex",
    Array.map(legacy, (match) => ({ clientId: match.clientId, mutationId: match.mutationId }))
  );
  yield* io.drop(LEGACY_JOURNAL_KEY);
});

// Bring a store at any earlier layout to the current one. Each step writes its index after the
// values it lists and removes the old form last, so it is idempotent and a re-run finishes it.
const migrateWith = Effect.fnUntraced(function* (io: RowIndex.KeyIo) {
  yield* Effect.forEach(
    yield* collectionsWith(io.read),
    (collection) => migrateCollectionWith(io, collection),
    { concurrency: 1, discard: true }
  );
  yield* migrateJournalWith(io);
});

/**
 * The durable implementation (ADR-0007): ClientStore over
 * `effect/persistence` KeyValueStore, so any platform KVS —
 * browser IndexedDB/localStorage, Node file system, SQL — persists the
 * engine.
 *
 * Layout 3 stores state per row and per mutation, because the KVS has no
 * key enumeration: each confirmed row is a `row/{collection}/{id}` value; a
 * collection's ids are hashed into `rowBucket/{collection}/{n}` arrays of at
 * most about 1 024 ids, counted by a `rowDir/{collection}` directory; each
 * pending mutation is a `journal/{clientId}/{mutationId}` body with a compact
 * ordered `journalIndex`, which names `journalBucket/{n}` values once it is long
 * (`internal/JournalIndex.ts`). A single `putRow`/`appendMutation` rewrites one value
 * plus at most one small index bucket — never the whole collection or journal,
 * however large it grows — and `acknowledge` drops acked bodies
 * without rewriting the survivors. `collections`, `counters`, and `cookie`
 * carry over unchanged, and `pulledWindows` (the windows the cookie's pull sent, stamped with that
 * cookie) and `reads` (what the replica was last pulled for) are additions an older engine ignores. A store opened at an earlier layout is migrated forward
 * once, transparently.
 *
 * Read-modify-write operations are serialized through a semaphore, which
 * makes one store instance safe for concurrent fibers — not for concurrent
 * processes (the service-worker host is the per-origin singleton, ADR-0010).
 *
 * Two paths write a pull's release. With an {@link AtomicKeyValue}
 * in context, the release (`commitPull`, `commitAcknowledgement`) is one batch
 * and no release record is written. Without
 * it, the release goes through the record `beginRelease` writes first, which
 * an open finishes if a crash interrupted it. Both paths settle a leftover
 * record on open.
 *
 * Reads decode each persisted value through a `Schema` codec, so a corrupt or
 * format-drifted value on a rehydrating host fails as a `StoreError` instead
 * of a silent `as A` cast. Only the *envelopes* are validated — row values
 * and mutation args stay `Unknown` and round-trip untouched (ADR-0014).
 */
export const makeKeyValue: (
  options?: KeyValueOptions
) => Effect.Effect<ClientStore, never, KeyValueStore.KeyValueStore> = Effect.fn(
  "legation/ClientStore.makeKeyValue"
)(function* (options) {
  const namespace = options?.prefix ?? "legation/";
  const store = KeyValueStore.prefix(yield* KeyValueStore.KeyValueStore, namespace);
  const highWater = options?.journalHighWater;
  const atomic = Option.getOrUndefined(yield* Effect.serviceOption(AtomicKeyValue));
  const lock = yield* Semaphore.make(1);
  // Set when an outstanding release could not be finished in this process. Every member checks it:
  //the writers inside the permit, so a call queued behind the failing finish is refused
  // rather than run over the outstanding record; the readers before they read.
  const sealedBy = yield* Ref.make(Option.none<StoreError>());
  // Set whenever a release record or a parked journal copy may exist. While it is clear the
  // in-process finish has nothing to do, so a row write reads neither. Set before a write
  // that may land despite reporting failure; cleared only by a finish that completes.
  const finishPending = yield* Ref.make(false);
  const unsealed = Effect.fnUntraced(function* <A, E>(
    effect: Effect.Effect<A, E>
  ): Effect.fn.Return<A, E | StoreError> {
    const cause = yield* Ref.get(sealedBy);
    if (Option.isSome(cause)) return yield* sealedByRelease(cause.value);
    return yield* effect;
  });
  const locked = <A, E>(effect: Effect.Effect<A, E>) =>
    Semaphore.withPermit(lock, unsealed(effect));

  const readDecoded = <A>(
    key: string,
    codec: Schema.Codec<A, string>
  ): Effect.Effect<A | undefined, StoreError> =>
    store.get(key).pipe(
      Effect.mapError(storeError(`Failed to read "${key}"`)),
      Effect.flatMap((raw) =>
        raw === undefined
          ? Effect.undefined
          : Schema.decodeEffect(codec)(raw).pipe(
              Effect.mapError(storeError(`Corrupt persisted state at "${key}"`))
            )
      )
    );
  const writeJson = (key: string, value: unknown): Effect.Effect<void, StoreError> =>
    store
      .set(key, Json.stringify(value))
      .pipe(Effect.mapError(storeError(`Failed to write "${key}"`)));
  const remove = (key: string): Effect.Effect<void, StoreError> =>
    store.remove(key).pipe(Effect.mapError(storeError(`Failed to remove "${key}"`)));
  // With an AtomicKeyValue that reads a key prefix, a collection's rows (and the journal's and the
  // tail's bodies) come from one read instead of one read per key; the index is still read by key.
  const readPrefix = atomic?.readPrefix;
  const bodiesUnder: BodiesReader =
    readPrefix === undefined
      ? perKey(readDecoded)
      : (prefix) =>
          readPrefix(namespace + prefix).pipe(
            Effect.map((entries) => readerOver(unprefixed(entries, namespace)))
          );
  // The cookie, then the windows its pull sent, stamped with it. A crash between the two leaves
  // windows stamped with another cookie, which `getPulledWindows` disowns.
  const writeCookie = Effect.fnUntraced(function* (
    cookie: string,
    windows: ReadonlyArray<string> | undefined
  ) {
    yield* store
      .set("cookie", cookie)
      .pipe(Effect.mapError(storeError(`Failed to write "cookie"`)));
    if (windows === undefined || Array.isReadonlyArrayEmpty(windows)) {
      yield* remove(PULLED_WINDOWS_KEY);
    } else {
      yield* writeJson(PULLED_WINDOWS_KEY, { cookie, windows });
    }
  });
  // The cookie, and what it was pulled for: query args may say what the last user looked at.
  const forgetPull = remove("cookie").pipe(Effect.andThen(remove(READS_KEY)));
  const writeReads = Effect.fnUntraced(function* (reads: Reads) {
    const text = yield* Schema.encodeEffect(ReadsFromJson)(reads).pipe(
      Effect.mapError(storeError(`Failed to encode "${READS_KEY}"`))
    );
    const held = yield* store
      .get(READS_KEY)
      .pipe(Effect.mapError(storeError(`Failed to read "${READS_KEY}"`)));
    if (held === text) return;
    yield* store
      .set(READS_KEY, text)
      .pipe(Effect.mapError(storeError(`Failed to write "${READS_KEY}"`)));
  });
  const pulledWindowsOf = Effect.fnUntraced(function* () {
    const stamped = yield* readDecoded(PULLED_WINDOWS_KEY, PulledWindowsFromJson);
    if (stamped === undefined) return [];
    const cookie = yield* store
      .get("cookie")
      .pipe(Effect.mapError(storeError(`Failed to read "cookie"`)));

    return stamped.cookie === cookie ? stamped.windows : [];
  });

  // The store's own keys, one write at a time.
  const direct: RowIndex.KeyIo = { read: readDecoded, put: writeJson, drop: remove };
  const collections = collectionsWith(readDecoded);
  // Raise each client's persisted counter to the highest id among `ids`
  // (never lowering it). Run before journal entries are deleted, so the
  // counter is the high-water mark of everything that has ever left the
  // journal: `appendNext` heals the counter from the *live* index only, and
  // without this an acknowledged (or quarantined) id whose counter write was
  // lost would be issued again, and the backend would skip the new mutation
  // as an idempotent duplicate (`id <= lastMutationId`): a silent lost write.
  const raiseCounters = Effect.fnUntraced(function* (
    ids: ReadonlyArray<JournalIndexEntry>
  ): Effect.fn.Return<void, StoreError> {
    const highest = highestIds(ids);
    if (Record.isEmptyReadonlyRecord(highest)) return;
    const counters = (yield* readDecoded("counters", CountersFromJson)) ?? {};
    const raised = raisedCounters(counters, highest);
    if (Option.isSome(raised)) yield* writeJson("counters", raised.value);
  });
  /** The journal index's committed value, or `None` where the store has none (a legacy blob). */
  const journalHead = JournalIndex.readHead(readDecoded);
  const journalIo: JournalIndex.Io = { ...direct, reserve: raiseCounters };
  /** The whole journal index, or `undefined` where {@link journalHead} is `None`. */
  const storedJournalIndex = Effect.flatMap(journalHead, (head) =>
    Option.isNone(head) ? Effect.undefined : JournalIndex.load(readDecoded, head.value, bodiesUnder)
  );
  const journalIndex = Effect.map(storedJournalIndex, (loaded) => loaded ?? NO_JOURNAL);

  // ─── Compaction (unlocked inner forms) ───────────────────────────
  //
  // Dropping superseded entries and renumbering the survivors rewrites
  // several keys, and the KVS has no transactions. So the whole outcome is
  // first written as ONE record (`compactionIntent`) — the commit point —
  // and then applied by steps that are each idempotent: clear the stale
  // bodies, write the renumbered bodies, write the index, rewind the
  // counter, delete the intent. A crash anywhere before the intent lands
  // leaves the old, contiguous journal untouched; a crash after it is
  // rolled forward by `recoverCompaction` on the next open. Either way the
  // journal, the index and the counter agree and the ids stay gap-free.
  // (Writing new bodies in place without the intent could overwrite a live
  // entry's body before the index moved, which is the corruption this
  // avoids.)
  const applyCompaction = Effect.fnUntraced(function* (
    intent: typeof CompactionIntentFromJson.Type
  ) {
    yield* Effect.forEach(intent.staleIds, (id) => remove(journalBodyKey(intent.clientId, id)), {
      concurrency: 1,
      discard: true,
    });
    yield* Effect.forEach(
      intent.moved,
      (match) => writeJson(journalBodyKey(match.clientId, match.mutationId), match),
      { concurrency: 1, discard: true }
    );
    yield* JournalIndex.replace(journalIo, yield* journalIndex, intent.index);
    const counters = (yield* readDecoded("counters", CountersFromJson)) ?? {};
    yield* writeJson("counters", { ...counters, [intent.clientId]: intent.counter });
    yield* remove(COMPACTION_KEY);
  });
  // Set while an intent may still be on disk, so any journal operation
  // finishes it first (an earlier apply can fail without a crash, and an
  // append landing before the replay would be clobbered by it).
  let compactionPending = false;
  const recoverCompaction = Effect.fnUntraced(function* () {
    const intent = yield* readDecoded(COMPACTION_KEY, CompactionIntentFromJson);
    if (intent !== undefined) yield* applyCompaction(intent);
    compactionPending = false;
  });
  const settleCompaction: Effect.Effect<void, StoreError> = Effect.suspend(() =>
    compactionPending ? recoverCompaction() : Effect.void
  );
  const sentMarks = readDecoded(SENT_KEY, CountersFromJson).pipe(
    Effect.map((marks) => marks ?? {})
  );

  // Read a collection's rows through the per-row index; a corrupt row value
  // fails as a StoreError (envelope-validated). When no index exists, fall
  // back to a legacy blob at `rows/{collection}` — the read side of the
  // transparent migration, so a store not yet split still reads correctly.
  const listRowsOf = (collection: string) => listRowsWith(readDecoded, collection, bodiesUnder);

  const pendingMutationsOf = pendingMutationsWith(readDecoded, bodiesUnder);

  // `pendingMutationsOf`'s count from the index alone: one read, no bodies.
  //A store not yet migrated holds the legacy blob instead.
  const pendingCountOf = Effect.fnUntraced(function* (): Effect.fn.Return<number, StoreError> {
    const head = yield* journalHead;
    if (Option.isSome(head)) return JournalIndex.size(head);
    const legacy = yield* readDecoded(LEGACY_JOURNAL_KEY, JournalFromJson);

    return legacy?.length ?? 0;
  });

  // ─── Unpulled tail (unlocked inner forms) ────────────────────────
  //
  // The tail has its own keyspace, an index plus one body per entry, laid
  // out like the journal. A park writes the bodies and then the index, which
  // is the commit. A release writes the index and then removes the bodies. So
  // a crash leaves at worst an unreachable body, or an index entry whose body
  // is gone (reads skip it), and never a listed entry without its body.
  //
  // Two crash windows need the open-time settle below. (1) A park that
  // committed but did not trim the journal leaves each entry in both places;
  // the journal copy would be pushed again and replayed over the tail's, so
  // the open drops it from the journal. (2) A release that wrote
  // `beginRelease` but did not finish leaves the covered entries in the
  // journal and the tail; the open finishes it by re-applying the recorded
  // patch, which is idempotent, so the rows end up as the pull left them
  // whether or not any of them were written before the crash.
  const unpulledIndexOf = readDecoded(UNPULLED_INDEX_KEY, UnpulledIndexFromJson).pipe(
    Effect.map((entries) => entries ?? [])
  );
  const unpulledOf = unpulledWith(readDecoded, bodiesUnder);

  const parkUnpulledInner = Effect.fnUntraced(function* (
    mutations: ReadonlyArray<Mutation>
  ): Effect.fn.Return<void, StoreError> {
    if (Array.isReadonlyArrayEmpty(mutations)) return;
    // A journal copy may be left behind by the trim that follows, so the finish must run.
    yield* Ref.set(finishPending, true);
    yield* Effect.forEach(
      mutations,
      (mutation) => writeJson(unpulledBodyKey(mutation.clientId, mutation.mutationId), mutation),
      { concurrency: 1, discard: true }
    );
    const index = yield* unpulledIndexOf;
    const next = appendMissing(
      index,
      mutations.map((mutation) => ({
        clientId: mutation.clientId,
        mutationId: mutation.mutationId,
      }))
    );
    if (next.length !== index.length) yield* writeJson(UNPULLED_INDEX_KEY, next);
    // The parked ids stay reserved even once their journal copies are gone.
    yield* raiseCounters(mutations);
  });

  // The bodies go before the index, so a crash cannot orphan one. A crash
  // (or a failed removal) between the two leaves index entries whose bodies
  // are gone: reads skip them. The marker that `beginRelease` wrote first is
  // still down, so the next open finishes the release.
  const releaseUnpulledInner = Effect.fnUntraced(function* (
    lastMutationIds: Readonly<Record<string, number>>
  ): Effect.fn.Return<void, StoreError> {
    const index = yield* unpulledIndexOf;
    const released = index.filter((entry) => coveredBy(lastMutationIds, entry));
    yield* Effect.forEach(
      released,
      (entry) => remove(unpulledBodyKey(entry.clientId, entry.mutationId)),
      { concurrency: 1, discard: true }
    );
    if (Array.isReadonlyArrayNonEmpty(released)) {
      yield* writeJson(
        UNPULLED_INDEX_KEY,
        index.filter((entry) => !coveredBy(lastMutationIds, entry))
      );
    }
    yield* remove(RELEASE_KEY);
  });

  const clearUnpulledInner = Effect.fnUntraced(function* (): Effect.fn.Return<void, StoreError> {
    const index = yield* unpulledIndexOf;
    if (Array.isReadonlyArrayNonEmpty(index)) yield* writeJson(UNPULLED_INDEX_KEY, []);
    yield* Effect.forEach(
      index,
      (entry) => remove(unpulledBodyKey(entry.clientId, entry.mutationId)),
      { concurrency: 1, discard: true }
    );
    yield* remove(RELEASE_KEY);
  });

  // ─── Quarantine (unlocked inner forms) ───────────────────────────
  //
  // A quarantine lives in its own keyspace, not in the journal — that is
  // the security property, not an implementation detail: `pendingMutations`
  // reads the journal, `push` reads `pendingMutations`, so an entry moved
  // here is structurally unreachable from any push, whatever identity is
  // signed in. Nothing but `discardQuarantine` ever deletes one.

  const quarantineIndexOf: Effect.Effect<
    ReadonlyArray<Identity.Fingerprint>,
    StoreError
  > = readDecoded(Quarantine.INDEX_KEY, Quarantine.IndexFromJson).pipe(
    Effect.map((list) => list ?? [])
  );

  const quarantinedOf = (
    fingerprint: Identity.Fingerprint
  ): Effect.Effect<ReadonlyArray<Mutation>, StoreError> =>
    readDecoded(Quarantine.mutationsKey(fingerprint), Quarantine.MutationsFromJson).pipe(
      Effect.map((entries) => entries ?? [])
    );

  // Empty the journal outright — bodies, index, and any legacy blob — with
  // no acknowledgement implied. Only ever called with the entries already
  // safely written to a quarantine.
  const clearJournalInner = Effect.fnUntraced(function* () {
    const loaded = yield* journalIndex;
    yield* Effect.forEach(
      JournalIndex.entriesOf(loaded),
      (entry) => remove(journalBodyKey(entry.clientId, entry.mutationId)),
      { concurrency: 1, discard: true }
    );
    yield* JournalIndex.retain(journalIo, loaded, () => false);
    yield* remove(LEGACY_JOURNAL_KEY);
  });

  // Drop the journal entries `drop` selects, reserving their ids first (as
  // `acknowledge` does). Skipped on an un-migrated legacy blob, which has no
  // index to rewrite.
  const trimJournal = Effect.fnUntraced(function* (
    drop: (entry: JournalIndexEntry) => boolean
  ): Effect.fn.Return<void, StoreError> {
    const loaded = yield* storedJournalIndex;
    if (loaded === undefined) return;
    const dropped = Array.filter(JournalIndex.entriesOf(loaded), drop);
    if (Array.isReadonlyArrayEmpty(dropped)) return;
    yield* raiseCounters(dropped);
    yield* Effect.forEach(
      dropped,
      (entry) => remove(journalBodyKey(entry.clientId, entry.mutationId)),
      { concurrency: 1, discard: true }
    );
    yield* JournalIndex.retain(journalIo, loaded, (entry) => !drop(entry));
  });

  // Quarantine first, empty the journal second: a crash between the two
  // leaves the entries in both places, which the next boot re-quarantines
  // idempotently (`appendDistinct`) — where the opposite order would lose
  // them. The identity stamp is written after all of this, so an
  // interrupted reset simply runs again on the next open.
  const listQuarantine = Effect.fnUntraced(function* (fingerprint: Identity.Fingerprint) {
    const index = yield* quarantineIndexOf;
    if (!index.includes(fingerprint)) {
      yield* writeJson(Quarantine.INDEX_KEY, [...index, fingerprint]);
    }
  });
  const heldRowsOf = (fingerprint: Identity.Fingerprint) =>
    readDecoded(Quarantine.rowsKey(fingerprint), Quarantine.RowsFromJson).pipe(
      Effect.map((rows) => rows ?? [])
    );
  const holdRows = Effect.fnUntraced(function* (
    fingerprint: Identity.Fingerprint,
    rows: ReadonlyArray<LocalRow>
  ) {
    yield* writeJson(
      Quarantine.rowsKey(fingerprint),
      withHeld(yield* heldRowsOf(fingerprint), rows)
    );
    yield* listQuarantine(fingerprint);
  });
  // The local rows, in the same order: held first, cleared second.
  const quarantineLocalRowsInner = Effect.fnUntraced(function* (
    fingerprint: Identity.Fingerprint
  ): Effect.fn.Return<void, StoreError> {
    const local = localKeys(direct);
    const byCollection = yield* Effect.forEach(
      yield* collectionsWith(local.read),
      (collection) =>
        Effect.map(
          listRowsWith(local.read, collection),
          Array.map((row) => ({ collection, row }))
        ),
      { concurrency: 1 }
    );
    const rows = Array.flatten(byCollection);
    if (Array.isReadonlyArrayNonEmpty(rows)) yield* holdRows(fingerprint, rows);
    if (Array.isReadonlyArrayNonEmpty(byCollection)) yield* clearRowsWith(local);
  });
  const releaseLocalRowsInner = Effect.fnUntraced(function* (
    fingerprint: Identity.Fingerprint
  ): Effect.fn.Return<boolean, StoreError> {
    const held = yield* heldRowsOf(fingerprint);
    if (Array.isReadonlyArrayEmpty(held)) return false;
    const local = localKeys(direct);
    const inPlace = yield* Effect.forEach(
      held,
      ({ collection, row }) =>
        Effect.map(
          local.read(rowKey(collection, row.id), RowFromJson),
          (found) => [localRowKey({ collection, row }), found] as const
        ),
      { concurrency: 1 }
    );
    const rows = new Map(inPlace);
    const displaced = displacedBy(held, (entry) =>
      Option.fromUndefinedOr(rows.get(localRowKey(entry)))
    );
    if (Array.isReadonlyArrayNonEmpty(displaced)) yield* holdRows(Identity.anonymous, displaced);
    yield* applyRowOpsWith(local, putsOf(held));

    return true;
  });

  const quarantinePendingInner = Effect.fnUntraced(function* (
    fingerprint: Identity.Fingerprint
  ): Effect.fn.Return<number, StoreError> {
    yield* quarantineLocalRowsInner(fingerprint);
    const pending = yield* pendingMutationsOf;
    if (Array.isReadonlyArrayEmpty(pending)) return 0;
    const held = yield* quarantinedOf(fingerprint);
    yield* writeJson(
      Quarantine.mutationsKey(fingerprint),
      Quarantine.appendDistinct(held, pending)
    );
    yield* listQuarantine(fingerprint);
    // Ids leaving the journal stay reserved (see `raiseCounters`).
    yield* raiseCounters(pending);
    yield* clearJournalInner();

    return pending.length;
  });

  const discardQuarantineInner = Effect.fnUntraced(function* (
    fingerprint: Identity.Fingerprint
  ): Effect.fn.Return<void, StoreError> {
    yield* remove(Quarantine.mutationsKey(fingerprint));
    yield* remove(Quarantine.rowsKey(fingerprint));
    const index = yield* quarantineIndexOf;
    if (index.includes(fingerprint)) {
      yield* writeJson(
        Quarantine.INDEX_KEY,
        index.filter((held) => held !== fingerprint)
      );
    }
  });

  const releaseQuarantineInner = Effect.fnUntraced(function* (
    fingerprint: Identity.Fingerprint
  ): Effect.fn.Return<number, StoreError> {
    // Each step can be repeated, and the quarantine goes last: a crash before then releases it again.
    const restoredRows = yield* releaseLocalRowsInner(fingerprint);
    const entries = yield* quarantinedOf(fingerprint);
    if (Array.isReadonlyArrayEmpty(entries)) {
      if (restoredRows) yield* discardQuarantineInner(fingerprint);
      return 0;
    }
    const loaded = yield* journalIndex;
    yield* Effect.forEach(
      entries,
      (entry) => writeJson(journalBodyKey(entry.clientId, entry.mutationId), entry),
      { concurrency: 1, discard: true }
    );
    const restored = Array.map(entries, (entry) => ({
      clientId: entry.clientId,
      mutationId: entry.mutationId,
    }));
    const held = new Set(Array.map(JournalIndex.entriesOf(loaded), entryKey));
    yield* JournalIndex.append(
      journalIo,
      yield* journalHead,
      Array.filter(restored, (entry) => !held.has(entryKey(entry)))
    );
    yield* discardQuarantineInner(fingerprint);

    return entries.length;
  });

  // Clear every tracked collection's rows and indexes (unlocked inner form,
  // reused by clearRows, the release roll-forward, and the migration reset).
  // With an AtomicKeyValue, the rows go many at a time: a transaction for each takes seconds on a large
  // replica, which a sign-out waits for.
  const clearRowsInner = () =>
    clearRowsWith(
      direct,
      atomic === undefined
        ? undefined
        : (keys) =>
            Effect.forEach(
              Array.chunksOf(keys, REMOVED_AT_ONCE),
              (some) =>
                atomic.apply(Array.map(some, (key) => ({ _tag: "Remove", key: namespace + key }))),
              { concurrency: 1, discard: true }
            )
    );
  const applyRowOpsInner = (ops: ReadonlyArray<PatchOp>) => applyRowOpsWith(direct, ops);

  // ─── Atomic batches (unlocked staged forms) ──────────────────────
  //
  // With an AtomicKeyValue in context, a pull's release and a push ack's park-then-trim commit as ONE
  // batch, with no release record. Each batch stages every write the record path would make, reading
  // through its own staged values, and hands the whole set to the seam once. So the batch writes what
  // the record path writes, each row and index once, and a failed or interrupted batch leaves the store
  // at its state before the operation: nothing reached the store. Keys are staged unprefixed and given
  // the namespace when they are handed to the seam. Every batch runs under `lock`, after settling any
  // compaction an interrupted run left, as the journal operations do.
  const stageBatch = () => {
    // A staged value: the text to write, or `undefined` for a removal.
    const staged = new Map<string, string | undefined>();
    // Decided when the read runs, not when it is built: a read built before a write must see it.
    const read = <A>(
      key: string,
      codec: Schema.Codec<A, string>
    ): Effect.Effect<A | undefined, StoreError> =>
      Effect.suspend(() => {
        if (!staged.has(key)) return readDecoded(key, codec);
        const raw = staged.get(key);
        return raw === undefined
          ? Effect.undefined
          : Schema.decodeEffect(codec)(raw).pipe(
              Effect.mapError(storeError(`Corrupt persisted state at "${key}"`))
            );
      });
    return {
      read,
      /** A JSON value, as the record path's `writeJson` writes it. */
      putJson: (key: string, value: unknown) => {
        staged.set(key, Json.stringify(value));
      },
      /** A value written verbatim, as the cookie is (`setCookie`). */
      putRaw: (key: string, raw: string) => {
        staged.set(key, raw);
      },
      drop: (key: string) => {
        staged.set(key, undefined);
      },
      ops: (): ReadonlyArray<KeyValueOp> =>
        globalThis.Array.from(staged, ([key, raw]) =>
          raw === undefined
            ? ({ _tag: "Remove", key: `${namespace}${key}` } as const)
            : ({ _tag: "Set", key: `${namespace}${key}`, value: raw } as const)
        ),
    };
  };
  type Stage = ReturnType<typeof stageBatch>;
  // A staged batch as the row writes' `io`.
  const stagedIo = (other: Stage): RowIndex.KeyIo => ({
    read: other.read,
    put: (key, value) => Effect.sync(() => other.putJson(key, value)),
    drop: (key) => Effect.sync(() => other.drop(key)),
  });

  // Commit a staged batch as one seam call. Nothing is written for an empty batch.
  const commitStaged = (
    atomicSeam: NonNullable<typeof atomic>,
    other: Stage
  ): Effect.Effect<void, StoreError> =>
    Effect.suspend(() => {
      const ops = other.ops();
      return Array.isReadonlyArrayEmpty(ops) ? Effect.void : atomicSeam.apply(ops);
    });

  // Last resort when a legacy blob is corrupt beyond recovery: the store is a
  // cache of server state, so drop the rows + journal and reset the cookie,
  // leaving the client able to re-pull from scratch (counters survive).
  const resetToEmpty = Effect.fnUntraced(function* () {
    yield* forgetPull;
    yield* clearRowsInner();
    yield* remove(LEGACY_JOURNAL_KEY);
    yield* remove("journalIndex");
  });

  // Migrate a layout-1, layout-2 (or unstamped) store into layout 3 once,
  // then stamp the version: as one batch with an AtomicKeyValue in context,
  // else key by key. Envelope-validated; a corrupt legacy blob takes the
  // destructive fallback rather than wedging the store.
  const migrate = (
    atomic === undefined
      ? migrateWith(direct)
      : Effect.suspend(() => {
          const stageBatchResult = stageBatch();
          return migrateWith(stagedIo(stageBatchResult)).pipe(
            Effect.andThen(commitStaged(atomic, stageBatchResult))
          );
        })
  ).pipe(Effect.catch(() => resetToEmpty()));

  // Transparent forward-migration on first open. Without the atomic seam each
  // collection's step writes its new index only after every row value and
  // removes the old form only after the index, so a mid-flight failure leaves
  // the collection readable through the old form (`RowIndex.readIds` reads a
  // layout-2 array until the layout-3 directory lands), and the version is
  // stamped only once migration completes, so the next open simply retries.
  // Kept infallible at construction (like the original zero-I/O open): a
  // transient store error here is swallowed, and reads still resolve through
  // the legacy fallback until the next open re-migrates.
  const openMigration = Effect.fnUntraced(function* () {
    const version = yield* store.get(LAYOUT_KEY);
    if (version !== CURRENT_LAYOUT) {
      yield* locked(migrate.pipe(Effect.andThen(store.set(LAYOUT_KEY, CURRENT_LAYOUT))));
    }
  });
  yield* openMigration().pipe(
    Effect.catchTag(["KeyValueStoreError", "StoreError"], () => Effect.void)
  );

  // Finish a compaction a previous run was interrupted in. Kept
  // infallible at construction like the opens around it: if recovery fails
  // here the flag stays set, and the first journal operation retries it.
  yield* locked(recoverCompaction()).pipe(
    Effect.catchTag("StoreError", () =>
      Effect.sync(() => {
        compactionPending = true;
      })
    )
  );

  // Drop journal index entries whose body is gone. Removals delete
  // the bodies before rewriting the index (`acknowledge`, the quarantine's
  // `clearJournalInner`), so a crash between the two leaves entries with
  // nothing to push. Reads already skip them, but `pendingCount` and the
  // high-water check count the index alone, and `compactPending`
  // refuses a run with a missing body, so they are repaired here, once per
  // open, rather than paying a body read on every count. The dropped ids
  // stay reserved, as `acknowledge` keeps them (see `raiseCounters`). Runs
  // after the compaction roll-forward, whose index supersedes this one, and
  // writes nothing when every body is present.
  const repairJournalIndex = Effect.fnUntraced(function* () {
    const loaded = yield* storedJournalIndex;
    if (loaded === undefined) return;
    const index = JournalIndex.entriesOf(loaded);
    const present = yield* Effect.forEach(
      index,
      (entry) => {
        const key = journalBodyKey(entry.clientId, entry.mutationId);
        return store.has(key).pipe(Effect.mapError(storeError(`Failed to read "${key}"`)));
      },
      { concurrency: 1 }
    );
    const orphaned = Array.filter(index, (_, position) => present[position] !== true);
    if (Array.isReadonlyArrayEmpty(orphaned)) return;
    yield* raiseCounters(orphaned);
    const gone = new Set(Array.map(orphaned, entryKey));
    yield* JournalIndex.retain(journalIo, loaded, (entry) => !gone.has(entryKey(entry)));
  });
  // Infallible at construction like the opens around it: a failed repair
  // leaves the index as it was (reads still skip the missing bodies), and
  // the next open retries.
  yield* locked(settleCompaction.pipe(Effect.andThen(repairJournalIndex()))).pipe(Effect.ignore);

  // Finish a pull release, or drop the journal copies of a park, that a
  // crash interrupted. Not swallowed: the tail and the journal then
  // disagree, and serving either would double-count or revert, so the store
  // is sealed like an unestablished identity boundary. The next open retries.
  // Roll an outstanding release forward from its record. The patch is idempotent, so
  // re-applying it is correct whether or not the interrupted run had written rows.
  const rollForward = Effect.fnUntraced(function* (
    release: PullRelease
  ): Effect.fn.Return<void, StoreError> {
    yield* applyRowOpsInner(release.patch);
    if (release.cookie !== undefined) yield* writeCookie(release.cookie, release.windows);
    yield* trimJournal((entry) => coveredBy(release.lastMutationIds, entry));
    yield* releaseUnpulledInner(release.lastMutationIds);
  });
  const finishReleaseInner = Effect.fnUntraced(function* (): Effect.fn.Return<void, StoreError> {
    const release = yield* readDecoded(RELEASE_KEY, ReleaseIntentFromJson);
    if (release !== undefined) yield* rollForward(release);
  });
  // The journal copies of whatever the tail still parks, dropped as an open drops them. Read
  // after the roll-forward, which releases entries from the tail. A failed trim seals the store even
  // with no record outstanding: a copy left in both the journal and the tail would be double-counted
  // by reads and pushed again.
  const trimParkedCopies = Effect.fnUntraced(function* (): Effect.fn.Return<void, StoreError> {
    const parked = yield* unpulledIndexOf;
    if (Array.isReadonlyArrayNonEmpty(parked)) {
      const keys = new Set(parked.map(entryKey));
      yield* trimJournal((entry) => keys.has(entryKey(entry)));
    }
  });
  // The tail settle: the roll-forward, then the journal copies of whatever is still parked. The
  // open runs this one body, so it leaves the same state as the in-process finish.
  const settleTailInner = Effect.fnUntraced(function* () {
    yield* finishReleaseInner();
    yield* trimParkedCopies();
  });
  const tailFailure = yield* locked(settleTailInner()).pipe(
    Effect.as(Option.none<StoreError>()),
    Effect.catchTag("StoreError", (error) => Effect.succeedSome(error))
  );
  if (Option.isSome(tailFailure)) return sealed(tailFailure.value);
  yield* Ref.set(finishPending, false);
  // The finish of a record already read: the roll-forward, then the parked copies. Any failure seals
  // the store, since the writes may be part-way.
  const finishRead = Effect.fnUntraced(function* (
    release: Option.Option<PullRelease>
  ): Effect.fn.Return<void, StoreError> {
    yield* Effect.gen(function* () {
      if (Option.isSome(release)) yield* rollForward(release.value);
      yield* trimParkedCopies();
    }).pipe(Effect.tapError((error) => Ref.set(sealedBy, Option.some(error))));
    yield* Ref.set(finishPending, false);
  });
  // The in-process finish, run by every row write and clear, and by `finishRelease`. It is a no-op
  // while `finishPending` is clear. Its first step is a read of the record, and a failure there
  // fails the call alone: nothing has been written. Every failure after that read seals the store,
  // because a roll-forward or a journal trim may have part-way written what the record describes,
  // and no later write may run over it. The open then finishes it from the same record.
  const finishOrSeal = Effect.fnUntraced(function* () {
    if (!(yield* Ref.get(finishPending))) return;
    yield* finishRead(
      Option.fromUndefinedOr(yield* readDecoded(RELEASE_KEY, ReleaseIntentFromJson))
    );
  });

  // Local store-version buster: a mismatch clears confirmed rows + the
  // cookie (so the next pull rehydrates fully) but preserves the journal, then
  // stamps the new version. Kept infallible at construction, like the
  // migration open above.
  const openStoreVersion = Effect.fnUntraced(function* () {
    const desired = options?.storeVersion;
    if (desired === undefined) return;
    const current = yield* store.get(STORE_VERSION_KEY);
    if (current === desired) return;
    const stampVersion = store
      .set(STORE_VERSION_KEY, desired)
      .pipe(Effect.mapError(storeError(`Failed to write "${STORE_VERSION_KEY}"`)));
    yield* locked(
      forgetPull.pipe(
        Effect.andThen(clearRowsInner()),
        // Journal deliberately untouched: pending intents survive the buster.
        Effect.andThen(stampVersion)
      )
    );
  });
  yield* openStoreVersion().pipe(Effect.ignore);

  // The identity boundary on open: compare the configured
  // fingerprint with the replica's stamp and apply `Identity.transitionOf`.
  // A `Reset` quarantines the unpushed journal under the **superseded**
  // fingerprint before dropping rows and the cookie, so the previous
  // principal's rows are never served to this one and their write intents
  // are neither lost nor inherited. The stamp is the last write of the
  // transition, so an interrupted reset re-runs on the next open rather
  // than leaving a replica stamped for an identity it was never cleared
  // for. The release runs on every open, `Unchanged` included: it is how
  // re-signing in makes this identity's own quarantined entries pushable
  // again, and it closes the crash window between stamping and releasing.
  //
  // Unset `identity` means the boundary is off — no stamp, no comparison,
  // behaviour identical to before. Kept infallible at construction, like
  // the migration and store-version opens above.
  const openIdentity = Effect.fnUntraced(function* () {
    const next = options?.identity;
    if (next === undefined) return;
    const stamped = yield* store
      .get(Quarantine.IDENTITY_KEY)
      .pipe(Effect.mapError(storeError(`Failed to read "${Quarantine.IDENTITY_KEY}"`)));
    const current = stamped ?? Identity.unstamped;
    const transition = Identity.transitionOf(
      current,
      next,
      Defined.fields({ keepAnonymous: options?.keepAnonymous })
    );
    const stamp = store
      .set(Quarantine.IDENTITY_KEY, next)
      .pipe(Effect.mapError(storeError(`Failed to write "${Quarantine.IDENTITY_KEY}"`)));
    yield* locked(
      Effect.gen(function* () {
        // A compaction a crash interrupted holds writes the journal does not list yet:
        // finished first, or it would add them to the next identity's journal later.
        yield* settleCompaction;
        if (transition === "Reset") {
          yield* quarantinePendingInner(current);
          // The cookie before the rows it vouches for, as in every clear: a crash between
          // the two then has the rows sent again, rather than missing for good.
          yield* forgetPull;
          yield* clearRowsInner();
          yield* clearUnpulledInner();
        }
        if (transition !== "Unchanged") yield* stamp;
        yield* releaseQuarantineInner(next);
      })
    );
  });
  // Unlike the two opens above, this one is NOT swallowed: a boundary that
  // could not be established must not be reported as established. The store
  // is sealed instead (see {@link sealed}) — nothing served, nothing pushed,
  // nothing destroyed, and the next open retries.
  const boundaryFailure = yield* openIdentity().pipe(
    Effect.as(Option.none<StoreError>()),
    Effect.catchTag("StoreError", (error) => Effect.succeedSome(error))
  );
  if (Option.isSome(boundaryFailure)) return sealed(boundaryFailure.value);

  // `raiseCounters`, staged.
  const stagedRaiseCounters = Effect.fnUntraced(function* (
    other: Stage,
    ids: ReadonlyArray<JournalIndexEntry>
  ) {
    const highest = highestIds(ids);
    if (Record.isEmptyReadonlyRecord(highest)) return;
    const counters = (yield* other.read("counters", CountersFromJson)) ?? {};
    const raised = raisedCounters(counters, highest);
    if (Option.isSome(raised)) other.putJson("counters", raised.value);
  });

  // `trimJournal`, staged: the same index rewrite, bodies removed before it, and the ids reserved.
  const stagedTrimJournal = Effect.fnUntraced(function* (
    other: Stage,
    drop: (entry: JournalIndexEntry) => boolean
  ) {
    const head = yield* JournalIndex.readHead(other.read);
    if (Option.isNone(head)) return;
    // From the store in one read: nothing else in a batch writes a bucket.
    const loaded = yield* JournalIndex.load(other.read, head.value, bodiesUnder);
    const dropped = Array.filter(JournalIndex.entriesOf(loaded), drop);
    if (Array.isReadonlyArrayEmpty(dropped)) return;
    yield* stagedRaiseCounters(other, dropped);
    Array.forEach(dropped, (entry) => other.drop(journalBodyKey(entry.clientId, entry.mutationId)));
    const io = {
      ...stagedIo(other),
      reserve: (ids: ReadonlyArray<JournalIndexEntry>) => stagedRaiseCounters(other, ids),
    };
    yield* JournalIndex.retain(io, loaded, (entry) => !drop(entry));
  });

  // `releaseUnpulledInner`, staged, without the record's removal: a batch writes no record.
  const stagedReleaseTail = Effect.fnUntraced(function* (
    other: Stage,
    lastMutationIds: Readonly<Record<string, number>>
  ) {
    const index = (yield* other.read(UNPULLED_INDEX_KEY, UnpulledIndexFromJson)) ?? [];
    const released = index.filter((entry) => coveredBy(lastMutationIds, entry));
    Array.forEach(released, (entry) =>
      other.drop(unpulledBodyKey(entry.clientId, entry.mutationId))
    );
    if (Array.isReadonlyArrayNonEmpty(released)) {
      other.putJson(
        UNPULLED_INDEX_KEY,
        index.filter((entry) => !coveredBy(lastMutationIds, entry))
      );
    }
  });

  // `parkUnpulledInner`, staged.
  const stagedPark = Effect.fnUntraced(function* (
    other: Stage,
    mutations: ReadonlyArray<Mutation>
  ) {
    if (Array.isReadonlyArrayEmpty(mutations)) return;
    Array.forEach(mutations, (mutation) =>
      other.putJson(unpulledBodyKey(mutation.clientId, mutation.mutationId), mutation)
    );
    const index = (yield* other.read(UNPULLED_INDEX_KEY, UnpulledIndexFromJson)) ?? [];
    const next = appendMissing(
      index,
      mutations.map((mutation) => ({
        clientId: mutation.clientId,
        mutationId: mutation.mutationId,
      }))
    );
    if (next.length !== index.length) other.putJson(UNPULLED_INDEX_KEY, next);
    yield* stagedRaiseCounters(other, mutations);
  });

  // `applyRowOpsInner`, staged.
  const stagedRows = (other: Stage, ops: ReadonlyArray<PatchOp>) =>
    applyRowOpsWith(stagedIo(other), ops);

  // Each member first finishes an outstanding release record, as a row write does. A record
  // left by a failed record-path write would otherwise replay over the batch's newer state on a later
  // finish; the finish reads the record, so a failure there fails the batch with nothing written.
  const batchMembers: Pick<ClientStore, "commitPull" | "commitAcknowledgement"> =
    atomic === undefined
      ? {}
      : {
          commitPull: (release) =>
            locked(
              Effect.gen(function* () {
                yield* finishOrSeal();
                yield* settleCompaction;
                const stageBatchResult = stageBatch();
                yield* stagedRows(stageBatchResult, release.patch);
                if (release.cookie !== undefined) {
                  stageBatchResult.putRaw("cookie", release.cookie);
                  const windows = release.windows ?? [];
                  if (Array.isReadonlyArrayEmpty(windows))
                    stageBatchResult.drop(PULLED_WINDOWS_KEY);
                  else
                    stageBatchResult.putJson(PULLED_WINDOWS_KEY, {
                      cookie: release.cookie,
                      windows,
                    });
                }
                yield* stagedTrimJournal(stageBatchResult, (entry) =>
                  coveredBy(release.lastMutationIds, entry)
                );
                yield* stagedReleaseTail(stageBatchResult, release.lastMutationIds);
                yield* commitStaged(atomic, stageBatchResult);
              })
            ),
          commitAcknowledgement: (parked, lastMutationIds) =>
            locked(
              Effect.gen(function* () {
                yield* finishOrSeal();
                yield* settleCompaction;
                const stageBatchResult = stageBatch();
                yield* stagedPark(stageBatchResult, parked);
                yield* stagedTrimJournal(stageBatchResult, (entry) =>
                  coveredBy(lastMutationIds, entry)
                );
                yield* commitStaged(atomic, stageBatchResult);
              })
            ),
        };

  // The snapshot. Under `locked`, which excludes this store's writers. With an AtomicKeyValue that
  // reads every entry in one transaction, the state is decoded from that one read, so a batch another
  // connection commits cannot land between the reads either.
  const readAll = atomic?.readAll;
  const replicaState: Effect.Effect<ReplicaState, StoreError> =
    readAll === undefined
      ? replicaStateWith(readDecoded)
      : readAll.pipe(
          Effect.map((entries: ReadonlyArray<KeyValueEntry>) =>
            readerOver(unprefixed(entries, namespace))
          ),
          Effect.flatMap(replicaStateWith)
        );

  return ClientStore.of({
    ...batchMembers,
    snapshot: locked(settleCompaction.pipe(Effect.andThen(replicaState))),
    getRow: (collection, id) => unsealed(readDecoded(rowKey(collection, id), RowFromJson)),
    listRows: (collection) => unsealed(listRowsOf(collection)),
    listCollections: unsealed(collections),
    // A row write finishes an outstanding release first, under the same permit hold, so the
    // release's patch cannot land over it on a later finish. The release's own patch
    // goes through `applyRowOps`, which does not finish: it is the release's write.
    putRow: (collection, row) =>
      locked(
        Effect.gen(function* () {
          yield* finishOrSeal();
          yield* flushCollectionWith(direct, collection, [[row.id, row]]);
        })
      ),
    delRow: (collection, id) =>
      locked(
        Effect.gen(function* () {
          yield* finishOrSeal();
          yield* remove(rowKey(collection, id));
          yield* RowIndex.update(direct, collection, [[id, false]]);
        })
      ),
    // An outstanding release is finished under the same lock, before the rows go.
    clearRows: locked(finishOrSeal().pipe(Effect.andThen(clearRowsInner()))),
    applyRowOps: (ops) => locked(applyRowOpsInner(ops)),

    ...localRowsOver(localKeys(direct), { unsealed, locked }),

    // Refused for an id the tail holds (see `ClientStore.appendMutation`): a copy written here would
    // sit in the journal and the tail until a row write trimmed it, and reads would count it twice.
    appendMutation: (mutation) =>
      locked(
        Effect.gen(function* () {
          yield* settleCompaction;
          if ((yield* unpulledIndexOf).some((held) => entryKey(held) === entryKey(mutation))) {
            return yield* alreadyParked(mutation);
          }
          const head = yield* journalHead;
          if (highWater !== undefined && JournalIndex.size(head) >= highWater) {
            return yield* new StoreError({
              message: `Journal high-water exceeded (${highWater} pending mutations); refusing to drop the intent`,
            });
          }
          yield* writeJson(journalBodyKey(mutation.clientId, mutation.mutationId), mutation);
          return yield* JournalIndex.append(journalIo, head, [
            { clientId: mutation.clientId, mutationId: mutation.mutationId },
          ]);
        })
      ),
    // Allocate and append under one lock hold. The high-water check
    // runs first and the counter is written *last*: a refused or failed
    // append never advances it, and a crash between the index write and the
    // counter write is healed by taking the larger of the counter and the
    // highest id the journal already holds for the client, so an id is
    // neither skipped nor reissued over a live entry.
    appendNext: (draft) =>
      locked(
        // Uninterruptible: an interrupt between the index write and the
        // counter write would leave an entry journaled with its id not yet
        // reserved. Acknowledge/quarantine now raise the counter before they
        // delete, which closes the reissue window; this keeps the append
        // all-or-nothing as far as the caller can observe.
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* settleCompaction;
            const head = yield* journalHead;
            if (highWater !== undefined && JournalIndex.size(head) >= highWater) {
              return yield* new StoreError({
                message: `Journal high-water exceeded (${highWater} pending mutations); refusing to drop the intent`,
              });
            }
            const counters = (yield* readDecoded("counters", CountersFromJson)) ?? {};
            const last = highestFor(
              JournalIndex.tailOf(head),
              draft.clientId,
              counters[draft.clientId] ?? 0
            );
            const mutation: Mutation = { ...draft, mutationId: Ids.mutationId(last + 1) };
            yield* writeJson(journalBodyKey(mutation.clientId, mutation.mutationId), mutation);
            const added = { clientId: mutation.clientId, mutationId: mutation.mutationId };
            yield* JournalIndex.append(journalIo, head, [added]);
            // Of every client in the tail, as the append may just have moved it to a bucket.
            const highest = highestIds([...JournalIndex.tailOf(head), added]);
            // The entry is journaled; a failure to persist the counter must not
            // report the append as failed: the caller would believe the intent
            // was dropped while it sits in the journal and is pushed anyway.
            // The id is not lost: the live index heals the counter above, and
            // `acknowledge` / `quarantinePending` raise it to the highest id
            // they remove, so the id cannot be reissued after it leaves.
            yield* writeJson(
              "counters",
              Option.getOrElse(raisedCounters(counters, highest), () => counters)
            ).pipe(
              Effect.catch((error) =>
                Effect.logWarning("ClientStore: journaled but could not persist the id counter", {
                  error,
                })
              )
            );

            return mutation;
          })
        )
      ),
    pendingMutations: locked(settleCompaction.pipe(Effect.andThen(pendingMutationsOf))),
    // The index alone, no bodies. Settling a compaction first matters:
    // a committed but unapplied intent's index is the one that counts.
    pendingCount: locked(settleCompaction.pipe(Effect.andThen(pendingCountOf()))),
    acknowledge: (clientId, upTo) =>
      locked(
        Effect.gen(function* () {
          yield* settleCompaction;
          yield* trimJournal((entry) => entry.clientId === clientId && entry.mutationId <= upTo);
        })
      ),
    // The commit point is the durable intent. Everything from there is
    // uninterruptible, and a failure to *apply* the intent is not a failure
    // of the compaction: it is committed, `settleCompaction` rolls it
    // forward before the next journal operation, and the caller must learn
    // the renumbering now (returning the error instead would leave the
    // engine, Paced trackers and ack handles on ids the store has already
    // left behind, and the newest paced write would be dropped).
    compactPending: (clientId, mutationIds) =>
      locked(
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* settleCompaction;
            // An un-migrated legacy blob has no index to rewrite; leave it be.
            const loaded = yield* storedJournalIndex;
            if (loaded === undefined) return NO_COMPACTION;
            const index = JournalIndex.entriesOf(loaded);
            const watermark = (yield* sentMarks)[clientId] ?? 0;
            // Plan over the index alone; read only the bodies that move.
            const planned = planCompaction(index, clientId, mutationIds, watermark);
            if (Option.isNone(planned)) return NO_COMPACTION;
            const plan = planned.value;
            const moved = yield* Effect.forEach(
              plan.result.renumbered,
              ({ from, to }): Effect.Effect<Mutation, StoreError> =>
                readDecoded(journalBodyKey(clientId, from), MutationFromJson).pipe(
                  Effect.flatMap((body) =>
                    // A missing body cannot be moved, and leaving its index entry
                    // behind would strand an id with nothing to push. Refuse, before
                    // anything is committed, rather than corrupt the run.
                    body === undefined
                      ? Effect.fail(
                          new StoreError({
                            message: `Journal body missing for mutation ${from} of client ${clientId}; refusing to compact`,
                          })
                        )
                      : Effect.succeed({ ...body, mutationId: Ids.mutationId(to) })
                  )
                ),
              { concurrency: 1 }
            );
            const intent = {
              clientId,
              staleIds: [
                ...plan.result.dropped,
                ...plan.result.renumbered.map((result) => result.from),
              ],
              moved,
              index: plan.journal,
              counter: plan.counter,
            };
            // Armed before the write: if the write lands but reports failure,
            // the next operation still looks for (and finishes) the intent.
            compactionPending = true;
            // A write that errors may still have landed (an ambiguous IndexedDB
            // abort): look for the intent before calling the compaction failed.
            // Present means committed, so proceed as if the write had succeeded.
            yield* writeJson(COMPACTION_KEY, intent).pipe(
              Effect.catch((error) =>
                readDecoded(COMPACTION_KEY, CompactionIntentFromJson).pipe(
                  Effect.catchTag("StoreError", () => Effect.undefined),
                  Effect.flatMap((found) =>
                    found === undefined ? Effect.fail(error) : Effect.void
                  )
                )
              )
            );
            yield* applyCompaction(intent).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  compactionPending = false;
                })
              ),
              // The compaction is committed; the roll-forward finishes it.
              // Not silent: a store that keeps failing here will keep failing
              // the next journal operation, and this is the first sign.
              Effect.catch((error) =>
                Effect.logWarning(
                  "ClientStore: compaction committed but not yet applied; will roll forward",
                  { error }
                )
              )
            );

            return plan.result;
          })
        )
      ),
    markSent: (clientId, upTo) =>
      locked(
        Effect.gen(function* () {
          const marks = yield* sentMarks;
          if ((marks[clientId] ?? 0) >= upTo) return;
          yield* writeJson(SENT_KEY, { ...marks, [clientId]: upTo });
        })
      ),
    nextMutationId: (clientId) =>
      locked(
        Effect.gen(function* () {
          yield* settleCompaction;
          const counters = (yield* readDecoded("counters", CountersFromJson)) ?? {};
          // Heal from the live journal, as `appendNext` does, so a counter
          // write that was swallowed cannot hand out an id a live entry holds.
          const last = highestFor(
            JournalIndex.tailOf(yield* journalHead),
            clientId,
            counters[clientId] ?? 0
          );
          const next = Ids.mutationId(last + 1);
          yield* writeJson("counters", { ...counters, [clientId]: next });

          return next;
        })
      ),
    // Settled first, so a compaction's rewound counter is what is read or raised.
    mutationCounters: locked(
      settleCompaction.pipe(
        Effect.andThen(readDecoded("counters", CountersFromJson)),
        Effect.map((counters) => counters ?? {})
      )
    ),
    raiseMutationCounters: (raise) =>
      locked(
        Effect.gen(function* () {
          yield* settleCompaction;
          const counters = (yield* readDecoded("counters", CountersFromJson)) ?? {};
          const raised = raisedCounters(counters, raise);
          if (Option.isSome(raised)) yield* writeJson("counters", raised.value);
        })
      ),

    unpulled: unsealed(unpulledOf),
    parkUnpulled: (mutations) => locked(parkUnpulledInner(mutations)),
    // An outstanding record is finished before this one is written. If that finish fails, this
    // call fails and the record stays for the next call to finish; a failure after its read seals.
    beginRelease: (release) =>
      locked(
        // Set before the record is read or written, since a write that reports failure may still have landed.
        Ref.set(finishPending, true).pipe(
          Effect.andThen(readDecoded(RELEASE_KEY, ReleaseIntentFromJson)),
          Effect.flatMap((pending) =>
            pending === undefined ? Effect.void : finishRead(Option.some(pending))
          ),
          // The finish clears the flag, and the record written below must set it again.
          Effect.andThen(Ref.set(finishPending, true)),
          Effect.andThen(writeJson(RELEASE_KEY, release))
        )
      ),
    releaseUnpulled: (lastMutationIds) => locked(releaseUnpulledInner(lastMutationIds)),
    finishRelease: locked(finishOrSeal()),
    clearUnpulled: locked(clearUnpulledInner()),

    getCookie: unsealed(
      store.get("cookie").pipe(Effect.mapError(storeError(`Failed to read "cookie"`)))
    ),
    setCookie: (value, windows) => locked(writeCookie(value, windows)),
    getPulledWindows: unsealed(pulledWindowsOf()),
    getReads: unsealed(
      Effect.map(readDecoded(READS_KEY, ReadsFromJson), (reads) => Option.fromUndefinedOr(reads))
    ),
    setReads: (reads) => locked(writeReads(reads)),
    clearCookie: locked(forgetPull.pipe(Effect.andThen(remove(PULLED_WINDOWS_KEY)))),

    getIdentity: unsealed(
      store
        .get(Quarantine.IDENTITY_KEY)
        .pipe(Effect.mapError(storeError(`Failed to read "${Quarantine.IDENTITY_KEY}"`)))
    ),
    setIdentity: (fingerprint) =>
      locked(
        store
          .set(Quarantine.IDENTITY_KEY, fingerprint)
          .pipe(Effect.mapError(storeError(`Failed to write "${Quarantine.IDENTITY_KEY}"`)))
      ),

    quarantinePending: (fingerprint) =>
      locked(settleCompaction.pipe(Effect.andThen(quarantinePendingInner(fingerprint)))),
    quarantinedMutations: (fingerprint) => unsealed(quarantinedOf(fingerprint)),
    quarantines: unsealed(quarantineIndexOf),
    releaseQuarantine: (fingerprint) =>
      locked(settleCompaction.pipe(Effect.andThen(releaseQuarantineInner(fingerprint)))),
    discardQuarantine: (fingerprint) => locked(discardQuarantineInner(fingerprint)),
  });
});

/** Layer providing the KeyValueStore-backed store. */
export const layerKeyValue = (
  options?: KeyValueOptions
): Layer.Layer<ClientStore, never, KeyValueStore.KeyValueStore> =>
  Layer.effect(ClientStore)(makeKeyValue(options));
