/**
 * A passkey as an unlock method (ADR-0050) in real Chromium, with a virtual authenticator and no
 * network: what a stand-in for `navigator.credentials` could not show.
 */
import { expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProbePage, probe } from "./browser/harness.js";
import { TestFailure } from "./test-failure.js";

const attempt = <A>(evaluate: () => Promise<A>) =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) => new TestFailure({ message: String(cause) }),
  });

/** The page's one authenticator, for as long as the scope, and the page offline. */
const authenticator = Effect.fnUntraced(function* (options: { readonly hasPrf: boolean }) {
  const page = yield* ProbePage;
  const devtools = yield* attempt(() => page.context().newCDPSession(page));
  yield* attempt(() => devtools.send("WebAuthn.enable"));
  yield* Effect.acquireRelease(
    attempt(() =>
      devtools.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          ctap2Version: "ctap2_1",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
          ...options,
        },
      })
    ),
    ({ authenticatorId }) =>
      Effect.ignore(
        attempt(() => devtools.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }))
      )
  );
  yield* Effect.acquireRelease(
    attempt(() => page.context().setOffline(true)),
    () => Effect.ignore(attempt(() => page.context().setOffline(false)))
  );
});

const Opened = Schema.Struct({
  before: Schema.Int,
  released: Schema.Int,
  after: Schema.Int,
  isOutputStored: Schema.Boolean,
  isReadable: Schema.Boolean,
});

layer(ProbePage.layer, { timeout: 120_000, excludeTestServices: true })(
  "a passkey in Chromium",
  (it) => {
    it.effect("locks an account and opens it, offline, and is not itself kept", () =>
      Effect.gen(function* () {
        yield* authenticator({ hasPrf: true });
        expect(yield* probe("legation.passkey()", Opened)).toEqual({
          before: 0,
          released: 1,
          after: 1,
          isOutputStored: false,
          isReadable: false,
        });
      }).pipe(Effect.scoped)
    );

    it.effect("is refused as it is set up where its authenticator has no PRF", () =>
      Effect.gen(function* () {
        yield* authenticator({ hasPrf: false });
        expect(yield* probe("legation.passkeyRefusal()", Schema.String)).toBe("Unsupported");
      }).pipe(Effect.scoped)
    );
  }
);
