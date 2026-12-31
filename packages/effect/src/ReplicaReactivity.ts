/**
 * ReplicaReactivity
 *
 * Publishes the replica's row changes to `effect/reactivity`'s `Reactivity`
 * service, so data an app still loads outside the replica (an Effect UI query
 * with `reactivityKeys`, a `Reactivity.query` atom) re-runs when the replica
 * changes the rows it depends on. Live reads stay engine streams (ADR-0007).
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Background from "./internal/Background.js";
import * as ClientEngine from "./ClientEngine.js";

/** A collection key with no row ids: the whole collection. */
const noIds: ReadonlyArray<string> = [];

/**
 * The reactivity keys of one revealed change: `{ [collection]: [rowIds] }`,
 * the convention the HTTP cache tags follow. A collection the change touched
 * without naming rows (a rebuild) maps to no ids, which `Reactivity` reads as
 * the whole collection, so every query keyed on it re-runs. A change that may
 * have touched any collection stands for `everything`.
 */
export const keysOf = (
  change: ClientEngine.RevealedChange,
  everything: ReadonlyArray<string> = []
) => ({
  ...Record.fromEntries(
    Array.map(change.collections ?? everything, (collection) => [collection, noIds] as const)
  ),
  ...Record.map(
    Array.groupBy(change.rows, (row) => row.collection),
    (rows): ReadonlyArray<string> => Array.map(rows, (row) => row.id)
  ),
});

/**
 * Publish every change `engine` reveals (a pull, a rebase, an optimistic write
 * or its reversal) to the `Reactivity` service in context, one
 * `Reactivity.invalidate` per change, keyed by {@link keysOf}; a change that
 * may have touched any collection (a reset) stands for every collection the
 * engine's subscriptions read. Optimistic and
 * confirmed changes publish alike, as live reads see both. The changes are
 * subscribed before this returns, and published until the scope closes.
 *
 * Runs where the engine runs: a Client connected to an engine hosted
 * elsewhere (`Client.connect`) publishes nothing of its own, so run this
 * beside the host's engine.
 */
export const publish: (
  engine: ClientEngine.ClientEngine
) => Effect.Effect<void, never, Reactivity.Reactivity | Scope.Scope> = Effect.fn(
  "legation/ReplicaReactivity.publish"
)(function* (engine) {
  const reactivity = yield* Reactivity.Reactivity;
  // Subscribed here, before the fork, so a change revealed between this
  // returning and the forked reader's first pull is not missed.
  const changes = yield* engine.revealedChanges;
  yield* Effect.forkScoped(
    Stream.runForEach(changes, (change) =>
      change.collections !== undefined
        ? reactivity.invalidate(keysOf(change))
        : engine.activeSubscriptions.pipe(
            Effect.flatMap((subsets) =>
              reactivity.invalidate(
                keysOf(change, Array.dedupe(Array.map(subsets, (subset) => subset.collection)))
              )
            )
          )
    ).pipe(Background.reported("ReplicaReactivity: publishing revealed changes"))
  );
});

/**
 * {@link publish} as a layer: the `ClientEngine` in context publishes its
 * changes to the `Reactivity` service in context for the layer's lifetime.
 * Provide `Reactivity.layer` (or Effect UI's) beside it.
 */
export const layer: Layer.Layer<never, never, ClientEngine.ClientEngine | Reactivity.Reactivity> =
  Layer.effectDiscard(Effect.flatMap(Effect.service(ClientEngine.ClientEngine), publish));
