import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState, type FormEvent } from "react";
import { atoms } from "./engine.js";
import { AllTodos, SetTodo, type Todo } from "./todos.js";

const allTodos = atoms.query(AllTodos, {});

function TodoItem({ todo }: { readonly todo: Todo }) {
  const mutate = useAtomSet(atoms.mutation);
  return (
    <li>
      <label>
        <input
          type="checkbox"
          checked={todo.done}
          onChange={() => mutate(SetTodo.make({ ...todo, done: !todo.done }))}
        />
        {todo.title}
      </label>
    </li>
  );
}

export function App() {
  const todos = useAtomValue(allTodos);
  const mutate = useAtomSet(atoms.mutation);
  const [title, setTitle] = useState("");

  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (title.trim() === "") return;
    mutate(SetTodo.make({ id: crypto.randomUUID(), title: title.trim(), done: false }));
    setTitle("");
  };

  return (
    <main>
      <h1>Todos</h1>
      <form onSubmit={add}>
        <input
          aria-label="New todo"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <button type="submit">Add</button>
      </form>
      {AsyncResult.match(todos, {
        onInitial: () => <p>Loading…</p>,
        onFailure: () => <p role="alert">Could not load the todos.</p>,
        onSuccess: ({ value }) => (
          <ul>
            {value.map(({ value: todo }) => (
              <TodoItem key={todo.id} todo={todo} />
            ))}
          </ul>
        ),
      })}
    </main>
  );
}
