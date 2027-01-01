/**
 * Integration: the server handlers send each command through an Alchemy
 * aggregate's client, stood in for by one over the kernel, and write the
 * rows of the state it leaves.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Aggregate,
  Decision,
  Errors,
  Ontology,
  type Outbox,
  type Repository,
  Transaction,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Testing from "@thomasfosterau/effect-domain/Testing";
import { Client, MemoryBackend } from "@thomasfosterau/legation";
import { Collections, Commands } from "@thomasfosterau/legation-domain";

const Memo = Type.make("Memo", { fields: { text: Schema.String, edits: Schema.Finite } });
const ontology = Ontology.make([Memo]);

class Write extends Schema.TaggedClass<Write, { readonly brand: unique symbol }>()("Write", {
  id: Schema.String,
  text: Schema.String,
}) {}

/** What a policy on `Write` sends. */
class Count extends Schema.TaggedClass<Count, { readonly brand: unique symbol }>()("Count", {
  id: Schema.String,
}) {}
type Command = Write | Count;

const Memos = Aggregate.forRoot(Memo, {
  partition: Aggregate.partition(ontology, { roots: [Memo] }),
  id: Schema.String,
  events: [],
})
  .creates(Write, ({ text }) =>
    Effect.succeed(Decision.accept(Type.of(Memo, { text, edits: 0 }), []))
  )
  .handles(Count, (memo) =>
    Effect.succeed(Decision.accept(Type.patch(memo, { edits: memo.fields.edits + 1 }), []))
  );

/** What the platform refuses a command with when the command does not declare it. */
const undeclared = {
  raced: new Errors.VersionConflict({ aggregate: "Memo", id: "m-1" }),
  foreign: new Errors.CrossTenantAccess({ aggregate: "Memo", id: "m-1" }),
  broken: "a bug",
};
const isUndeclared = Schema.is(Schema.Literals(["raced", "foreign", "broken"]));
const refusalOf = (command: Command) =>
  Match.valueTags(command, {
    Write: ({ text }) => (isUndeclared(text) ? Option.some(undeclared[text]) : Option.none()),
    Count: () => Option.none(),
  });
const execute = (command: Command) => Aggregate.execute(Memos, command.id, command);
type Host = Repository.For<"Memo"> | Outbox.Outbox | Transaction.Transaction;
type MemoCommands = Commands.Client<Command, Type.Instance<typeof Memo>, never>;

/** Stands in for the `Domain.Aggregate`. After each command its "policy" counts an edit. */
class MemosClient extends Context.Service<MemosClient, MemoCommands>()("test/MemosClient") {
  static readonly definition = { keyOf: (command: Command) => command.id };
  static readonly layer = Layer.effect(
    MemosClient,
    Effect.gen(function* () {
      const context = yield* Effect.context<Host>();

      return MemosClient.of({
        send: (command) =>
          Option.match(refusalOf(command), {
            onNone: () =>
              Transaction.atomically(
                Effect.andThen(execute(command), execute(new Count({ id: command.id })))
              ).pipe(Effect.provideContext(context)),
            onSome: Effect.die,
          }),
        get: (id) =>
          Memos.Repository.use((repository) => repository.load(id)).pipe(
            Effect.map(Option.map(({ state }) => state)),
            Transaction.atomically,
            Effect.orDie,
            Effect.provideContext(context)
          ),
      });
    })
  );
}
const memos = Commands.make(Memos, {
  collections: Collections.make(ontology),
  client: MemosClient,
});

const makeWorld = Effect.fn("makeWorld")(function* () {
  const context = yield* Layer.build(
    MemosClient.layer.pipe(
      Layer.provideMerge(Testing.repository(Memos)),
      Layer.provideMerge(Testing.layer)
    )
  );
  const backend = yield* MemoryBackend.make(memos.handlers(() => context));
  let next = 0;
  /** Pushes `command` under the next mutation id, which an aborted push leaves unused. */
  const push = (command: { readonly name: string; readonly args: unknown }) =>
    Effect.suspend(() =>
      backend.applyMutations({ clientGroupId: Client.ClientGroupId.make("g") }, [
        {
          clientId: "c",
          mutationId: Client.MutationId.make(next + 1),
          mutator: command.name,
          args: command.args,
          createdAt: 0,
        },
      ])
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          next += 1;
        })
      )
    );

  return { push };
});
const write = (text: string, id = "m-1") => memos.issue("m-1", new Write({ id, text }));

describe("a command sent through an aggregate's client", () => {
  it.effect("writes the rows of the state its policies left", () =>
    Effect.gen(function* () {
      const { push } = yield* makeWorld();
      const { hints } = yield* push(write("one"));

      expect(hints[0]?.values?.[0]?.value).toMatchObject({ text: "one", edits: 1 });
    }).pipe(Effect.scoped)
  );

  it.effect("is rejected when the platform refuses it, and retried when it lost a race", () =>
    Effect.gen(function* () {
      const { push } = yield* makeWorld();
      expect((yield* push(write("foreign"))).rejected).toMatchObject([
        { reason: "CrossTenantAccess" },
      ]);
      expect(yield* Effect.flip(push(write("raced")))).toMatchObject({ _tag: "BackendError" });
      expect(yield* Effect.exit(push(write("broken")))).toEqual(Exit.die("a bug"));
    }).pipe(Effect.scoped)
  );

  it.effect("is rejected when it is for another instance than the mutation names", () =>
    Effect.gen(function* () {
      const { push } = yield* makeWorld();
      const { hints, rejected } = yield* push(write("two", "m-2"));

      expect(rejected).toMatchObject([{ reason: "InvalidId" }]);
      expect(hints).toEqual([]);
    }).pipe(Effect.scoped)
  );
});
