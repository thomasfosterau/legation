# @thomasfosterau/legation-query

[effect-ext](https://www.npmjs.com/package/@thomasfosterau/effect-ext)'s LINQ-style `Query`
and its differential `Dataflow` for the [`@thomasfosterau/legation`](../effect) sync engine:
one query language for what syncs, and incrementally maintained joins, groups and windows
over what has.

> **Private for now.** This package is not yet published to npm.

- **`Reads`** — a `Query` over a node's rows as what legation syncs: `Reads.read` for
  `client.query` and `client.observe`, `Reads.subset` for a named query, where `exists`
  crosses the graph's edges.
- **`Live`** — a `Dataflow` over live reads. Each page a read emits steps the dataflow with
  the rows that changed, so a join, count or window is updated rather than recomputed.
- **`Filter`** — the translation both rest on, for rows described some other way (as
  [legation-domain](../domain) does for an ontology's types).

## Usage

```ts
import { Live, Reads } from "@thomasfosterau/legation-query";
import * as Dataflow from "@thomasfosterau/effect-ext/Dataflow";
import * as Query from "@thomasfosterau/effect-ext/Query";

const todo = Reads.fields(Todo);
const open = Reads.read(
  Todo,
  pipe(
    Query.make<Node.StoredOf<typeof Todo>>(),
    Query.where(Query.and(todo.eq("done", false), todo.gte("priority", 3)))
  )
);
const lists = Reads.read(List, Query.make());

// A page of [list name, open todos] each time either read changes.
const perList = Live.rows(
  { todos: client.observe(open), lists: client.observe(lists) },
  ({ lists, todos }) =>
    pipe(
      todos,
      Dataflow.join(
        lists,
        (todo) => todo.listId,
        (list) => list.id
      ),
      Dataflow.count(([, list]) => list.name)
    )
);
```

A filter that crosses an edge goes through a named query, because the server refuses an
`exists` a client writes:

```ts
const busy = Query.where(
  Query.make<Node.StoredOf<typeof List>>(),
  Query.exists("todos", todo.eq("done", false))
);
const subset = () => Reads.subset(nodes, List, busy);
// Server: Query.resolver([{ query: BusyLists, server: () => Effect.sync(subset) }])
// Client: Query.registry([{ query: BusyLists, local: subset }])
```

## Exact or refused

A translated filter admits exactly the rows `Query` itself would, or fails with
`Filter.Untranslatable` (`readResult` and `subsetResult` return it; `read` and `subset`
throw it). Refused:

- `contains`, `startsWith` and `endsWith`, nested field paths, and unknown fields and edges;
- a value the field cannot hold, such as text for a number;
- a test that tells a missing field from a `null` one, where the field may be either;
- an offset on a client read: take to the page's end and drop the rows before it;
- `exists` on a client read, and over an edge that `select`s its rows on the client.

## Limits

- `Live` sees only the rows its reads hold. Filter in the read what must be complete.
- `Live` compares each new page with the last, so a change costs time in the page's size
  before the dataflow's own step.
- On the client, a named query whose `exists` nests, or crosses an `Edge.through`, cannot
  sync: use it in the server half only.
- Order differs from `Query.run` in two places: NULLs sort last ascending, and text sorts
  by code point.

Peers: `@thomasfosterau/effect-ext >=0.6.0 <0.15.0` and `effect ^4.2.0`. ESM only.

## License

[MIT](LICENSE.md)
