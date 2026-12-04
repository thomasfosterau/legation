---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-svelte": minor
"@thomasfosterau/legation-jsonapi": patch
---

Reads and writes can be defined as classes shaped like Effect UI's. `Query.Service<Self>()(name, { args, read })` names a read with typed args: its statics `get`, `changes` (an `AsyncResult` stream), `peek`, `prefetch` and `invalidate` match Effect UI's `Query.Service`, and `answer`, `changesWithCompleteness`, `subscribe`, `unsubscribe` and `total` extend them; `success` decodes the rows and `idleTimeToLive` holds its windows. `Mutation.Service<Self>()(name, { args, error })` defines a write as Effect UI's `Command.Service` does: `toLayer` attaches the optimistic body (written with `Mutation.put`, `del` and `get`), `make(args)` issues it, and `Mutation.afterRefetch(budget)` holds `Client.mutate`'s success until the pull that covers it lands. `.definition` is the plain record the server's handlers take.

`Client.query`, `observe`, `answer`, `observeAnswers`, `subscribe` and `unsubscribe` take a read class with its args, and `mutate`, `mutateWithAck` and `beginFormMutation` an issued mutation; their `(name, args)` forms are deprecated. `Client.make` and `Client.connect` take the classes as `mutations`, reading each body from context (`Mutation.registryFrom` builds a registry from them). `EngineAtoms` gains `query(Def, args)`, and its mutation atoms take an issued mutation. In `@thomasfosterau/legation-svelte`, `useQuery(Def, () => args)` and `useAnswer` take a read class, `useMutation(Def)` and `useMutationWithAck(Def)` return a call with `isRunning`, and `useMutationState(Def)` scopes to one class; `useNamedQuery` and the no-argument mutation hooks are deprecated.

Breaking: the deprecated `Mutator` alias is gone from the root entry; use `Mutation`.
