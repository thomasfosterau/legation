/**
 * The engine host, host-agnostically: the same composition serves mirrors
 * from the service worker (production — see src/service-worker.ts). It only
 * needs a `BroadcastChannel`, so the identical composition also works
 * un-elected on a main thread — that's `@thomasfosterau/legation-browser`'s `ElectedHost`
 * (the shipped no-service-worker fallback, ADR-0010), which wraps this same
 * `ServiceWorkerHost.run` call behind a `navigator.locks` leader election.
 * This app runs the service worker by default (dev included), but
 * `bootElected` below wires the same domain (nodes/mutators/transport) onto
 * `ElectedHost.run` instead — a documented dev-mode toggle (`?host=main` in
 * `+layout.svelte`) so the no-service-worker fallback topology actually gets
 * exercised somewhere, not just unit-tested.
 *
 * Paced mutations — the cart-quantity stepper demo — are wired in
 * *here*, not in the cart page: `Paced.debounce` needs the real
 * `ClientEngine` (`mutateWithAck` + `dropIfPending`), which only exists on
 * this side of the mirror boundary (ADR-0010 — same reason `Undo` isn't
 * usable from a tab in this example either, per `ClientView`'s own doc: "
 * engine-only capabilities... still require the full engine from context").
 * `withPacedCartQty` swaps in a `ClientEngine` whose `mutateWithAck` routes
 * `cart/setQty` through a debounced `PacedMutation` before it ever reaches
 * `EngineHost`, so the cart page keeps calling the ordinary mirror
 * `mutate("cart/setQty", ...)` unchanged — clicking + / − rapidly now
 * collapses to a leading + trailing journal write per cart line instead of
 * one per click. `bootElected` does not wire this in — it demonstrates the
 * plain topology, and a paced elected host is unexercised follow-up.
 *
 * The worker also serves the JSON:API façade (ADR-0029) beside the
 * mirrors: `runHost` starts the host through `ServiceWorkerHost.start` and
 * hands `onStart` what the façade reads — the engine, the registrations the
 * host holds on the tabs' behalf (the only ledger in the worker that knows
 * what the mirrors pinned), and the store's cookie — so
 * `src/service-worker.ts` can build it from `lib/facade.ts`. The host is
 * given `nodes` and `urls` too, so a page with no `Client` can pin a URL
 * (`SubscribeUrl`) and have the façade serve it.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import type { IndexedDb } from "@effect/platform-browser";
import { Client, ClientStore, type Identity, type StoreError, Transport } from "@thomasfosterau/legation";
import { ClientEngine, Paced, RpcTransport } from "@thomasfosterau/legation/internal";
import {
  BrowserConnectivity,
  ElectedHost,
  IndexedDbClientStore,
  ServiceWorkerHost,
} from "@thomasfosterau/legation-browser";
import { JsonApiQuery } from "@thomasfosterau/legation-jsonapi";
import { mutators, nodes, registry, shellReads } from "./domain.js";
import type { CartSetQty } from "./domain.js";

/** The serving host, as the worker's façade needs it. */
export interface StartedHost extends ServiceWorkerHost.Host {
  /** The replica's CVR cookie, for `x-legation-served-at`. */
  readonly cookie: Effect.Effect<string | undefined, StoreError>;
}

/**
 * What the worker relays to its client pages, as the engine finishes each step: a pull has
 * applied (`cookie` is the replica's, after it), a write has been journaled locally, or a push
 * has been acknowledged by the server. The page-side harness waits on these instead of polling.
 */
export type PageSignal =
  | { readonly type: "legation:pull-landed"; readonly cookie: string | undefined }
  /**
   * A pull the server answered: the cookie the request carried, and
   * whether the answer was a reset (a `Clear`). After a snapshot hydration the
   * first one carries the snapshot's cookie and is no reset.
   */
  | { readonly type: "legation:pull-answered"; readonly cookie: string | undefined; readonly reset: boolean }
  | { readonly type: "legation:mutation-journaled"; readonly mutationId: number }
  | { readonly type: "legation:push-completed"; readonly mutations: number };

export interface HostOptions {
  readonly clientGroupId: Client.ClientGroupId;
  /** e.g. `https://sync.example.com` — defaults to the page's own origin. */
  readonly syncOrigin: string;
  readonly clientId: string;
  /** Who is signed in: the replica is theirs, and so are the client ids it pushes under. */
  readonly identity: Identity.Fingerprint;
  readonly indexedDb: Layer.Layer<IndexedDb.IndexedDb>;
  /** What else the worker keeps for one user: its cached pages. */
  readonly identityScoped: ClientEngine.IdentityScoped;
  /** Called once the host serves: the worker installs the façade here. */
  readonly onStart?: (host: StartedHost) => void;
  /** Called for each {@link PageSignal} the engine's events produce, in the order they happen. */
  readonly onSignal?: (signal: PageSignal) => void;
}

