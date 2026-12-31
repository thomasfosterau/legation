/**
 * The public/private auth split over the real stack (SyncServer + SqlBackend
 * over the Effect SQL sqlite client + IdentityResolver from the session cookie):
 *
 * - anonymous clients sync the public catalog and get an EMPTY result — not
 *   an error — for private subsets (the deliberate `allowAll` opt-in against
 *   deny-by-default, plus the empty allow-set for anonymous identity);
 * - a signed-in client syncs exactly its own private rows, and a
 *   subscription for another user's rows yields nothing (client predicates
 *   only narrow what the auth filter allows);
 * - a push claiming another user's id is permanently rejected (identity is
 *   resolved server-side, never from args) and the optimistic row drops on
 *   the next rebase;
 * - `order/place` round-trips: journal → push (server recomputes from the
 *   authoritative cart) → pull (order + items + stock decrement + cleared
 *   cart sync back).
 */
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { SqlClient } from "effect/sql/SqlClient";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Client, ClientStore, Transport } from "@thomasfosterau/legation";
import { ClientEngine, ClientView } from "@thomasfosterau/legation/internal";
import {
  allVariants,
  myCartItems,
  myOrderItems,
  myOrders,
  mutators,
  nodes,
  productPage,
} from "../src/lib/domain.js";
import { migrate } from "../server/db.js";
import { syncLayer } from "../server/runtime.js";
import { credentialsOf, seedSessions } from "./support/sessions.js";

const makeWorld = Effect.fnUntraced(function* () {
  const context = yield* Layer.build(
    syncLayer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))
  );
  const sql = Context.get(context, SqlClient);
  yield* migrate.pipe(Effect.provideService(SqlClient, sql));
  yield* seedSessions(sql, ["u1", "u2"]);

  return { sql, handler: Context.get(context, Transport.ServerHandler) };
});

const makeClient = (
  handler: Transport.ServerHandler,
  clientId: string,
  group: string,
  signedInAs?: string
) =>
  Effect.gen(function* () {
    const clientGroupId = Client.ClientGroupId.make(group);
    const store = yield* ClientStore.makeMemory;
    const transport = yield* Transport.makeInMemory(handler, clientGroupId, {
      credentials: signedInAs === undefined ? Option.none() : credentialsOf(signedInAs),
    });
    const engine = yield* ClientEngine.make({ clientId, clientGroupId, mutators }).pipe(
      Effect.provideService(ClientStore.ClientStore, store),
      Effect.provideService(Transport.ClientTransport, transport)
    );

    // The Client speaks the domain's declarative reads; the engine handle
    // stays for the tests' explicit push/pull.
    return { engine, store, client: Client.fromView(nodes, ClientView.fromEngine(engine)) };
  });

