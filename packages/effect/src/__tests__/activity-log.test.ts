/**
 * ActivityLog: the engine and the Client record numbered entries, linked by
 * cause, only when an enabled log is provided.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ActivityLog from "../ActivityLog.js";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Client from "../Client.js";
import * as ClientEngine from "../ClientEngine.js";
import * as ClientStore from "../ClientStore.js";
import * as ClientView from "../ClientView.js";
import * as Cvr from "../Cvr.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Node from "../Node.js";
import * as Problems from "../Problems.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory } from "../Transport.js";
import { idOf } from "./shapes.js";
import { MutationRejected } from "../Errors.js";
import { TestFailure } from "./test-failure.js";

const Todo = Node.make("todos", { attributes: { title: Schema.String } });
const nodes = Node.registry([Todo]);

const mutators = Mutator.registry([
  {
    mutator: Mutator.make("todo/set", Schema.Unknown),
    local: (todo: { readonly id: string }, writer) =>
      writer.put("todos", RowId.make(todo.id), todo),
  },
  {
    mutator: Mutator.make("todo/reject", Schema.Unknown),
    local: (todo: { readonly id: string }, writer) =>
      writer.put("todos", RowId.make(todo.id), todo),
  },
]);

const makeEngine = Effect.fn("makeEngine")(function* () {
  const backend = yield* MemoryBackend.make({
    "todo/set": (args, writer) => Effect.asVoid(writer.put("todos", RowId.make(idOf(args)), args)),
    "todo/reject": () => Effect.fail(new MutationRejected({ reason: "not allowed" })),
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
    // The server's entries are its own session's (activity-log-server.test.ts).
    Effect.provideService(ActivityLog.ActivityLog, ActivityLog.noop)
  );
  const store = yield* ClientStore.makeMemory;
  const transport = yield* makeInMemory(handler, ClientGroupId.make("group-a"));
  return yield* ClientEngine.make({
    clientId: "client-a",
    clientGroupId: ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore.ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );
});

/** A sink that always throws, standing in for a broken devtools sink. */
const throwingSink: ActivityLog.Sink = {
  record: () => {
    throw new TestFailure({ message: "sink failed" });
  },
};

const allTodos = Subset.make({ collection: "todos" });

/** The entries a memory log holds, after the engine's forked fibres have run. */
const entriesOf = (memory: ActivityLog.Memory) =>
  TestClock.adjust(0).pipe(Effect.andThen(memory.entries));

const withMemory = <A, E, R>(body: (memory: ActivityLog.Memory) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memory = yield* ActivityLog.memory();
      return yield* body(memory).pipe(
        Effect.provideService(ActivityLog.ActivityLog, ActivityLog.make(memory))
      );
    })
  );

const ofTag = <T extends ActivityLog.Entry["_tag"]>(
  entries: ReadonlyArray<ActivityLog.Entry>,
  tag: T
): ReadonlyArray<Extract<ActivityLog.Entry, { readonly _tag: T }>> =>
  Array.filter(
    entries,
    (entry): entry is Extract<ActivityLog.Entry, { readonly _tag: T }> => entry._tag === tag
  );

