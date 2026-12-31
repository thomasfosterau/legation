/**
 * Where a key-value `ClientStore` keeps what it sets aside for an identity, and
 * how that moves to the replica another account has on the device.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import { StoreError } from "../Errors.js";
import * as Identity from "../Identity.js";
import { Mutation, RowId } from "../Protocol.js";
import * as Json from "./Json.js";

/**
 * A confirmed row as persisted: encoded value + authoritative version. The
 * schema validates the row *envelope* on read; `value` stays `Unknown` and
 * is carried through untouched, so additive schema changes round-trip
 * (ADR-0014: the engine never decodes row values on the read path).
 */
export const StoredRow = Schema.Struct({
  id: RowId,
  version: Schema.Union([Schema.String, Schema.Finite]),
  value: Schema.Unknown,
});

/** {@inheritDoc StoredRow} */
export type StoredRow = typeof StoredRow.Type;

/** A local row and its collection, as one is held. */
export const LocalRow = Schema.Struct({ collection: Schema.String, row: StoredRow });

/** {@inheritDoc LocalRow} */
export type LocalRow = typeof LocalRow.Type;

/** A row's key within what is held. */
export const localRowKey = ({ collection, row }: LocalRow): string =>
  `${collection}\u0000${row.id}`;

/** Where a replica's `Identity.Fingerprint` stamp is persisted. */
export const IDENTITY_KEY = "__identity";

/** The index of fingerprints currently holding a quarantine. */
export const INDEX_KEY = "quarantineIndex";

/**
 * A quarantine's whole body, keyed by the fingerprint it is held under
 * (percent-encoded, since a fingerprint is opaque app-supplied text). Unlike
 * the journal this is a single blob: a quarantine is written once on reset
 * and read once on release, so the per-entry write amplification layout 2
 * exists to avoid never arises.
 */
export const mutationsKey = (fingerprint: Identity.Fingerprint) =>
  `quarantine/${Identity.keySegment(fingerprint)}`;

/** The local rows set aside with a quarantine, as one body too. An older engine never reads it. */
export const rowsKey = (fingerprint: Identity.Fingerprint) =>
  `localQuarantine/${Identity.keySegment(fingerprint)}`;

/** The codec of {@link mutationsKey}'s value. */
export const MutationsFromJson = Schema.fromJsonString(Schema.Array(Mutation));
/** {@inheritDoc MutationsFromJson} */
export type MutationsFromJson = typeof MutationsFromJson.Type;
/** The codec of {@link rowsKey}'s value. */
export const RowsFromJson = Schema.fromJsonString(Schema.Array(LocalRow));
/** {@inheritDoc RowsFromJson} */
export type RowsFromJson = typeof RowsFromJson.Type;
/** The codec of {@link INDEX_KEY}'s value. */
export const IndexFromJson = Schema.fromJsonString(Schema.Array(Schema.String));
/** {@inheritDoc IndexFromJson} */
export type IndexFromJson = typeof IndexFromJson.Type;

/**
 * `held` with `incoming` added, but for the entries already in it: a crash between writing the
 * quarantine and emptying where it came from has the same entries set aside again.
 */
export const appendDistinct = (
  held: ReadonlyArray<Mutation>,
  incoming: ReadonlyArray<Mutation>
): ReadonlyArray<Mutation> => {
  const seen = HashSet.fromIterable(held.map((match) => `${match.clientId}/${match.mutationId}`));
  return [
    ...held,
    ...incoming.filter((match) => !HashSet.has(seen, `${match.clientId}/${match.mutationId}`)),
  ];
};

const failed = (cause: unknown) =>
  new StoreError({ message: "Failed to move what is set aside for an account", cause });

