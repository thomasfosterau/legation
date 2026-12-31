/**
 * Local-only collections in the engine (ADR-0038): reads of a local
 * collection answer its local rows, ordinary handlers may not write one, and
 * a local mutation runs once into a batch of local ops.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { ClientStore, LocalOp } from "../../ClientStore.js";
import { LocalWriteMismatch, MutatorError, type StoreError } from "../../Errors.js";
import type { LocalHandler, LocalWriter, MutatorRegistry } from "../../Mutator.js";
import * as Ids from "../Ids.js";
import type { OverlayView } from "./Overlay.js";

/** The local collections the engine was given, none when unset. */
export const collections = (given?: ReadonlyArray<string>): ReadonlyArray<string> => given ?? [];

/**
 * The store as the engine reads it: `getRow` and `listRows` of a local
 * collection answer its local rows, so the overlay, indexes and queries read
 * local and synced collections alike. Writes and the collection list are the
 * store's own, so pulls, resets and hydration never see local rows.
 */
export const routed = (store: ClientStore, local: ReadonlyArray<string>): ClientStore =>
  Array.isReadonlyArrayEmpty(local)
    ? store
    : {
        ...store,
        getRow: (collection, id) =>
          Array.contains(local, collection)
            ? Effect.map(store.getLocalRow(collection, id), Option.getOrUndefined)
            : store.getRow(collection, id),
        listRows: (collection) =>
          Array.contains(local, collection)
            ? store.listLocalRows(collection)
            : store.listRows(collection),
      };

const mismatch = (mutator: string, collection: string, isLocal: boolean): MutatorError =>
  new MutatorError({
    message: new LocalWriteMismatch({ collection, local: isLocal }).message,
    mutator,
    cause: new LocalWriteMismatch({ collection, local: isLocal }),
  });

/** An ordinary handler's writer, refusing writes to local collections. */
const syncedOnly = (
  mutator: string,
  writer: LocalWriter,
  local: ReadonlyArray<string>
): LocalWriter => ({
  put: (collection, id, value) =>
    Array.contains(local, collection)
      ? Effect.fail(mismatch(mutator, collection, true))
      : writer.put(collection, id, value),
  del: (collection, id) =>
    Array.contains(local, collection)
      ? Effect.fail(mismatch(mutator, collection, true))
      : writer.del(collection, id),
  get: writer.get,
});

/**
 * The registry with every ordinary handler held to the single-writer rule:
 * its writes to a local collection fail with a {@link LocalWriteMismatch}.
 */
export const guarded = (registry: MutatorRegistry, local: ReadonlyArray<string>): MutatorRegistry =>
  Array.isReadonlyArrayEmpty(local)
    ? registry
    : {
        ...registry,
        handlers: new Map(
          globalThis.Array.from(
            registry.handlers,
            ([name, handler]): [string, LocalHandler<any>] => [
              name,
              registry.localMutations?.has(name) === true
                ? handler
                : (args, writer) => handler(args, syncedOnly(name, writer, local)),
            ]
          )
        ),
      };

const keyOf = (collection: string, id: string): string => `${collection.length}:${collection}${id}`;

/**
 * Run a local mutation's handler once against the store's rows, buffering
 * its writes: it reads its own writes back, and writing a synced collection
 * fails. Answers the ops to commit, one per row written, last write winning.
 */
export const runLocal = Effect.fnUntraced(function* <Args>(
  mutator: string,
  handler: LocalHandler<Args>,
  args: Args,
  store: ClientStore,
  local: ReadonlyArray<string>
): Effect.fn.Return<ReadonlyArray<LocalOp>, MutatorError | StoreError> {
  const written = MutableHashMap.empty<string, LocalOp>();
  const write = (op: LocalOp): Effect.Effect<void, MutatorError> =>
    Array.contains(local, op.collection)
      ? Effect.sync(() => {
          MutableHashMap.set(written, keyOf(op.collection, op.id), op);
        })
      : Effect.fail(mismatch(mutator, op.collection, false));
  yield* handler(args, {
    put: (collection, id, value) =>
      write({ _tag: "Put", collection, id: Ids.rowId(id), version: 0, value }),
    del: (collection, id) => write({ _tag: "Del", collection, id: Ids.rowId(id) }),
    get: (collection, id) => {
      const buffered = MutableHashMap.get(written, keyOf(collection, id));
      return Option.isSome(buffered)
        ? Effect.succeed(
            Predicate.isTagged(buffered.value, "Put") ? buffered.value.value : undefined
          )
        : Effect.map(store.getRow(collection, Ids.rowId(id)), (row) => row?.value);
    },
  });

  return Array.fromIterable(MutableHashMap.values(written));
});

/**
 * Apply committed local ops to a cached overlay view. Only local mutations
 * write local collections, so their overlay rows are their confirmed rows; a
 * collection the view has not loaded yet is read from the store when it is.
 */
export const applyToView = (view: OverlayView, ops: ReadonlyArray<LocalOp>): void =>
  Array.forEach(ops, (op) => {
    const rows = view.get(op.collection);
    if (rows === undefined) return;
    if (Predicate.isTagged(op, "Put")) rows.set(op.id, { id: op.id, value: op.value });
    else rows.delete(op.id);
  });
