/**
 * The write rules every path shares (`server/rules.ts`), against the migrated
 * tables: what a cart line, an order and a review may hold, and that the
 * tables refuse a bad quantity or stock on their own.
 */
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { migrate } from "../server/db.js";
import {
  addCartItem,
  maxReviewsPerProduct,
  placeOrder,
  type RuleRejected,
  setCartQty,
  writeReview,
} from "../server/rules.js";

const makeShop = Effect.gen(function* () {
  const context = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
  const sql = Context.get(context, SqlClient);
  yield* migrate.pipe(Effect.provideService(SqlClient, sql));

  /** Run a rule as its caller does, for the detail it refuses with, or `"ok"`. */
  const outcome = <A>(rule: Effect.Effect<A, RuleRejected | SqlError, SqlClient>) =>
    rule.pipe(
      Effect.provideService(SqlClient, sql),
      Effect.as("ok"),
      Effect.catchTag("RuleRejected", ({ detail }) => Effect.succeed(detail))
    );
  const stockOf = (id: string) =>
    Effect.map(
      sql<{ stock: number }>`SELECT stock FROM variants WHERE id = ${id}`,
      (rows) => rows[0]?.stock
    );
  return { sql, outcome, stockOf };
});

const refusedQty = "quantity must be a whole number from 1 to 999";
const badQuantities = [-5, 0, 0.5, 1000, Number.NaN, Number.MAX_VALUE];

it.effect("a cart line's quantity is a whole number in range, however it is written", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, outcome } = yield* makeShop;
      const line = { userId: "u1", id: "ci-1", variantId: "v-01a" };
      expect(yield* outcome(addCartItem({ ...line, qty: 2 }))).toBe("ok");
      yield* Effect.forEach(
        badQuantities,
        (qty) =>
          Effect.gen(function* () {
            expect(yield* outcome(addCartItem({ ...line, id: "ci-2", qty }))).toBe(refusedQty);
            expect(yield* outcome(setCartQty({ ...line, qty }))).toBe(refusedQty);
          }),
        { discard: true }
      );
      expect(yield* sql`SELECT id, qty FROM cartItems`).toEqual([{ id: "ci-1", qty: 2 }]);
      const direct = yield* Effect.exit(sql`UPDATE cartItems SET qty = -1`);
      expect(direct._tag).toBe("Failure");
      const oversold = yield* Effect.exit(sql`UPDATE variants SET stock = -1`);
      expect(oversold._tag).toBe("Failure");
    })
  )
);

it.effect("an order checks each variant's stock against all of its lines together", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { outcome, stockOf } = yield* makeShop;
      const add = (id: string) =>
        outcome(addCartItem({ userId: "u1", id, variantId: "v-01b", qty: 2 }));
      const place = (id: string) =>
        outcome(placeOrder({ userId: "u1", id, createdAt: "2026-07-01T00:00:00Z" }));
      // Three are in stock: each line fits alone, the two together don't.
      expect(yield* add("ci-1")).toBe("ok");
      expect(yield* add("ci-2")).toBe("ok");
      expect(yield* place("o-1")).toBe("insufficient stock for v-01b");
      expect(yield* stockOf("v-01b")).toBe(3);
      expect(yield* outcome(setCartQty({ userId: "u1", id: "ci-2", qty: 1 }))).toBe("ok");
      expect(yield* place("o-1")).toBe("ok");
      expect(yield* stockOf("v-01b")).toBe(0);
    })
  )
);

