/**
 * The device's list of accounts, as `Accounts` keeps it: one record, so that a
 * change to it is one write.
 *
 * This module is private.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Identity from "../Identity.js";
import { ClientGroupId } from "../Protocol.js";

/** An unlock method that is set up. */
export const Enrolment = Schema.Struct({
  name: Schema.String,
  params: Schema.String,
  /** Its wrapping key, which is only here while the account is not locked. */
  key: Schema.Uint8ArrayFromBase64,
});
/** {@inheritDoc Enrolment} */
export type Enrolment = typeof Enrolment.Type;

/** What one lock sealed, and the copies of its data key that each unlock method opens. */
const SealedWork = Schema.Struct({
  id: Schema.String,
  methods: Schema.Array(
    Schema.Struct({ name: Schema.String, params: Schema.String, wrapped: Schema.String })
  ),
  /** `false` where it holds the unlock methods and nothing else. */
  hasUnsent: Schema.Boolean,
  /** Whether it holds the synced rows too (`ReplicaSeal`). */
  hasRows: Schema.optionalKey(Schema.Boolean),
});
/** {@inheritDoc SealedWork} */
export type SealedWork = typeof SealedWork.Type;

/** The data key of a lock that has not sealed everything yet. */
const Sealing = Schema.Struct({ id: Schema.String, key: Schema.Uint8ArrayFromBase64 });
/** {@inheritDoc Sealing} */
export type Sealing = typeof Sealing.Type;

/** One account's replica. */
const Kept = Schema.Struct({
  identity: Schema.String,
  prefix: Schema.String,
  clientId: Schema.String,
  clientGroupId: ClientGroupId,
  isLocked: Schema.Boolean,
  methods: Schema.optionalKey(Schema.Array(Enrolment)),
  sealed: Schema.optionalKey(Schema.Array(SealedWork)),
  /** A lock begun and not done with the replica: it is finished before anything else. */
  locking: Schema.optionalKey(Sealing),
  /** Locks that were unlocked, whose synced rows are yet to be put back and sealed copies deleted. */
  restoring: Schema.optionalKey(Schema.Array(Sealing)),
  /** Locks done with the replica, but not with what the app keeps beside it. */
  besideOwed: Schema.optionalKey(Schema.Array(Sealing)),
});
/** {@inheritDoc Kept} */
export type Kept = typeof Kept.Type;

/** The device's list of accounts, under {@link BOOK_KEY} in the shared prefix. */
const Book = Schema.Struct({ active: Kept, others: Schema.Array(Kept) });
/** {@inheritDoc Book} */
export type Book = typeof Book.Type;

/** The codec of {@link BOOK_KEY}'s value. */
const BookFromJson = Schema.fromJsonString(Book);

const encode = Schema.encodeSync(BookFromJson);
const decode = Schema.decodeEffect(BookFromJson);

/** The text of a list, as it is stored: it has nothing that cannot be encoded. */
export const written = (book: Book): string => encode(book);

/** The list a stored text holds. */
export const read = (text: string): Effect.Effect<Book, Schema.SchemaError> => decode(text);

/** Where the list is kept. */
export const BOOK_KEY = "accounts";

/** Every account, the active one first. */
export const all = (book: Book): ReadonlyArray<Kept> => [book.active, ...book.others];

/** Whether an account is `identity`'s. */
export const isOf = (identity: Identity.Fingerprint) => (kept: Kept) => kept.identity === identity;

/** The accounts of `book` but `identity`'s. */
export const without = (book: Book, identity: Identity.Fingerprint) =>
  Array.filter(all(book), (kept) => kept.identity !== identity);

/** `book` with `kept` among the ones that are not active, in place of its identity's. */
export const withOther = (book: Book, kept: Kept): Book => ({
  active: book.active,
  others: [...Array.filter(book.others, (other) => other.identity !== kept.identity), kept],
});

/** `book` with `kept` in place of the record of the same identity. */
export const replacing = (book: Book, kept: Kept): Book => {
  const swap = (held: Kept) => (held.identity === kept.identity ? kept : held);
  return { active: swap(book.active), others: Array.map(book.others, swap) };
};
