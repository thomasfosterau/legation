# @thomasfosterau/legation-effect-ui

[Effect UI](https://effect.website) (`effect/ui`) for the
[`@thomasfosterau/legation`](../effect) sync engine. A component lists a
Legation read in `queries` and issues a Legation mutation from `update`; the
replica's optimistic overlay and the journal do what Effect UI's stream-write
recipes (version overlays, per-row queues) do by hand.

> **Private for now.** This package is not yet published to npm. `effect/ui`
> is unstable, so this package follows it within one minor (`effect ~4.2.0`).

- **`StreamQuery`**: a read class (`Query.Service`) as an Effect UI
  `Query.StreamService`, over `Client.observeAnswers`. Every watcher of one
  args shares one stream.
- **`MutationCommand`**: a mutation class (`Mutation.Service`) as an Effect UI
  `Command.Service`, over `Client.mutate`, or `Client.mutateWithAck` with
  `acknowledge: true`. It declares no optimistic patches or invalidations.
- **`HostSignals`**: Effect UI's `Query.Connectivity` and `Query.Visibility`,
  for `withBrowserConnectivity` in `@thomasfosterau/legation-browser`.

## Usage

```ts
import { Mutation, Query } from "@thomasfosterau/legation";
import { MutationCommand, StreamQuery } from "@thomasfosterau/legation-effect-ui";

class OpenTodos extends Query.Service<OpenTodos>()("todos/Open", {
  args: { listId: Schema.String },
  read: ({ listId }) => ({ collection: "todos", where: { listId, done: false } }),
}) {}

class OpenTodosQuery extends StreamQuery.Service<OpenTodosQuery>()(OpenTodos) {}
class SetTodoCommand extends MutationCommand.Service<SetTodoCommand>()(SetTodo) {}

// A component: queries: { todos: { query: OpenTodosQuery, args: { listId } } }
// update: $.run(SetTodoCommand.make({ id, title, listId }).pipe(Command.match({ … })))

// The app: each class's layer over the Client.
const adapters = Layer.mergeAll(OpenTodosQuery.layer, SetTodoCommand.layer).pipe(
  Layer.provide(clientLayer)
);
```

### Reads

The query's name and args are the read class's. Its rows are decoded by the
class's `success` Schema when it has one; otherwise they cross Effect UI's
dehydration as they are, which holds for rows of plain JSON values. Seed the
replica with Legation's `Hydration` for server rendering: it carries every
type, and the stream then answers from the hydrated rows.

A cold replica's first answer is `partial` and empty. The stream holds it back
until an answer is complete or holds rows, so it never replaces a
server-rendered result, or until `coldGrace` (default 2 seconds) passes, so an
offline first load still shows empty.

Effect UI's `invalidate` reopens the stream, which re-reads the replica. To
pull from the server, call the read class's own `invalidate`.

### Writes

The Command's name defaults to the mutation's key with `/Command` appended
(`name` overrides it). Its runs are `concurrent`: the journal applies every
mutation once, in order. `acknowledge: true` succeeds with the server's
outcome (`{ _tag: "applied" }` or `{ _tag: "rejected", reason }`), and
`afterRefetch` holds the success until the pull that reveals the confirmed
rows, as `Mutation.afterRefetch` does. A run fails only when the journal does.

### Atoms

For app state beside the data, share `EngineAtoms` atoms (from
`@thomasfosterau/legation/internal`) with components through Effect UI's
`UiAtom.share` and `UiAtom.family`. They read the same engine, and so the
same replica, as the stream queries:

```ts
const atoms = EngineAtoms.fromLayer(engineLayer);
const MutationStates = UiAtom.share(atoms.mutationStates, { name: "MutationStates" });
```

### Host signals

```ts
const transport = yield * withBrowserConnectivity(carrier, yield * HostSignals.current);
```

Where Effect UI's browser host provides them, Legation and Effect UI's query
cache then agree on when the page is online and visible. Leave them out in a
service worker, where nothing provides them and the navigator probe serves.

## License

[MIT](LICENSE.md)
