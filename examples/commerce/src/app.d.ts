declare global {
  namespace App {
    interface Locals {
      /** The Better Auth session user, when signed in. */
      user: { id: string; name: string; email: string } | undefined;
      /** Their session cookie, as `name=value`, for the sync server to look up. */
      session: string | undefined;
    }
  }
}

export {};
