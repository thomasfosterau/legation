/**
 * The commerce write rules — one statement of each, shared by every write path:
 * the sync mutators' server halves (`handlers.ts`, the app's named
 * intents and the graph-derived `{type}/{operation}` mutations the façade
 * journals), the per-resource `POST` / `DELETE` handlers and the atomic
 * operations endpoint (`jsonapi.ts`). Each path differs only in where the
 * caller and the args come from and in how a {@link RuleRejected} reaches its
 * wire: a `MutationRejected` for a push, an error document for a request.
 *
 * The rules:
 *
 * - **Ownership.** A client id may only name a row the caller already owns:
 *   a resend replaces (or, for an order, returns) it, someone else's row is a
 *   409. The caller is the resolved identity, never a payload field.
 * - **A cart line** names a known variant with stock for its quantity, a whole
 *   number from 1 to `MAX_QTY`. A line already gone deletes as a no-op, so a
 *   resent remove is not a rejection.
 * - **A review** is of a known product, its rating a whole number from 1 to 5
 *   and its text of a bounded length, and one person writes at most
 *   {@link maxReviewsPerProduct} of a product: every visitor reads them. It is
 *   signed with the account's name and never dated ahead of the server's
 *   clock, and an edit changes neither.
 * - **An order** is recomputed from the authoritative cart: its items, total
 *   and the stock it takes all derive server-side, and the cart is emptied.
 *   Its lines' quantities are checked again, and the stock of each variant
 *   against all of its lines together.
 *   An order the caller already placed under the same id is returned
 *   unchanged, so a lost response cannot place it twice.
 *
 * Every rule runs inside the caller's transaction (a push, a batch, or the
 * per-resource handler's own) and reports the rows it wrote, so each path
 * announces them its own way.
 */
import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { MAX_QTY, Qty } from "../src/lib/domain.js";
import { publicName } from "./session.js";

/** A rule's refusal: the status a request answers, and the reason a push records. */
export class RuleRejected extends Data.TaggedError("RuleRejected")<{
  readonly status: 404 | 409 | 422;
  readonly title: string;
  readonly detail: string;
}> {}

/** The rows a rule wrote, by collection — each path's invalidation. */
export type Touched = ReadonlyArray<{ readonly collection: string; readonly ids: ReadonlyArray<string> }>;

export type ReviewRow = {
  id: string;
  productId: string;
  userId: string;
  authorName: string;
  rating: number;
  body: string;
  createdAt: string;
};
export type CartItemRow = { id: string; userId: string; variantId: string; qty: number };
export type OrderRow = {
  id: string;
  userId: string;
  status: string;
  totalCents: number;
  createdAt: string;
};

type Written<Row> = { readonly row: Row; readonly touched: Touched };
type Rule<A> = Effect.Effect<A, RuleRejected | SqlError, SqlClient>;

const reject = (status: RuleRejected["status"], title: string, detail: string) =>
  Effect.fail(new RuleRejected({ status, title, detail }));

/** A client id is free, or already the caller's. */
const ownedOrFree = (
  userId: string,
  existing: { readonly userId: string } | undefined,
  what: string
): Effect.Effect<void, RuleRejected> =>
  existing !== undefined && existing.userId !== userId
    ? reject(409, "Id already in use", `${what} id belongs to another user`)
    : Effect.void;

/** The longest each piece of text a client writes may be, in characters. */
const maxLength = { id: 128, name: 100, body: 2000, createdAt: 40 } as const;

/** The most reviews one person may leave on one product. */
export const maxReviewsPerProduct = 5;

/** Refuse the first of `fields` longer than its {@link maxLength}. */
const checkLengths = (
  title: string,
  fields: { readonly [K in keyof typeof maxLength]?: string }
): Effect.Effect<void, RuleRejected> =>
  Option.match(
    Array.findFirst(
      ["id", "name", "body", "createdAt"] as const,
      (field) => (fields[field]?.length ?? 0) > maxLength[field]
    ),
    {
      onNone: () => Effect.void,
      onSome: (field) =>
        reject(422, title, `${field} is longer than ${maxLength[field]} characters`),
    }
  );

const isQty = Schema.is(Qty);

