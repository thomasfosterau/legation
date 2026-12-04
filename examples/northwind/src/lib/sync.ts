/**
 * Sync world — Northwind Traders
 *
 * The real library pipeline in the page — `Server` (the one server-side
 * object: the protocol handler plus `broadcast`, with in-memory CVR storage
 * and an in-process fan-out bus by default) over a `MemoryBackend`, reached
 * through a loopback transport that can be taken offline, with a durable
 * `localStorage` client store. The backend logs its pushes to `localStorage`
 * too and replays them on boot, so a reload resumes the same journal against
 * the same ledger; one tab at a time holds that storage (a Web Lock), and a
 * second tab waits until the first closes. Reads are public (an internal admin tool), so
 * there's no identity/auth layer — the focus is multi-collection relational
 * sync and optimistic edits.
 *
 * It is assembled as a `Layer` and run by a `ManagedRuntime`: the runtime owns
 * the scope, so the forked sync loop lives exactly as long as the app does.
 *
 * Two mutations read before they write (`product/update`, `order/ship`): the
 * grid sends only the changed fields, and the handler — on both the client
 * overlay and the authoritative backend — looks the current row up via
 * `writer.get`, merges, and puts. That re-runs idempotently on every rebase.
 */

import * as Context from "effect/Context";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import * as ManagedRuntime from "effect/ManagedRuntime";

import * as Schema from "effect/Schema";

