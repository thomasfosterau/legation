/**
 * Product detail — the naive tier loads the product with its detail edges
 * (`productDetail`: variants and seller included) and its reviews
 * (`productReviews`, newest first) from the JSON:API at their canonical
 * URLs — the reads the page's live hooks subscribe to. A product the read
 * does not match is the page's 404. The no-JS forms write back through the
 * typed client (cart add, review post); signed-out writes bounce to
 * /account.
 */
import type { Actions, PageServerLoad } from "./$types";
import { error, fail, redirect } from "@sveltejs/kit";
import * as Effect from "effect/Effect";
import { productDetail, productReviews } from "../../../lib/domain.js";
import { apiFor, readCollection } from "../../../../server/client.js";
import { productId, variantId } from "../../../../server/jsonapi.js";
import { Product, Review, Seller, Variant } from "../../../lib/resources.js";

export const load = (async ({ locals, params }) => {
  const [detail, reviews] = await Promise.all([
    Effect.runPromise(readCollection(locals.session, Product.collection(), productDetail(params.id))),
    Effect.runPromise(readCollection(locals.session, Review.collection(), productReviews(params.id))),
  ]);
  const product = detail.data[0];
  if (product === undefined) error(404, "no such product");
  const included = detail.included ?? [];
  return {
    product,
    variants: included.filter((resource): resource is typeof Variant.Type => resource.type === "variants"),
    seller: included.find((resource): resource is typeof Seller.Type => resource.type === "sellers"),
    reviews: reviews.data,
  };
}) satisfies PageServerLoad;

/**
 * The name a public review is signed with. An account made without a name once
 * took its email address for one, which must not be published.
 */
const authorName = (user: { readonly name: string; readonly email: string }): string =>
  user.name.trim() === "" || user.name === user.email ? "Customer" : user.name;

export const actions = {
  addToCart: async ({ request, locals }) => {
    if (locals.user === undefined) redirect(303, "/account");
    const api = await Effect.runPromise(apiFor(locals.session));
    const form = await request.formData();
    const variantIdRaw = String(form.get("variantId") ?? "");
    await Effect.runPromise(
      api.cartItems
        .create({
          payload: {
            data: {
              type: "cartItems",
              attributes: { qty: 1 },
              relationships: { variant: { data: { type: "variants", id: variantId(variantIdRaw) } } },
            },
          },
        })
        .pipe(Effect.catchTag("BadRequest", () => Effect.succeed(undefined)))
    );
    redirect(303, "/cart");
  },
  review: async ({ request, locals, params }) => {
    if (locals.user === undefined) redirect(303, "/account");
    const api = await Effect.runPromise(apiFor(locals.session));
    const form = await request.formData();
    const refused = await Effect.runPromise(
      api.reviews.create({
        payload: {
          data: {
            type: "reviews",
            attributes: {
              authorName: authorName(locals.user),
              rating: Number(form.get("rating") ?? 5),
              body: String(form.get("body") ?? ""),
              createdAt: new Date().toISOString(),
            },
            relationships: { product: { data: { type: "products", id: productId(params.id) } } },
          },
        },
      }).pipe(
        Effect.as(undefined),
        Effect.catchTag("BadRequest", ({ detail }) =>
          Effect.succeed(detail ?? "The review was refused.")
        )
      )
    );
    if (refused !== undefined) return fail(400, { error: refused });
    redirect(303, `/product/${params.id}`);
  },
} satisfies Actions;
