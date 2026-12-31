/**
 * ClientOwner
 *
 * A client group's id and its client ids are chosen by the client and are no
 * secret, so a mutation-id ledger keyed by them alone lets anyone who learns
 * them push as that client: its next write would then be skipped as a replay.
 * A backend therefore binds each client id to the first signed-in principal
 * (`SyncContext.principal`) that commits a mutation with it, refuses a push under
 * it from anyone else, and reports its ledger to no one else.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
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
export const isError = (error: BackendError): boolean =>
  Predicate.isTagged(error.cause, "ForeignClient");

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
  Array.dedupe(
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

/** Whether `context` may see the ledger of a client that belongs to `owner`: its own, or no one's. */
export const isVisible = (context: SyncContext, owner: Option.Option<string>): boolean =>
  Option.match(owner, {
    onNone: () => true,
    onSome: (principal) => principal === context.principal,
  });

/**
 * A store's step for a client's owner: record the principal as the owner unless
 * the client already has one, in one atomic step, and return the owner it then
 * has. With `None` it records nothing and returns the owner there is.
 */
export type Bind = (
  clientId: string,
  principal: Option.Option<string>
) => Effect.Effect<Option.Option<string>, BackendError>;

/**
 * Check the clients a push names, before anything of the push is stored: fails
 * with {@link make} for one someone else owns. Returns the claims still to be
 * recorded with {@link record}, those of clients no one owns: a push that commits
 * nothing (a replay, a refusal) proves nothing about whose the client is.
 */
export const checkAll = Effect.fnUntraced(function* (
  context: SyncContext,
  mutations: ReadonlyArray<Mutation>,
  bind: Bind
): Effect.fn.Return<HashMap.HashMap<string, string>, BackendError> {
  const open = yield* Effect.forEach(
    claimsOf(context, mutations),
    ({ clientId, principal }) =>
      Effect.gen(function* () {
        const owner = yield* bind(clientId, Option.none());
        yield* check(context, clientId, owner);

        return Option.isSome(owner)
          ? []
          : Array.map(Array.fromOption(principal), (claimed) => [clientId, claimed] as const);
      }),
    { concurrency: 1 }
  );

  return HashMap.fromIterable(Array.flatten(open));
});

/** Record a claim {@link checkAll} left open, once a mutation of the client has committed. */
export const record = (
  context: SyncContext,
  clientId: string,
  principal: string,
  bind: Bind
): Effect.Effect<void, BackendError> =>
  Effect.flatMap(bind(clientId, Option.some(principal)), (owner) =>
    check(context, clientId, owner)
  );
