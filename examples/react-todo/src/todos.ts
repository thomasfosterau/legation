import * as Schema from "effect/Schema";
import { Mutation, Node, Query } from "@thomasfosterau/legation";

/** The shared vocabulary: one node, one mutation, one read. */
export const Todo = Schema.Struct({ id: Schema.String, title: Schema.String, done: Schema.Boolean });
export type Todo = typeof Todo.Type;

const { id: _id, ...attributes } = Todo.fields;
export const nodes = Node.registry([
  Node.make("todos", { attributes, filterable: { done: ["eq"] } }),
]);

export class SetTodo extends Mutation.Service<SetTodo>()("todo/set", { args: Todo }) {
  /** Runs optimistically on the client, and again on every rebase. */
  static readonly layer = this.toLayer((todo) => Mutation.put("todos", todo.id, todo));
}

export class AllTodos extends Query.Service<AllTodos>()("todos/All", {
  read: () => ({ collection: "todos" }),
  // A read's rows are `{ id, value, related }`; this types each `value`.
  success: Schema.Array(Schema.Struct({ value: Todo })),
}) {}
