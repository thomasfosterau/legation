/**
 * A `ClientStore` that is whichever store is current, so an engine built once
 * can run on another account's replica.
 *
 * This module is private.
 */
import * as Defined from "../Defined.js";
import * as Effect from "effect/Effect";
import type { ClientStore, PullRelease, Reads } from "../ClientStore.js";
import type { StoreError } from "../Errors.js";
import type { Mutation } from "../Protocol.js";

const alike = <A>(member?: Effect.Effect<A, StoreError>) =>
  member ?? Effect.die("the accounts' stores are not made alike");

/**
 * Present the store `current` reads as one store. `first` says which optional members they have:
 * the stores must all be made alike.
 */
export const make = (current: () => ClientStore, first: ClientStore): ClientStore => {
  const read = <A>(member: (store: ClientStore) => Effect.Effect<A, StoreError>) =>
    Effect.suspend(() => member(current()));
  return {
    getRow: (collection, id) => read((store) => store.getRow(collection, id)),
    listRows: (collection) => read((store) => store.listRows(collection)),
    listCollections: read((store) => store.listCollections),
    putRow: (collection, row) => read((store) => store.putRow(collection, row)),
    delRow: (collection, id) => read((store) => store.delRow(collection, id)),
    clearRows: read((store) => store.clearRows),
    applyRowOps: (ops) => read((store) => store.applyRowOps(ops)),
    getLocalRow: (collection, id) => read((store) => store.getLocalRow(collection, id)),
    listLocalRows: (collection) => read((store) => store.listLocalRows(collection)),
    listLocalCollections: read((store) => store.listLocalCollections),
    applyLocalOps: (ops) => read((store) => store.applyLocalOps(ops)),
    clearLocalRows: read((store) => store.clearLocalRows),
    appendMutation: (mutation) => read((store) => store.appendMutation(mutation)),
    appendNext: (draft) => read((store) => store.appendNext(draft)),
    pendingMutations: read((store) => store.pendingMutations),
    pendingCount: read((store) => store.pendingCount),
    acknowledge: (clientId, upTo) => read((store) => store.acknowledge(clientId, upTo)),
    compactPending: (clientId, ids) => read((store) => store.compactPending(clientId, ids)),
    markSent: (clientId, upTo) => read((store) => store.markSent(clientId, upTo)),
    nextMutationId: (clientId) => read((store) => store.nextMutationId(clientId)),
    mutationCounters: read((store) => store.mutationCounters),
    raiseMutationCounters: (counters) => read((store) => store.raiseMutationCounters(counters)),
    unpulled: read((store) => store.unpulled),
    parkUnpulled: (mutations) => read((store) => store.parkUnpulled(mutations)),
    beginRelease: (release) => read((store) => store.beginRelease(release)),
    releaseUnpulled: (ids) => read((store) => store.releaseUnpulled(ids)),
    finishRelease: read((store) => store.finishRelease),
    clearUnpulled: read((store) => store.clearUnpulled),
    getCookie: read((store) => store.getCookie),
    setCookie: (cookie, windows) => read((store) => store.setCookie(cookie, windows)),
    clearCookie: read((store) => store.clearCookie),
    getIdentity: read((store) => store.getIdentity),
    setIdentity: (identity) => read((store) => store.setIdentity(identity)),
    quarantinePending: (identity) => read((store) => store.quarantinePending(identity)),
    quarantinedMutations: (identity) => read((store) => store.quarantinedMutations(identity)),
    quarantines: read((store) => store.quarantines),
    releaseQuarantine: (identity) => read((store) => store.releaseQuarantine(identity)),
    discardQuarantine: (identity) => read((store) => store.discardQuarantine(identity)),
    ...Defined.fields({
      snapshot: first.snapshot && read((store) => alike(store.snapshot)),
      getPulledWindows: first.getPulledWindows && read((store) => alike(store.getPulledWindows)),
      getReads: first.getReads && read((store) => alike(store.getReads)),
      setReads:
        first.setReads && ((reads: Reads) => read((store) => alike(store.setReads?.(reads)))),
      commitPull:
        first.commitPull &&
        ((release: PullRelease) => read((store) => alike(store.commitPull?.(release)))),
      commitAcknowledgement:
        first.commitAcknowledgement &&
        ((parked: ReadonlyArray<Mutation>, ids: Readonly<Record<string, number>>) =>
          read((store) => alike(store.commitAcknowledgement?.(parked, ids)))),
    }),
  };
};
