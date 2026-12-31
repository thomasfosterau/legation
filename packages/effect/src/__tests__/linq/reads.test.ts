/**
 * Unit and property: a translated filter admits exactly the rows effect-ext's
 * own evaluator admits. Integration: a translated query, synced and answered
 * by a client, returns what `Query.run` returns over every row.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  Authorization,
  Client,
  MemoryBackend,
  Mutation,
  type Node,
  Predicate as RowPredicate,
  Query as LegationQuery,
  Reads,
  Server,
  Transport,
} from "../../index.js";
import * as Query from "@thomasfosterau/effect-ext/Query";
import * as Filter from "../../QueryFilter.js";
import {
  Label,
  List,
  listIds,
  type ListRow,
  makeTasks,
  nodes,
  pick,
  Task,
  type TaskRow,
  titles,
} from "./fixtures.js";

const task = Reads.fields(Task);
const tasks = Query.make<TaskRow>();

const operators = ["eq", "ne", "lt", "lte", "gt", "gte"] as const;

const atom = Effect.fnUntraced(function* (): Effect.fn.Return<Query.Filter<TaskRow>> {
  const op = yield* pick(operators);
  const title = yield* pick(titles);
  const due = yield* pick([null, "2026-01-01", "2026-03-01"]);
  return yield* pick<Query.Filter<TaskRow>>([
    { _tag: "Compare", field: "title", op, value: title },
    { _tag: "Compare", field: "points", op, value: yield* pick([-1, 0, 2]) },
    { _tag: "Compare", field: "score", op, value: yield* pick([0, 2.25]) },
    { _tag: "Compare", field: "done", op, value: yield* pick([true, false]) },
    { _tag: "Compare", field: "due", op, value: due },
    { _tag: "Compare", field: "note", op, value: title },
    { _tag: "Present", field: "note" },
    { _tag: "Present", field: "due" },
    { _tag: "In", field: "due", values: [due, "2026-06-01"] },
    { _tag: "In", field: "note", values: ["a"] },
    task.oneOf("points", []),
  ]);
});

const filter = (depth: number): Effect.Effect<Query.Filter<TaskRow>> =>
  Effect.gen(function* () {
    const kind = depth === 0 ? "atom" : yield* pick(["atom", "and", "or", "not"] as const);
    if (kind === "atom") return yield* atom();
    if (kind === "not") return { _tag: "Not", filter: yield* filter(depth - 1) } as const;
    const filters = yield* Effect.replicateEffect(filter(depth - 1), yield* pick([0, 1, 2, 3]), {
      concurrency: 1,
    });

    return kind === "and"
      ? ({ _tag: "And", filters } as const)
      : ({ _tag: "Or", filters } as const);
  });

/** A filter with a tag of a later effect-ext than the one installed. */
const laterFilter: Query.Expr = Object.assign(task.contains("title", "a"), { _tag: "Relate" });

const refused = (candidate: Query.Expr) =>
  Result.isFailure(Reads.readResult(Task, Query.where(tasks, candidate)));

describe("readResult", () => {
  it.effect("admits exactly the rows Query admits, NULLs under a Not included", () =>
    Effect.gen(function* () {
      const rows = yield* makeTasks(60);
      const filters = yield* Effect.replicateEffect(filter(3), 400, { concurrency: 1 });
      const disagreements = Array.filter(filters, (candidate) => {
        const { where } = Reads.read(Task, Query.where(tasks, candidate));
        const matches = Query.toPredicate(candidate);
        return Array.some(rows, (row) => RowPredicate.test(where, row) !== matches(row));
      });
      expect(disagreements).toEqual([]);
    }).pipe(Random.withSeed("linq filters"))
  );

  it("keeps a plain comparison plain, so coverage and topics still read it", () => {
    expect(Reads.read(Task, Query.where(tasks, task.eq("due", "2026-01-01"))).where).toEqual(
      RowPredicate.eq("due", "2026-01-01")
    );
  });

  it("refuses an offset, which a client read does not apply", () => {
    expect(Result.isFailure(Reads.readResult(Task, Query.skip(tasks, 3)))).toBe(true);
  });

  it("refuses what has no exact predicate", () => {
    const candidates: ReadonlyArray<Query.Expr> = [
      task.contains("title", "a"),
      laterFilter,
      { _tag: "Compare", field: "due.year", op: "eq", value: "x" },
      { _tag: "Compare", field: "nowhere", op: "eq", value: "x" },
      { _tag: "Compare", field: "tags", op: "eq", value: "x" },
      { _tag: "Compare", field: "points", op: "ne", value: "5" },
      { _tag: "Compare", field: "score", op: "lt", value: Number.NaN },
      { _tag: "Compare", field: "title", op: "ne", value: null },
      { _tag: "Compare", field: "either", op: "ne", value: "x" },
      { _tag: "Present", field: "either" },
      Query.exists("list", Query.all),
    ];
    expect(Array.filter(candidates, (candidate) => !refused(candidate))).toEqual([]);
  });
});

