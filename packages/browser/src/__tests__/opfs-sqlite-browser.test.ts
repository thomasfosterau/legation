/**
 * The OPFS SQLite store (ADR-0042) in real Chromium: the shared conformance cases over a dedicated
 * worker's OPFS database, beside the IndexedDB store on the same page, and rows that survive the
 * worker that wrote them.
 */
import { describe, expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProbePage, probe } from "./browser/harness.js";

const Outcomes = Schema.Array(
  Schema.Struct({ store: Schema.String, name: Schema.String, failure: Schema.String })
);
const Durable = Schema.Struct({ rows: Schema.Finite, cookie: Schema.UndefinedOr(Schema.String) });

layer(ProbePage.layer, { timeout: 120_000, excludeTestServices: true })(
  "OpfsSqliteClientStore in Chromium",
  (it) => {
    describe("over OPFS in a dedicated worker", () => {
      it.effect(
        "passes the conformance cases, as the IndexedDB store does",
        () =>
          Effect.gen(function* () {
            const outcomes = yield* probe("legation.conformance()", Outcomes);
            expect(outcomes.length).toBeGreaterThan(0);
            expect(outcomes.filter((outcome) => outcome.failure !== "")).toEqual([]);
          }),
        60_000
      );

      it.effect(
        "keeps what one worker wrote for the next",
        () =>
          Effect.gen(function* () {
            const durable = yield* probe("legation.durability()", Durable);
            expect(durable).toEqual({ rows: 100, cookie: "after-100" });
          }),
        60_000
      );
    });
  }
);
