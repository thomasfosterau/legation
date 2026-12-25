/**
 * Sign-up/in/out as plain form actions over Better Auth — the app's auth
 * boundary and part of the no-JS baseline. Both run server-side and set the
 * session cookies on the response.
 * The sync engine never sees any of this directly: its `IdentityResolver`
 * looks up the session cookie each request carries (`server/session.ts`).
 */
import type { Actions } from "./$types";
import { fail, redirect } from "@sveltejs/kit";
import { auth, signWith } from "#lib/server/auth.js";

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

const tooMany = "Too many attempts. Wait ten seconds, then try again.";

export const actions: Actions = {
  signup: async (event) => {
    const { email, password, name } = await submitted(event.request);
    const refused = await signWith(event, "sign-up/email", {
      email,
      password,
      name: name === "" ? "Customer" : name,
    });
    if (refused !== undefined) {
      return fail(refused.status, { error: refused.status === 429 ? tooMany : signUpRefused });
    }
    redirect(303, "/");
  },
  signin: async (event) => {
    const { email, password } = await submitted(event.request);
    const refused = await signWith(event, "sign-in/email", { email, password });
    if (refused !== undefined) {
      return fail(refused.status, { error: refused.status === 429 ? tooMany : refused.message });
    }
    redirect(303, "/");
  },
  signout: async ({ request }) => {
    await auth.api.signOut({ headers: request.headers }).catch(() => undefined);
    redirect(303, "/");
  },
};