const PutArgs = Schema.Struct({
  collection: Schema.String,
  id: Schema.String,
  value: Schema.Record(Schema.String, Schema.Json),
});

class Put extends Mutation.Service<Put>()("row/put", { args: PutArgs }) {
  static readonly layer = this.toLayer(({ collection, id, value }) =>
    Mutation.put(collection, id, value)
  );
}

const lists: ReadonlyArray<ListRow> = Array.map(["l1", "l2", "l3", "l4"], (id) => ({
  id: List.Id.make(id),
  name: `List ${id}`,
}));
const labels = [
  { id: Label.Id.make("x"), text: "red" },
  { id: Label.Id.make("y"), text: "blue" },
];
const labelled = [
  { id: "l1x", listId: "l1", labelId: "x" },
  { id: "l2y", listId: "l2", labelId: "y" },
  { id: "l3x", listId: "l3", labelId: "x" },
];

const context = { clientGroupId: Client.ClientGroupId.make("server") };

const NamedArgs = Schema.Struct({ index: Schema.Int });

/** A server holding the fixture rows, whose named query `lists` answers `queries[index]`. */
const makeWorld = Effect.fnUntraced(function* (
  rows: ReadonlyArray<TaskRow>,
  queries: ReadonlyArray<Query.Query<ListRow>>
) {
  const subsetAt = ({ index }: typeof NamedArgs.Type) =>
    Reads.subset(nodes, List, queries[index] ?? Query.make());
  const definition = LegationQuery.make("lists", NamedArgs);
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(Put.definition, ({ collection, id, value }, writer) =>
        writer.put(collection, id, value)
      ),
    ])
  );
  const allowAll = Authorization.allowAll;
  const server = yield* Server.make({
    backend,
    auth: {
      policy: Authorization.policy(
        { lists: allowAll, tasks: allowAll, labels: allowAll, labelled: allowAll },
        { collections: nodes.collections }
      ),
    },
    queries: LegationQuery.resolver([
      { query: definition, server: (args) => Effect.sync(() => subsetAt(args)) },
    ]),
  });
  const connect = Effect.fnUntraced(function* (group: string) {
    const clientGroupId = Client.ClientGroupId.make(group);
    return yield* Client.make({
      nodes,
      mutations: [Put],
      clientGroupId,
      transport: yield* Transport.makeInMemory(server.handler, clientGroupId),
      queries: LegationQuery.registry([{ query: definition, local: subsetAt }]),
      sync: false,
    });
  });
  const writer = yield* connect("writer");
  const put = (collection: string) => (value: { readonly id: string }) =>
    writer.client.mutate(Put.make({ collection, id: value.id, value: { ...value } }));
  yield* Effect.forEach(lists, put("lists"), { concurrency: 1, discard: true });
  yield* Effect.forEach(labels, put("labels"), { concurrency: 1, discard: true });
  yield* Effect.forEach(labelled, put("labelled"), { concurrency: 1, discard: true });
  yield* Effect.forEach(rows, put("tasks"), { concurrency: 1, discard: true });
  yield* writer.engine.push;

  return { backend, connect };
});

const linkRow = (id: string, listId: string | null) => ({ id, listId });

const idsOf = (rows: ReadonlyArray<{ readonly id: string }>) => Array.map(rows, (row) => row.id);

