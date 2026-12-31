/**
 * BrowserConnectivity
 *
 * Signals belong at the transport seam, not in core. This layers
 * the browser's connectivity and focus signals onto any `ClientTransport`:
 *
 * - `navigator.onLine` is **combined with the wrapped transport's own status**
 *   (worst of the two wins), so a carrier with real awareness —
 *   `Transport.withInferredStatus`, `withFallback`, a status-aware socket —
 *   keeps its signal, while the browser adds what only it knows (the radio is
 *   off). For carriers that report themselves permanently "connected" (the
 *   plain RPC transport), the navigator signal is the truthful one.
 * - Where there is a `window` (a page), the `online`/`offline` events drive
 *   that signal. A service worker has no `window` and no such events, so there
 *   the signal is a probe instead: `navigator.onLine` is read every
 *   `pollInterval` and a status change is emitted when it flips. The
 *   reconnect edge then reaches the sync loop as it would from an event.
 * - `visibilitychange` to visible surfaces a poke ("pull soon"), so returning
 *   to a tab converges it — the browser analogue of TanStack Query's window
 *   focus refetching.
 *
 * push/pull pass straight through; only `status`, `statusChanges`, and `pokes`
 * are augmented. All listeners and probes are torn down when the scope closes.
 *
 * `statusChanges` has one addition to the combination above: the reconnect
 * edge. Each navigator `disconnected` → `connected` flip emits `connected`
 * once, whatever the carrier reports, in a worker or a window. The sync
 * loop's push and pull therefore run at once, and a carrier that really is
 * down fails that push and backs off as usual. The next change then emits the
 * combined value again, which may read `disconnected`. `status` is not
 * affected: it always reads the worst of the two signals. So `statusChanges` is
 * an edge trigger for the sync loop, not a mirror of `status`: after a
 * reconnect edge it can read `connected` while `status` reads `disconnected`.
 * A connection label should read `status`.
 *
 * Where the context provides Effect UI's `Query.Connectivity` or
 * `Query.Visibility` (or the `online` / `visible` options pass a signal), that
 * signal is followed instead, so the engine and Effect UI's query cache agree
 * on when the page is online and visible. A signal replaces the navigator's
 * events or probe, or the `visibilitychange` listener.
 *
 * Auto-push does not consult this status, by design. A push attempted
 * while `disconnected` goes out anyway: `navigator.onLine` is a hint and can be
 * wrong (it has read `false` while the worker's WebSocket still worked),
 * and a failed push already backs off on its own retry policy. The reconnect
 * edge runs an immediate push and pull, so a journal that a failed push left
 * behind drains as soon as the navigator reports the return, without waiting on
 * the backoff.
 */

import { Transport } from "@thomasfosterau/legation";
import { Defined, type Protocol } from "@thomasfosterau/legation/internal";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Query } from "effect/ui";

/**
 * Options for {@link withBrowserConnectivity}.
 */
export interface BrowserConnectivityOptions {
  /**
   * How often a runtime with no `window` (a service worker) reads
   * `navigator.onLine` to detect a flip, since it has no `online`/`offline`
   * events. Defaults to `"5 seconds"`. The interval bounds how long a
   * reconnect takes to reach the sync loop. Ignored where `window` exists.
   */
  readonly pollInterval?: Duration.Input | undefined;
  /**
   * Whether the host is online, in place of `navigator.onLine` and its
   * events or probe. Read at construction, then followed. Defaults to Effect
   * UI's `Query.Connectivity` when the context provides one.
   */
  readonly online?: Query.Signal | undefined;
  /**
   * Whether the host is visible, in place of `document.visibilityState`.
   * Each change to visible surfaces a poke. Defaults to Effect UI's
   * `Query.Visibility` when the context provides one.
   */
  readonly visible?: Query.Signal | undefined;
}

/**
 * A signal's changes, listened for while the stream runs. With `current`, its
 * value is emitted once it is subscribed, so a change between an earlier read
 * and the subscription is not missed.
 */
const signalChanges = (signal: Query.Signal, current: boolean): Stream.Stream<boolean> =>
  Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const unsubscribe = signal.subscribe((value) => {
          Queue.offerUnsafe(queue, value);
        });
        if (current) Queue.offerUnsafe(queue, signal.get());
        return unsubscribe;
      }),
      (unsubscribe) => Effect.sync(unsubscribe)
    )
  );

/** The global `navigator` when it reports `onLine`, else `None` (SSR, or a runtime without it). */
const globalNavigator = (): Option.Option<Navigator> =>
  Predicate.isObjectOrArray(globalThis.navigator) &&
  Predicate.isBoolean(globalThis.navigator.onLine)
    ? Option.some(globalThis.navigator)
    : Option.none();

/** Current `navigator.onLine` on the global scope, treating a missing navigator as online. */
const navigatorOnline = (): boolean =>
  Option.match(globalNavigator(), { onNone: () => true, onSome: (navigator) => navigator.onLine });

/** The status a navigator reading stands for. */
const toStatus = (online: boolean): Transport.ConnectionStatus =>
  online ? "connected" : "disconnected";

/** The pessimistic combination of two status signals. */
const worst = (
  left: Transport.ConnectionStatus,
  right: Transport.ConnectionStatus
): Transport.ConnectionStatus =>
  left === "disconnected" || right === "disconnected"
    ? "disconnected"
    : left === "connecting" || right === "connecting"
      ? "connecting"
      : "connected";

