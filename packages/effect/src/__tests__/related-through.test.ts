/**
 * Through edges: targets reached over join rows, resolved one-shot, live,
 * from an external source and with auto-subscription, plus the windows
 * coverage registers for them.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as ClientEngineModule from "../ClientEngine.js";
import * as ClientStoreModule from "../ClientStore.js";
import { ClientStore } from "../ClientStore.js";
import * as Collection from "../Collection.js";
import * as Cvr from "../Cvr.js";
import * as Edge from "../Edge.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as Predicate from "../Predicate.js";
import * as Related from "../Related.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { ClientTransport, makeInMemory, type ServerHandler } from "../Transport.js";
import { ClientGroupId, RowId } from "../Protocol.js";
import { defined } from "./defined.js";
import { idOf } from "./shapes.js";
import { TestFailure } from "./test-failure.js";

const Issue = Schema.Struct({ id: Schema.String, title: Schema.String });
const Person = Schema.Struct({ id: Schema.String, name: Schema.String });
const Assignment = Schema.Struct({
  id: Schema.String,
  issueId: Schema.String,
  personId: Schema.String,
  role: Schema.String,
});

const owners = Predicate.eq("role", "owner");
const leadsFirst = Edge.preferring("role", ["owner", "reviewer"]);

// `issues.assignees`: the people the issue's assignments point at;
// `issues.owners`: only those of the assignments whose role is "owner".
const registry = Collection.registry([
  Collection.make({
    name: "issues",
    schema: Issue,
    id: (row) => RowId.make(row.id),
    relationships: [
      {
        name: "assignees",
        kind: "many",
        collection: "people",
        localField: "id",
        foreignField: "id",
        through: { collection: "assignments", parentField: "issueId", targetField: "personId" },
      },
      {
        name: "owners",
        kind: "many",
        collection: "people",
        localField: "id",
        foreignField: "id",
        through: {
          collection: "assignments",
          parentField: "issueId",
          targetField: "personId",
          where: owners,
        },
      },
      {
        name: "leads",
        kind: "many",
        collection: "people",
        localField: "id",
        foreignField: "id",
        through: { collection: "assignments", parentField: "issueId", targetField: "personId" },
        select: leadsFirst,
      },
      {
        name: "staffing",
        kind: "many",
        collection: "assignments",
        localField: "id",
        foreignField: "issueId",
        select: leadsFirst,
      },
    ],
  }),
  Collection.make({ name: "people", schema: Person, id: (row) => RowId.make(row.id) }),
  Collection.make({ name: "assignments", schema: Assignment, id: (row) => RowId.make(row.id) }),
]);

const setRow =
  (collection: string): Mutator.LocalHandler<{ readonly id: string }> =>
  (args, writer) =>
    writer.put(collection, RowId.make(args.id), args);

const mutators = Mutator.registry([
  { mutator: Mutator.make("issue/set", Issue), local: setRow("issues") },
  { mutator: Mutator.make("person/set", Person), local: setRow("people") },
  { mutator: Mutator.make("assignment/set", Assignment), local: setRow("assignments") },
]);

const backendHandlers = {
  "issue/set": (args, writer) => Effect.asVoid(writer.put("issues", RowId.make(idOf(args)), args)),
  "person/set": (args, writer) => Effect.asVoid(writer.put("people", RowId.make(idOf(args)), args)),
  "assignment/set": (args, writer) =>
    Effect.asVoid(writer.put("assignments", RowId.make(idOf(args)), args)),
} satisfies Record<string, MemoryBackend.BackendHandler>;

const makeServer = Effect.fn("makeServer")(function* (): Effect.fn.Return<
  ServerHandler,
  never,
  Scope.Scope
> {
  const backend = yield* MemoryBackend.make(backendHandlers);
  const cvrStore = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  return yield* SyncServer.make.pipe(
    Effect.provideService(Backend, backend),
    Effect.provideService(
      Authorization.AuthPolicy,
      Authorization.policy(
        {
          issues: Authorization.allowAll,
          people: Authorization.allowAll,
          assignments: Authorization.allowAll,
        },
        { collections: Authorization.filtersUnchecked }
      )
    ),
    Effect.provideService(Cvr.CvrStore, cvrStore),
    Effect.provideService(InvalidationBus.InvalidationBus, bus)
  );
});

const makeEngine = Effect.fn("makeEngine")(function* (handler: ServerHandler) {
  const store = yield* ClientStoreModule.makeMemory;
  const transport = yield* makeInMemory(handler, ClientGroupId.make("group-a"));
  return yield* ClientEngineModule.make({
    clientId: "client-a",
    clientGroupId: ClientGroupId.make("group-a"),
    mutators,
  }).pipe(
    Effect.provideService(ClientStore, store),
    Effect.provideService(ClientTransport, transport)
  );
});

const issues = Subset.make({ collection: "issues" });

// i1 is assigned p2 (owner), p1 (reviewer), p2 again (reviewer) and p9, who
// has no row; i2 has no assignments.
const seed = Effect.fn("seed")(function* (engine: ClientEngineModule.ClientEngine) {
  yield* engine.mutate("person/set", { id: "p1", name: "Ada" });
  yield* engine.mutate("person/set", { id: "p2", name: "Grace" });
  yield* engine.mutate("issue/set", { id: "i1", title: "Bug" });
  yield* engine.mutate("issue/set", { id: "i2", title: "Idle" });
  yield* engine.mutate("assignment/set", {
    id: "a1",
    issueId: "i1",
    personId: "p2",
    role: "owner",
  });
  yield* engine.mutate("assignment/set", {
    id: "a2",
    issueId: "i1",
    personId: "p1",
    role: "reviewer",
  });
  yield* engine.mutate("assignment/set", {
    id: "a3",
    issueId: "i1",
    personId: "p2",
    role: "reviewer",
  });
  yield* engine.mutate("assignment/set", {
    id: "a4",
    issueId: "i1",
    personId: "p9",
    role: "owner",
  });
  yield* engine.push;
});

const syncAll = Effect.fn("syncAll")(function* (engine: ClientEngineModule.ClientEngine) {
  yield* Effect.forEach(
    ["issues", "people", "assignments"],
    (collection) => engine.subscribe(Subset.make({ collection })),
    { concurrency: 1, discard: true }
  );
  yield* engine.pull;
});

const decodePeople = Schema.decodeUnknownSync(Schema.Array(Person));
const decodeAssignments = Schema.decodeUnknownSync(Schema.Array(Assignment));
const names = (rows: ReadonlyArray<Related.RelatedRow>, id: string, edge: string) =>
  decodePeople(defined(rows.find((row) => row.id === id)).related[edge]).map((part) => part.name);

describe("Related through edges", () => {
  it.effect("resolves targets in join-row order, each once, skipping missing ones", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine(yield* makeServer());
      yield* seed(engine);
      yield* syncAll(engine);

      const rows = yield* Related.query(engine, registry, "issues", issues, [
        "assignees",
        "owners",
      ]);
      expect(names(rows, "i1", "assignees")).toEqual(["Grace", "Ada"]);
      expect(names(rows, "i1", "owners")).toEqual(["Grace"]);
      expect(names(rows, "i2", "assignees")).toEqual([]);
    })
  );

  it.effect("narrows each parent's rows by the edge's selection, live", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngine(yield* makeServer());
        yield* seed(engine);
        yield* syncAll(engine);

        const once = yield* Related.query(engine, registry, "issues", issues, [
          "leads",
          "staffing",
        ]);
        // The owners' assignments win; p9 has no row, so only Grace shows.
        expect(names(once, "i1", "leads")).toEqual(["Grace"]);
        expect(
          decodeAssignments(defined(once.find((row) => row.id === "i1")).related["staffing"]).map(
            (decodeAssignment) => decodeAssignment.id
          )
        ).toEqual(["a1", "a4"]);
        expect(names(once, "i2", "leads")).toEqual([]);

        const seen = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(
            Related.observe(engine, registry, "issues", issues, ["leads"]),
            (rows) => SubscriptionRef.set(seen, names(rows, "i1", "leads"))
          )
        );
        const until = (expected: ReadonlyArray<string>) =>
          SubscriptionRef.changes(seen).pipe(
            Stream.filter((current) => current.join() === expected.join()),
            Stream.runHead,
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () =>
                Effect.die(new TestFailure({ message: `never saw ${expected.join()}` })),
            })
          );
        yield* until(["Grace"]);
        // No owner is left: the reviewers show instead.
        yield* engine.mutate("assignment/set", {
          id: "a1",
          issueId: "i1",
          personId: "p2",
          role: "reviewer",
        });
        yield* engine.mutate("assignment/set", {
          id: "a4",
          issueId: "i1",
          personId: "p9",
          role: "reviewer",
        });
        yield* until(["Grace", "Ada"]);
      })
    )
  );

  it.effect("re-hydrates live when a join row changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngine(yield* makeServer());
        yield* seed(engine);
        yield* syncAll(engine);

        const seen = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
        yield* Effect.forkScoped(
          Stream.runForEach(
            Related.observe(engine, registry, "issues", issues, ["owners"]),
            (rows) => SubscriptionRef.set(seen, names(rows, "i1", "owners"))
          )
        );
        const until = (expected: ReadonlyArray<string>) =>
          SubscriptionRef.changes(seen).pipe(
            Stream.filter((current) => current.join() === expected.join()),
            Stream.runHead,
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () =>
                Effect.die(new TestFailure({ message: `never saw ${expected.join()}` })),
            })
          );
        yield* until(["Grace"]);
        // Ada becomes an owner: a join-row write, no write to people or issues.
        yield* engine.mutate("assignment/set", {
          id: "a2",
          issueId: "i1",
          personId: "p1",
          role: "owner",
        });
        yield* until(["Grace", "Ada"]);
      })
    )
  );

  it.effect("registers the join window, then the targets its rows key", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine(yield* makeServer());
      yield* seed(engine);
      yield* syncAll(engine);

      const base = yield* engine.query(
        Subset.make({ collection: "issues", where: Predicate.eq("id", "i1") })
      );
      const windows = yield* Related.windowsFor(registry, "issues", ["owners"], base, engine.query);
      expect(windows).toEqual([
        Subset.make({
          collection: "assignments",
          where: Predicate.and(Predicate.isIn("issueId", ["i1"]), owners),
        }),
        Subset.make({ collection: "people", where: Predicate.isIn("id", ["p2", "p9"]) }),
      ]);
    })
  );

  it.effect("answers from an external source in two batches", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine(yield* makeServer());
      yield* seed(engine);
      yield* syncAll(engine);

      const batches: Array<ReadonlyArray<string>> = [];
      const fetchRows = (subsets: ReadonlyArray<Subset.Subset>) =>
        Effect.sync(() => batches.push(subsets.map((subset) => subset.collection))).pipe(
          Effect.andThen(
            Effect.forEach(
              subsets,
              (subset) =>
                Effect.map(engine.query(subset), (rows) =>
                  rows.map((row) => ({ ...row, collection: subset.collection }))
                ),
              { concurrency: 1 }
            )
          ),
          Effect.map((rows) => rows.flat())
        );
      const rows = yield* Related.queryVia(fetchRows, registry, "issues", issues, ["assignees"]);
      expect(names(rows, "i1", "assignees")).toEqual(["Grace", "Ada"]);
      expect(batches).toEqual([["issues"], ["assignments"], ["people"]]);
    })
  );

  it.effect("auto-subscribes the join and target windows and releases them", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine(yield* makeServer());
      yield* seed(engine);

      const subscribed: Array<string> = [];
      const unsubscribed: Array<string> = [];
      const spy: ClientEngineModule.ClientEngine = {
        ...engine,
        subscribe: (state) =>
          Effect.sync(() => void subscribed.push(state.collection)).pipe(
            Effect.andThen(engine.subscribe(state))
          ),
        unsubscribe: (state) =>
          Effect.sync(() => void unsubscribed.push(state.collection)).pipe(
            Effect.andThen(engine.unsubscribe(state))
          ),
      };
      const scope = yield* Scope.make();
      const stream = yield* Related.related(spy, registry, "issues", issues, ["owners"]).pipe(
        Effect.provideService(Scope.Scope, scope)
      );
      const settled = yield* stream.pipe(
        Stream.filter((rows) => {
          const i1 = rows.find((row) => row.id === "i1");
          return i1 !== undefined && Array.isReadonlyArrayNonEmpty(decodePeople(i1.related.owners));
        }),
        Stream.runHead,
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => Effect.die(new TestFailure({ message: "the owners never arrived" })),
        })
      );
      expect(
        names(
          Option.getOrElse(settled, () => []),
          "i1",
          "owners"
        )
      ).toEqual(["Grace"]);
      expect(subscribed).toEqual(expect.arrayContaining(["issues", "assignments", "people"]));
      yield* Scope.close(scope, Exit.void);
      expect(unsubscribed).toEqual(expect.arrayContaining(["issues", "assignments", "people"]));
    })
  );
});
