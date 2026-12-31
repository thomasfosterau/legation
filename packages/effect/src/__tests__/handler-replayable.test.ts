/**
 * HandlerNotReplayable: every optimistic mutate runs its handler twice over
 * the same rows and reports a handler that changes its args or writes
 * differently, once per mutator and kind.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ClientEngine from "../ClientEngine.js";
import * as ClientStore from "../ClientStore.js";
import * as Defined from "../Defined.js";
import * as Mutator from "../Mutator.js";
import * as Problems from "../Problems.js";
import { ClientGroupId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as Transport from "../Transport.js";
import { withProblems } from "./problems.js";

const Args = Schema.Struct({
  id: Schema.String,
  tags: Schema.mutable(Schema.Array(Schema.String)),
});
const Item = Schema.Struct({ count: Schema.Finite });
const decodeItem = Schema.decodeUnknownEffect(Schema.UndefinedOr(Item));

const engineWith = (
  local: Mutator.LocalHandler<typeof Args.Type>,
  checkReplayable?: "always" | "never"
) =>
  Effect.gen(function* () {
    const store = yield* ClientStore.makeMemory;
    const engine = yield* ClientEngine.make({
      clientId: "client",
      clientGroupId: ClientGroupId.make("group-1"),
      mutators: Mutator.registry([{ mutator: Mutator.make("tag", Args), local }]),
      ...Defined.fields({ checkReplayable }),
    }).pipe(
      Effect.provideService(ClientStore.ClientStore, store),
      Effect.provideService(Transport.ClientTransport, Transport.offline)
    );
    // Held, so the writes are covered and only the replay check reports.
    yield* engine.subscribe(Subset.make({ collection: "items" }));

    return engine;
  });

const twice = (engine: ClientEngine.ClientEngine) =>
  Effect.gen(function* () {
    yield* engine.mutate("tag", { id: "a", tags: ["x"] });
    yield* engine.mutate("tag", { id: "b", tags: ["y"] });
  });

describe("HandlerNotReplayable", () => {
  it.effect("a handler whose writes depend on its args and reads reports nothing", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* engineWith((args, writer) =>
          Effect.gen(function* () {
            // The handler only ever writes `Item`s here, so the decode cannot fail.
            const current = yield* Effect.orDie(decodeItem(yield* writer.get("items", args.id)));
            yield* writer.put("items", args.id, {
              tags: args.tags,
              count: (current?.count ?? 0) + 1,
            });
          })
        );
        yield* twice(engine);
        yield* engine.mutate("tag", { id: "a", tags: ["x"] });
        expect(problems).toEqual([]);
        const rows = yield* engine.query(Subset.make({ collection: "items" }));
        expect(rows.find((row) => row.id === "a")?.value).toEqual({ tags: ["x"], count: 2 });
      })
    )
  );

  it.effect("a handler that writes from state it keeps reports DifferentWrites once", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        let runs = 0;
        const engine = yield* engineWith((args, writer) =>
          Effect.suspend(() => writer.put("items", args.id, { tags: args.tags, run: ++runs }))
        );
        yield* twice(engine);
        expect(problems).toEqual([
          new Problems.HandlerNotReplayable({ mutator: "tag", kind: "DifferentWrites" }),
        ]);
      })
    )
  );

  it.effect("a handler that mutates its args reports MutatedArgs once", () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        const engine = yield* engineWith((args, writer) =>
          Effect.suspend(() => {
            args.tags.push("seen");
            return writer.put("items", args.id, { size: 1 });
          })
        );
        yield* twice(engine);
        expect(problems).toEqual([
          new Problems.HandlerNotReplayable({ mutator: "tag", kind: "MutatedArgs" }),
        ]);
      })
    )
  );

  it.effect('checkReplayable: "never" runs each handler once and reports nothing', () =>
    withProblems((problems) =>
      Effect.gen(function* () {
        let runs = 0;
        const engine = yield* engineWith(
          (args, writer) =>
            Effect.suspend(() => writer.put("items", args.id, { tags: args.tags, run: ++runs })),
          "never"
        );
        yield* twice(engine);
        expect(runs).toBe(2);
        expect(problems).toEqual([]);
      })
    )
  );
});