/**
 * Wrap a `ClientTransport` so its connection status combines
 * `navigator.onLine` with the transport's own signal, and a return-to-visible
 * surfaces a poke. Where there is no `window` (a service worker), the
 * navigator signal is probed every `pollInterval` instead of listened for.
 * Scoped: the navigator listener or probe is torn down when the scope closes;
 * the visibility listener is on while `pokes` is consumed.
 */
export const withBrowserConnectivity: (
  transport: Transport.ClientTransport,
  options?: BrowserConnectivityOptions
) => Effect.Effect<Transport.ClientTransport, never, Scope.Scope> = Effect.fn(
  "legation-browser/BrowserConnectivity.withBrowserConnectivity"
)(function* (transport, options = {}) {
  // Absent outside a window context (a service worker, SSR), whatever the DOM typings say.
  const win: Option.Option<EventTarget> = Option.fromUndefinedOr(globalThis.window);
  const doc: Option.Option<EventTarget & { readonly visibilityState?: string }> =
    Option.fromUndefinedOr(globalThis.document);

  // A raw lookup: the references' defaults (always true) are no signal at all.
  const context = yield* Effect.context();
  const onlineSignal = Option.fromUndefinedOr(
    options.online ?? Context.getOrUndefined(context, Query.Connectivity)
  );
  const visibleSignal = Option.fromUndefinedOr(
    options.visible ?? Context.getOrUndefined(context, Query.Visibility)
  );

  // Read once, at construction: the initial status and the probe's baseline
  // are the same reading.
  const initialOnline = Option.match(onlineSignal, {
    onNone: navigatorOnline,
    onSome: (signal) => signal.get(),
  });
  const status = yield* SubscriptionRef.make<Transport.ConnectionStatus>(
    initialOnline ? "connected" : "disconnected"
  );

  const follow = (flips: Stream.Stream<Transport.ConnectionStatus>) =>
    // Started at once, so a listener is on before this returns.
    Effect.forkScoped(
      Stream.runForEach(flips, (next) => SubscriptionRef.set(status, next)),
      { startImmediately: true }
    );

  if (Option.isSome(onlineSignal)) {
    // The host's signal replaces the navigator's events and probe.
    yield* follow(signalChanges(onlineSignal.value, true).pipe(Stream.map(toStatus)));
  } else if (Option.isSome(win)) {
    // One fibre per event: a single `fromEventListener` registers its
    // listener synchronously, which a `Stream.merge` of the two would not.
    yield* follow(Stream.fromEventListener(win.value, "online").pipe(Stream.as("connected")));
    yield* follow(Stream.fromEventListener(win.value, "offline").pipe(Stream.as("disconnected")));
  } else if (Option.isSome(globalNavigator())) {
    // No window, so no online/offline events: probe the navigator for a flip.
    // A reading is emitted only when it differs from the last one, the
    // construction-time reading included, so an unchanged reading emits nothing.
    yield* follow(
      Stream.concat(
        Stream.succeed(initialOnline),
        Stream.fromEffectSchedule(
          Effect.sync(navigatorOnline),
          Schedule.spaced(options.pollInterval ?? "5 seconds")
        )
      ).pipe(Stream.changes, Stream.drop(1), Stream.map(toStatus))
    );
  }

  // A return-to-visible, as a poke; listened for while the pokes are read.
  // The state is read as the stream takes the event, a moment after it fired.
  // A host signal reports only changes, so each `true` it reports is a return.
  const focusPokes: Stream.Stream<Protocol.Poke> = Option.match(visibleSignal, {
    onSome: (signal) =>
      signalChanges(signal, false).pipe(
        Stream.filter((value) => value),
        Stream.as<Protocol.Poke>({ reason: "visibilitychange" })
      ),
    onNone: () =>
      Option.match(doc, {
        onNone: () => Stream.empty,
        onSome: (document) =>
          Stream.fromEventListener(document, "visibilitychange").pipe(
            Stream.filter(() => document.visibilityState === "visible"),
            Stream.as<Protocol.Poke>({ reason: "visibilitychange" })
          ),
      }),
  });

  return {
    ...Defined.fields({ renew: transport.renew }),
    push: transport.push,
    pull: transport.pull,
    pokes: Stream.merge(transport.pokes, focusPokes),
    status: Effect.zipWith(SubscriptionRef.get(status), transport.status, worst),
    // Both sources emit their current value first (the seam's contract), so
    // the combination emits promptly; dedup keeps reconnect triggers calm.
    // The reconnect edge: a navigator flip from `disconnected` to `connected`
    // emits `connected` even if the carrier reads `disconnected`.
    statusChanges: Stream.zipLatest(SubscriptionRef.changes(status), transport.statusChanges).pipe(
      Stream.mapAccum(
        (): Option.Option<Transport.ConnectionStatus> => Option.none(),
        (previousNavigator, [navigatorStatus, transportStatus]) => {
          const reconnect =
            Option.contains(previousNavigator, "disconnected") && navigatorStatus === "connected";
          const emitted = reconnect ? "connected" : worst(navigatorStatus, transportStatus);
          return [Option.some(navigatorStatus), [emitted]] as const;
        }
      ),
      Stream.changesWith((left, right) => left === right)
    ),
  };
});
