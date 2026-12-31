/**
 * Wire round trips over generated messages: every sync-protocol message
 * survives encode, JSON text and decode, and every mirror and host message
 * survives encode, structured clone and decode, as their channels carry them.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as MirrorProtocol from "../MirrorProtocol.js";
import * as Protocol from "../Protocol.js";
import * as Json from "../internal/Json.js";

/** Whether a JSON value holds a `-0`, which JSON text reads back as `0`. */
const hasNegativeZero = (json: Schema.Json): boolean => {
  if (Predicate.isNumber(json)) return Object.is(json, -0);
  if (Array.isArray<Schema.Json>(json)) return json.some(hasNegativeZero);
  if (json === null || Predicate.isString(json) || Predicate.isBoolean(json)) return false;
  return Record.values(json).some(hasNegativeZero);
};

const isJson = Schema.is(Schema.Json);

/**
 * A wire message's round trip through JSON text: encode, stringify, parse,
 * decode. The free-form payloads (`args`, row values) admit values JSON text
 * cannot carry (`undefined`, `NaN`, `-0`), so the messages are drawn from
 * those it can; the protocol's own numeric fields reject them on decode.
 */
const overJson = (name: string, schema: Schema.Codec<unknown, unknown>) => {
  const encode = Schema.encodeSync(schema);
  const carried = Arbitrary.schema(schema).pipe(
    Arbitrary.filter((value) => {
      const encoded = encode(value);
      return isJson(encoded) && !hasNegativeZero(encoded);
    })
  );
  it.effect.prop(name, [carried], ([value]) =>
    Effect.gen(function* () {
      const encoded = yield* Schema.encodeEffect(schema)(value);
      const decoded = yield* Schema.decodeEffect(schema)(Json.parse(Json.stringify(encoded)));
      expect(decoded).toEqual(value);
    })
  );
};

describe("Protocol messages round-trip through JSON text", () => {
  overJson("PushRequest", Protocol.PushRequest);
  overJson("PushResponse", Protocol.PushResponse);
  overJson("PullRequest", Protocol.PullRequest);
  overJson("PullResponse", Protocol.PullResponse);
  overJson("ReadRequest", Protocol.ReadRequest);
  overJson("ReadResponse", Protocol.ReadResponse);
  overJson("Poke", Protocol.Poke);
});

describe("MirrorProtocol messages round-trip through structured clone", () => {
  it.effect.prop("a mirror message", [MirrorProtocol.MirrorMessageSchema], ([value]) =>
    Effect.gen(function* () {
      const encoded = yield* Schema.encodeEffect(MirrorProtocol.MirrorMessageSchema)(value);
      expect(yield* MirrorProtocol.decodeMirrorMessage(structuredClone(encoded))).toEqual(value);
    })
  );

  it.effect.prop("a host message", [MirrorProtocol.HostMessageSchema], ([value]) =>
    Effect.gen(function* () {
      const encoded = yield* Schema.encodeEffect(MirrorProtocol.HostMessageSchema)(value);
      expect(yield* MirrorProtocol.decodeHostMessage(structuredClone(encoded))).toEqual(value);
    })
  );
});

/** A push of one mutation, with fields overridden. */
const mutation = (overrides: { readonly mutationId?: number; readonly createdAt?: number }) => ({
  clientGroupId: "g",
  mutations: [
    { clientId: "c", mutationId: 1, mutator: "m", args: null, createdAt: 0, ...overrides },
  ],
});

/** A `Put` patch op at the given version. */
const put = (version: string | number) => ({
  _tag: "Put",
  collection: "todos",
  id: "1",
  version,
  value: null,
});

describe("Protocol numeric fields", () => {
  const decodesPush = Schema.is(Protocol.PushRequest);

  it("accepts a non-negative integer id and a finite createdAt", () => {
    expect(decodesPush(mutation({ mutationId: 0, createdAt: 1.5 }))).toBe(true);
  });

  it.each([
    ["a negative id", { mutationId: -1 }],
    ["a fractional id", { mutationId: 1.5 }],
    ["a NaN id", { mutationId: Number.NaN }],
    ["an infinite id", { mutationId: Number.POSITIVE_INFINITY }],
    ["a NaN createdAt", { createdAt: Number.NaN }],
    ["an infinite createdAt", { createdAt: Number.NEGATIVE_INFINITY }],
  ])("rejects %s", (_, overrides) => {
    expect(decodesPush(mutation(overrides))).toBe(false);
  });

  it("rejects a non-finite row version and a negative acknowledged id", () => {
    expect(Schema.is(Protocol.PatchOp)(put(3))).toBe(true);
    expect(Schema.is(Protocol.PatchOp)(put(Number.NaN))).toBe(false);
    expect(Schema.is(Protocol.PatchOp)(put(Number.POSITIVE_INFINITY))).toBe(false);
    expect(Schema.is(Protocol.LastMutationIds)({ c: -1 })).toBe(false);
  });
});
