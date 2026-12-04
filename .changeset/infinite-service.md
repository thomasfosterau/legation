---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-svelte": minor
---

Paged reads can be defined as classes shaped like Effect UI's `Query.InfiniteService`. `Query.InfiniteService<Self>()(name, { args, read, pageSize })` is a read class whose success is its pages: `get`, `changes` and `peek` return the window's rows split by `pageSize`, `loadMore(args)` widens the window by a page and resolves with `{ pages, hasMore }`, `reset(args)` collapses it, and `items(pages)` flattens them. Every call at the same args on one Client shares the page count. `changesWithMore(args)` streams `{ items, pages, more }`, where `Query.More` is `End`, `Available`, `Loading` or `Failed { error }`.

In `@thomasfosterau/legation-svelte`, `useQuery(Def, () => args)` of an infinite class returns `{ items, pages, more }` with `loadMore` and `reset`, and `useQueryMany(Def, () => argsList)` reads one class at many args as keyed results `{ args, result }` with `get(args)`, as Effect UI's `queryMany` entry does. The hooks' `More` is now `Query.More`.
