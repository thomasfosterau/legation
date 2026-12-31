/**
 * EncodedField
 *
 * Field access on an encoded row value: the stored form, which nothing
 * decodes on read (ADR-0014). This module is private.
 * `effect/no-unknown-returns` is off for this module alone, in the root
 * `vite.config.ts`.
 */

import * as Predicate from "effect/Predicate";

/**
 * Top-level field access on a row value: `undefined` for a non-object row or
 * an absent field, `null` for an explicit null. Evaluation treats the two
 * alike (ADR-0028 rule (b): absent ≡ NULL); accelerated evaluators
 * (`CollectionIndex.ts`) read fields with exactly this function so they bucket
 * the same way `evaluate` does.
 *
 * Over a typed row (a `Collection.StoredOf` row, ADR-0041) it returns the
 * field's type; over an untyped one, `unknown`, because nothing has decoded
 * the row: evaluation compares the field as a raw literal (ADR-0028).
 * `Predicate.fieldValue` re-exports it.
 */
const read = (row: unknown, field: string): unknown =>
  Predicate.isObjectOrArray(row) && Predicate.hasProperty(row, field) ? row[field] : undefined;

/** Field access typed by the row when it is typed, `unknown` otherwise. */
interface FieldValue {
  <Row extends object, K extends keyof Row & string>(row: Row, field: K): Row[K];
  (row: unknown, field: string): unknown;
}

/**
 * Top-level field access on a row value: `undefined` for a non-object row or
 * an absent field, `null` for an explicit null. Evaluation treats the two
 * alike (ADR-0028 rule (b): absent ≡ NULL); accelerated evaluators
 * (`CollectionIndex.ts`) read fields with exactly this function so they bucket
 * the same way `evaluate` does.
 *
 * Over a typed row (a `Collection.StoredOf` row, ADR-0041) it returns the
 * field's type; over an untyped one, `unknown`, because nothing has decoded
 * the row: evaluation compares the field as a raw literal (ADR-0028).
 * `Predicate.fieldValue` re-exports it.
 */

export const fieldValue: FieldValue = read;
