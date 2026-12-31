/**
 * InvalidArgs
 *
 * The typed failure a Backend raises when a pushed mutation's args fail its
 * mutator's schema. Like {@link UnknownMutator}, the push can never succeed,
 * so the sync server refuses it as `Invalid` instead of `Unavailable`, and the
 * client does not retry it.
 */

import * as Predicate from "effect/Predicate";
import { BackendError } from "./Errors.js";

/** The `cause` of a {@link BackendError} raised for args that fail their mutator's schema. */
export interface Cause {
  readonly _tag: "InvalidArgs";
  readonly mutator: string;
  readonly error: unknown;
}

/**
 * Build the `BackendError` for `mutator`'s args failing its schema with
 * `error`; `detail`, when given, ends the message.
 */
export const make = (mutator: string, error: unknown, detail?: string): BackendError =>
  new BackendError({
    message: `Invalid args for mutator "${mutator}"${detail === undefined ? "" : `: ${detail}`}`,
    cause: { _tag: "InvalidArgs", mutator, error } satisfies Cause,
  });

/**
 * True when `error` is a `BackendError` built by {@link make}, so its `cause` is
 * the typed invalid-args cause, whatever its message says.
 */
export const isError = (error: unknown): boolean => {
  if (!Predicate.isObjectOrArray(error) || !Predicate.isTagged(error, "BackendError")) return false;
  if (!("cause" in error)) return false;
  const cause = error.cause;
  return Predicate.isObjectOrArray(cause) && Predicate.isTagged(cause, "InvalidArgs");
};
