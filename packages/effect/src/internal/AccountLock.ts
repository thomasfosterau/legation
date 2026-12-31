/**
 * AccountLock
 *
 * What a lock does to an account's unsent work, and what unlocking does back
 * (ADR-0050). The order is what makes it safe to cut short:
 *
 * 1. Everything that can fail for want of a key or of cryptography is done.
 * 2. One write of the list records the wrapped data key, drops the wrapping
 *    keys, and keeps the data key until the lock is done.
 * 3. The replica sets its unsent work aside, which is then replaced by sealed
 *    copies, and so is what the app keeps beside it.
 * 4. The last write of the list drops the data key.
 *
 * Every step after the second can be made again, and undone with the data key.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import type { AtomicKeyValue, KeyValueOp } from "../AtomicKeyValue.js";
import type { AttachedEngine } from "../ClientEngine.js";
import { SealError, StoreError } from "../Errors.js";
import * as Identity from "../Identity.js";
import { type Book, Enrolment, type Kept, type SealedWork, type Sealing } from "./AccountBook.js";
import * as Quarantine from "./Quarantine.js";
import * as Seal from "./Seal.js";

const EnrolmentsFromJson = Schema.fromJsonString(Schema.Array(Enrolment));

const failed = (cause: unknown) =>
  new StoreError({ message: "Accounts: an account's unsent work could not be sealed", cause });

/** Where what is sealed for an account goes, within the shared prefix. */
const underAccount = (identity: Identity.Fingerprint) => `sealed/${Identity.keySegment(identity)}/`;

/** Where a lock's `record` goes, within the shared prefix. */
export const recordKey = (identity: Identity.Fingerprint, id: string, record: string): string =>
  `${underAccount(identity)}${id}/${record}`;

const wrapKey = (method: string) => `key/${method}`;

/** Unsent work, and nothing to seal it with. */
export const noMethod = (identity: Identity.Fingerprint): SealError =>
  new SealError({
    reason: "NoMethod",
    identity,
    message:
      "Accounts: the account has unsent work and no unlock method to seal it with. Send it, add a " +
      "method, or keep the account",
  });

/** The secret opened nothing. */
export const refused = new SealError({
  reason: "Refused",
  message: "Accounts: this opens nothing that is locked for the account",
});

/** Seal at a lock, and open again. */
export interface AccountLock {
  /** Make the keys of a lock of `kept`, and the first write's account: step 1. */
  readonly begin: (
    kept: Kept,
    options: {
      readonly hasUnsent: boolean;
      /** Whether the synced rows are to be sealed too. */
      readonly hasRows: boolean;
      readonly clientId: string;
    }
  ) => Effect.Effect<Begun, StoreError | SealError>;
  /** Replace what the replica set aside with sealed copies. */
  readonly sealReplica: (
    kept: Kept,
    sealing: Sealing
  ) => Effect.Effect<void, StoreError | SealError>;
  /** Seal what the app keeps beside the replica. */
  readonly sealBeside: (
    kept: Kept,
    sealing: Sealing,
    beside: AttachedEngine["beside"]
  ) => Effect.Effect<void, StoreError | SealError>;
  /** The data key of `work`, by the wrapping key of its method `name`. */
  readonly unwrap: (
    kept: Kept,
    work: SealedWork,
    name: string,
    key: Redacted.Redacted<Uint8Array>
  ) => Effect.Effect<Sealing, SealError>;
  /**
   * Set what a lock sealed aside in the replica again, but for the local rows named in `inPlace`,
   * and give the account with its methods back, `restoring` the lock: its synced rows are still
   * sealed, and its sealed copies still there. `save` records it.
   */
  readonly reopen: (
    kept: Kept,
    sealing: Sealing,
    options: {
      readonly inPlace: HashSet.HashSet<string>;
      readonly beside: Option.Option<AttachedEngine["beside"]>;
      readonly save: (kept: Kept) => Effect.Effect<void, StoreError>;
    }
  ) => Effect.Effect<Kept, StoreError | SealError>;
  /** Write `book`, with the writes a lock begins with. */
  readonly saveBegun: (
    book: Book,
    begun: Pick<Begun, "before" | "after">
  ) => Effect.Effect<void, StoreError>;
  /** Delete the sealed copies of `works`. */
  readonly erase: (
    identity: Identity.Fingerprint,
    works: ReadonlyArray<Pick<SealedWork, "id">>
  ) => Effect.Effect<void, StoreError>;
}

