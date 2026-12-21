# React todo

A React todo list over the legation engine: `EngineAtoms` turns the engine into `effect/reactivity` atoms, and `@effect/atom-react` reads and writes them from components. The server runs in the page over `MemoryBackend`, connected by a loopback transport; a real app passes `transport: { url }` to `Client.make` instead.

```sh
vp dev                                    # from this directory
vp test run --project react               # from the repository root
```

- `src/todos.ts`: the node, the `SetTodo` mutation and the `AllTodos` read class.
- `src/engine.ts`: the engine layer and its atoms.
- `src/App.tsx`: the list (`useAtomValue(atoms.query(AllTodos, {}))`) and writes (`useAtomSet(atoms.mutation)`).

See [docs/bindings.md](../../docs/bindings.md) for Vue and Solid.
