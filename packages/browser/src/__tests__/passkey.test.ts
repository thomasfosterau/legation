/** Which answers of an authenticator `Passkey.fromCredential` takes to unlock with. */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Passkey from "../Passkey.js";

const SECRET = new Uint8Array(32).fill(7);
const PRESENT = 0b1;
const VERIFIED = 0b100;

const signIn = (flags: number, first?: BufferSource): Passkey.Assertion => ({
  getClientExtensionResults: () => ({ prf: first === undefined ? {} : { results: { first } } }),
  response: { authenticatorData: new Uint8Array(37).fill(flags, 32, 33).buffer },
});

describe("Passkey.fromCredential", () => {
  it.effect("gives the output, whichever buffer it comes in", () =>
    Effect.gen(function* () {
      const inside = new Uint8Array(40).fill(1);
      inside.set(SECRET, 4);
      const whole = yield* Passkey.fromCredential(signIn(PRESENT | VERIFIED, SECRET.buffer));
      const view = yield* Passkey.fromCredential(
        signIn(PRESENT | VERIFIED, inside.subarray(4, 36))
      );
      expect(Redacted.value(whole)).toEqual(SECRET);
      expect(Redacted.value(view)).toEqual(SECRET);
    })
  );

  it.effect("refuses a sign-in that did not verify the user, whose output is another", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(Passkey.fromCredential(signIn(PRESENT, SECRET)));
      expect(error.reason).toBe("Refused");
    })
  );

  it.effect("refuses the answer to a creation, which a sign-in may not repeat", () =>
    Effect.gen(function* () {
      const created = {
        ...signIn(PRESENT | VERIFIED, SECRET),
        response: { attestationObject: new ArrayBuffer(8) },
      };
      expect((yield* Effect.flip(Passkey.fromCredential(created))).reason).toBe("Refused");
    })
  );
});
