/**
 * Effect UI's host signals, for the Legation adapters that take them, so the
 * engine and Effect UI's query cache agree on when the page is online and
 * visible.
 */
import * as Effect from "effect/Effect";
import { Query } from "effect/ui";

/** The host signals, in the shape `withBrowserConnectivity`'s options take them. */
export interface Signals {
  /** Whether the host is online: Effect UI's `Query.Connectivity`. */
  readonly online: Query.Signal;
  /** Whether the host is visible: Effect UI's `Query.Visibility`. */
  readonly visible: Query.Signal;
}

/**
 * The host signals in context, Effect UI's `Query.Connectivity` and
 * `Query.Visibility`, for `@thomasfosterau/legation-browser`'s
 * `withBrowserConnectivity`:
 *
 * ```ts
 * const transport = yield* withBrowserConnectivity(carrier, yield* HostSignals.current);
 * ```
 *
 * Where nothing provides them (a server, a service worker) both read always
 * `true`, so leave them out there and let the navigator probe serve.
 */
export const current: Effect.Effect<Signals> = Effect.all(
  {
    online: Query.Connectivity,
    visible: Query.Visibility,
  },
  { concurrency: 1 }
);
