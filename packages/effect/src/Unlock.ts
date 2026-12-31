/**
 * Unlock
 *
 * What opens a locked account's unsent work (ADR-0050). An **unlock method**
 * turns something its user holds into a 256-bit wrapping key: a recovery code,
 * a passphrase, or whatever an app makes a {@link Method} of.
 *
 * ```ts
 * const code = yield* Unlock.generateRecoveryCode; // show it once
 * yield* accounts.addMethod(Unlock.recoveryCode, code);
 * // after a lock, once the account is active again
 * yield* accounts.unlock(Unlock.recoveryCode, code);
 * ```
 *
 * The server knows nothing of these. **Losing every method loses the unsent
 * work of a locked account**: nobody can recover it.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import * as Digest from "effect/crypto/Digest";
import * as Kdf from "effect/crypto/Kdf";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Defined from "./Defined.js";
import * as Seal from "./internal/Seal.js";
import { SealError } from "./Errors.js";

/** What setting a {@link Method} up gives. */
export interface Enrolled {
  /**
   * What the method needs beside its secret to give the same key again, a salt say. Kept on the
   * device in plain text, so nothing secret goes in it.
   */
  readonly params: string;
  /** The 256-bit wrapping key. */
  readonly key: Redacted.Redacted<Uint8Array>;
}

/**
 * A way to open a locked account. Each has a name of its own, and an account has at most one
 * of a name.
 */
export interface Method<in Secret> {
  /** Names the method in storage: changing it leaves what it sealed with no way in. */
  readonly name: string;
  /**
   * Whether it can be lost through nothing its user did, as a passkey is with its authenticator. An
   * app that offers one alone gets an `UnlockMethodAlone` problem.
   */
  readonly needsAnother?: boolean;
  /** Set the method up with a new secret. */
  readonly enrol: (secret: Secret) => Effect.Effect<Enrolled, SealError>;
  /**
   * The wrapping key again, from the secret and what {@link Enrolled.params} kept. A wrong secret
   * may give a wrong key: it opens nothing.
   */
  readonly open: (
    secret: Secret,
    params: string
  ) => Effect.Effect<Redacted.Redacted<Uint8Array>, SealError>;
}

const KEY_BYTES = 32;
const SALT_BYTES = 16;

const refused = (message: string) => new SealError({ reason: "Refused", message });

/** The params of a method that needs a salt alone, or a salt and a work factor. */
const Salted = Schema.fromJsonString(
  Schema.Struct({
    salt: Schema.Uint8ArrayFromBase64,
    iterations: Schema.optionalKey(Schema.Int),
  })
);
/** The type {@link Salted} decodes to. */
type Salted = typeof Salted.Type;

const unreadable = (cause: unknown) =>
  new SealError({
    reason: "Altered",
    message: "What an unlock method kept on this device cannot be read",
    cause,
  });

/** A method whose key is derived from its secret and a random salt. */
const derived = <Secret>(method: {
  readonly name: string;
  readonly needsAnother?: boolean;
  readonly iterations?: number;
  readonly derive: (
    secret: Secret,
    params: Salted
  ) => Effect.Effect<Uint8Array, SealError, Kdf.Kdf>;
}): Method<Secret> => {
  const { name, derive, iterations, needsAnother } = method;
  return {
    name,
    ...Defined.fields({ needsAnother }),
    enrol: Effect.fn("legation/Unlock.enrol")(function* (secret: Secret) {
      const random = yield* SecureRandom.SecureRandom;
      const salt = yield* random.randomBytes(SALT_BYTES);
      const params: Salted = { salt, ...Defined.fields({ iterations }) };
      const key = yield* derive(secret, params);
      const kept = yield* Effect.orDie(Schema.encodeEffect(Salted)(params));

      return { params: kept, key: Redacted.make(key) };
    }, Seal.withCrypto),
    open: Effect.fn("legation/Unlock.open")(function* (secret: Secret, kept: string) {
      const params = yield* Effect.mapError(Schema.decodeEffect(Salted)(kept), unreadable);

      return Redacted.make(yield* derive(secret, params));
    }, Seal.withCrypto),
  };
};