layer(Put.layer)("over a server", (provided) => {
  provided.effect(
    "a synced read answers what Query.run answers, its order and limit included",
    () =>
      Effect.gen(function* () {
        const rows = yield* makeTasks(40);
        const { connect } = yield* makeWorld(rows, []);
        const query = pipe(
          tasks,
          Query.where(Query.and(task.ne("due", "2026-01-01"), Query.not(task.eq("title", "a")))),
          Query.orderBy(task.desc("points"), task.asc("title")),
          Query.take(8)
        );
        const read = Reads.read(Task, query);
        const reader = yield* connect("reader");
        yield* reader.client.subscribe(read);
        yield* reader.engine.pull;
        const answer = yield* reader.client.answer(read);
        expect(answer.completeness).toBe("complete");
        expect(answer.rows.length).toBe(8);
        expect(idsOf(answer.rows)).toEqual(idsOf(Query.run(query, rows)));
      }).pipe(Effect.scoped, Random.withSeed("linq read"))
  );

  provided.effect("a named query's Exists crosses each edge kind as Query's resolver does", () =>
    Effect.gen(function* () {
      const rows = Array.filter(yield* makeTasks(6), (row) => row.listId !== listIds[2]);
      const resolve: Query.Resolver = (relationship, record) => {
        const id = Predicate.hasProperty(record, "id") ? record.id : undefined;
        const own = Array.filter(rows, (row) => row.listId === id);
        if (relationship === "tasks") return own;
        if (relationship === "open") return Array.filter(own, (row) => !row.done);
        return Array.filter(labels, (label) =>
          Array.some(labelled, (link) => link.listId === id && link.labelId === label.id)
        );
      };
      const text = Query.fields<Node.StoredOf<typeof Label>>();
      const filters: ReadonlyArray<Query.Filter<ListRow>> = [
        Query.exists("tasks", task.gte("points", 1)),
        Query.exists("open", Query.all),
        Query.not(Query.exists("open", task.eq("due", "2026-01-01"))),
        Query.exists("labels", text.eq("text", "red")),
        Query.not(Query.exists("labels", Query.all)),
        Query.and(
          Query.exists("tasks", Query.not(task.eq("note", "a"))),
          Query.not(Query.exists("labels", text.eq("text", "red")))
        ),
      ];
      const queries = Array.map(filters, (candidate) =>
        Query.where(Query.make<ListRow>(), candidate)
      );
      const { backend, connect } = yield* makeWorld(rows, queries);
      const expected = Array.map(queries, (query) => idsOf(Query.run(query, lists, { resolve })));
      const onServer = yield* Effect.forEach(
        queries,
        (query) =>
          Effect.map(backend.evaluate(context, Reads.subset(nodes, List, query)), (entries) =>
            Array.sort(idsOf(entries), Order.String)
          ),
        { concurrency: 1 }
      );
      expect(onServer).toEqual(expected);
      expect(new Set(Array.map(expected, (ids) => ids.join())).size).toBeGreaterThan(2);
      const onClient = yield* Effect.forEach(
        Array.makeBy(queries.length, (index) => index),
        Effect.fnUntraced(function* (index) {
          const reader = yield* connect(`reader-${index}`);
          yield* reader.engine.subscribeQuery("lists", { index });
          yield* reader.engine.pull;

          return idsOf(yield* reader.engine.queryNamed("lists", { index }));
        }),
        { concurrency: 1 }
      );
      expect(onClient).toEqual(expected);
    }).pipe(Effect.scoped, Random.withSeed("linq exists"))
  );

  provided.effect("a row whose edge field is NULL has no related row, under a Not too", () =>
    Effect.gen(function* () {
      const rows = [linkRow("t1", "l1"), linkRow("t2", "l9"), linkRow("t3", null)];
      const inList = Query.exists("list", Query.all);
      const admitted = (candidate: Query.Expr) =>
        Filter.predicateResult(Reads.sourceOf(nodes, Task), candidate).pipe(
          Effect.fromResult,
          Effect.flatMap((where) =>
            RowPredicate.resolveExists(where, (node) =>
              Effect.succeed(RowPredicate.existsValues(node, lists))
            )
          ),
          Effect.map((where) => idsOf(Array.filter(rows, (each) => RowPredicate.test(where, each))))
        );
      expect(yield* admitted(inList)).toEqual(["t1"]);
      expect(yield* admitted(Query.not(inList))).toEqual(["t2", "t3"]);
      expect(yield* admitted(Query.not(Query.not(inList)))).toEqual(["t1"]);
    })
  );

  provided("refuses an edge that selects its rows on the client", () => {
    const query = Query.where(Query.make<ListRow>(), Query.exists("first", Query.all));
    expect(Result.isFailure(Reads.subsetResult(nodes, List, query))).toBe(true);
  });
});