it.effect("a review is bounded in length, and one person writes a few of each product", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { outcome } = yield* makeShop;
      const review = {
        userId: "u1",
        id: "r-1",
        productId: "p-01",
        authorName: "Ada",
        rating: 5,
        body: "Good.",
        createdAt: "2026-07-01T00:00:00Z",
      };
      const refused = [
        [{ body: "x".repeat(2001) }, "body is longer than 2000 characters"],
        [{ authorName: "x".repeat(101) }, "name is longer than 100 characters"],
        [{ id: "x".repeat(129) }, "id is longer than 128 characters"],
        [{ rating: 4.5 }, "rating out of range"],
        [{ rating: Number.NaN }, "rating out of range"],
        [{ productId: "p-none" }, "unknown product"],
      ] as const;
      yield* Effect.forEach(
        refused,
        ([change, detail]) =>
          Effect.gen(function* () {
            expect(yield* outcome(writeReview({ ...review, ...change }))).toBe(detail);
          }),
        { discard: true }
      );

      yield* Effect.forEach(
        Array.from({ length: maxReviewsPerProduct }, (_, index) => `r-${index}`),
        (id) =>
          Effect.gen(function* () {
            expect(yield* outcome(writeReview({ ...review, id }))).toBe("ok");
          }),
        { discard: true }
      );
      expect(yield* outcome(writeReview({ ...review, id: "r-more" }))).toBe(
        "you have already reviewed this product"
      );
      // An edit of one of them, and another product, are still allowed.
      expect(yield* outcome(writeReview({ ...review, body: "Better." }))).toBe("ok");
      expect(yield* outcome(writeReview({ ...review, id: "r-p2", productId: "p-02" }))).toBe("ok");
    })
  )
);

it.effect("migrating an older database drops cart lines and stock that broke the rules", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
      const sql = Context.get(context, SqlClient);
      yield* sql`CREATE TABLE cartItems (
        id TEXT PRIMARY KEY, userId TEXT NOT NULL, variantId TEXT NOT NULL, qty INTEGER NOT NULL
      )`;
      yield* sql`INSERT INTO cartItems (id, userId, variantId, qty)
        VALUES ('ok', 'u1', 'v-01a', 2), ('negative', 'u1', 'v-01a', -5), ('half', 'u1', 'v-01a', 0.5)`;
      yield* migrate.pipe(Effect.provideService(SqlClient, sql));
      expect(yield* sql`SELECT id, qty FROM cartItems`).toEqual([{ id: "ok", qty: 2 }]);
    })
  )
);

it.effect("a review is signed with the account's name and dated no later than now", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, outcome } = yield* makeShop;
      // Better Auth's own table, by the columns the server reads.
      yield* sql`CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL)`;
      yield* sql`INSERT INTO "user" (id, name, email) VALUES
        ('u1', 'Ada', 'ada@example.com'), ('u2', 'bob@example.com', 'bob@example.com')`;
      const stored = (id: string) =>
        Effect.map(
          sql<{ authorName: string; body: string; createdAt: string }>`
            SELECT authorName, body, createdAt FROM reviews WHERE id = ${id}`,
          (rows) => rows[0]!
        );
      const review = {
        userId: "u1",
        id: "r-1",
        productId: "p-01",
        authorName: "Grace",
        rating: 5,
        body: "Good.",
        createdAt: "2026-07-01T00:00:00.000Z",
      };
      // Written offline a while ago: the date stands, the name does not.
      expect(yield* outcome(writeReview(review))).toBe("ok");
      expect(yield* stored("r-1")).toEqual({
        authorName: "Ada",
        body: "Good.",
        createdAt: "2026-07-01T00:00:00.000Z",
      });
      // An edit changes neither.
      const edit = { ...review, body: "Better.", createdAt: "2026-07-02T00:00:00.000Z" };
      expect(yield* outcome(writeReview(edit))).toBe("ok");
      expect(yield* stored("r-1")).toEqual({
        authorName: "Ada",
        body: "Better.",
        createdAt: "2026-07-01T00:00:00.000Z",
      });
      // A date to come, or no date at all, would sort above every other review.
      yield* Effect.forEach(
        ["9999-01-01T00:00:00.000Z", "zzzz"],
        (createdAt, index) =>
          Effect.gen(function* () {
            const id = `r-late-${index}`;
            expect(yield* outcome(writeReview({ ...review, id, createdAt }))).toBe("ok");
            expect(Date.parse((yield* stored(id)).createdAt)).toBeLessThanOrEqual(Date.now());
          }),
        { discard: true }
      );
      // An account named after its email address does not publish it.
      expect(yield* outcome(writeReview({ ...review, id: "r-2", userId: "u2" }))).toBe("ok");
      expect((yield* stored("r-2")).authorName).toBe("Customer");
    })
  )
);
