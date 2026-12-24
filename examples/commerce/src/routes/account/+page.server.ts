/**
 * Sign-up/in/out as plain form actions over Better Auth — the app's auth
 * boundary and part of the no-JS baseline. `auth.api.*` runs server-side;
 * the `sveltekitCookies` plugin sets the session cookies on the response.
 * The sync engine never sees any of this directly: its `IdentityResolver`
 * looks up the session cookie each request carries (`server/session.ts`).
 */
import type { Actions } from "./$types";
import { fail, redirect } from "@sveltejs/kit";
import { APIError } from "better-auth";
import { auth } from "#lib/server/auth.js";

const submitted = async (request: Request) => {
  const form = await request.formData();
  return {
    email: String(form.get("email") ?? "").trim(),
    password: String(form.get("password") ?? ""),
    name: String(form.get("name") ?? "").trim(),
  };
};

/**
 * What every refused sign-up says. Better Auth's own message tells a stranger
 * which addresses have an account. An address that is free still signs up at
 * once: a real shop would confirm it by email first, so the two look alike.
 */
const signUpRefused =
  "That account could not be created. Check the details, or sign in if you already have one.";

export const actions: Actions = {
  signup: async ({ request }) => {
    const { email, password, name } = await submitted(request);
    try {
      await auth.api.signUpEmail({
        body: { email, password, name: name === "" ? "Customer" : name },
        headers: request.headers,
      });
    } catch (error) {
      if (error instanceof APIError) return fail(400, { error: signUpRefused });
      throw error;
    }
    redirect(303, "/");
  },
  signin: async ({ request }) => {
    const { email, password } = await submitted(request);
    try {
      await auth.api.signInEmail({ body: { email, password }, headers: request.headers });
    } catch (error) {
      if (error instanceof APIError) return fail(400, { error: error.message });
      throw error;
    }
    redirect(303, "/");
  },
  signout: async ({ request }) => {
    await auth.api.signOut({ headers: request.headers }).catch(() => undefined);
    redirect(303, "/");
  },
};