describe("public/private auth split", () => {
  it.effect("anonymous clients sync the catalog; private subsets stay empty", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeWorld();
        const anon = yield* makeClient(handler, "anon", "group-anon");
        yield* anon.client.subscribe(productPage({}));
        yield* anon.client.subscribe(myCartItems("u1"));
        yield* anon.engine.pull;

        const products = yield* anon.client.query(productPage({}));
        expect(products.length).toBeGreaterThan(0);
        expect(yield* anon.client.query(myCartItems("u1"))).toEqual([]);
      })
    )
  );

  it.effect("a signed-in client syncs exactly its own rows; foreign subsets yield nothing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, handler } = yield* makeWorld();
        yield* sql`INSERT INTO cartItems (id, userId, variantId, qty)
          VALUES ('ci-1', 'u1', 'v-01a', 1), ('ci-2', 'u2', 'v-02a', 2)`;

        const { engine, client } = yield* makeClient(handler, "c-u1", "group-u1", "u1");
        yield* client.subscribe(myCartItems("u1"));
        yield* client.subscribe(myCartItems("u2")); // someone else's
        yield* engine.pull;

        const mine = yield* client.query(myCartItems("u1"));
        expect(mine.map((row) => row.id)).toEqual(["ci-1"]);
        // The auth filter AND-ed into the subscription leaves nothing for u2.
        expect(yield* client.query(myCartItems("u2"))).toEqual([]);
      })
    )
  );

  it.effect("knowing someone's client group, with no session or an ended one, gives none of their rows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, handler } = yield* makeWorld();
        yield* sql`INSERT INTO cartItems (id, userId, variantId, qty) VALUES ('ci-1', 'u1', 'v-01a', 1)`;
        const cartOf = (clientId: string, signedInAs?: string) =>
          Effect.gen(function* () {
            const { engine, client } = yield* makeClient(handler, clientId, "group-u1", signedInAs);
            yield* client.subscribe(myCartItems("u1"));
            yield* engine.pull;

            return (yield* client.query(myCartItems("u1"))).map((row) => row.id);
          });
        expect(yield* cartOf("c-u1", "u1")).toEqual(["ci-1"]);
        expect(yield* cartOf("c-stranger")).toEqual([]);
        expect(yield* cartOf("c-u2", "u2")).toEqual([]);

        yield* sql`UPDATE session SET expiresAt = '2020-01-01T00:00:00.000Z' WHERE userId = 'u1'`;
        expect(yield* cartOf("c-expired", "u1")).toEqual([]);
        yield* sql`DELETE FROM session WHERE userId = 'u1'`;
        expect(yield* cartOf("c-revoked", "u1")).toEqual([]);
        // Better Auth has not created its tables yet: everyone is anonymous.
        yield* sql`DROP TABLE session`;
        expect(yield* cartOf("c-early", "u1")).toEqual([]);
      })
    )
  );

  it.live("a push claiming another user's id is permanently rejected", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, handler } = yield* makeWorld();
        const { engine, store, client } = yield* makeClient(handler, "c-u1", "group-u1", "u1");
        yield* client.subscribe(myCartItems("u2"));

        // Client.mutateWithAck resolves with the backend outcome, which only
        // settles on the push — fork it, wait for the journal entry, push,
        // then await the verdict.
        const acknowledged = yield* Effect.forkScoped(
          client.mutateWithAck("cart/add", {
            id: "ci-forged",
            userId: "u2", // forged — the session is u1's
            variantId: "v-01a",
            qty: 1,
          })
        );
        yield* Effect.gen(function* () {
          for (;;) {
            const pending = yield* store.pendingMutations;
            if (pending.length > 0) return;
            yield* Effect.sleep("10 millis");
          }
        }).pipe(Effect.orDie);
        yield* engine.push;
        expect(yield* Fiber.join(acknowledged)).toEqual({
          _tag: "rejected",
          reason: "identity mismatch",
        });

        // Nothing landed server-side.
        const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM cartItems`;
        expect(rows[0]!.n).toBe(0);
      })
    )
  );

  it.live("order/place round-trips: server recomputes, stock decrements, cart clears", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* makeWorld();
        const { engine, client } = yield* makeClient(handler, "c-u1", "group-u1", "u1");
        yield* client.subscribe(myCartItems("u1"));
        yield* client.subscribe(myOrders("u1"));
        yield* client.subscribe(myOrderItems("u1"));
        yield* client.subscribe(allVariants);
        yield* engine.pull;

        yield* client.mutate("cart/add", {
          id: "ci-1",
          userId: "u1",
          variantId: "v-01a",
          qty: 2,
        });
        yield* engine.push;
        yield* engine.pull;

        const cart = (yield* client.query(myCartItems("u1"))).map((row) => row.value);
        expect(cart.map((item) => item.variantId)).toEqual(["v-01a"]);

        yield* client.mutate("order/place", {
          orderId: "o-1",
          userId: "u1",
          createdAt: "2026-07-03T00:00:00Z",
          items: cart.map((item) => ({
            cartItemId: item.id,
            variantId: item.variantId,
            qty: item.qty,
            priceCents: 14900,
          })),
        });
        yield* engine.push;
        yield* engine.pull;

        const orders = (yield* client.query(myOrders("u1"))).map((row) => row.value);
        expect(orders).toHaveLength(1);
        expect(orders[0]!.totalCents).toBe(2 * 14900);
        expect(orders[0]!.status).toBe("placed");
        expect(yield* client.query(myCartItems("u1"))).toEqual([]);
        expect(yield* client.query(myOrderItems("u1"))).toHaveLength(1);

        const variant = (yield* client.query(allVariants)).find((row) => row.id === "v-01a");
        expect(variant?.value.stock).toBe(10); // 12 - 2
      })
    )
  );
});