import * as Stream from "effect/Stream";
import { KeyValueStore } from "effect/persistence";
import { BrowserKeyValueStore } from "@effect/platform-browser";
import {
  ActivityLog,
  Authorization,
  Backend,
  Client,
  ClientStore,
  MemoryBackend,
  Mutation,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import type { ClientRuntime } from "@thomasfosterau/legation-svelte";
import * as Devtools from "@thomasfosterau/legation-devtools";

import {
  CLIENT_GROUP_ID,
  CLIENT_ID,
  Category,
  Customer,
  Employee,
  Order,
  OrderDetail,
  Product,
  type ProductPatchType,
  Supplier,
  createCategory,
  createCustomer,
  createEmployee,
  createOrder,
  createOrderDetail,
  createProduct,
  createSupplier,
  deleteProduct,
  nodes,
  shellReads,
  shipOrder,
  updateProduct,
} from "./domain";
import * as DurableBackend from "./durable";
import * as seed from "./seed";

export interface World {
  readonly runtime: ClientRuntime;
  /** The `@thomasfosterau/legation-devtools` headless core over this engine + store. */
  readonly devtools: Devtools.DevtoolsCore;
  readonly setOnline: (online: boolean) => Promise<void>;
  /** Connection status: the current value now, then every change. */
  readonly connection: Stream.Stream<Transport.ConnectionStatus>;
}

// ─── Client mutator handlers (optimistic overlay) ────────────────────────────

const clientMutations = Mutation.registry([
  {
    mutator: updateProduct,
    local: (a: ProductPatchType, w) =>
      Effect.flatMap(w.get("products", a.id), (existing) =>
        existing === undefined
          ? Effect.void
          : w.put("products", a.id, {
              ...(existing as Product),
              unitPrice: a.unitPrice,
              unitsInStock: a.unitsInStock,
              discontinued: a.discontinued,
            })
      ),
  },
  { mutator: createProduct, local: (a: Product, w) => w.put("products", a.id, a) },
  { mutator: deleteProduct, local: (a: { id: string }, w) => w.del("products", a.id) },
  { mutator: createCategory, local: (a: Category, w) => w.put("categories", a.id, a) },
  {
    mutator: shipOrder,
    local: (a: { id: string; shippedAt: number }, w) =>
      Effect.flatMap(w.get("orders", a.id), (existing) =>
        existing === undefined
          ? Effect.void
          : w.put("orders", a.id, { ...(existing as Order), shippedAt: a.shippedAt })
      ),
  },
]);

// ─── Backend handlers (authoritative) ────────────────────────────────────────

const backendHandlers = MemoryBackend.validatedHandlers([
  MemoryBackend.handler(updateProduct, (a, w) =>
    Effect.flatMap(w.get("products", a.id), (existing) =>
      existing === undefined
        ? Effect.void
        : w.put("products", a.id, {
            ...(existing as Product),
            unitPrice: a.unitPrice,
            unitsInStock: a.unitsInStock,
            discontinued: a.discontinued,
          })
    )
  ),
  MemoryBackend.handler(createProduct, (a, w) => w.put("products", a.id, a)),
  MemoryBackend.handler(deleteProduct, (a, w) => w.del("products", a.id)),
  MemoryBackend.handler(createCategory, (a, w) => w.put("categories", a.id, a)),
  MemoryBackend.handler(shipOrder, (a, w) =>
    Effect.flatMap(w.get("orders", a.id), (existing) =>
      existing === undefined
        ? Effect.void
        : w.put("orders", a.id, { ...(existing as Order), shippedAt: a.shippedAt })
    )
  ),
  // Seed-only create handlers for the remaining entities.
  MemoryBackend.handler(createSupplier, (a, w) => w.put("suppliers", a.id, a)),
  MemoryBackend.handler(createCustomer, (a, w) => w.put("customers", a.id, a)),
  MemoryBackend.handler(createEmployee, (a, w) => w.put("employees", a.id, a)),
  MemoryBackend.handler(createOrder, (a, w) => w.put("orders", a.id, a)),
  MemoryBackend.handler(createOrderDetail, (a, w) => w.put("orderDetails", a.id, a)),
]);

const authPolicy = Authorization.policy(
  {
    categories: Authorization.allowAll,
    suppliers: Authorization.allowAll,
    products: Authorization.allowAll,
    customers: Authorization.allowAll,
    employees: Authorization.allowAll,
    orders: Authorization.allowAll,
    orderDetails: Authorization.allowAll,
  },
  // The nodes' filterable sets bound what a client may filter or sort by.
  { collections: nodes.collections }
);

// ─── Seed ────────────────────────────────────────────────────────────────────

/** Seed a new backend in one push, so it is one log entry. */
const seedBackend = (backend: Backend.Backend): Effect.Effect<void> => {
  const rows: Array<readonly [mutator: string, args: unknown]> = [
    ...seed.categories.map((row) => ["category/create", Schema.encodeSync(Category)(row)] as const),
    ...seed.suppliers.map((row) => ["supplier/create", Schema.encodeSync(Supplier)(row)] as const),
    ...seed.products.map((row) => ["product/create", Schema.encodeSync(Product)(row)] as const),
    ...seed.customers.map((row) => ["customer/create", Schema.encodeSync(Customer)(row)] as const),
    ...seed.employees.map((row) => ["employee/create", Schema.encodeSync(Employee)(row)] as const),
    ...seed.orders.map((row) => ["order/create", Schema.encodeSync(Order)(row)] as const),
    ...seed.orderDetails.map((row) => ["orderDetail/create", Schema.encodeSync(OrderDetail)(row)] as const),
  ];
  const now = Date.now();
  return backend
    .applyMutations(
      { clientGroupId: Client.ClientGroupId.make("seed") },
      rows.map(([mutator, args], index) => ({
        clientId: "seed",
        mutationId: Client.MutationId.make(index + 1),
        mutator,
        args,
        createdAt: now,
      }))
    )
    // The seed's handlers only put rows, so it cannot fail: a failure is a defect.
    .pipe(Effect.orDie);
};

/** Where the world keeps its durable state, and how it claims it; tests swap both. */
export interface WorldOptions {
  /** The durable storage. Defaults to `localStorage`. */
  readonly storage?: Layer.Layer<KeyValueStore.KeyValueStore>;
  /** The Web Locks that keep the storage to one tab. Defaults to `navigator.locks`. */
  readonly locks?: LockManager;
}

const worldLayer = (options: WorldOptions) =>
  Layer.mergeAll(
    options.storage ?? BrowserKeyValueStore.layerLocalStorage,
    options.locks === undefined
      ? Layer.empty
      : Layer.succeed(DurableBackend.TabLocks, options.locks)
  );

// ─── The rig: the Client, plus what the shell's own controls reach for ───────

interface Rig {
  readonly client: Client.Client;
  readonly devtools: Devtools.DevtoolsCore;
  readonly setOnline: (online: boolean) => Effect.Effect<void>;
  readonly connection: Stream.Stream<Transport.ConnectionStatus>;
}
const Rig = Context.Service<Rig>("northwind/Rig");

const rigLayer = Layer.effect(Rig)(
  Effect.gen(function* () {
    // One tab at a time owns the durable state: a second tab waits here.
    yield* DurableBackend.holdTab("legation-example/northwind");
    const storage = KeyValueStore.prefix(yield* KeyValueStore.KeyValueStore, "northwind/");

    // Server side: the one server-side object over the demo backend, which
    // replays its logged pushes on boot. CVR storage and the fan-out bus stay
    // in memory: a cookie the new server doesn't know degrades to a full pull.
    const { backend } = yield* DurableBackend.make({
      handlers: backendHandlers,
      seed: seedBackend,
    }).pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, storage),
      // The demo cannot run without its storage: a failure here is a boot defect.
      Effect.orDie
    );
    const server = yield* Server.make({ backend, auth: { policy: authPolicy } });

    // A loopback transport that can be taken offline (the devtools' offline
    // action drives the same toggle) + a durable store.
    const transport = yield* Transport.makeInMemory(server.handler, CLIENT_GROUP_ID);
    const store = yield* ClientStore.makeKeyValue({ prefix: "client/" }).pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, storage)
    );

    // `Client.make` builds the engine and forks its sync loop, and hands the
    // engine back with the Client, so the devtools core attaches to it.
    const { client, engine } = yield* Client.make({
      nodes,
      mutations: clientMutations,
      clientId: CLIENT_ID,
      clientGroupId: CLIENT_GROUP_ID,
      store,
      transport,
      // Both legs are opt-in: without `pushDebounce` a journaled mutation
      // waits for a reconnect, a poke, or an explicit push, so an online
      // client would sit on unflushed edits. `pullInterval` is the
      // correctness backstop for when no poke arrives.
      syncLoop: { pushDebounce: "300 millis", pullInterval: "15 seconds" },
    });
    // The activity log the engine records to, for the devtools timeline.
    const log = yield* ActivityLog.MemoryLog;
    // Pin every collection for the tab's lifetime: a screen's `include` only
    // resolves against rows this client has actually synced.
    yield* Effect.forEach(shellReads, (read) => client.subscribe(read), { discard: true }).pipe(
      Effect.orDie
    );

    return {
      client,
      // The devtools headless core: the offline control is the same
      // `setOnline` toggle the banner's own button drives, read back from the
      // status it sets.
      devtools: Devtools.make(engine, store, {
        log,
        collections: nodes.collections,
        client,
        offline: {
          setOffline: (offline) => transport.setOnline(!offline),
          isOffline: Effect.map(transport.status, (status) => status === "disconnected"),
        },
      }),
      setOnline: transport.setOnline,
      connection: Stream.concat(Stream.fromEffect(transport.status), transport.statusChanges),
    };
  })
).pipe(Layer.provide(ActivityLog.layerMemory()));

/**
 * The app layer: the rig, plus the `Client` the rune hooks resolve from
 * context. `provideMerge` keeps both services on one build of the rig.
 */
const appLayer = (options: WorldOptions) =>
  Layer.effect(Client.Client)(Effect.map(Rig, (rig) => rig.client)).pipe(
    Layer.provideMerge(rigLayer),
    Layer.provide(worldLayer(options))
  );

/**
 * Build the world. The `ManagedRuntime` owns the scope for the app's life, and
 * disposing it (or closing the tab) releases the storage to the next tab.
 */
export const createWorld = async (options: WorldOptions = {}): Promise<World> => {
  const runtime = ManagedRuntime.make(appLayer(options));
  const rig = await runtime.runPromise(Rig);
  return {
    runtime,
    devtools: rig.devtools,
    setOnline: (next) => runtime.runPromise(rig.setOnline(next)),
    connection: rig.connection,
  };
};
