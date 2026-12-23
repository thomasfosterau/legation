/**
 * Ledger
 *
 * The ledger a `JsonApiBackend` keeps for each client group: the highest
 * acknowledged mutation id per client (`lastMutationIds`) and the permanent
 * rejections it still remembers, each with its reason. A
 * `LedgerStore` is where that state is read from and written to. The default,
 * {@link memory}, keeps nothing, so the backend's own in-memory copy is the
 * ledger and a restart forgets it. {@link keyValue} stores each group's ledger
 * in an Effect `KeyValueStore`, which survives a restart when that store does.
 */

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import { Backend, BackendError } from "@thomasfosterau/legation";

/** A permanent rejection the ledger remembers: the mutation and the reason it was refused. */
export interface Rejection {
  readonly clientId: string;
  readonly mutationId: Backend.MutationId;
  readonly reason: string;
}

/** One client group's ledger, as a store holds it. */
export interface GroupLedger {
  /** Highest acknowledged mutation id per client. */
  readonly lastMutationIds: Readonly<Record<string, Backend.MutationId>>;
  /** The rejections still remembered, for replayed copies and pulls. */
  readonly rejections: ReadonlyArray<Rejection>;
  /** The principal each bound client id belongs to: a store must keep it with the rest. */
  readonly owners?: Readonly<Record<string, string>>;
}

/** An empty group ledger: nothing acknowledged, nothing remembered. */
export const emptyGroup: GroupLedger = { lastMutationIds: {}, rejections: [] };

/**
 * Where a `JsonApiBackend` reads and writes each client group's ledger.
 * `read` is called once per group when the backend first needs it; `write`
 * replaces the group's stored ledger after each change, and only after the
 * server has applied the writes the change acknowledges.
 */
export interface LedgerStore {
  /** The stored ledger of a client group, or {@link emptyGroup} when it has none. */
  readonly read: (clientGroupId: string) => Effect.Effect<GroupLedger, BackendError>;
  /** Replace a client group's stored ledger with `ledger`. */
  readonly write: (clientGroupId: string, ledger: GroupLedger) => Effect.Effect<void, BackendError>;
}

/**
 * The in-memory ledger store: it persists nothing, so the backend keeps each
 * group's ledger in its own memory for the life of the instance. A restart of
 * the backend forgets every acknowledged id and remembered rejection.
 */
export const memory: LedgerStore = {
  read: () => Effect.succeed(emptyGroup),
  write: () => Effect.void,
};

const Rejection = Schema.Struct({
  clientId: Schema.String,
  mutationId: Backend.MutationId,
  reason: Schema.String,
});

const GroupLedger = Schema.Struct({
  lastMutationIds: Schema.Record(Schema.String, Backend.MutationId),
  rejections: Schema.Array(Rejection),
  owners: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const decodeGroup = Schema.decodeUnknownEffect(GroupLedger);

const LedgerJson = Schema.fromJsonString(Schema.Unknown);

/**
 * A ledger store over an Effect `KeyValueStore`: each client group's ledger is
 * one JSON value under `${prefix}${clientGroupId}`. Use a durable key/value
 * store (a file system, SQL or browser storage layer) for it to survive a
 * restart. A stored value that does not decode is a `BackendError`, not an
 * empty ledger, so a corrupt store is never mistaken for a fresh one.
 */
export const keyValue = (
  store: KeyValueStore.KeyValueStore,
  options: { readonly prefix?: string } = {}
): LedgerStore => {
  const prefix = options.prefix ?? "legation-jsonapi:ledger:";
  const keyOf = (clientGroupId: string) => `${prefix}${clientGroupId}`;
  return {
    read: (clientGroupId) =>
      store.get(keyOf(clientGroupId)).pipe(
        Effect.mapError((cause) => new BackendError({ message: "Ledger read failed", cause })),
        Effect.flatMap((raw) =>
          raw === undefined
            ? Effect.succeed(emptyGroup)
            : Schema.decodeEffect(LedgerJson)(raw).pipe(
                Effect.mapError(
                  (cause) => new BackendError({ message: "Ledger is not JSON", cause })
                ),
                Effect.flatMap((value) =>
                  decodeGroup(value).pipe(
                    Effect.mapError(
                      (cause) => new BackendError({ message: "Ledger does not decode", cause })
                    )
                  )
                )
              )
        )
      ),
    write: (clientGroupId, ledger) =>
      store
        .set(keyOf(clientGroupId), Schema.encodeSync(LedgerJson)(ledger))
        .pipe(
          Effect.mapError((cause) => new BackendError({ message: "Ledger write failed", cause }))
        ),
  };
};
