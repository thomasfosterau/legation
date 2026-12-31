/**
 * The sync stack both processes share: one `Server.make` (ADR-0022) over
 * the SqlBackend, the public/private auth split, and the identity seam.
 *
 * - Public catalog collections are `allowAll` — the deliberate opt-in for
 *   anonymous readers (deny-by-default holds everywhere else).
 * - Private collections are scoped by an identity predicate: signed-in users
 *   see exactly their rows; anonymous clients get an empty allow-set (the
 *   subscription syncs nothing, and mutators reject).
 * - Identity comes from the request's own session cookie
 *   (`IdentityRequest.credentials`, ADR-0035: the RPC carrier presents the
 *   HTTP or WebSocket upgrade request's headers), looked up in Better Auth's
 *   `session` table (`session.ts`) — never from anything the client says in a
 *   push. The client group id only names a replica: knowing someone's gives
 *   no access to their rows.
 *
 * The invalidation bus is created here and passed INTO `Server.make`, so
 * the polling hint source (ADR-0019 tier 2) publishes into the same bus the
 * server's fan-out listens to, and `server.broadcast` is available to
 * out-of-band writers (the fulfilment worker).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { SqlClient } from "effect/sql/SqlClient";
import { Authorization, type Backend, Predicate, Server, Transport } from "@thomasfosterau/legation";
import { InvalidationBus } from "@thomasfosterau/legation/internal";
import { SqlBackend } from "@thomasfosterau/legation/sql";
import { mutators, privateCollections, publicCollections, registry } from "../src/lib/domain.js";
import { makeExecutor } from "./db.js";
import { makeHandlers, tables } from "./handlers.js";
import { sessionUser } from "./session.js";

/** Identity-scoped filter over the given row field (ADR-0015 allow-set). */
const scopedBy =
  (field: string): Authorization.AuthFilter =>
  (context) =>
    Effect.succeed(
      typeof context.identity === "string"
        ? Predicate.eq(field, context.identity)
        : // Anonymous: an empty allow-set — matches no rows, denies nothing loudly.
          Predicate.isIn(field, [])
    );

export const authPolicy: Authorization.AuthPolicy = Authorization.policy(
  {
    ...Object.fromEntries(publicCollections.map((name) => [name, Authorization.allowAll])),
    ...Object.fromEntries(
      privateCollections.map((name) => [name, scopedBy(name === "profiles" ? "id" : "userId")])
    ),
  },
  // The registry carries each node's filterable set: a client
  // subset over anything the domain did not declare is refused up front.
  { collections: registry }
);

/**
 * The app's Server (handler + broadcast), the bus hint sources share, and
 * the backend the Server evaluates through — exposed so the derived REST
 * handlers read the same tables under the same policy.
 */
export interface CommerceSync {
  readonly server: Server.Server;
  readonly bus: InvalidationBus.InvalidationBus;
  readonly backend: Backend.Backend;
}
export const CommerceSync = Context.Service<CommerceSync>("commerce/CommerceSync");

/**
 * The one server-side object (ADR-0022): `Server.make` over the SqlBackend
 * and the auth seams. CVR storage defaults to per-process memory — a lost
 * cookie degrades to a reset patch (ADR-0008); cross-process writes are
 * covered by the polling hint source publishing into the shared bus.
 */
const commerceSync: Effect.Effect<CommerceSync, never, SqlClient | Scope.Scope> =
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const bus = yield* InvalidationBus.makeInProcess;
    const backend = SqlBackend.make({
      executor: makeExecutor(sql),
      tables,
      mutators: mutators.mutators,
      handlers: makeHandlers(sql),
    });
    const server = yield* Server.make({
      backend,
      auth: {
        policy: authPolicy,
        identity: {
          resolve: ({ credentials }) =>
            sessionUser(credentials.header("cookie")).pipe(
              Effect.provideService(SqlClient, sql),
              // An unreadable session table is a server bug, not an auth verdict.
              Effect.orDie
            ),
        },
      },
      bus,
    });

    return { server, bus, backend };
  });

export const syncLayer: Layer.Layer<
  Transport.ServerHandler | InvalidationBus.InvalidationBus | CommerceSync,
  never,
  SqlClient
> = Layer.mergeAll(
  Layer.effect(Transport.ServerHandler)(Effect.map(CommerceSync, (s) => s.server.handler)),
  Layer.effect(InvalidationBus.InvalidationBus)(Effect.map(CommerceSync, (s) => s.bus))
).pipe(Layer.provideMerge(Layer.effect(CommerceSync)(commerceSync)));
