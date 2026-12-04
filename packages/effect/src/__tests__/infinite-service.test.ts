/**
 * Infinite reads as `Query.InfiniteService` classes, shaped like Effect UI's:
 * the window grows a page at a time, every caller at the same args shares
 * its page count, and `changesWithMore` reports Effect UI's `More` states.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { Client, Mutation, Node, Query, Transport } from "../index.js";
import { ClientGroupId } from "../Protocol.js";
import { stringField } from "./shapes.js";

const Todo = Node.make("todos", {
  attributes: { title: Schema.String, listId: Schema.String },
  filterable: { listId: ["eq"] },
});
const nodes = Node.registry([Todo]);

class SetTodo extends Mutation.Service<SetTodo>()("todo/set", {
  args: { id: Schema.String, listId: Schema.String },
}) {
  static readonly layer = this.toLayer(({ id, listId }) =>
    Mutation.put("todos", id, { id, title: id, listId })
  );
}

class ListTodos extends Query.InfiniteService<ListTodos>()("todos/List", {
  args: { listId: Schema.String },
  read: ({ listId }) => ({ collection: "todos", where: { listId }, order: ["id"], first: 99 }),
  pageSize: 2,
}) {}

const titleOf = stringField("title");
const titles = (rows: ReadonlyArray<{ readonly value: unknown }>) =>
  rows.map((row) => titleOf(row.value));
const pageTitles = (pages: ReadonlyArray<ReadonlyArray<{ readonly value: unknown }>>) =>
  pages.map(titles);

/** An offline Client holding `count` todos in list `l1`, ids `t1`… in order. */
const makeClient = Effect.fn("makeClient")(function* (count: number) {
  const bodies = yield* Layer.build(SetTodo.layer);
  const { client } = yield* Client.make({
    nodes,
    mutations: [SetTodo],
    clientGroupId: ClientGroupId.make("group-infinite"),
    transport: Transport.offline,
  }).pipe(Effect.provideContext(bodies));
  yield* Effect.forEach(
    Arr.range(1, count),
    (i) => client.mutate(SetTodo.make({ id: `t${i}`, listId: "l1" })),
    { concurrency: 1, discard: true }
  );
  return client;
});

const l1 = { listId: "l1" };

describe("Query.InfiniteService", () => {
  it.effect("get splits the first page's window into pages; the read's own window is ignored", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeClient(5);
        const pages = yield* ListTodos.get(l1).pipe(Effect.provideService(Client.Client, client));
        expect(pageTitles(pages)).toEqual([["t1", "t2"]]);
        expect(ListTodos.read(l1).first).toBe(2);
        expect(Query.isInfiniteService(ListTodos)).toBe(true);
        expect(Query.isService(ListTodos)).toBe(true);
      })
    )
  );

  it.effect("loadMore widens the shared window a page at a time; reset collapses it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* Client.Client;
        const loaded = yield* ListTodos.loadMore(l1);
        expect(pageTitles(loaded.pages)).toEqual([
          ["t1", "t2"],
          ["t3", "t4"],
        ]);
        expect(loaded.hasMore).toBe(true);
        const last = yield* ListTodos.loadMore(l1);
        expect(ListTodos.items(last.pages).length).toBe(5);
        expect(last.hasMore).toBe(false);
        // `get` reads the window the shared page count asks for, and so does the Client.
        expect((yield* ListTodos.get(l1)).length).toBe(3);
        expect((yield* client.query(ListTodos, l1)).length).toBe(3);
        // Other args keep their own page count.
        expect(yield* ListTodos.get({ listId: "l2" })).toEqual([]);
        yield* ListTodos.reset(l1);
        expect(pageTitles(yield* ListTodos.get(l1))).toEqual([["t1", "t2"]]);
      }).pipe(Effect.provideServiceEffect(Client.Client, makeClient(5)))
    )
  );

  it.effect("changesWithMore follows the window: Available, Loading, then End", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Queue.unbounded<Query.InfiniteData<{ readonly value: unknown }>>();
        const fiber = yield* ListTodos.changesWithMore(l1).pipe(
          Stream.runForEach((result) =>
            AsyncResult.isSuccess(result) ? Queue.offer(seen, result.value) : Effect.void
          ),
          Effect.forkScoped
        );
        const first = yield* Queue.take(seen);
        expect(first.more._tag).toBe("Available");
        expect(titles(first.items)).toEqual(["t1", "t2"]);
        yield* ListTodos.loadMore(l1);
        const states: Array<string> = [];
        let data = first;
        while (data.items.length < 4 || data.more._tag === "Loading") {
          data = yield* Queue.take(seen);
          states.push(data.more._tag);
        }
        expect(states).toContain("Loading");
        expect(data.more._tag).toBe("Available");
        expect(pageTitles(data.pages)).toEqual([
          ["t1", "t2"],
          ["t3", "t4"],
        ]);
        yield* ListTodos.loadMore(l1);
        while (data.items.length < 5 || data.more._tag === "Loading")
          data = yield* Queue.take(seen);
        expect(data.more._tag).toBe("End");
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provideServiceEffect(Client.Client, makeClient(5)))
    )
  );

  it.effect("a list that is an exact multiple of the page size ends after one empty widen", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const more = yield* ListTodos.loadMore(l1);
        expect(more.hasMore).toBe(true);
        const past = yield* ListTodos.loadMore(l1);
        expect(ListTodos.items(past.pages).length).toBe(4);
        expect(past.hasMore).toBe(false);
      }).pipe(Effect.provideServiceEffect(Client.Client, makeClient(4)))
    )
  );
});