/** A cart line's quantity is a whole number from 1 to `MAX_QTY`. */
const checkQty = (qty: number): Effect.Effect<void, RuleRejected> =>
  isQty(qty)
    ? Effect.void
    : reject(422, "Cart item rejected", `quantity must be a whole number from 1 to ${MAX_QTY}`);

export const loadReview = (id: string): Rule<ReviewRow | undefined> =>
  Effect.flatMap(SqlClient, (sql) =>
    Effect.map(sql<ReviewRow>`SELECT * FROM reviews WHERE id = ${id}`, (rows) => rows[0])
  );

export const loadCartItem = (id: string): Rule<CartItemRow | undefined> =>
  Effect.flatMap(SqlClient, (sql) =>
    Effect.map(sql<CartItemRow>`SELECT * FROM cartItems WHERE id = ${id}`, (rows) => rows[0])
  );

export const loadOrder = (id: string): Rule<OrderRow | undefined> =>
  Effect.flatMap(SqlClient, (sql) =>
    Effect.map(sql<OrderRow>`SELECT * FROM orders WHERE id = ${id}`, (rows) => rows[0])
  );

const isRating = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })));

/** When a review says it was written, which may be a while ago offline, or now if that is no date or still to come. */
const writtenAt = (claimed: string): string => {
  const now = Date.now();
  const at = Date.parse(claimed);
  return new Date(Number.isNaN(at) || at > now ? now : at).toISOString();
};

/**
 * Write a review authored by the caller, or replace one of theirs: a resend of
 * its create, or an edit.
 */
