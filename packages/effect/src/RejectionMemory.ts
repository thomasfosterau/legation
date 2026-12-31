/**
 * The forgetting bound for a backend's rejection memory: the
 * per-client rule that drops a remembered rejection once the client's next push
 * has moved past it. MemoryBackend and JsonApiBackend bound their memory with
 * `forgetBelow`; SqlBackend shares only `floorsOf` and keeps its own forgetting
 * loop over its ledger rows.
 */

import * as Array from "effect/Array";
import * as Option from "effect/Option";

/**
 * The lowest mutation id a push carries, per client: the push's floors.
 * A client resends only ids it has not had acknowledged, so a push whose lowest
 * id for a client is `f` proves the client has seen the outcome of every id below `f`.
 */
export const floorsOf = (
  mutations: ReadonlyArray<{ readonly clientId: string; readonly mutationId: number }>
): Map<string, number> => {
  const floors = new Map<string, number>();
  Array.forEach(mutations, ({ clientId, mutationId }) => {
    floors.set(clientId, Math.min(floors.get(clientId) ?? Infinity, mutationId));
  });
  return floors;
};

/**
 * Forget the rejections a client's push has moved past: drop each client's
 * remembered rejections whose mutation id is below its floor, and keep the rest.
 * `clients` maps each client in one client group to its remembered rejections
 * (mutation id → reason); `floors` maps each client in a push to the lowest
 * mutation id that push carries (see {@link floorsOf}). A client with no
 * rejections left is removed from the result, and a pull never forgets, so only
 * a push calls this. Returns `clients` itself when nothing is forgotten, so a
 * caller can detect the no-op by reference.
 */
export const forgetBelow = <Id extends number>(
  clients: ReadonlyMap<string, ReadonlyMap<Id, string>>,
  floors: ReadonlyMap<string, number>
): ReadonlyMap<string, ReadonlyMap<Id, string>> => {
  let kept = Option.none<Map<string, ReadonlyMap<Id, string>>>();
  Array.forEach(floors, ([clientId, floor]) => {
    const ids = clients.get(clientId);
    if (ids === undefined) return;
    const remaining = new Map([...ids].filter(([mutationId]) => mutationId >= floor));
    if (remaining.size === ids.size) return;
    const copy = Option.getOrElse(kept, () => new Map(clients));
    kept = Option.some(copy);
    if (remaining.size === 0) copy.delete(clientId);
    else copy.set(clientId, remaining);
  });
  return Option.getOrElse(kept, () => clients);
};

/**
 * The most rejections a ledger remembers for one client. A client has one push
 * in flight, of fewer mutations than this, so any it has yet to hear of are among
 * its newest.
 */
export const MAX_REMEMBERED = 2000;

/**
 * One client's rejections with only the {@link MAX_REMEMBERED} newest kept, by
 * mutation id. Returns `ids` itself when there are no more than that.
 */
export const newest = <Id extends number>(ids: ReadonlyMap<Id, string>): ReadonlyMap<Id, string> =>
  ids.size <= MAX_REMEMBERED
    ? ids
    : new Map(
        [...ids]
          .toSorted(([firstValue], [secondValue]) => firstValue - secondValue)
          .slice(ids.size - MAX_REMEMBERED)
      );
