/**
 * Passkey
 *
 * A passkey as an unlock method for `Accounts` (ADR-0050), through WebAuthn's
 * PRF extension: the authenticator gives the same 32 secret bytes at each use
 * of the passkey, and the wrapping key is derived from them.
 *
 * ```ts
 * // in a page, from a click, once the user has a passkey for this site
 * yield* accounts.addMethod(Passkey.passkey, yield* Passkey.ask());
 * // after a lock, once the account is active again
 * yield* accounts.unlock(Passkey.passkey, yield* Passkey.ask());
 * ```
 *
 * An app that signs in with a passkey needs no prompt of its own: it adds
 * {@link extensions} to the request, and passes the answer to
 * {@link fromCredential}.
 *
 * Not every authenticator can do this. Offer another method beside it.
 */
import { SealError, Unlock } from "@thomasfosterau/legation";
import { Defined } from "@thomasfosterau/legation/internal";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";

/** What a passkey gives at each use: 32 bytes that only its authenticator can work out. */
export type Output = Redacted.Redacted<Uint8Array>;

/**
 * The unlock method: name it in `unlockWith`, beside another, as whoever loses the passkey loses
 * what it locked. An account has one passkey at a time: another one replaces it.
 */
export const passkey: Unlock.Method<Output> = Unlock.fromKey({
  name: "passkey",
  needsAnother: true,
});

/** What the authenticator is asked about. It is the same for everyone: each passkey answers its own. */
const INPUT = new TextEncoder().encode("legation/passkey/1");

/**
 * For the `extensions` of an app's own `navigator.credentials` requests. In `create`, it asks for a
 * passkey that can unlock. In `get`, a sign-in's prompt then gives the {@link Output} too. Such a
 * `get` needs `userVerification: "required"`.
 */
export const extensions: Pick<AuthenticationExtensionsClientInputs, "prf"> = {
  prf: { eval: { first: INPUT } },
};

/** The part of a `PublicKeyCredential` that {@link fromCredential} reads. */
export interface Assertion {
  /** What the authenticator said to {@link extensions}. */
  readonly getClientExtensionResults: () => Pick<AuthenticationExtensionsClientOutputs, "prf">;
  /** The authenticator's signed answer. */
  readonly response: object;
}

const unsupported = (message: string, cause?: unknown) =>
  new SealError({ reason: "Unsupported", message, ...Defined.fields({ cause }) });

const refused = (message: string, cause?: unknown) =>
  new SealError({ reason: "Refused", message, ...Defined.fields({ cause }) });

/** The flags byte follows the 32-byte hash of the site's id. */
const FLAGS_OFFSET = 32;
const USER_VERIFIED = 0b100;

const isBuffer = (value: unknown): value is ArrayBuffer => value instanceof ArrayBuffer;

const isAssertion = (credential: unknown): credential is PublicKeyCredential =>
  credential instanceof PublicKeyCredential;

const bytesOf = (source: BufferSource): Uint8Array<ArrayBuffer> =>
  ArrayBuffer.isView(source)
    ? Uint8Array.from(new Uint8Array(source.buffer, source.byteOffset, source.byteLength))
    : new Uint8Array(source.slice(0));

/**
 * The {@link Output} in the answer to a `navigator.credentials.get` made with {@link extensions}.
 *
 * Fails as `Unsupported` where the authenticator gave none, so a passkey that cannot unlock is found
 * out as it is set up. It takes no answer to `create`: an authenticator may give an output there and
 * none at a sign-in.
 */
export const fromCredential = Effect.fnUntraced(function* (
  credential: Assertion
): Effect.fn.Return<Output, SealError> {
  const { response } = credential;
  if (
    !Predicate.hasProperty(response, "authenticatorData") ||
    !isBuffer(response.authenticatorData)
  ) {
    return yield* refused("Unlock with the answer to a sign-in, not to a new passkey's creation");
  }
  // An authenticator gives another output to someone it did not verify.
  const flags = new Uint8Array(response.authenticatorData)[FLAGS_OFFSET] ?? 0;
  if ((flags & USER_VERIFIED) === 0) {
    return yield* refused('The passkey was used without `userVerification: "required"`');
  }
  const first = credential.getClientExtensionResults().prf?.results?.first;
  if (first === undefined) {
    return yield* unsupported("This passkey cannot unlock: its authenticator gave no PRF output");
  }

  return Redacted.make(bytesOf(first));
});

/** Options for {@link ask}. */
export interface AskOptions {
  /**
   * The passkey to ask for, by its raw id. Unset, the user picks among the ones for this site, and
   * one the authenticator does not list (some security keys') cannot be used.
   */
  readonly credentialId?: BufferSource;
  /** The site the passkey is for, where it is not this page's own host. */
  readonly rpId?: string;
}

/** Nobody checks what is signed here, only the output that comes with it. */
const CHALLENGE = new Uint8Array(32);

const isOneOf = (names: ReadonlyArray<string>) => (cause: unknown) =>
  Predicate.hasProperty(cause, "name") &&
  Predicate.isString(cause.name) &&
  names.includes(cause.name);
const isDeclined = isOneOf(["NotAllowedError", "AbortError"]);

/**
 * Prompt for a passkey of this site and give its {@link Output}. It works offline, in a page and
 * from a user's click; a worker has no prompt. Fails as `Refused` where the user declines.
 */
export const ask = Effect.fn("legation-browser/Passkey.ask")(function* (
  options: AskOptions = {}
): Effect.fn.Return<Output, SealError> {
  const { credentialId, rpId } = options;
  if (!("credentials" in globalThis.navigator)) {
    return yield* unsupported("This page has no `navigator.credentials` to ask for a passkey");
  }
  const allowCredentials =
    credentialId === undefined ? undefined : [{ type: "public-key" as const, id: credentialId }];
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: CHALLENGE,
    userVerification: "required",
    extensions,
    ...Defined.fields({ allowCredentials, rpId }),
  };
  const credential = yield* Effect.tryPromise({
    try: (signal) => globalThis.navigator.credentials.get({ publicKey, signal }),
    catch: (cause) =>
      isDeclined(cause)
        ? refused("The passkey prompt was declined, or ran out of time", cause)
        : unsupported("This page cannot ask for a passkey", cause),
  });
  if (!isAssertion(credential)) return yield* refused("No passkey was used");
  return yield* fromCredential(credential);
});
