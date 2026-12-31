/** A small graph with every edge kind, a nullable field, an optional one and one that is both. */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import { Edge, Node, Predicate } from "../../index.js";

const every = ["eq", "ne", "lt", "lte", "gt", "gte", "in", "nin", "isnull"] as const;

export const List = Node.make("lists", {
  attributes: { name: Schema.String },
  edges: {
    tasks: Edge.many("tasks", { inverse: "list" }),
    open: Edge.many("tasks", { inverse: "list", where: Predicate.eq("done", false) }),
    first: Edge.many("tasks", { inverse: "list", select: (rows) => rows.slice(0, 1) }),
    labels: Edge.through("labels", { join: "labelled", from: "list", to: "label" }),
  },
  filterable: { name: every },
});

export const Task = Node.make("tasks", {
  attributes: {
    title: Schema.String,
    points: Schema.Int,
    score: Schema.Finite,
    done: Schema.Boolean,
    due: Schema.NullOr(Schema.String),
    note: Schema.optionalKey(Schema.String),
    either: Schema.optionalKey(Schema.NullOr(Schema.String)),
    tags: Schema.Array(Schema.String),
  },
  edges: { list: Edge.one("lists", { via: "listId" }) },
  filterable: {
    title: every,
    points: every,
    score: every,
    done: every,
    due: every,
    note: every,
    listId: every,
  },
  sortable: ["title", "points", "due"],
});

export const Label = Node.make("labels", {
  attributes: { text: Schema.String },
  filterable: { text: every },
});

export const Labelled = Node.make("labelled", {
  attributes: {},
  edges: {
    list: Edge.one("lists", { via: "listId" }),
    label: Edge.one("labels", { via: "labelId" }),
  },
});

export const nodes = Node.registry([List, Task, Label, Labelled]);

export type TaskRow = Node.StoredOf<typeof Task>;
export type ListRow = Node.StoredOf<typeof List>;

export const pick = <A>(values: Array.NonEmptyReadonlyArray<A>): Effect.Effect<A> =>
  Effect.orDie(Random.choice(values));

export const titles = ["", "a", "b", "Z", "é"] as const;
export const listIds = ["l1", "l2", "l3"] as const;

/** A random task row, its nullable and optional fields each empty a third of the time. */
export const makeTask = Effect.fnUntraced(function* (id: string) {
  const due = yield* pick([null, "2026-01-01", "2026-06-01"]);
  const note = yield* pick([undefined, "a", "b"]);
  const row = {
    id: Task.Id.make(id),
    title: yield* pick(titles),
    points: yield* pick([-1, 0, 1, 5]),
    score: yield* pick([-0.5, 0, 2.25]),
    done: yield* pick([true, false]),
    due,
    tags: [],
    listId: List.Id.make(yield* pick(listIds)),
  } satisfies TaskRow;

  return note === undefined ? row : { ...row, note };
});

export const makeTasks = (count: number): Effect.Effect<ReadonlyArray<TaskRow>> =>
  Effect.forEach(
    Array.makeBy(count, (index) => `t${String(index).padStart(3, "0")}`),
    makeTask,
    { concurrency: 1 }
  );