const deriveWith = Effect.fnUntraced(function* (
  algorithm: Kdf.Algorithm,
  secret: Uint8Array,
  options: { readonly salt: Uint8Array; readonly info?: Uint8Array }
) {
  yield* Seal.checkSupport;
  const kdf = yield* Kdf.Kdf;
  return yield* Effect.mapError(
    kdf.derive(algorithm, secret, { ...options, length: KEY_BYTES }),
    Seal.unsupported
  );
});

/**
 * A method whose secret is already a strong key, such as one an authenticator or an app's own server
 * gives: at least 32 bytes that nobody can guess. The wrapping key is derived from it with
 * HKDF-SHA256 and a salt, so the secret itself is neither used as a key nor kept.
 */
export const fromKey = (
  options: Pick<Method<never>, "name" | "needsAnother">
): Method<Redacted.Redacted<Uint8Array>> => {
  const info = Seal.bytesOf(`legation/unlock/${options.name}/1`);
  return derived({
    ...options,
    derive: Effect.fnUntraced(function* (secret: Redacted.Redacted<Uint8Array>, { salt }: Salted) {
      const bytes = Redacted.value(secret);
      if (bytes.length < KEY_BYTES) {
        return yield* refused(`An unlock key needs at least ${KEY_BYTES} bytes`);
      }
      return yield* deriveWith(Kdf.hkdfSha256, bytes, { salt, info });
    }),
  });
};

/** Crockford's base 32: no `I`, `L`, `O` or `U`, so a code survives being read aloud or copied. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 32 characters of 5 bits: 160 bits, which nobody can guess offline. */
const CODE_LENGTH = 32;

const INFO = Seal.bytesOf("legation/recovery-code/1");

/** The code as it was made, however it was typed. */
const normalizedCode = (code: string): string =>
  code
    .toUpperCase()
    .replaceAll("O", "0")
    .replaceAll(/[IL]/g, "1")
    .replaceAll(/[^0-9A-Z]/g, "");

/**
 * A new recovery code, in groups of four characters. Show it once and have the user keep it: it is
 * not stored.
 */
export const generateRecoveryCode: Effect.Effect<Redacted.Redacted> = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(CODE_LENGTH);

  // 32 divides 256, so every character is as likely as any other.
  const characters = Array.map(Array.fromIterable(bytes), (byte) =>
    CODE_ALPHABET.charAt(byte % 32)
  );
  return Redacted.make(
    Array.map(Array.chunksOf(characters, 4), (group) => group.join("")).join("-")
  );
}).pipe(Seal.withCrypto);

/**
 * Unlock with a code from {@link generateRecoveryCode}. Case, spaces and dashes do not matter.
 * Nobody without the code gets in.
 */
export const recoveryCode: Method<Redacted.Redacted> = derived({
  name: "recovery-code",
  derive: Effect.fnUntraced(function* (code: Redacted.Redacted, { salt }: Salted) {
    const typed = normalizedCode(Redacted.value(code));
    if (typed.length !== CODE_LENGTH) {
      return yield* refused(`A recovery code has ${CODE_LENGTH} letters and digits`);
    }
    return yield* deriveWith(Kdf.hkdfSha256, Seal.bytesOf(typed), { salt, info: INFO });
  }),
});

/** OWASP's figure for PBKDF2 with SHA-256. */
const ITERATIONS = 600_000;

/**
 * Unlock with a passphrase its user chose, through PBKDF2. Whoever copies the sealed data can
 * guess at it offline, so a weak one keeps out only a casual reader: prefer a recovery code, or
 * have the app ask for a strong one.
 */
export const passphrase: Method<Redacted.Redacted> = derived({
  name: "passphrase",
  iterations: ITERATIONS,
  derive: Effect.fnUntraced(function* (
    secret: Redacted.Redacted,
    { salt, iterations = ITERATIONS }: Salted
  ) {
    // Typed on another keyboard, the same characters can come as other code points.
    const typed = Redacted.value(secret).normalize("NFKC");
    if (String.isEmpty(typed)) return yield* refused("A passphrase cannot be empty");
    return yield* deriveWith(Kdf.pbkdf2({ hash: Digest.sha256, iterations }), Seal.bytesOf(typed), {
      salt,
    });
  }),
});