describe("ActivityLog", () => {
  it.effect("builds no entry when the log is off", () =>
    Effect.gen(function* () {
      let built = 0;
      yield* ActivityLog.recordTo(ActivityLog.noop, () => {
        built += 1;
        return { _tag: "PokeReceived" };
      });
      let recorded = 0;
      const off: ActivityLog.ActivityLog = {
        enabled: false,
        record: () => {
          recorded += 1;
          return 0;
        },
      };
      yield* Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(allTodos);
        yield* engine.mutate("todo/set", { id: "1", title: "a" });
        yield* engine.push;
        yield* engine.pull;
      }).pipe(Effect.scoped, Effect.provideService(ActivityLog.ActivityLog, off));
      expect(built).toBe(0);
      expect(recorded).toBe(0);
    })
  );

  it.effect("numbers entries once for every sink, and memory keeps the newest", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const small = yield* ActivityLog.memory({ size: 2 });
        const seen: Array<number> = [];
        const log = ActivityLog.make(small, { record: (entry) => seen.push(entry.seq) });
        const record = ActivityLog.recordTo(log, () => ({ _tag: "PokeReceived" }));
        yield* Effect.replicateEffect(record, 3);
        expect(seen).toEqual([1, 2, 3]);
        expect(Array.map(yield* small.entries, (entry) => entry.seq)).toEqual([2, 3]);
      })
    )
  );

  it.effect("a throwing sink does not stop the others", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const memory = yield* ActivityLog.memory();
        const log = ActivityLog.make(throwingSink, memory);
        yield* ActivityLog.recordTo(log, () => ({ _tag: "PokeReceived" }));
        expect(yield* memory.entries).toHaveLength(1);
      })
    )
  );

  it.effect("links a push's acknowledgements and a pull's completion to their start", () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(allTodos);
        yield* engine.mutate("todo/set", { id: "1", title: "a" });
        yield* engine.push;
        yield* engine.pull;
        const entries = yield* entriesOf(memory);

        expect(Array.map(entries, (entry) => entry.seq)).toEqual(
          Array.makeBy(entries.length, (index) => index + 1)
        );
        const journaled = ofTag(entries, "MutationJournaled");
        expect(journaled).toHaveLength(1);
        const [push] = ofTag(entries, "PushStarted");
        expect(push?.mutationIds).toEqual([journaled[0]?.mutationId]);
        expect(push?.trigger).toBe("manual");
        const [ack] = ofTag(entries, "MutationAcknowledged");
        expect(ack?.cause).toBe(push?.seq);
        expect(ofTag(entries, "PushCompleted")[0]?.cause).toBe(push?.seq);

        const pulls = ofTag(entries, "PullStarted");
        const completed = ofTag(entries, "PullCompleted");
        const last = completed[completed.length - 1];
        expect(last?.cause).toBe(pulls[pulls.length - 1]?.seq);
        expect(last?.rows).toEqual([{ collection: "todos", id: "1" }]);
        expect(ofTag(entries, "RowsRevealed").length).toBeGreaterThan(0);
      })
    )
  );

  it.effect("records a reported problem", () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        yield* Problems.report(
          new Problems.DuplicateName({
            kind: "mutator",
            name: "todo/set",
          })
        ).pipe(Effect.provideService(Problems.Problems, () => {}));
        const [problem] = ofTag(yield* memory.entries, "ProblemReported");
        expect(problem?.problem).toEqual({
          _tag: "DuplicateName",
          message: 'Duplicate mutator name "todo/set": the later registration wins',
        });
      })
    )
  );

  it.effect("records the Client's ledger moves", () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        const client = Client.fromView(nodes, ClientView.fromEngine(engine), {
          idleTimeToLive: "1 second",
        });
        const read = { collection: "todos" };
        yield* client.subscribe(read);
        yield* client.subscribe(read);
        yield* client.unsubscribe(read);
        yield* client.unsubscribe(read);
        const held = yield* entriesOf(memory);
        expect(Array.map(ofTag(held, "ReadRegistered"), (entry) => entry.collection)).toEqual([
          "todos",
        ]);
        expect(ofTag(held, "ReadHeld")[0]?.idleTimeToLive).toBe(1000);
        // One read, one key, which says nothing of what the read asks for.
        expect(ofTag(held, "ReadHeld")[0]?.key).toBe(ofTag(held, "ReadRegistered")[0]?.key);
        expect(ofTag(held, "ReadRegistered")[0]?.key).not.toContain("todos");
        expect(ofTag(held, "ReadReleased")).toHaveLength(0);
        yield* TestClock.adjust("1 second");
        expect(ofTag(yield* entriesOf(memory), "ReadReleased")).toHaveLength(1);
      })
    )
  );

  it.effect("history replays what memory holds, then follows new entries", () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        yield* ActivityLog.record(() => ({ _tag: "PokeReceived" }));
        const fiber = yield* Effect.forkChild(Stream.runCollect(Stream.take(memory.history, 2)));
        yield* TestClock.adjust(0);
        yield* ActivityLog.record(() => ({ _tag: "PokeReceived", reason: "b" }));
        const taken = yield* Fiber.join(fiber);
        expect(Array.map(taken, (entry) => entry.seq)).toEqual([1, 2]);
      })
    )
  );

  it.effect("every recorded entry round-trips through the wire frame", () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(allTodos);
        yield* engine.mutate("todo/set", { id: "1", title: "a" });
        yield* engine.push;
        yield* engine.pull;
        const entries = yield* entriesOf(memory);
        const frames = Array.map(entries, (entry): ActivityLog.Wire => ({
          _tag: "Frame",
          session: "s",
          entry,
        }));
        const decoded = Array.map(frames, (frame) =>
          ActivityLog.decodeWire(ActivityLog.encodeWire(frame))
        );
        expect(decoded).toEqual(Array.map(frames, Option.some));
        expect(
          ActivityLog.decodeWire('{"_tag":"Hello","version":1,"session":"s","host":"test"}')
        ).toEqual(Option.none());
      })
    )
  );

  it.effect("layerMemory provides the log and its buffer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(ActivityLog.layerMemory());
        yield* Effect.gen(function* () {
          const memory = yield* ActivityLog.MemoryLog;
          yield* ActivityLog.record(() => ({ _tag: "PokeReceived" }));
          expect(yield* memory.entries).toHaveLength(1);
        }).pipe(Effect.provideContext(context));
      })
    )
  );

  it.effect("a mutation's chain runs from its journal entry to the pull that confirmed it", () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.subscribe(allTodos);
        const before = (yield* entriesOf(memory)).length;
        yield* engine.mutate("todo/set", { id: "1", title: "a" });
        yield* engine.push;
        yield* engine.pull;
        const entries = Array.drop(yield* entriesOf(memory), before);

        expect(Array.map(entries, (entry) => entry._tag)).toEqual([
          "MutationJournaled",
          "RowsRevealed",
          "PushStarted",
          "MutationAcknowledged",
          "PushCompleted",
          "PullStarted",
          "ViewRebuilt",
          "RowsRevealed",
          "PullCompleted",
        ]);
        expect(ofTag(entries, "PullCompleted")[0]?.confirmed).toEqual([1]);
        const all = yield* memory.entries;
        Array.forEach(entries, (entry) => {
          expect(ActivityLog.chain(all, entry.seq)).toEqual(entries);
        });
      })
    )
  );

  it.effect("a chain leaves out another mutation sent in the same push", () =>
    withMemory((memory) =>
      Effect.gen(function* () {
        const engine = yield* makeEngine();
        yield* engine.mutate("todo/set", { id: "1", title: "a" });
        yield* engine.mutate("todo/set", { id: "2", title: "b" });
        yield* engine.push;
        const entries = yield* entriesOf(memory);
        const [first, second] = ofTag(entries, "MutationJournaled");
        const chain = ActivityLog.chain(entries, first?.seq ?? 0);
        expect(Array.map(chain, (entry) => entry.seq)).toContain(
          ofTag(entries, "PushStarted")[0]?.seq
        );
        expect(Array.map(chain, (entry) => entry.seq)).not.toContain(second?.seq);
        expect(
          Array.filter(chain, (entry) => "mutationId" in entry && entry.mutationId === 2)
        ).toEqual([]);
        expect(ActivityLog.chain(entries, 10_000)).toEqual([]);
      })
    )
  );

  it.effect(
    "a rejected mutation's chain ends at the rejection and the rebase that reverted it",
    () =>
      withMemory((memory) =>
        Effect.gen(function* () {
          const engine = yield* makeEngine();
          yield* engine.subscribe(allTodos);
          yield* engine.pull;
          const before = (yield* entriesOf(memory)).length;
          yield* engine.mutate("todo/reject", { id: "1", title: "bad" });
          yield* engine.push;
          yield* engine.pull;
          const entries = yield* entriesOf(memory);
          const [rejected] = ofTag(entries, "MutationRejected");
          const chain = ActivityLog.chain(entries, rejected?.seq ?? 0);
          expect(Array.map(chain, (entry) => entry._tag)).toEqual([
            "MutationJournaled",
            "RowsRevealed",
            "PushStarted",
            "MutationRejected",
            "ViewRebuilt",
            "RowsRevealed",
            "PushCompleted",
          ]);
          expect(Array.every(chain, (entry) => entry.seq > before)).toBe(true);
        })
      )
  );
});
