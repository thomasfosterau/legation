/**
 * Domain
 *
 * The shared sync vocabulary, defined once and used on both sides of the
 * engine (CONTEXT.md), in ADR-0022's six concepts:
 *
 * - **Node** — the resource graph. One node here (`todos`); its attributes are
 *   the `Todo` schema minus the id the graph supplies.
 * - **Query** — the read. A `Query.Service` class names a declarative read
 *   (collection, `where`, `order`); the Client compiles it into the sync
 *   windows it needs.
 * - **Mutation** — the write. `Mutation.Service` classes: named,
 *   schema-validated intents executed twice, optimistically by the bodies
 *   their layers attach here and authoritatively by the demo backend (see
 *   `sync.ts`).
 */

import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Client, Mutation, Node, Query } from "@thomasfosterau/legation";

/** A todo row. Same schema drives the node, the mutation args, and the UI. */
export const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  done: Schema.Boolean,
  /** Client wall-clock at creation; gives the read a stable sort key. */
  createdAt: Schema.Number,
});
export type Todo = typeof Todo.Type;

/** Args for the delete intent — just the row id. */
export const RemoveArgs = Schema.Struct({ id: Schema.String });
export type RemoveArgs = typeof RemoveArgs.Type;

// ─── The node graph ──────────────────────────────────────────────────────────
//
// `Node.make` supplies the id, so the attributes are the rest of the schema.
// A one-node graph has no edges; `Node.registry` still validates it and
// derives the engine's collection registry from it.

const { id: _id, ...todoAttributes } = Todo.fields;

// The filterable set: `activeTodos` filters `done`, `AllTodos` orders
// by `createdAt`; nothing else is reachable from a client.
export const todos = Node.make("todos", {
  attributes: todoAttributes,
  filterable: { done: ["eq"] },
  sortable: ["createdAt"],
});

export const nodes = Node.registry([todos]);

/**
 * The graph registered for the rune hooks: `useQuery` and `useConnection` find
 * the Client in context, so this is how they type each read's rows.
 */
declare module "@thomasfosterau/legation" {
  interface Register {
    readonly nodes: typeof nodes;
  }
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/** Every todo, oldest first — what the list observes. */
export class AllTodos extends Query.Service<AllTodos>()("todos/All", {
  read: () => ({ collection: "todos", order: ["createdAt"] }),
}) {}

/**
 * The incomplete todos. The footer's "active" count is a `Count` aggregate over
 * this read, so the tally is derived by the engine rather than an app-side
 * `.filter().length`.
 */
export const activeTodos = {
  collection: "todos",
  where: { done: false },
} as const satisfies Query.Read;

// ─── Mutations ───────────────────────────────────────────────────────────────

// Each layer is the client's optimistic body. It runs once when the mutation
// is issued and again on every rebase, so it must be idempotent: a `put`
// keyed by id is.

/** Create or replace a todo. */
export class SetTodo extends Mutation.Service<SetTodo>()("todo/set", { args: Todo }) {
  static readonly layer = this.toLayer((todo) => Mutation.put("todos", todo.id, todo));
}

/** Delete a todo. */
export class RemoveTodo extends Mutation.Service<RemoveTodo>()("todo/remove", {
  args: RemoveArgs,
}) {
  static readonly layer = this.toLayer((args) => Mutation.del("todos", args.id));
}

/** The mutations the Client runs, and the layers that attach their bodies. */
export const mutations = [SetTodo, RemoveTodo] as const;
export const mutationLayer = Layer.mergeAll(SetTodo.layer, RemoveTodo.layer);

/** This tab's client identity (per-client mutation sequencing) and group. */
export const CLIENT_ID = "todo-tab";
export const CLIENT_GROUP_ID = Client.ClientGroupId.make("todo-demo");