export const writeReview = (input: Readonly<ReviewRow>): Rule<Written<ReviewRow>> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    if (!isRating(input.rating)) return yield* reject(422, "Review rejected", "rating out of range");
    yield* checkLengths("Review rejected", {
      id: input.id,
      name: input.authorName,
      body: input.body,
      createdAt: input.createdAt,
    });
    const existing = yield* loadReview(input.id);
    yield* ownedOrFree(input.userId, existing, "review");
    const product = yield* sql`SELECT 1 FROM products WHERE id = ${input.productId}`;
    if (product.length === 0) return yield* reject(422, "Review rejected", "unknown product");
    const others = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM reviews
      WHERE userId = ${input.userId} AND productId = ${input.productId} AND id <> ${input.id}`;
    if (others[0]!.n >= maxReviewsPerProduct) {
      return yield* reject(422, "Review rejected", "you have already reviewed this product");
    }
    const authorName =
      existing?.authorName ??
      Option.getOrElse(yield* publicName(input.userId), () => input.authorName);
    const createdAt = existing?.createdAt ?? writtenAt(input.createdAt);
    yield* sql`INSERT OR REPLACE INTO reviews (id, productId, userId, authorName, rating, body, createdAt)
      VALUES (${input.id}, ${input.productId}, ${input.userId}, ${authorName}, ${input.rating}, ${input.body}, ${createdAt})`;

    return {
      row: (yield* loadReview(input.id))!,
      touched: [{ collection: "reviews", ids: [input.id] }],
    };
  });

/** Add a cart line for the caller: a known variant, with stock for the quantity. */
export const addCartItem = (input: {
  readonly userId: string;
  readonly id: string;
  readonly variantId: string;
  readonly qty: number;
}): Rule<Written<CartItemRow>> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* checkLengths("Cart item rejected", { id: input.id });
    yield* checkQty(input.qty);
    const variant = yield* sql<{ stock: number }>`SELECT stock FROM variants WHERE id = ${input.variantId}`;
    if (variant.length === 0) return yield* reject(422, "Cart item rejected", "unknown variant");
    if (variant[0]!.stock < input.qty) {
      return yield* reject(422, "Cart item rejected", "insufficient stock");
    }
    yield* ownedOrFree(input.userId, yield* loadCartItem(input.id), "cart item");
    yield* sql`INSERT OR REPLACE INTO cartItems (id, userId, variantId, qty)
      VALUES (${input.id}, ${input.userId}, ${input.variantId}, ${input.qty})`;

    return {
      row: (yield* loadCartItem(input.id))!,
      touched: [{ collection: "cartItems", ids: [input.id] }],
    };
  });

/**
 * Set the quantity of one of the caller's cart lines, if it is still there.
 * Stock is checked when the order is placed.
 */
export const setCartQty = (input: {
  readonly userId: string;
  readonly id: string;
  readonly qty: number;
}): Rule<Touched> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* checkQty(input.qty);
    yield* sql`UPDATE cartItems SET qty = ${input.qty}
      WHERE id = ${input.id} AND userId = ${input.userId}`;

    return [{ collection: "cartItems", ids: [input.id] }];
  });

/** Set the caller's display name. */
export const updateProfile = (input: {
  readonly userId: string;
  readonly name: string;
}): Rule<Touched> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* checkLengths("Profile rejected", { name: input.name });
    yield* sql`INSERT OR REPLACE INTO profiles (id, name) VALUES (${input.userId}, ${input.name})`;

    return [{ collection: "profiles", ids: [input.userId] }];
  });

/**
 * Remove one of the caller's cart lines. A line already gone is a no-op (a
 * resent remove must not read as a rejection); someone else's is not found.
 */
export const removeCartItem = (input: {
  readonly userId: string;
  readonly id: string;
}): Rule<Touched> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const current = yield* loadCartItem(input.id);
    if (current === undefined) return [];
    if (current.userId !== input.userId) {
      return yield* reject(404, "Cart item not found", `no cart item ${input.id} of yours`);
    }
    yield* sql`DELETE FROM cartItems WHERE id = ${input.id} AND userId = ${input.userId}`;

    return [{ collection: "cartItems", ids: [input.id] }];
  });

/**
 * Place the caller's order from the authoritative cart. The payload's items,
 * status and total are never read: only the id and `createdAt` come from the
 * caller.
 */
export const placeOrder = (input: {
  readonly userId: string;
  readonly id: string;
  readonly createdAt: string;
}): Rule<Written<OrderRow>> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* checkLengths("Order rejected", { id: input.id, createdAt: input.createdAt });
    const existing = yield* loadOrder(input.id);
    yield* ownedOrFree(input.userId, existing, "order");
    if (existing !== undefined) return { row: existing, touched: [] };

    const cart = yield* sql<{
      id: string;
      variantId: string;
      qty: number;
      priceCents: number;
      stock: number;
    }>`SELECT c.id, c.variantId, c.qty, v.priceCents, v.stock
       FROM cartItems c JOIN variants v ON v.id = c.variantId
       WHERE c.userId = ${input.userId}`;
    if (cart.length === 0) return yield* reject(422, "Order rejected", "cart is empty");
    yield* Effect.forEach(cart, (line) => checkQty(line.qty), { discard: true });
    const wanted = (variantId: string) =>
      cart.reduce((sum, line) => (line.variantId === variantId ? sum + line.qty : sum), 0);
    const short = cart.find((line) => line.stock < wanted(line.variantId));
    if (short !== undefined) {
      return yield* reject(422, "Order rejected", `insufficient stock for ${short.variantId}`);
    }
    const total = cart.reduce((sum, line) => sum + line.priceCents * line.qty, 0);
    yield* sql`INSERT INTO orders (id, userId, status, totalCents, createdAt)
      VALUES (${input.id}, ${input.userId}, 'placed', ${total}, ${input.createdAt})`;
    const itemIds = cart.map((_, index) => `${input.id}-${index}`);
    yield* Effect.forEach(
      cart,
      (line, index) =>
        Effect.andThen(
          sql`INSERT INTO orderItems (id, orderId, userId, variantId, qty, priceCents)
            VALUES (${itemIds[index]!}, ${input.id}, ${input.userId}, ${line.variantId}, ${line.qty}, ${line.priceCents})`,
          sql`UPDATE variants SET stock = stock - ${line.qty} WHERE id = ${line.variantId}`
        ),
      { discard: true }
    );
    yield* sql`DELETE FROM cartItems WHERE userId = ${input.userId}`;

    return {
      row: (yield* loadOrder(input.id))!,
      touched: [
        { collection: "orders", ids: [input.id] },
        { collection: "orderItems", ids: itemIds },
        { collection: "cartItems", ids: cart.map((line) => line.id) },
        { collection: "variants", ids: cart.map((line) => line.variantId) },
      ],
    };
  });
