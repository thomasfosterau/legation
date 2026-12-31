/**
 * The encryption of a locked account's unsent work (ADR-0050): AES-256-GCM, a
 * fresh nonce for each record, and each record bound to its account and key.
 *
 * This module is private.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Aead from "effect/crypto/Aead";
import type * as CryptoError from "effect/crypto/CryptoError";
import * as Kdf from "effect/crypto/Kdf";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as WebCrypto from "effect/crypto/WebCrypto";
import * as Base64 from "effect/encoding/Base64";
import { SealError } from "../Errors.js";
import type { Fingerprint } from "../Identity.js";
import * as Json from "./Json.js";

type Crypto = Aead.Aead | Kdf.Kdf | SecureRandom.SecureRandom;

const layer: Layer.Layer<Crypto> = Layer.mergeAll(
  Layer.provideMerge(Aead.layerWebCrypto, SecureRandom.layerWebCrypto),
  Kdf.layerWebCrypto
);

/** Run `self` with the cryptography of the `WebCrypto` in context: the runtime's own unless given. */
export const withCrypto = <A, E, R>(
  self: Effect.Effect<A, E, R>
): Effect.Effect<A, E, Exclude<R, Crypto>> =>
  Effect.scoped(
    Effect.flatMap(Layer.build(layer), (crypto) => Effect.provideContext(self, crypto))
  );

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** `text` as UTF-8. */
export const bytesOf = (text: string): Uint8Array => encoder.encode(text);

/** The page cannot encrypt: `crypto.subtle` needs a secure context. */
export const unsupported = (cause?: CryptoError.CryptoError): SealError =>
  new SealError({
    reason: "Unsupported",
    message: "This page cannot encrypt: `crypto.subtle` is missing, which needs a secure context",
    cause,
  });

/** Fails where there is no `crypto.subtle`, which Effect's cryptography dies of. */
export const checkSupport: Effect.Effect<void, SealError> = Effect.flatMap(
  WebCrypto.WebCrypto,
  (crypto) => (crypto?.subtle === undefined ? Effect.fail(unsupported()) : Effect.void)
);

const altered = (key: string) => (cause: unknown) =>
  new SealError({
    reason: "Altered",
    message: `The sealed record "${key}" was altered, or belongs to another account or key`,
    cause,
  });

/** Seals and opens one account's records with one key. */
export interface Sealer {
  /** Names the lock this belongs to, for the keys of what it seals. */
  readonly id: string;
  /** Encrypt `bytes`, to be stored under `key` and opened from there alone. */
  readonly seal: (key: string, bytes: Uint8Array) => Effect.Effect<Uint8Array, SealError>;
  /** Decrypt what {@link Sealer.seal} gave for `key`, or fail as `Altered`. */
  readonly open: (key: string, sealed: Uint8Array) => Effect.Effect<Uint8Array, SealError>;
}

const NONCE_BYTES = 12;
/** The length of a data key and of a wrapping key. */
const KEY_BYTES = 32;

/** A sealer for `identity`'s records under the lock `id`. */
export const sealer = Effect.fnUntraced(function* (options: {
  readonly id: string;
  readonly identity: Fingerprint;
  readonly key: Uint8Array;
}): Effect.fn.Return<Sealer, SealError> {
  const { id, identity } = options;
  yield* checkSupport;
  const services = yield* withCrypto(Effect.context<Aead.Aead | SecureRandom.SecureRandom>());
  const aead = Context.get(services, Aead.Aead);
  const random = Context.get(services, SecureRandom.SecureRandom);
  const secret = yield* Effect.mapError(Aead.key(Aead.aes256Gcm, options.key), unsupported);

  const boundTo = (key: string) => bytesOf(Json.stringify(["legation/seal/1", identity, id, key]));
  return {
    id,
    seal: Effect.fnUntraced(function* (key, bytes) {
      const nonce = yield* random.randomBytes(NONCE_BYTES);
      const sealed = yield* Effect.mapError(
        aead.encrypt(secret, bytes, { nonce, aad: boundTo(key) }),
        unsupported
      );

      const record = new Uint8Array(NONCE_BYTES + sealed.length);
      record.set(nonce);
      record.set(sealed, NONCE_BYTES);
      return record;
    }),
    open: Effect.fnUntraced(function* (key, sealed) {
      if (sealed.length < NONCE_BYTES) return yield* altered(key)(undefined);
      return yield* Effect.mapError(
        aead.decrypt(secret, sealed.subarray(NONCE_BYTES), {
          nonce: sealed.subarray(0, NONCE_BYTES),
          aad: boundTo(key),
        }),
        (error) =>
          error.reason._tag === "DecryptionFailed" ? altered(key)(error) : unsupported(error)
      );
    }),
  };
});

/** A random key, of the length a sealer takes. */
export const randomKey: Effect.Effect<Uint8Array> = Effect.flatMap(
  SecureRandom.SecureRandom,
  (random) => random.randomBytes(KEY_BYTES)
).pipe(withCrypto);

/** Seal `text` for `key`, as text. */
export const sealText = (by: Sealer, key: string, text: string): Effect.Effect<string, SealError> =>
  Effect.map(by.seal(key, bytesOf(text)), encode);

/** Sealed bytes as text. */
export const encode = (sealed: Uint8Array): string => Base64.encode(sealed);

/** The bytes `text` holds in base 64, from the storage key `key`. */
export const decode = (key: string, text: string): Effect.Effect<Uint8Array, SealError> =>
  Effect.mapError(Effect.fromResult(Base64.decode(text)), altered(key));

/** Open what {@link sealText} gave for `key`. */
export const openText = Effect.fnUntraced(function* (by: Sealer, key: string, sealed: string) {
  const bytes = yield* by.open(key, yield* decode(key, sealed));
  return yield* Effect.try({ try: () => decoder.decode(bytes), catch: altered(key) });
});