/**
 * The standard remote transport (WS primary + HTTP fallback —
 * `RpcTransport.fromOrigin`, the same composition `Client.make`'s
 * `transport: { url }` builds), plus browser connectivity awareness.
 */
const transportLayer = (options: {
  readonly clientGroupId: Client.ClientGroupId;
  readonly syncOrigin: string;
  readonly onSignal?: ((signal: PageSignal) => void) | undefined;
}): Layer.Layer<Transport.ClientTransport> =>
  Layer.effect(Transport.ClientTransport)(
    Effect.gen(function* () {
      const transport = yield* RpcTransport.fromOrigin({
        clientGroupId: options.clientGroupId,
        origin: options.syncOrigin,
      });
      const connected = yield* BrowserConnectivity.withBrowserConnectivity(transport);

      const { onSignal } = options;
      if (onSignal === undefined) return connected;
      // Each answered pull, as `legation:pull-answered`: what the request
      // carried is the evidence that a hydrated replica continues the
      // snapshot's CVR conversation rather than starting over.
      return {
        ...connected,
        pull: (request) =>
          connected.pull(request).pipe(
            Effect.tap((response) =>
              Effect.sync(() =>
                onSignal({
                  type: "legation:pull-answered",
                  cookie: request.cookie,
                  reset: response.patch.some((op) => op._tag === "Clear"),
                })
              )
            )
          ),
      } satisfies Transport.ClientTransport;
    })
  );

/**
 * Wrap `mutateWithAck` so `cart/setQty` routes through a debounced
 * `PacedMutation` keyed by cart-line id, leaving every other mutator
 * untouched. `EngineHost.handleMutate` only uses the returned handle's
 * `acknowledged` to forward a later `MutateSettled`; since a paced call's
 * args may be superseded before ever reaching the backend, there is no
 * single authoritative outcome to report for it — `Effect.never` lets that
 * forwarding fiber sit idle (interrupted with the host's scope) rather than
 * fabricate an outcome the backend never produced. The cart page is
 * unaffected: it already fire-and-forgets `mutate("cart/setQty", ...)`
 * without awaiting an outcome.
 */
const withPacedCartQty = (
  engine: ClientEngine.ClientEngine,
  paced: Paced.PacedMutation
): ClientEngine.ClientEngine => ({
  ...engine,
  mutateWithAck: (mutator, args) =>
    mutator === "cart/setQty"
      ? paced
          .call((args as CartSetQty).id, args)
          .pipe(Effect.map(() => ({ mutationId: -1, acknowledged: Effect.never })))
      : engine.mutateWithAck(mutator, args),
});

/** The raw engine layer over the store in context, wrapped so `cart/setQty` is debounced. */
const pacedEngineLayer = (
  options: HostOptions
): Layer.Layer<ClientEngine.ClientEngine, never, ClientStore.ClientStore> =>
  Layer.effect(ClientEngine.ClientEngine)(
    Effect.gen(function* () {
      const engine = yield* ClientEngine.ClientEngine;
      const paced = yield* Paced.debounce(engine, "cart/setQty", "300 millis");

      return withPacedCartQty(engine, paced);
    })
  ).pipe(
    Layer.provide(
      ClientEngine.layer({
        clientId: options.clientId,
        clientGroupId: options.clientGroupId,
        mutators,
        identityScoped: options.identityScoped,
        syncLoop: { pullInterval: "15 seconds" },
        // The façade's mutation status URLs read settled phases from this map (ADR-0030 §2):
        // keep more of them than the default, so a receipt's ruling outlives a busy session.
        mutationStateRetention: { maxTerminal: 1000 },
      }).pipe(Layer.provide(transportLayer(options)))
    )
  );

/** The durable store, kept in context beside the engine: the façade reads its cookie. */
const storeLayer = (options: HostOptions): Layer.Layer<ClientStore.ClientStore, StoreError> =>
  IndexedDbClientStore.layer({ identity: options.identity }).pipe(Layer.provide(options.indexedDb));

/**
 * Serve mirrors + run the sync loop until the scope closes, telling `onStart` what the façade needs.
 * Fails with the `StoreError` of a store that cannot open, so the worker can report it and retry.
 */
