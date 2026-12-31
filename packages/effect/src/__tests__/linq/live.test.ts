/**
 * Property: a live dataflow's page after every change equals a recompute from
 * the sources' current rows. Integration: it follows a client's optimistic
 * writes over two observed reads.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Client, Live, Mutation, Reads, Transport } from "../../index.js";
import * as Dataflow from "@thomasfosterau/effect-ext/Dataflow";
import * as Query from "@thomasfosterau/effect-ext/Query";
import {
  List,
  listIds,
  type ListRow,
  makeTask,
  makeTasks,
  nodes,
  pick,
  Task,
  type TaskRow,
} from "./fixtures.js";

const page = <A extends { readonly id: string }>(rows: Iterable<A>): ReadonlyArray<Live.Row<A>> =>
  Array.map(Array.fromIterable(rows), (value) => ({ id: value.id, value }));

const task = Query.fields<TaskRow>();
const top = pipe(
  Query.make<TaskRow>(),
  Query.where(task.gte("points", 0)),
  Query.orderBy(task.desc("points"), task.asc("id")),
  Query.take(5)
);

const byName: Order.Order<readonly [string, number]> = Order.mapInput(
  Order.String,
  ([name]: readonly [string, number]) => name
);

const perList = (
  from: Live.Collections<{
    readonly tasks: Live.Source<TaskRow, unknown, unknown>;
    readonly lists: Live.Source<ListRow, unknown, unknown>;
  }>
) =>
  pipe(
    from.tasks,
    Dataflow.join(
      from.lists,
      (row) => row.listId,
      (list) => list.id
    ),
    Dataflow.count(([, list]) => list.name)
  );

/** Both dataflows' pages computed from scratch. */
const recompute = (tasks: ReadonlyArray<TaskRow>, lists: ReadonlyArray<ListRow>) => ({
  top: Query.run(top, tasks),
  perList: pipe(
    lists,
    Array.map(
      (list) => [list.name, Array.countBy(tasks, (row) => row.listId === list.id)] as const
    ),
    Array.filter(([, count]) => count > 0),
    Array.sortBy(byName)
  ),
});

const memberRow = (id: string, listId: string) => ({ id, value: { id, listId } });
const listRow = (id: string) => ({ id, value: { id } });
const sameRow = (id: string) => ({ id, value: { name: "same" } });

/** One random edit of the two tables: a task put or removed, or a list renamed or dropped. */
const edit = Effect.fnUntraced(function* (
  tasks: Map<string, TaskRow>,
  lists: Map<string, ListRow>,
  step: number
) {
  const kind = yield* pick(["put", "put", "remove", "rename", "drop"] as const);
  const id = `t${String(yield* Random.nextIntBetween(0, 30)).padStart(3, "0")}`;
  const listId = yield* pick(listIds);
  if (kind === "put") tasks.set(id, yield* makeTask(id));
  if (kind === "remove") tasks.delete(id);
  if (kind === "rename") lists.set(listId, { id: List.Id.make(listId), name: `${listId}/${step}` });
  if (kind === "drop") lists.delete(listId);
});

/** Lets every forked consumer take what it was offered. */
const settle = Effect.repeat(Effect.yieldNow, { times: 50 });

/** The latest page `stream` emits, `None` until its first. */
const latest = Effect.fnUntraced(function* <A, E, R>(stream: Stream.Stream<A, E, R>) {
  const seen = yield* Ref.make(Option.none<A>());
  yield* Effect.forkScoped(Stream.runForEach(stream, (value) => Ref.set(seen, Option.some(value))));

  return seen;
});

