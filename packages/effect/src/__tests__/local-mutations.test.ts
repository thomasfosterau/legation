/**
 * Local mutations (ADR-0038 §3): they write local collections once, with no
 * journal entry or push, reads of a local collection answer its local rows,
 * and a write across the local/synced line fails with LocalWriteMismatch.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import * as ActivityLog from "../ActivityLog.js";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Client from "../Client.js";
import * as ClientEngine from "../ClientEngine.js";
import * as ClientStore from "../ClientStore.js";
import * as Cvr from "../Cvr.js";
import { LocalWriteMismatch, MutatorError } from "../Errors.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Node from "../Node.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory } from "../Transport.js";
import { idOf } from "./shapes.js";

const Row = Schema.Struct({ id: Schema.String, text: Schema.String });

const mutators = Mutator.registry([
  Mutator.local("draft/save", Row, (draft, writer) =>
    writer.put("drafts", RowId.make(draft.id), draft)
  ),
  Mutator.local("draft/discard", Schema.Struct({ id: Schema.String }), ({ id }, writer) =>
    writer.del("drafts", RowId.make(id))
  ),
  Mutator.local("draft/leak", Row, (draft, writer) =>
    writer.put("todos", RowId.make(draft.id), draft)
  ),
  {
    mutator: Mutator.make("todo/publish", Schema.Struct({ id: Schema.String })),
    local: ({ id }: { readonly id: string }, writer) =>
      Effect.flatMap(writer.get("drafts", RowId.make(id)), (draft) =>
        writer.put("todos", RowId.make(id), draft)
      ),
  },
  {
    mutator: Mutator.make("todo/stash", Row),
    local: (todo: typeof Row.Type, writer) => writer.put("drafts", RowId.make(todo.id), todo),
  },
]);

const makeEngine = Effect.fn("makeEngine")(function* () {
  const backend = yield* MemoryBackend.make({
    "todo/publish": (args, writer) =>
      Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
  });
  const handler = yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        { todos: Authorization.allowAll },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
    Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess),
    Effect.provideService(ActivityLog.ActivityLog, ActivityLog.noop)
  );
  const store = yield* ClientStore.makeMemory;
  const transport = yield* makeInMemory(handler, ClientGroupId.make("group-a"));
  const engine = yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: ClientGroupId.make("group-a"),
    mutators,
    localCollections: ["drafts"],
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );

  return { engine, store };
});

const drafts = Subset.make({ collection: "drafts" });
const todos = Subset.make({ collection: "todos" });

const mismatchOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.findErrorOption(exit).pipe(
    Option.filter((error) => error instanceof MutatorError),
    Option.flatMap((error) =>
      error.cause instanceof LocalWriteMismatch ? Option.some(error.cause) : Option.none()
    )
  );

describe("Local mutations", () => {
  it.effect("write local rows without a journal entry, and read them back", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* makeEngine();
      // Warm the overlay first, so the write lands in the cached view.
      expect(yield* engine.query(drafts)).toEqual([]);
      yield* engine.mutate("draft/save", { id: "d1", text: "hello" });
      expect((yield* engine.query(drafts)).map((row) => row.value)).toEqual([
        { id: "d1", text: "hello" },
      ]);
      expect(yield* store.pendingMutations).toEqual([]);
      expect(yield* store.listRows("drafts")).toEqual([]);
      expect(Option.isSome(yield* store.getLocalRow("drafts", RowId.make("d1")))).toBe(true);

      yield* engine.mutate("draft/discard", { id: "d1" });
      expect(yield* engine.query(drafts)).toEqual([]);
    })
  );

  it.effect("settle their ack at once", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeEngine();
      const handle = yield* engine.mutateWithAck("draft/save", { id: "d1", text: "hi" });
      expect(yield* handle.acknowledged).toEqual({ _tag: "applied" });
    })
  );

  it.effect("refuse a local mutation's write to a synced collection", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* makeEngine();
      const exit = yield* Effect.exit(engine.mutate("draft/leak", { id: "t1", text: "x" }));
      expect(Option.map(mismatchOf(exit), (mismatch) => mismatch.local)).toEqual(
        Option.some(false)
      );
      expect(yield* store.listLocalRows("drafts")).toEqual([]);
      expect(yield* engine.query(todos)).toEqual([]);
    })
  );

  it.effect("refuse an ordinary mutation's write to a local collection", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* makeEngine();
      // Journaled for the server like any mutation; its handler's failure
      // surfaces on the reads that replay it, as any failing handler's does.
      yield* engine.mutate("todo/stash", { id: "d1", text: "x" });
      const exit = yield* Effect.exit(engine.query(drafts));
      expect(Option.map(mismatchOf(exit), (mismatch) => mismatch.local)).toEqual(Option.some(true));
      expect(yield* store.listLocalRows("drafts")).toEqual([]);
    })
  );

  it.effect("let an ordinary mutation read a local row", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeEngine();
      yield* engine.mutate("draft/save", { id: "d1", text: "draft" });
      yield* engine.mutate("todo/publish", { id: "d1" });
      expect((yield* engine.query(todos)).map((row) => row.value)).toEqual([
        { id: "d1", text: "draft" },
      ]);
    })
  );

  it.effect("are never submitted as forms", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeEngine();
      const form = { clientId: "form-a", mutationId: MutationId.make(1) };
      const exit = yield* Effect.exit(
        engine.beginFormMutation(form, "draft/save", { id: "d1", text: "x" })
      );
      expect(Exit.isFailure(exit)).toBe(true);
    })
  );

  it.effect("keep a local collection out of the subscriptions a pull sends", () =>
    Effect.gen(function* () {
      const { engine } = yield* makeEngine();
      yield* engine.subscribe(drafts);
      yield* engine.subscribe(todos);
      expect((yield* engine.activeSubscriptions).map((subset) => subset.collection)).toEqual([
        "todos",
      ]);
      yield* engine.pull;
    })
  );

  it.effect("are wired by Client.make from the graph's local nodes", () =>
    Effect.gen(function* () {
      const nodes = Node.registry([
        Node.make("todos", { attributes: { text: Schema.String } }),
        Node.make("drafts", { local: true, attributes: { text: Schema.String } }),
      ]);
      const { client, store } = yield* Client.make({ nodes, mutations: mutators, sync: false });
      yield* client.mutate("draft/save", { id: "d1", text: "hello" });
      expect(yield* store.pendingMutations).toEqual([]);
      expect((yield* store.listLocalRows("drafts")).map((row) => row.value)).toEqual([
        { id: "d1", text: "hello" },
      ]);
    })
  );

  it.effect("are cleared when the identity changes", () =>
    Effect.gen(function* () {
      const { engine, store } = yield* makeEngine();
      yield* engine.reset("sha256:alice");
      yield* engine.mutate("draft/save", { id: "d1", text: "alice's" });
      yield* engine.reset("sha256:bob");
      expect(yield* store.listLocalRows("drafts")).toEqual([]);
      expect(yield* engine.query(drafts)).toEqual([]);
    })
  );
});

describe("Local rows in a key-value store", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("are cleared when a store opens under another identity", () =>
      Effect.gen(function* () {
        const alice = yield* ClientStore.makeKeyValue({ identity: "sha256:alice" });
        yield* alice.applyLocalOps([
          { _tag: "Put", collection: "drafts", id: RowId.make("d1"), version: 0, value: {} },
        ]);
        const again = yield* ClientStore.makeKeyValue({ identity: "sha256:alice" });
        expect(yield* again.listLocalRows("drafts")).toHaveLength(1);
        const bob = yield* ClientStore.makeKeyValue({ identity: "sha256:bob" });
        expect(yield* bob.listLocalRows("drafts")).toEqual([]);
        expect(yield* bob.listLocalCollections).toEqual([]);
      })
    );
  });
});