/** What {@link AccountLock.begin} gives. */
export interface Begun {
  readonly kept: Kept;
  readonly sealing: Sealing;
  /** What to write before the list, and after it. */
  readonly before: ReadonlyArray<KeyValueOp>;
  /** {@inheritDoc Begun.before} */
  readonly after: ReadonlyArray<KeyValueOp>;
}

/** `kept` without the keys its lock leaves behind. */
export const forgetSealing = ({ locking: _locking, ...kept }: Kept): Kept => kept;

const sealerFor = ({ identity }: Kept, { id, key }: Sealing) => Seal.sealer({ id, identity, key });

/** Build the lock over the device's store, whose shared keys start with `base`. */
export const make = (options: {
  readonly device: KeyValueStore.KeyValueStore;
  readonly atomic: Option.Option<AtomicKeyValue>;
  readonly base: string;
  /** The list's own write. */
  readonly bookOp: (book: Book) => KeyValueOp;
}): AccountLock => {
  const { device, atomic, base, bookOp } = options;
  const inOrder = (ops: ReadonlyArray<KeyValueOp>) =>
    Effect.forEach(
      ops,
      Match.valueTags({
        Set: ({ key, value }) => device.set(key, value),
        Remove: ({ key }) => device.remove(key),
      }),
      { concurrency: 1, discard: true }
    ).pipe(Effect.mapError(failed));
  // As one batch where there is one; in this order otherwise.
  const write = Option.match(atomic, { onNone: () => inOrder, onSome: ({ apply }) => apply });
  const read = (key: string) =>
    device.get(key).pipe(Effect.mapError(failed), Effect.map(Option.fromUndefinedOr));

  const eraseOps = (
    identity: Identity.Fingerprint,
    works: ReadonlyArray<Pick<SealedWork, "id">>
  ): ReadonlyArray<KeyValueOp> =>
    Array.flatMap(works, ({ id }) =>
      Array.map(["mutations", "rows", "methods"] as const, (record) => ({
        _tag: "Remove",
        key: base + recordKey(identity, id, record),
      }))
    );

  const begin: AccountLock["begin"] = Effect.fnUntraced(function* (
    kept,
    { hasUnsent, hasRows, clientId }
  ) {
    const sealing: Sealing = { id: crypto.randomUUID(), key: yield* Seal.randomKey };
    const { methods = [], sealed = [], ...rest } = kept;
    const wrapped = yield* Effect.forEach(
      methods,
      Effect.fnUntraced(function* ({ name, params, key }) {
        const wrapper = yield* sealerFor(kept, { id: sealing.id, key });
        const text = yield* Effect.map(wrapper.seal(wrapKey(name), sealing.key), Seal.encode);

        return { name, params, wrapped: text };
      }),
      { concurrency: 1 }
    );
    const by = yield* sealerFor(kept, sealing);
    const key = recordKey(kept.identity, sealing.id, "methods");
    const text = yield* Effect.orDie(Schema.encodeEffect(EnrolmentsFromJson)(methods));
    const record = yield* Seal.sealText(by, key, text);

    // Methods sealed before with nothing else are superseded by these.
    const [standing, empty] = Array.partition(sealed, (work) =>
      work.hasUnsent || work.hasRows === true ? Result.succeed(work) : Result.fail(work)
    );
    return {
      sealing,
      kept: {
        ...rest,
        // What is sealed keeps the last id. One sequence of ids cannot go on without its start, so
        // what is written before the account is unlocked goes under another.
        clientId,
        sealed: [...standing, { id: sealing.id, methods: wrapped, hasUnsent, hasRows }],
        locking: sealing,
      },
      before: [{ _tag: "Set", key: base + key, value: record }],
      after: eraseOps(kept.identity, empty),
    };
  });

  const sealReplica: AccountLock["sealReplica"] = Effect.fnUntraced(function* (kept, sealing) {
    const { prefix, identity } = kept;
    const by = yield* sealerFor(kept, sealing);
    const replaced = Effect.fnUntraced(function* (from: string, record: "mutations" | "rows") {
      const plain = yield* read(prefix + from);
      if (Option.isNone(plain)) return [];
      const key = recordKey(identity, sealing.id, record);
      const value = yield* Seal.sealText(by, key, plain.value);

      return [
        { _tag: "Set", key: base + key, value },
        { _tag: "Remove", key: prefix + from },
      ] satisfies ReadonlyArray<KeyValueOp>;
    });
    yield* write([
      ...(yield* replaced(Quarantine.mutationsKey(identity), "mutations")),
      ...(yield* replaced(Quarantine.rowsKey(identity), "rows")),
    ]);
    yield* Effect.provideService(
      Quarantine.discard(prefix, identity),
      KeyValueStore.KeyValueStore,
      device
    );
  });

  const reopen: AccountLock["reopen"] = Effect.fnUntraced(function* (
    kept,
    sealing,
    { inPlace, beside, save }
  ) {
    const { identity, prefix } = kept;
    const by = yield* sealerFor(kept, sealing);
    const opened = Effect.fnUntraced(function* <A>(
      record: "mutations" | "rows" | "methods",
      codec: Schema.Codec<ReadonlyArray<A>, string>
    ) {
      const key = recordKey(identity, sealing.id, record);
      const sealed = yield* read(base + key);
      if (Option.isNone(sealed)) return [];
      const text = yield* Seal.openText(by, key, sealed.value);
      return yield* Effect.mapError(Schema.decodeEffect(codec)(text), failed);
    });
    // All of it is read before anything is written, so that an altered record changes nothing.
    const methods = yield* opened("methods", EnrolmentsFromJson);
    const mutations = yield* opened("mutations", Quarantine.MutationsFromJson);
    const rows = yield* opened("rows", Quarantine.RowsFromJson);
    // Files before the mutations that name them, or one would be sent without its file.
    yield* Effect.forEach(Option.toArray(beside), ({ unsent }) => unsent.unseal(identity, by), {
      concurrency: 1,
      discard: true,
    });
    yield* Effect.provideService(
      Quarantine.restore(prefix, identity, {
        mutations,
        rows: Array.filter(rows, (row) => !HashSet.has(inPlace, Quarantine.localRowKey(row))),
      }),
      KeyValueStore.KeyValueStore,
      device
    );
    const own = kept.methods ?? [];
    const names = HashSet.fromIterable(Array.map(own, ({ name }) => name));
    const restored: Kept = {
      ...forgetSealing(kept),
      methods: [...own, ...Array.filter(methods, ({ name }) => !HashSet.has(names, name))],
      sealed: Array.filter(kept.sealed ?? [], ({ id }) => id !== sealing.id),
      restoring: [...(kept.restoring ?? []), sealing],
      besideOwed: Array.filter(kept.besideOwed ?? [], ({ id }) => id !== sealing.id),
    };
    yield* save(restored);

    return restored;
  });

  return {
    begin,
    sealReplica,
    sealBeside: (kept, sealing, beside) =>
      Effect.flatMap(sealerFor(kept, sealing), (by) => beside.unsent.seal(kept.identity, by)),
    unwrap: Effect.fnUntraced(function* (kept, { id, methods }, name, key) {
      const method = Array.findFirst(methods, (held) => held.name === name);
      if (Option.isNone(method)) return yield* refused;
      const wrapper = yield* sealerFor(kept, { id, key: Redacted.value(key) });
      const at = wrapKey(name);
      const sealed = yield* Seal.decode(at, method.value.wrapped);
      return yield* wrapper.open(at, sealed).pipe(
        Effect.map((dataKey) => ({ id, key: dataKey })),
        Effect.catchIf(
          ({ reason }) => reason === "Altered",
          () => Effect.fail(refused)
        )
      );
    }),
    reopen,
    saveBegun: (book, { before, after }) => write([...before, bookOp(book), ...after]),
    erase: (identity, works) => write(eraseOps(identity, works)),
  };
};
