/**
 * The agent tools' JSON: decoded values become plain JSON with redaction
 * kept, and large results become an outline an agent reads by path.
 */
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { withinBudget, stringify, toJson } from "../internal/json.js";

describe("toJson", () => {
  it("keeps Redacted values hidden at any depth", () => {
    const json = toJson({
      user: { password: Redacted.make("hunter2") },
      tokens: [Redacted.make("t")],
    });
    expect(json).toEqual({
      user: { password: { "~redacted": true } },
      tokens: [{ "~redacted": true }],
    });
    expect(stringify(json)).not.toContain("hunter2");
  });

  it("turns values JSON lacks into JSON and leaves out what it cannot hold", () => {
    expect(
      toJson({
        at: DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-02T03:04:05.000Z")),
        big: 12n,
        infinite: Number.POSITIVE_INFINITY,
        some: Option.some(1),
        none: Option.none(),
        map: new Map([["a", 1]]),
        set: new Set(["x"]),
        missing: undefined,
        call: () => 1,
      })
    ).toEqual({
      at: "2026-01-02T03:04:05.000Z",
      big: "12",
      infinite: "Infinity",
      some: { _tag: "Some", value: 1 },
      none: { _tag: "None" },
      map: [["a", 1]],
      set: ["x"],
    });
  });

  it("marks a cycle instead of following it, but repeats a shared value", () => {
    const shared = { n: 1 };
    const node = { a: shared, b: shared };
    expect(toJson(Object.assign(node, { self: node }))).toEqual({
      a: { n: 1 },
      b: { n: 1 },
      self: "~cycle",
    });
  });
});

describe("withinBudget", () => {
  const big = { rows: [{ id: "1", value: "x".repeat(30_000) }], count: 1 };

  it("outlines a result over the budget, and reads a subtree by path", () => {
    expect(withinBudget(big)).toEqual(
      Result.succeed({
        "~outline": {
          rows: { type: "array", bytes: expect.any(Number), size: 1 },
          count: 1,
        },
        note: expect.stringContaining("pass path"),
      })
    );
    expect(withinBudget(big, ["rows", 0, "id"])).toEqual(Result.succeed("1"));
  });

  it("names the missing key of a path", () => {
    expect(withinBudget(big, ["rows", 3])).toEqual(
      Result.fail('No value at ["rows",3]: 3 is missing')
    );
    expect(withinBudget(big, ["rows", "first"])).toEqual(
      Result.fail('No value at ["rows","first"]: "first" is missing')
    );
    expect(withinBudget(big, ["count", "n"])).toEqual(
      Result.fail('No value at ["count","n"]: "n" is missing')
    );
  });
});