/** The quarantines of the replica whose keys start with `prefix`. */
const under = (all: KeyValueStore.KeyValueStore, prefix: string) => {
  const store = KeyValueStore.prefix(all, prefix);
  const read = <A>(key: string, codec: Schema.Codec<ReadonlyArray<A>, string>) =>
    store.get(key).pipe(
      Effect.flatMap((raw) =>
        raw === undefined ? Effect.succeed<ReadonlyArray<A>>([]) : Schema.decodeEffect(codec)(raw)
      ),
      Effect.mapError(failed)
    );
  // An empty body is no body, as after a release.
  const write = (key: string, value: ReadonlyArray<unknown>) =>
    (Array.isReadonlyArrayEmpty(value)
      ? store.remove(key)
      : store.set(key, Json.stringify(value))
    ).pipe(Effect.mapError(failed));
  return {
    mutations: (identity: Identity.Fingerprint) => read(mutationsKey(identity), MutationsFromJson),
    rows: (identity: Identity.Fingerprint) => read(rowsKey(identity), RowsFromJson),
    /** Replace what is held for `identity`, listed only while there is any. */
    hold: Effect.fnUntraced(function* (
      identity: Identity.Fingerprint,
      mutations: ReadonlyArray<Mutation>,
      rows: ReadonlyArray<LocalRow>
    ) {
      yield* write(mutationsKey(identity), mutations);
      yield* write(rowsKey(identity), rows);
      const others = Array.filter(
        yield* read(INDEX_KEY, IndexFromJson),
        (held) => held !== identity
      );
      const isHeld =
        Array.isReadonlyArrayNonEmpty(mutations) || Array.isReadonlyArrayNonEmpty(rows);
      yield* write(INDEX_KEY, isHeld ? [...others, identity] : others);
    }),
  };
};

/** How many mutations the replica under `prefix` has set aside for `identity`. */
export const count = Effect.fnUntraced(function* (prefix: string, identity: Identity.Fingerprint) {
  const all = yield* KeyValueStore.KeyValueStore;

  return (yield* under(all, prefix).mutations(identity)).length;
});

/** What {@link move} moves. */
export interface Move {
  /** The key prefix of the replica that holds it, and whom it is held for there. */
  readonly from: { readonly prefix: string; readonly identity: Identity.Fingerprint };
  /** The replica to hold it instead, and for whom. */
  readonly to: { readonly prefix: string; readonly identity: Identity.Fingerprint };
  /** Whether the local rows go too, or stay where they are. */
  readonly rows: boolean;
}

/**
 * Move what one replica has set aside to another, to be released when that one next opens for
 * its identity. Written there before it is removed here, so a crash between them only repeats it.
 */
export const move = Effect.fnUntraced(function* ({ from, to, rows }: Move) {
  const all = yield* KeyValueStore.KeyValueStore;
  const source = under(all, from.prefix);
  const target = under(all, to.prefix);
  const mutations = yield* source.mutations(from.identity);
  const held = yield* source.rows(from.identity);
  const moving = rows ? held : [];
  if (Array.isReadonlyArrayEmpty(mutations) && Array.isReadonlyArrayEmpty(moving)) return;
  const already = yield* target.rows(to.identity);
  const taken = HashSet.fromIterable(Array.map(already, localRowKey));
  // A row the target already holds is that account's own: it stands, and the other stays put.
  const [added, staying] = Array.partition(moving, (row) =>
    HashSet.has(taken, localRowKey(row)) ? Result.fail(row) : Result.succeed(row)
  );
  yield* target.hold(to.identity, appendDistinct(yield* target.mutations(to.identity), mutations), [
    ...already,
    ...added,
  ]);
  yield* source.hold(from.identity, [], rows ? staying : held);
});

/** Delete what the replica under `prefix` has set aside for `identity`. */
export const discard = Effect.fnUntraced(function* (
  prefix: string,
  identity: Identity.Fingerprint
) {
  yield* under(yield* KeyValueStore.KeyValueStore, prefix).hold(identity, [], []);
});

/** Set `held` aside for `identity` again, beside what already is: a row held there now stands. */
export const restore = Effect.fnUntraced(function* (
  prefix: string,
  identity: Identity.Fingerprint,
  held: { readonly mutations: ReadonlyArray<Mutation>; readonly rows: ReadonlyArray<LocalRow> }
) {
  const target = under(yield* KeyValueStore.KeyValueStore, prefix);
  const already = yield* target.rows(identity);
  const taken = HashSet.fromIterable(Array.map(already, localRowKey));
  yield* target.hold(identity, appendDistinct(yield* target.mutations(identity), held.mutations), [
    ...already,
    ...Array.filter(held.rows, (row) => !HashSet.has(taken, localRowKey(row))),
  ]);
});
