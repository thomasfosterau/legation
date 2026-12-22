/**
 * The commerce cart converges: two devices of one shopper and a second shopper
 * edit their carts offline and online, restart, and each ends with the cart
 * the server holds for them, through the real SQL handlers and identity seam.
 */
import { describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Simulation } from "@thomasfosterau/legation/testing";
import { migrate } from "../server/db.js";
import { CommerceSync, bindClientGroup, syncLayer } from "../server/runtime.js";
import { myCartItems, mutators, nodes } from "../src/lib/domain.js";

/** Clients 0 and 1 are one shopper's two devices; client 2 is another shopper. */
const users = ["u1", "u1", "u2"] as const;
const userOf = (client: number): string => users[client] ?? "u1";

const server = Effect.gen(function* () {
  const context = yield* Layer.build(
    syncLayer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))
  );
  const sql = Context.get(context, SqlClient);
  yield* Effect.orDie(migrate.pipe(Effect.provideService(SqlClient, sql)));
  yield* Effect.forEach(
    users,
    (user, index) =>
      Effect.orDie(
        bindClientGroup(Simulation.clientGroupId(index), user).pipe(
          Effect.provideService(SqlClient, sql)
        )
      ),
    { discard: true }
  );
  return Context.get(context, CommerceSync).server;
});

/** Two line ids per shopper, so a shopper's devices edit the same lines. */
const line = (client: number) => Schema.Literals([`${userOf(client)}-1`, `${userOf(client)}-2`]);
const user = (client: number) => Schema.Literal(userOf(client));

describe("commerce convergence", () => {
  it.effect("each shopper's devices converge on the server's cart", () =>
    Simulation.check(
      {
        nodes,
        mutations: mutators,
        issue: ["cart/add", "cart/setQty", "cart/remove"],
        server,
        subscriptions: (client) => [myCartItems(userOf(client))],
        args: {
          "cart/add": (client) =>
            Arbitrary.schema(
              Schema.Struct({
                id: line(client),
                userId: user(client),
                variantId: Schema.Literals(["v-01a", "v-02a"]),
                qty: Schema.Literals([1, 2]),
              })
            ),
          "cart/setQty": (client) =>
            Arbitrary.schema(
              Schema.Struct({ id: line(client), userId: user(client), qty: Schema.Literals([1, 3]) })
            ),
          "cart/remove": (client) =>
            Arbitrary.schema(Schema.Struct({ id: line(client), userId: user(client) })),
        },
      },
      { clients: users.length, maxSteps: 30, runs: 25, seed: 949 }
    )
  );
});
