# Framework bindings

Svelte has a package of its own ([`@thomasfosterau/legation-svelte`](../packages/svelte)). Every other framework reads the engine through `EngineAtoms` and the Effect team's atom binding for that framework, so legation ships no React, Vue or Solid package. `EngineAtoms` turns the engine into `effect/reactivity` atoms; the binding mounts them in components.

| Framework | Binding              | Peers                                  |
| --------- | -------------------- | -------------------------------------- |
| React     | `@effect/atom-react` | `react` 19, `scheduler` (0.25 to 0.28) |
| Vue       | `@effect/atom-vue`   | `vue` 3.5.39 or later                  |
| Solid     | `@effect/atom-solid` | `solid-js` 2                           |

Install the binding at the same version as `effect`. [`examples/react-todo`](../examples/react-todo) is a complete React app, tested in CI.

## The atoms

`EngineAtoms` is an engine seam, so it comes from `/internal`. `fromLayer` takes a layer that provides the `ClientEngine` with everything it needs, and returns the atoms:

```ts
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Client } from "@thomasfosterau/legation";
import { ClientEngine, EngineAtoms } from "@thomasfosterau/legation/internal";

const engineLayer = Layer.effect(ClientEngine.ClientEngine)(
  Effect.map(
    Client.make({ nodes, mutations: [SetTodo], transport: { url: "https://sync.example.com" } }),
    ({ engine }) => engine
  )
).pipe(Layer.provide(SetTodo.layer));

export const atoms = EngineAtoms.fromLayer(engineLayer, { nodes });
```

The engine is built the first time a component reads an atom, once per atom registry, and released when the registry is disposed. Unmounting every component keeps it running, so navigating away and back doesn't rebuild the replica.

| Atom                                               | Value                                                                                               |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `atoms.query(ReadClass, args)`                     | A `Query.Service`'s rows, decoded through its `success` schema. Stable per (class, args).           |
| `atoms.liveQuery(subset)`                          | A subset's live rows. Stable per `Subset.hash`, so components share one subscription.               |
| `atoms.aggregate(subset, agg)`, `aggregateGrouped` | A live aggregate, re-emitted only when the value changes.                                           |
| `atoms.mutation`                                   | Write an issued mutation (`SetTodo.make(...)`) to run it optimistically. Concurrent writes all run. |
| `atoms.mutationWithAck`, `mutationWithAckFor(key)` | As `mutation`, settling with the server's outcome (`applied` or `rejected`).                        |
| `atoms.mutationStates`, `mutationsFor(name)`       | The journal's state per mutation: "3 unsent changes", failed intents.                               |
| `atoms.runtime`                                    | The atom runtime, for atoms of your own over the `ClientEngine`.                                    |

Read values are `AsyncResult`s (`effect/reactivity`): `Initial` until the engine answers, then `Success` with the rows, or `Failure` with the cause. There is no suspense hook on top of them; match on the result.

## React

Wrap the app in `RegistryProvider`, then read with `useAtomValue` and write with `useAtomSet`:

```tsx
import { RegistryProvider, useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

const allTodos = atoms.query(AllTodos, {});

function Todos() {
  const todos = useAtomValue(allTodos);
  const mutate = useAtomSet(atoms.mutation);
  return AsyncResult.match(todos, {
    onInitial: () => <p>Loading…</p>,
    onFailure: () => <p role="alert">Could not load the todos.</p>,
    onSuccess: ({ value }) => (
      <ul>
        {value.map(({ value: todo }) => (
          <li key={todo.id} onClick={() => mutate(SetTodo.make({ ...todo, done: !todo.done }))}>
            {todo.title}
          </li>
        ))}
      </ul>
    ),
  });
}

createRoot(root).render(
  <RegistryProvider>
    <Todos />
  </RegistryProvider>
);
```

`useAtomSet(atom, { mode: "promise" })` returns a function whose promise settles with the atom's result, for a form that waits on `mutationWithAckFor`.

## Vue

The hooks take a getter, so the atom can follow reactive props. They use the registry provided under `registryKey`, or a default one:

```vue
<script setup lang="ts">
import { useAtomSet, useAtomValue } from "@effect/atom-vue";
import { AsyncResult } from "effect/reactivity";

const todos = useAtomValue(() => atoms.query(AllTodos, {}));
const mutate = useAtomSet(() => atoms.mutation);
</script>

<template>
  <ul v-if="AsyncResult.isSuccess(todos)">
    <li
      v-for="{ value: todo } in todos.value"
      :key="todo.id"
      @click="mutate(SetTodo.make({ ...todo, done: !todo.done }))"
    >
      {{ todo.title }}
    </li>
  </ul>
</template>
```

Provide a registry of your own (`app.provide(registryKey, AtomRegistry.make())`) when the engine should be released with the app, as in tests.

## Solid

Wrap the app in `RegistryProvider`; the hooks take a getter and return accessors:

```tsx
import { RegistryProvider, useAtomSet, useAtomValue } from "@effect/atom-solid";
import { AsyncResult } from "effect/reactivity";

function Todos() {
  const todos = useAtomValue(() => atoms.query(AllTodos, {}));
  const mutate = useAtomSet(() => atoms.mutation);
  return (
    <Show when={AsyncResult.isSuccess(todos()) && todos()}>
      {(result) => (
        <For each={result().value}>
          {({ value: todo }) => (
            <li onClick={() => mutate(SetTodo.make({ ...todo, done: !todo.done }))}>
              {todo.title}
            </li>
          )}
        </For>
      )}
    </Show>
  );
}
```

## Other frameworks

Anything that can subscribe to a store can use an `AtomRegistry` directly: `registry.mount(atom)` keeps an atom live, `registry.subscribe(atom, f)` calls `f` with each value, `registry.get(atom)` reads it, and `registry.set(atoms.mutation, SetTodo.make(...))` writes. Dispose the registry to release the engine.