describe("rows", () => {
  it.effect("equals a recompute after every change, for a window and for a counted join", () =>
    Effect.gen(function* () {
      const tasks = new Map<string, TaskRow>(
        Array.map(yield* makeTasks(20), (row) => [row.id, row])
      );
      const lists = new Map<string, ListRow>(
        Array.map(listIds, (id) => [id, { id: List.Id.make(id), name: id }])
      );
      const taskPages = yield* PubSub.unbounded<ReadonlyArray<Live.Row<TaskRow>>>();
      const listPages = yield* PubSub.unbounded<ReadonlyArray<Live.Row<ListRow>>>();
      const sources = { tasks: Stream.fromPubSub(taskPages), lists: Stream.fromPubSub(listPages) };
      const window = yield* latest(
        Live.rows({ tasks: sources.tasks }, (from) => Dataflow.query(from.tasks, top), {
          order: Query.toOrder(top.sort),
        })
      );
      const counts = yield* latest(Live.rows(sources, perList, { order: byName }));
      yield* settle;
      const steps = yield* Effect.forEach(
        Array.range(0, 150),
        Effect.fnUntraced(function* (step) {
          if (step > 0) yield* edit(tasks, lists, step);
          yield* PubSub.publish(taskPages, page(tasks.values()));
          yield* PubSub.publish(listPages, page(lists.values()));
          yield* settle;
          const actual = { top: yield* Ref.get(window), perList: yield* Ref.get(counts) };

          const expected = recompute([...tasks.values()], [...lists.values()]);
          return { actual, expected };
        }),
        { concurrency: 1 }
      );
      expect(Array.map(steps, ({ actual }) => actual)).toEqual(
        Array.map(steps, ({ expected }) => ({
          top: Option.some(expected.top),
          perList: Option.some(expected.perList),
        }))
      );
    }).pipe(Effect.scoped, Random.withSeed("linq live"))
  );

  it.effect("waits for every source, then emits even an empty page", () =>
    Effect.gen(function* () {
      const loaded = yield* Deferred.make<void>();
      const counts = yield* latest(
        Live.rows(
          {
            tasks: Stream.make(page(yield* makeTasks(3))),
            lists: Stream.fromEffect(Effect.as(Deferred.await(loaded), page<ListRow>([]))),
          },
          perList
        )
      );
      yield* settle;
      expect(yield* Ref.get(counts)).toEqual(Option.none());
      yield* Deferred.succeed(loaded, undefined);
      yield* settle;
      expect(yield* Ref.get(counts)).toEqual(Option.some([]));
    }).pipe(Effect.scoped, Random.withSeed("linq gate"))
  );

  it.effect("a left join of join and antijoin moves a row between its two sides", () =>
    Effect.gen(function* () {
      const lists = yield* Queue.unbounded<ReadonlyArray<Live.Row<{ readonly id: string }>>>();
      const seen = yield* latest(
        Live.rows(
          {
            tasks: Stream.make([memberRow("t1", "l1"), memberRow("t2", "l2")]),
            lists: Stream.fromQueue(lists),
          },
          (from) =>
            Dataflow.concat(
              pipe(
                from.tasks,
                Dataflow.join(
                  from.lists,
                  (each) => each.listId,
                  (each) => each.id
                ),
                Dataflow.map(([each, of]) => `${each.id} in ${of.id}`)
              ),
              pipe(
                from.tasks,
                Dataflow.antijoin(
                  Dataflow.map(from.lists, (each) => each.id),
                  (each) => each.listId
                ),
                Dataflow.map((each) => `${each.id} alone`)
              )
            ),
          { order: Order.String }
        )
      );
      yield* Queue.offer(lists, [listRow("l1")]);
      yield* settle;
      expect(yield* Ref.get(seen)).toEqual(Option.some(["t1 in l1", "t2 alone"]));
      yield* Queue.offer(lists, [listRow("l2")]);
      yield* settle;
      expect(yield* Ref.get(seen)).toEqual(Option.some(["t1 alone", "t2 in l2"]));
    }).pipe(Effect.scoped)
  );

  it.effect("keeps one copy of a record two rows share when one row leaves", () =>
    Effect.gen(function* () {
      const pages = yield* Live.rows(
        { names: Stream.make([sameRow("1"), sameRow("2")], [sameRow("2")]) },
        ({ names }) => names
      ).pipe(Stream.runCollect);
      expect(pages).toEqual([[{ name: "same" }, { name: "same" }], [{ name: "same" }]]);
    })
  );
});

class PutTask extends Mutation.Service<PutTask>()("task/put", {
  args: Schema.Struct({ id: Schema.String, listId: Schema.String }),
}) {
  static readonly layer = this.toLayer(({ id, listId }) =>
    Mutation.put("tasks", id, {
      id,
      listId,
      title: "new",
      points: 1,
      score: 0,
      done: false,
      due: null,
      tags: [],
    })
  );
}

class PutList extends Mutation.Service<PutList>()("list/put", {
  args: Schema.Struct({ id: Schema.String, name: Schema.String }),
}) {
  static readonly layer = this.toLayer(({ id, name }) => Mutation.put("lists", id, { id, name }));
}

layer(Layer.merge(PutTask.layer, PutList.layer))("over a client", (provided) => {
  provided.effect("follows optimistic writes through two observed reads", () =>
    Effect.gen(function* () {
      const { client } = yield* Client.make({
        nodes,
        mutations: [PutTask, PutList],
        clientGroupId: Client.ClientGroupId.make("live"),
        transport: Transport.offline,
        sync: false,
      });
      const pages = yield* Queue.unbounded<ReadonlyArray<readonly [string, number]>>();
      yield* Live.rows(
        {
          tasks: client.observe(
            Reads.read(Task, Query.where(Query.make<TaskRow>(), task.eq("done", false)))
          ),
          lists: client.observe(Reads.read(List, Query.make<ListRow>())),
        },
        perList,
        { order: byName }
      ).pipe(
        Stream.runForEach((rows) => Queue.offer(pages, rows)),
        Effect.forkScoped
      );
      expect(yield* Queue.take(pages)).toEqual([]);
      yield* client.mutate(PutList.make({ id: "l1", name: "Home" }));
      yield* client.mutate(PutTask.make({ id: "t1", listId: "l1" }));
      expect(yield* Queue.take(pages)).toEqual([["Home", 1]]);
      yield* client.mutate(PutTask.make({ id: "t2", listId: "l1" }));
      expect(yield* Queue.take(pages)).toEqual([["Home", 2]]);
    }).pipe(Effect.scoped)
  );
});