export const runHost = (options: HostOptions): Effect.Effect<never, StoreError> =>
  Effect.gen(function* () {
    const engine = yield* ClientEngine.ClientEngine;
    const store = yield* ClientStore.ClientStore;
    if (options.onSignal !== undefined) {
      const onSignal = options.onSignal;
      const relay = (event: ClientEngine.EngineEvent): Effect.Effect<void, StoreError> => {
        switch (event._tag) {
          case "PullCompleted":
            return store.getCookie.pipe(
              Effect.map((cookie) => onSignal({ type: "legation:pull-landed", cookie }))
            );
          case "MutationJournaled":
            return Effect.sync(() =>
              onSignal({ type: "legation:mutation-journaled", mutationId: event.mutationId })
            );
          case "PushCompleted":
            return Effect.sync(() =>
              onSignal({ type: "legation:push-completed", mutations: event.mutations })
            );
          default:
            return Effect.void;
        }
      };
      // Opened before the host starts, so the sync loop's first events are not missed: an event
      // published before the stream is opened is lost (the reason EngineHost opens its own first).
      const events = yield* Stream.toPull(engine.engineEvents);
      yield* Effect.forkScoped(
        Effect.forever(
          events.pipe(
            Effect.flatMap((batch) =>
              Effect.forEach(batch, (event) => relay(event).pipe(Effect.ignore), { discard: true })
            )
          )
        ).pipe(Effect.ignore)
      );
    }
    const host = yield* ServiceWorkerHost.start({
      identity: currentIdentity(options.identity),
      registry,
      nodes,
      urls: JsonApiQuery.urlReads(nodes),
      // A first visit boots this worker from a tab holding the page's SSR
      // snapshot: over an empty replica, hold the first pull until the
      // tab's offer arrives, so the snapshot wins and the first pull continues
      // from its cookie. A returning visitor's replica is never held.
      hydrationWindow: "3 seconds",
    });
    options.onStart?.({ ...host, cookie: store.getCookie });
    return yield* Effect.never;
  }).pipe(
    Effect.provide(pacedEngineLayer(options).pipe(Layer.provideMerge(storeLayer(options)))),
    Effect.scoped
  );

/**
 * Who is signed in now. The session cookie is HTTP-only, so the server says;
 * offline, the user the page was rendered for stands.
 */
const currentIdentity = (rendered: Identity.Fingerprint): Effect.Effect<Identity.Fingerprint> =>
  Effect.tryPromise(async (signal) => {
    const response = await fetch("/identity", { cache: "no-store", signal });
    const identity: unknown = await response.json();
    return response.ok && typeof identity === "string" ? identity : rendered;
  }).pipe(Effect.orElseSucceed(() => rendered));

export interface ElectedBootOptions {
  readonly clientGroupId: Client.ClientGroupId;
  readonly syncOrigin: string;
  readonly userId: string | undefined;
  readonly identity: Identity.Fingerprint;
}

/**
 * Dev-mode toggle (`?host=main` in `+layout.svelte`): the same
 * domain (nodes/mutators) and transport `runHost` gives the service worker,
 * hosted via `ElectedHost.run`'s `navigator.locks` leader election instead —
 * the shipped no-service-worker fallback (ADR-0010) — so it actually
 * runs somewhere in this repo, not just under `elected-host.test.ts`. One
 * `ManagedRuntime` per tab, holding the SAME `IndexedDbClientStore` a service
 * worker would (same-origin `window`/worker `indexedDB` share storage), so
 * switching the toggle mid-session resumes the same journal/rows/cookie.
 * `role` is purely observational (a debug badge) — resolved once
 * `ElectedHost.run`'s election settles, never read by application logic.
 */
export const bootElected = (
  options: ElectedBootOptions
): {
  readonly runtime: ManagedRuntime.ManagedRuntime<Client.Client, never>;
  readonly role: Stream.Stream<ElectedHost.Role>;
} => {
  let resolveRole: (role: Stream.Stream<ElectedHost.Role>) => void = () => {};
  const rolePromise = new Promise<Stream.Stream<ElectedHost.Role>>((resolve) => {
    resolveRole = resolve;
  });
  const runtime = ManagedRuntime.make(
    Layer.effect(Client.Client)(
      Effect.gen(function* () {
        // A store that cannot open is a boot failure for this dev toggle: the runtime dies with it.
        const elected = yield* ElectedHost.run({
          clientGroupId: options.clientGroupId,
          nodes,
          mutations: mutators,
          registry,
          identity: currentIdentity(options.identity),
          dependencies: Layer.merge(
            transportLayer(options),
            IndexedDbClientStore.layerWindow({ identity: options.identity })
          ),
        }).pipe(Effect.orDie);
        resolveRole(elected.role);
        yield* Effect.forEach(
          shellReads(options.userId),
          (read) => elected.client.subscribe(read),
          { discard: true }
        ).pipe(Effect.orDie);

        return elected.client;
      })
    )
  );
  // Touch the runtime so the election (and the shell subscriptions) start now.
  void runtime.runPromise(Effect.asVoid(Client.Client)).catch(() => undefined);
  return { runtime, role: Stream.unwrap(Effect.promise(() => rolePromise)) };
};
