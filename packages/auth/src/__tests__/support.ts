/** Small helpers the tests share. */
import { assert } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Principal } from "@thomasfosterau/legation-auth";
import { Protocol } from "@thomasfosterau/legation/internal";

/** A deliberate crash, for the tests that make a store, a compile or a header lookup die. */
export class Crash extends Schema.TaggedError<Crash, { readonly brand: unique symbol }>()("Crash", {
  message: Schema.String,
}) {}

/** The success of a result, or a failed assertion naming the failure. */
export const orFail = <A, E>(result: Result.Result<A, E>): A =>
  Result.getOrElse(result, (error) => assert.fail(`expected a success, got ${String(error)}`));

/** The failure of a result, or `undefined` for a success. */
export const failureOf = <A, E>(result: Result.Result<A, E>): E | undefined =>
  Result.match(result, { onSuccess: () => undefined, onFailure: (error) => error });

/** A resolved identity as the principal it is: anything else reads as anonymous. */
export const asPrincipal = (identity: unknown): Principal.Principal =>
  Principal.fromContext({ clientGroupId: Protocol.ClientGroupId.make("test"), identity });

/** Whether `needle` occurs in any string anywhere inside `value` (records and arrays, deeply). */
export const mentions = (value: unknown, needle: string): boolean =>
  Predicate.isString(value)
    ? value.includes(needle)
    : globalThis.Array.isArray(value)
      ? Array.some(value, (inner) => mentions(inner, needle))
      : Predicate.isObject(value)
        ? Array.some(Record.values(value), (inner) => mentions(inner, needle))
        : false;
