/**
 * ClientOwner
 *
 * A client group's id and its client ids are chosen by the client and are no
 * secret, so a mutation-id ledger keyed by them alone lets anyone who learns
 * them push as that client: its next write would then be skipped as a replay.
 * A backend therefore binds each client id to the first signed-in principal
 * (`SyncContext.principal`) that pushes with it, and refuses a push under it
 * from anyone else.
 */

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import type { SyncContext } from "./Backend.js";
import { BackendError } from "./Errors.js";
import * as Identity from "./Identity.js";
import type { Mutation } from "./Protocol.js";

/** The `cause` of a {@link BackendError} raised for a push under another principal's client id. */
export interface Cause {
  readonly _tag: "ForeignClient";
  readonly clientId: string;
}

/** Build the `BackendError` for a push under a client id bound to another principal. */
export const make = (clientId: string): BackendError =>
  new BackendError({
    message:
      `Client ${clientId} belongs to another signed-in user. A client that several people use ` +
      "needs an `identity`, so that each of them pushes under a client id of their own.",
    cause: { _tag: "ForeignClient", clientId } satisfies Cause,
  });

/** True when `error` is a `BackendError` built by {@link make}. */
export const isError = (error: BackendError): boolean => P.isTagged(error.cause, "ForeignClient");

// The client id an engine derives for `Identity.anonymous`. A sign-in may push
// the writes it left pending, and it is back in use after the sign-out, so no
// principal may keep it.
const ANONYMOUS_SUFFIX = `#${Identity.keySegment(Identity.anonymous)}`;

/** A client a push names, and the principal it would belong to: `None` when it may not be bound. */
export interface Claim {
  readonly clientId: string;
  readonly principal: Option.Option<string>;
}

/** The {@link Claim}s a push makes, one per client it names. */
export const claimsOf = (
  context: SyncContext,
  mutations: ReadonlyArray<Mutation>
): ReadonlyArray<Claim> =>
  Arr.dedupe(
    mutations.filter((mutation) => mutation.mutationId > 0).map((mutation) => mutation.clientId)
  ).map((clientId) => ({
    clientId,
    principal: clientId.endsWith(ANONYMOUS_SUFFIX)
      ? Option.none()
      : Option.fromUndefinedOr(context.principal),
  }));

/** Fails with {@link make} when `owner`, the client's, is not the push's principal. */
export const check = (
  context: SyncContext,
  clientId: string,
  owner: Option.Option<string>
): Effect.Effect<void, BackendError> =>
  Option.exists(owner, (principal) => principal !== context.principal)
    ? Effect.fail(make(clientId))
    : Effect.void;

/**
 * Bind the clients a push names, before anything of the push is stored. `bind`
 * records the principal as the client's owner unless it already has one, in one
 * atomic step, and returns the owner the client then has (`None` when the
 * principal is `None` and the client has no owner). Fails with {@link make}
 * for a client someone else owns.
 */
export const bindAll = (
  context: SyncContext,
  mutations: ReadonlyArray<Mutation>,
  bind: (
    clientId: string,
    principal: Option.Option<string>
  ) => Effect.Effect<Option.Option<string>, BackendError>
): Effect.Effect<void, BackendError> =>
  Effect.forEach(
    claimsOf(context, mutations),
    ({ clientId, principal }) =>
      Effect.flatMap(bind(clientId, principal), (owner) => check(context, clientId, owner)),
    { concurrency: 1, discard: true }
  );
