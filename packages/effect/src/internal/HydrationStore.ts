import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import type * as Collection from "../Collection.js";
import { ClientStore, freezePending, StoredRow } from "../ClientStore.js";
import { StoreError } from "../Errors.js";
import { Mutation } from "../Protocol.js";

/**
 * One dehydrated row: a {@link StoredRow} tagged with the collection it belongs
 * to, so the flat `rows` array reconstructs the per-collection layout on
 * hydrate. `value` stays `Unknown` (envelope-validated only, ADR-0014).
 */
export const SnapshotRow = Schema.Struct({
  collection: Schema.String,
  ...StoredRow.fields,
});

/**
 * A serialisable capture of a {@link ClientStore}: confirmed rows (flattened
 * with their collection), the pull cookie, the pending-mutation journal, the
 * acknowledged-but-unpulled tail, and each client's mutation id counter.
 * The tail and the counters are optional so a snapshot taken before
 * they existed still loads, as an empty tail and no counters. The schema is
 * the source of truth; {@link Snapshot} is derived from it.
 *
 * The counters are what let a client id be reused across the hydration
 * boundary: once acknowledgements have drained the journal, they are the only
 * record of the ids the backend has already applied, and a hydrated store
 * without them would issue those ids again, which the backend skips as
 * duplicates (a silent lost write).
 */
export const Snapshot = Schema.Struct({
  rows: Schema.Array(SnapshotRow),
  cookie: Schema.optional(Schema.String),
  journal: Schema.Array(Mutation),
  unpulled: Schema.optional(Schema.Array(Mutation)),
  counters: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))
    )
  ),
});

/** The type {@link Snapshot} decodes to. */
export type Snapshot = typeof Snapshot.Type;

/** The type {@link SnapshotRow} decodes to. */
export type SnapshotRow = typeof SnapshotRow.Type;

/**
 * JSON codec for a {@link Snapshot}: `decode` parses a JSON string and validates
 * it in one step (SSR/devtools ingest), `encode` produces the JSON string.
 */
export const SnapshotFromJson = Schema.fromJsonString(Snapshot);

/** The type {@link SnapshotFromJson} decodes to. */
export type SnapshotFromJson = typeof SnapshotFromJson.Type;

const storeError = (message: string) => (cause: unknown) => new StoreError({ message, cause });

/** Options for {@link hydrate} and the functions built on it. */
export interface HydrateOptions {
  /**
   * The client's collections. Given them, every snapshot row is decoded with
   * its collection's row codec before anything is written, and a row that
   * fails, or names a collection not among them, fails the whole hydrate.
   * `Client.make`'s `nodes.collections` is the usual value.
   */
  readonly collections?: Collection.CollectionRegistry | undefined;
}

const issuePaths = SchemaIssue.makeFormatterStandardSchemaV1();

const checkRows = (
  rows: ReadonlyArray<SnapshotRow>,
  collections: Collection.CollectionRegistry
): Effect.Effect<void, StoreError> =>
  Effect.forEach(
    rows,
    ({ collection, id, value }) =>
      Option.match(Option.fromNullishOr(collections.get(collection)), {
        onNone: () =>
          Effect.fail(
            new StoreError({
              message: `Invalid snapshot: row "${id}" is in "${collection}", which the client does not declare`,
            })
          ),
        onSome: (declared) =>
          Schema.decodeUnknownEffect(declared.schema)(value).pipe(
            Effect.mapError((error) => {
              const paths = Array.dedupe(
                Array.map(issuePaths(error.issue).issues, (issue) =>
                  Option.match(
                    Option.filter(Option.fromNullishOr(issue.path), Array.isReadonlyArrayNonEmpty),
                    {
                      onNone: () => "(root)",
                      onSome: (path) => Array.map(path, String).join("."),
                    }
                  )
                )
              );
              return new StoreError({
                message:
                  `Invalid snapshot: row "${id}" of "${collection}" does not match its schema ` +
                  `at ${paths.join(", ")}`,
              });
            })
          ),
      }),
    { concurrency: 1, discard: true }
  );

/**
 * Write a {@link Snapshot} into a {@link ClientStore}: validate it through
 * {@link Snapshot} (so a malformed snapshot fails as a `StoreError`), then
 * put the rows, set the cookie if present, park the unpulled tail, raise the
 * store's mutation counters to the snapshot's, and append the journal, skipping
 * any entry the tail already holds. A snapshot without a tail parks nothing. An
 * outstanding pull release is finished first.
 *
 * The counters are raised, never lowered: a client id reused after
 * hydration continues above every id the snapshot's store had issued, so it
 * never reissues an id the backend has already applied. A snapshot without
 * counters leaves the store's as they are.
 *
 * This is the path for a store with no running engine. Use
 * `ClientEngine.hydrate` when an engine exists so its locks protect the write
 * and its views and indexes reload afterwards. The writes are not atomic.
 */
export const hydrate: (
  store: ClientStore,
  snapshot: Snapshot,
  options?: HydrateOptions
) => Effect.Effect<void, StoreError> = Effect.fn("legation/Hydration.hydrate")(function* (
  store,
  snapshot,
  options = {}
) {
  const decoded = yield* Schema.decodeEffect(Snapshot)(snapshot).pipe(
    Effect.mapError(storeError("Invalid snapshot"))
  );
  if (options.collections !== undefined) yield* checkRows(decoded.rows, options.collections);
  yield* Effect.gen(function* () {
    // An outstanding pull release goes first: its record would re-apply its patch over the
    // snapshot's rows on the next open, so it is finished before the snapshot is written.
    yield* store.finishRelease;
    yield* Effect.forEach(decoded.rows, ({ collection, ...row }) => store.putRow(collection, row), {
      concurrency: 1,
      discard: true,
    });
    if (decoded.cookie !== undefined) yield* store.setCookie(decoded.cookie);
    // The tail's effects are already in the rows, and the next pull releases it.
    if (decoded.unpulled !== undefined) yield* store.parkUnpulled(decoded.unpulled);
    // Once acks drain the journal, the counters are the only record of the ids already applied.
    if (decoded.counters !== undefined) yield* store.raiseMutationCounters(decoded.counters);
    // A snapshot read member by member (a store without `snapshot`) can hold a push acknowledgement's
    // entry in both its journal and its tail, since the two reads are not one state. The tail copy wins:
    // it is not journaled again. The store's tail is read too, since an entry the store already
    // parked can sit in a snapshot's journal; `appendMutation` refuses such an entry, so it must be skipped.
    const parked = HashSet.fromIterable(
      (yield* store.unpulled).map((match) => `${match.clientId}\u0000${match.mutationId}`)
    );
    yield* Effect.forEach(
      decoded.journal,
      (mutation) =>
        Effect.gen(function* () {
          if (HashSet.has(parked, `${mutation.clientId}\u0000${mutation.mutationId}`)) return;
          yield* store.appendMutation(mutation);
        }),
      { concurrency: 1, discard: true }
    );
    // These entries came from another context: whether they were pushed there
    // is unknowable here, so paced compaction must not renumber them.
    yield* freezePending(store);
  });
});
