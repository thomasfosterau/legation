/**
 * Client boot
 *
 * `clientRuntime` is the browser half of the SSR flow: hydrate the page's
 * snapshot into the durable store — but only when the store is empty
 * (`Hydration.hydrateIfEmpty`: a repeat visit's durable rows, cookie, and
 * journalled offline mutations are all fresher than the snapshot) — then build
 * the Client over that store.
 *
 * Both halves are core: `Hydration` does the moving of state, `Client.make`
 * does the wiring. This is only the Svelte-shaped assembly of them, producing
 * the `ManagedRuntime` {@link setClientRuntime} expects, so a root layout can
 * hand it straight to context.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import {
  Client,
  ClientStore,
  Hydration,
  type Query,
  type StoreError,
  type Transport,
} from "@thomasfosterau/legation";
import type { ClientRuntime } from "../Runtime.js";

/** Options for {@link clientRuntime}. */
export interface ClientRuntimeOptions extends Omit<Client.MakeOptions, "store" | "transport"> {
  /**
   * Fully-provided client store layer (e.g. `IndexedDbClientStore.layerWindow()`).
   * A store that fails to open is a boot defect, like a failed hydration: to
   * recover from the `StoreError` instead, catch it on the layer, as in
   * `IndexedDbClientStore.layerWindow().pipe(Layer.catch(() => ClientStore.layerMemory))`.
   */
  readonly store: Layer.Layer<ClientStore.ClientStore, StoreError>;
  /** Fully-provided transport layer (RPC client, or an in-memory pair in tests). */
  readonly transport: Layer.Layer<Transport.ClientTransport>;
  /** The page's SSR snapshot, hydrated into an empty store before the Client boots. */
  readonly snapshot?: Hydration.Snapshot;
  /** Reads to pin for the runtime's lifetime (the app shell's working set). */
  readonly subscribe?: ReadonlyArray<Query.Read | string>;
}

const hydrated = (
  store: Layer.Layer<ClientStore.ClientStore, StoreError>,
  snapshot: Hydration.Snapshot | undefined,
  options: Hydration.HydrateOptions
): Layer.Layer<ClientStore.ClientStore, StoreError> =>
  snapshot === undefined
    ? store
    : Layer.effect(ClientStore.ClientStore)(
        Effect.gen(function* () {
          const built = yield* ClientStore.ClientStore;
          // A hydration failure is a boot-integrity defect, not a recoverable
          // runtime error — surface it as such.
          yield* Hydration.hydrateIfEmpty(built, snapshot, options).pipe(Effect.orDie);

          return built;
        })
      ).pipe(Layer.provide(store));

/**
 * Build the tab's Client runtime: store (snapshot-hydrated when empty) →
 * transport → `Client.make`, which starts the sync loop itself. Hand the
 * result to `setClientRuntime`, and dispose it when the app tears down.
 */
export const clientRuntime = (options: ClientRuntimeOptions): ClientRuntime => {
  const { store, transport, snapshot, subscribe, ...client } = options;
  return ManagedRuntime.make(
    Layer.effect(Client.Client)(
      Effect.gen(function* () {
        const { client: built } = yield* Client.make(client);
        if (subscribe !== undefined) {
          yield* Effect.forEach(subscribe, (read) => built.subscribe(read), {
            concurrency: 1,
            discard: true,
          }).pipe(Effect.orDie);
        }

        return built;
      })
    ).pipe(
      Layer.provide(transport),
      // A store the app left uncaught is a boot defect (see `ClientRuntimeOptions.store`).
      Layer.provide(
        hydrated(store, snapshot, { collections: client.nodes.collections }).pipe(Layer.orDie)
      )
    )
  );
};
