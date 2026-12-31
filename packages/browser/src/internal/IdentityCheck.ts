/**
 * IdentityCheck
 *
 * Whether an engine's replica belongs to whoever is signed in now, for code that
 * runs in a service worker, where the replica may outlive the session.
 *
 * This module is private.
 */
import { type StoreError, TransportError } from "@thomasfosterau/legation";
import type { ClientEngine } from "@thomasfosterau/legation/internal";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import type { IdentitySource } from "../BackgroundSync.js";

/**
 * An exact match only. An app that cannot say who is signed in, an unstamped
 * replica and even the benign sign-in over a signed-out one do not match: a
 * context with no page does not adopt an identity on the user's behalf.
 */
export const matches = (
  engine: ClientEngine.ClientEngine,
  identity: IdentitySource
): Effect.Effect<boolean, StoreError> =>
  Predicate.isSymbol(identity)
    ? Effect.succeed(true)
    : Effect.gen(function* () {
        const current = yield* identity;

        return current !== undefined && (yield* engine.identity) === current;
      });

/** Fail the engine's requests while its replica is not the signed-in user's, for the scope's life. */
export const guard = (
  engine: ClientEngine.ClientEngine,
  identity: IdentitySource
): Effect.Effect<void, never, Scope.Scope> =>
  Predicate.isSymbol(identity)
    ? Effect.void
    : engine.guardRequests(
        matches(engine, identity).pipe(
          Effect.mapError((cause) => new TransportError({ message: cause.message, cause })),
          Effect.filterOrFail(
            (same) => same,
            () =>
              new TransportError({
                message:
                  "The replica does not belong to whoever is signed in now, so nothing is sent; reset it for them",
              })
          ),
          Effect.asVoid
        )
      );
